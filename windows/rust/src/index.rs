use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    process::{Command, Stdio},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, anyhow, bail};
use image::ImageEncoder;
use rusqlite::{OptionalExtension, params, params_from_iter, types::Value as SqlValue};
use serde_json::{Value, json};

use crate::Store;

pub const VERSION: i64 = 4;

fn prepare(store: &Store) -> Result<bool> {
    let has_pages: bool = store.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='win_pages')",
        [],
        |row| row.get(0),
    )?;
    if store.db.is_readonly("main")? {
        if !has_pages {
            return Ok(false);
        }
        let compatible: bool = store.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('win_pages') WHERE name='parser') AND EXISTS(SELECT 1 FROM sqlite_schema WHERE name='win_blocks') AND EXISTS(SELECT 1 FROM sqlite_schema WHERE name='win_text')",
            [],
            |row| row.get(0),
        )?;
        return Ok(compatible);
    }
    store.db.execute_batch(
        "CREATE TABLE IF NOT EXISTS win_pages(id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,page INTEGER NOT NULL,hash TEXT NOT NULL,status TEXT NOT NULL,ocr INTEGER NOT NULL,error TEXT,updated REAL NOT NULL,parser INTEGER NOT NULL DEFAULT 2,PRIMARY KEY(id,page));
         CREATE TABLE IF NOT EXISTS win_blocks(block_id INTEGER PRIMARY KEY,id TEXT NOT NULL,page INTEGER NOT NULL,ordinal INTEGER NOT NULL,text TEXT NOT NULL,raw_text TEXT NOT NULL,box TEXT NOT NULL,confidence REAL,words TEXT NOT NULL,ocr INTEGER NOT NULL,corrected INTEGER NOT NULL DEFAULT 0,UNIQUE(id,page,ordinal),FOREIGN KEY(id,page) REFERENCES win_pages(id,page) ON DELETE CASCADE);
         CREATE VIRTUAL TABLE IF NOT EXISTS win_text USING fts5(text,content='win_blocks',content_rowid='block_id',tokenize='trigram');
         CREATE TRIGGER IF NOT EXISTS win_insert AFTER INSERT ON win_blocks BEGIN INSERT INTO win_text(rowid,text) VALUES(new.block_id,new.text); END;
         CREATE TRIGGER IF NOT EXISTS win_delete AFTER DELETE ON win_blocks BEGIN INSERT INTO win_text(win_text,rowid,text) VALUES('delete',old.block_id,old.text); END;
         CREATE TRIGGER IF NOT EXISTS win_correct AFTER UPDATE OF text ON win_blocks BEGIN INSERT INTO win_text(win_text,rowid,text) VALUES('delete',old.block_id,old.text); INSERT INTO win_text(rowid,text) VALUES(new.block_id,new.text); END;
         CREATE TABLE IF NOT EXISTS store_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
         INSERT OR IGNORE INTO store_settings(key,value) VALUES('paused','0');",
    )?;
    let columns = store
        .db
        .prepare("PRAGMA table_info(win_pages)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    if !columns.contains("parser") {
        store.db.execute(
            "ALTER TABLE win_pages ADD COLUMN parser INTEGER NOT NULL DEFAULT 2",
            [],
        )?;
    }
    Ok(true)
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

fn text<'a>(value: &'a Value, field: &str, max: usize) -> Result<&'a str> {
    let value = value
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{field} field is missing"))?;
    if value.contains('\0') || value.len() > max {
        bail!("{field} field is invalid")
    }
    Ok(value.trim())
}

fn page(value: &Value, pages: i64) -> Result<i64> {
    let page = value
        .get("page")
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("page is missing"))?;
    if page < 1 || page > pages {
        bail!("page is outside the attachment")
    }
    Ok(page)
}

fn paper(store: &Store, id: &str) -> Result<Value> {
    store.paper(id)
}

fn paper_fields(store: &Store, id: &str) -> Result<(String, i64, String)> {
    let paper = paper(store, id)?;
    Ok((
        paper
            .get("hash")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        paper
            .get("pages")
            .and_then(Value::as_i64)
            .unwrap_or_default(),
        paper
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
    ))
}

fn parse_json(value: String, fallback: Value) -> Value {
    serde_json::from_str(&value).unwrap_or(fallback)
}

pub(crate) fn valid_box(value: &Value) -> bool {
    let Some(boxes) = value.as_array() else {
        return false;
    };
    if boxes.len() != 4 {
        return false;
    }
    let values = boxes.iter().filter_map(Value::as_f64).collect::<Vec<_>>();
    values.len() == 4
        && values[0] >= 0.0
        && values[1] >= 0.0
        && values[2] > 0.0
        && values[3] > 0.0
        && values[0] + values[2] <= 1.0001
        && values[1] + values[3] <= 1.0001
}

fn blocks(store: &Store, id: &str, page: i64) -> Result<Vec<Value>> {
    let mut query = store.db.prepare(
        "SELECT text,raw_text,box,confidence,words,ocr,corrected FROM win_blocks WHERE id=? AND page=? ORDER BY ordinal",
    )?;
    query
        .query_map(params![id, page], |row| {
            let text: String = row.get(0)?;
            let raw: String = row.get(1)?;
            let box_json: String = row.get(2)?;
            let confidence: Option<f64> = row.get(3)?;
            let words: String = row.get(4)?;
            let ocr: i64 = row.get(5)?;
            let corrected: i64 = row.get(6)?;
            Ok(json!({
                "text": text, "raw": raw, "box": parse_json(box_json, json!([])),
                "confidence": confidence, "words": parse_json(words, json!([])),
                "ocr": ocr != 0, "corrected": corrected != 0,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Into::into)
}

pub(crate) fn indexed_page(store: &Store, args: &Value) -> Result<Value> {
    let paper = store.paper(text(args, "id", 64)?)?;
    if paper["trashed"] != false || paper["hash"] != args["hash"] {
        bail!("原文版本已变化")
    }
    let available: bool = store.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('win_pages') WHERE name='parser')",
        [],
        |r| r.get(0),
    )?;
    if !available {
        return Ok(Value::Null);
    }
    let page = read_page(store, args)?;
    Ok(if page["pending"] == true {
        Value::Null
    } else {
        page
    })
}

fn read_page(store: &Store, args: &Value) -> Result<Value> {
    let id = text(args, "id", 64)?;
    let (hash, pages, _) = paper_fields(store, id)?;
    let page = page(args, pages)?;
    let indexed = store
        .db
        .query_row(
            "SELECT status,ocr,error,parser FROM win_pages WHERE id=? AND page=? AND hash=?",
            params![id, page, hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((status, ocr, error, parser)) = indexed else {
        return Ok(json!({"ocr":false,"blocks":[],"pending":true}));
    };
    if parser < VERSION || status == "pending" {
        return Ok(json!({"ocr":false,"blocks":[],"pending":true}));
    }
    if status == "error" {
        return Ok(
            json!({"ocr":false,"blocks":[],"error":error.unwrap_or_else(|| "indexing failed".into())}),
        );
    }
    if status != "done" && status != "partial" {
        return Ok(json!({"ocr":false,"blocks":[],"pending":true}));
    }
    let mut result = json!({"ocr":ocr != 0,"blocks":blocks(store,id,page)?});
    if status == "partial" {
        result["partial"] = json!(true);
        result["error"] = json!(error.unwrap_or_else(|| "OCR incomplete".into()));
    }
    Ok(result)
}

fn validate_blocks(args: &Value) -> Result<Vec<Value>> {
    let rows = args
        .get("blocks")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("blocks are missing"))?;
    if rows.len() > 100_000 {
        bail!("too many text blocks")
    }
    rows.iter()
        .map(|block| {
            let text = text(block, "text", 100_000)?.to_owned();
            let box_value = block
                .get("box")
                .cloned()
                .ok_or_else(|| anyhow!("block box is missing"))?;
            if text.is_empty() || !valid_box(&box_value) {
                bail!("text block is invalid")
            }
            let words = block.get("words").cloned().unwrap_or_else(|| json!([]));
            if !words.as_array().is_some_and(|words| {
                words.len() <= 100_000
                    && words.iter().all(|word| {
                        word.get("text")
                            .and_then(Value::as_str)
                            .is_some_and(|value| !value.contains('\0'))
                            && word.get("box").is_some_and(valid_box)
                    })
            }) {
                bail!("text words are invalid")
            }
            Ok(json!({
                "text":text, "box":box_value, "words":words,
                "confidence":block.get("confidence").and_then(Value::as_f64),
                "ocr":block.get("ocr").and_then(Value::as_bool).unwrap_or(false),
            }))
        })
        .collect()
}

fn index_page(store: &Store, args: &Value) -> Result<Value> {
    let id = text(args, "id", 64)?;
    let incoming = validate_blocks(args)?;
    // Serialize the correction read and replacement, not the PDF/OCR work.
    let tx =
        rusqlite::Transaction::new_unchecked(&store.db, rusqlite::TransactionBehavior::Immediate)?;
    let (hash, pages, _) = paper_fields(store, id)?;
    if let Some(version) = args.get("version")
        && store.paper(id)?["version"] != *version
    {
        bail!("文献版本已更新")
    }
    if text(args, "hash", 128)? != hash {
        bail!("attachment changed")
    }
    let page = page(args, pages)?;
    let corrections = {
        let mut query = store.db.prepare(
            "SELECT text,raw_text,box FROM win_blocks WHERE id=? AND page=? AND corrected=1",
        )?;
        query
            .query_map(params![id, page], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut carried = HashMap::<usize, String>::new();
    for (saved, raw, saved_box) in corrections {
        let saved_box: Value = parse_json(saved_box, json!([]));
        let found = incoming
            .iter()
            .enumerate()
            .find(|(index, block)| {
                !carried.contains_key(index) && block["text"] == raw && block["box"] == saved_box
            })
            .map(|(index, _)| index);
        let Some(found) = found else {
            store.db.execute("UPDATE win_pages SET parser=?,status='partial',error=? WHERE id=? AND page=? AND hash=?",
                params![VERSION,args.get("error").and_then(Value::as_str).unwrap_or("text moved; original correction retained"),id,page,hash])?;
            tx.commit()?;
            return Ok(json!(true));
        };
        carried.insert(found, saved);
    }
    store.carry_corrections(id, &hash, page, &incoming, &mut carried)?;
    {
        let error = args
            .get("error")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let ocr = args.get("ocr").and_then(Value::as_bool).unwrap_or(false)
            || incoming
                .iter()
                .any(|block| block["ocr"].as_bool() == Some(true));
        store.db.execute(
            "INSERT INTO win_pages(id,page,hash,status,ocr,error,updated,parser) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id,page) DO UPDATE SET hash=excluded.hash,status=excluded.status,ocr=excluded.ocr,error=excluded.error,updated=excluded.updated,parser=excluded.parser",
            params![id,page,hash,if error.is_some(){"partial"}else{"done"},ocr,error,now(),VERSION],
        )?;
        store.db.execute(
            "DELETE FROM win_blocks WHERE id=? AND page=?",
            params![id, page],
        )?;
        let mut insert = store.db.prepare("INSERT INTO win_blocks(id,page,ordinal,text,raw_text,box,confidence,words,ocr,corrected) VALUES(?,?,?,?,?,?,?,?,?,?)")?;
        for (ordinal, block) in incoming.iter().enumerate() {
            let raw = block["text"].as_str().unwrap_or_default();
            let saved = carried.get(&ordinal);
            insert.execute(params![
                id,
                page,
                ordinal as i64,
                saved.map(String::as_str).unwrap_or(raw),
                raw,
                serde_json::to_string(&block["box"])?,
                block["confidence"].as_f64(),
                serde_json::to_string(&block["words"])?,
                block["ocr"].as_bool().unwrap_or(false),
                saved.is_some()
            ])?;
        }
    }
    tx.commit()?;
    Ok(json!(true))
}

fn index_error(store: &Store, args: &Value) -> Result<Value> {
    let id = text(args, "id", 64)?;
    let (hash, pages, _) = paper_fields(store, id)?;
    if text(args, "hash", 128)? != hash {
        bail!("attachment changed")
    }
    let page = page(args, pages)?;
    let error = text(args, "error", 10_000)?;
    store.db.execute(
        "INSERT INTO win_pages(id,page,hash,status,ocr,error,updated,parser) VALUES(?,?,?,'error',0,?,?,?) ON CONFLICT(id,page) DO UPDATE SET parser=excluded.parser,hash=excluded.hash,status=CASE WHEN win_pages.hash=excluded.hash AND win_pages.status IN ('done','partial') THEN 'partial' ELSE 'error' END,error=excluded.error,updated=excluded.updated",
        params![id,page,hash,error,now(),VERSION],
    )?;
    Ok(json!(true))
}

fn search(store: &Store, args: &Value) -> Result<Value> {
    let query = text(args, "query", 512)?;
    let details = args
        .get("details")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if query.is_empty() {
        return Ok(if details {
            json!({"items":[],"truncated":false})
        } else {
            json!([])
        });
    }
    let scoped = args.get("id").and_then(Value::as_str);
    let project = args
        .get("project")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty());
    let first = args.get("firstPage").and_then(Value::as_i64);
    let last = args.get("lastPage").and_then(Value::as_i64);
    if first.is_some() != last.is_some() || first.zip(last).is_some_and(|(a, b)| a < 1 || b < a) {
        bail!("page range is invalid")
    }
    let use_fts = query.chars().count() >= 3;
    let mut conditions = vec![
        "i.status IN ('done','partial')",
        "i.parser>=?",
        "p.trashed=0",
    ];
    let mut values = vec![SqlValue::Integer(VERSION)];
    if use_fts {
        conditions.push("b.block_id IN (SELECT rowid FROM win_text WHERE win_text MATCH ?)");
        values.push(SqlValue::Text(format!(
            "\"{}\"",
            query.replace('"', "\"\"")
        )));
    } else {
        conditions.push("instr(lower(b.text),lower(?))>0");
        values.push(SqlValue::Text(query.into()));
    }
    if let Some(project) = project {
        conditions.push("EXISTS(SELECT 1 FROM json_each(p.data,'$.projects') WHERE value=?)");
        values.push(SqlValue::Text(project.into()));
    }
    if let (Some(first), Some(last)) = (first, last) {
        conditions.push("b.page BETWEEN ? AND ?");
        values.extend([SqlValue::Integer(first), SqlValue::Integer(last)]);
    }
    if let Some(id) = scoped {
        conditions.push("b.id=?");
        values.push(SqlValue::Text(id.into()));
    }
    let sql = format!(
        "SELECT b.id,p.hash,b.page,b.text,b.box,b.ocr,b.corrected,b.confidence,b.words FROM win_blocks b JOIN win_pages i ON i.id=b.id AND i.page=b.page JOIN papers p ON p.id=b.id AND p.hash=i.hash WHERE {} ORDER BY p.created DESC,b.id,b.page,b.ordinal",
        conditions.join(" AND ")
    );
    let mut statement = store.db.prepare(&sql)?;
    let mut rows = statement.query(params_from_iter(values))?;
    let maximum = if scoped.is_some() { 500 } else { 100 };
    let collect = if details { maximum + 1 } else { maximum };
    let mut seen = HashSet::new();
    let mut hits = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if scoped.is_none() && !seen.insert(id.clone()) {
            continue;
        }
        let corrected: i64 = row.get(6)?;
        let confidence: Option<f64> = row.get(7)?;
        let ocr: i64 = row.get(5)?;
        let mut box_value = parse_json(row.get(4)?, Value::Null);
        if corrected == 0 && confidence.unwrap_or(if ocr != 0 { 0.0 } else { 1.0 }) < 0.8 {
            box_value = Value::Null
        }
        hits.push(json!({"id":id,"hash":row.get::<_,String>(1)?,"page":row.get::<_,i64>(2)?,"text":row.get::<_,String>(3)?,"box":box_value,"ocr":ocr!=0}));
        if hits.len() >= collect {
            break;
        }
    }
    if details {
        let truncated = hits.len() > maximum;
        Ok(
            json!({"items":hits.into_iter().take(maximum).collect::<Vec<_>>(),"truncated":truncated}),
        )
    } else {
        Ok(json!(hits))
    }
}

fn next_page(store: &Store, args: &Value) -> Result<Value> {
    let paused: String = store
        .db
        .query_row(
            "SELECT value FROM store_settings WHERE key='paused'",
            [],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "0".into());
    if paused == "1" {
        return Ok(Value::Null);
    }
    let scoped = args.get("id").and_then(Value::as_str);
    let paper = store
        .db
        .query_row(
            "SELECT id,hash,pages FROM papers p WHERE trashed=0 AND pages>0 AND (?1 IS NULL OR id=?1) AND pages>(SELECT count(*) FROM win_pages WHERE id=p.id AND hash=p.hash AND parser>=?2 AND status IN ('done','partial','error')) ORDER BY created,id LIMIT 1",
            params![scoped,VERSION],
            |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,i64>(2)?)),
        )
        .optional()?;
    let Some((id, hash, pages)) = paper else {
        return Ok(Value::Null);
    };
    let mut statement = store.db.prepare(
        "SELECT page FROM win_pages WHERE id=? AND hash=? AND parser>=? AND status IN ('done','partial','error') ORDER BY page",
    )?;
    let known = statement
        .query_map(params![id, hash, VERSION], |row| row.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut candidate = 1;
    for page in known {
        if page != candidate {
            break;
        }
        candidate += 1;
    }
    if candidate <= pages {
        return Ok(json!({"id":id,"hash":hash,"page":candidate}));
    }
    Ok(Value::Null)
}

fn structured(blocks: &[Value]) -> Vec<Value> {
    let mut result: Vec<Value> = Vec::new();
    let mut bottom: Option<f64> = None;
    for block in blocks {
        let text = block["text"].as_str().unwrap_or_default();
        let box_value = block["box"].clone();
        let values = box_value.as_array().cloned().unwrap_or_default();
        let y = values.get(1).and_then(Value::as_f64).unwrap_or_default();
        let h = values.get(3).and_then(Value::as_f64).unwrap_or_default();
        let caption = text.to_ascii_lowercase().starts_with("figure ")
            || text.to_ascii_lowercase().starts_with("table ")
            || text.starts_with('图')
            || text.starts_with('表');
        let heading = text.len() <= 120
            && (text
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .count()
                > 0
                || (!text.chars().any(|c| c.is_ascii_lowercase())
                    && text.chars().filter(|c| c.is_ascii_uppercase()).count() >= 4));
        let kind = if caption {
            "caption"
        } else if heading {
            "section"
        } else {
            "paragraph"
        };
        if kind == "paragraph"
            && result.last().and_then(|row| row["kind"].as_str()) == Some(kind)
            && bottom.is_some_and(|last| (y - last).abs() <= 0.035)
        {
            let last = result.last_mut().unwrap();
            last["text"] = json!(format!(
                "{} {}",
                last["text"].as_str().unwrap_or_default(),
                text
            ));
            last["boxes"].as_array_mut().unwrap().push(box_value);
        } else {
            result.push(json!({"kind":kind,"text":text,"boxes":[box_value]}));
        }
        bottom = Some(y + h);
    }
    result
}

fn document(store: &Store, id: &str) -> Result<Value> {
    let (hash, pages, key) = paper_fields(store, id)?;
    if pages < 1 {
        bail!("text is unavailable")
    }
    let mut output = Vec::new();
    let mut missing = Vec::new();
    let mut unavailable = Vec::new();
    let mut markdown = vec![format!("# {key}"), format!("SHA-256 `{hash}`")];
    for number in 1..=pages {
        let data = read_page(store, &json!({"id":id,"page":number}))?;
        if data.get("pending").and_then(Value::as_bool) == Some(true)
            || data.get("error").is_some() && data.get("partial").is_none()
        {
            if data.get("error").is_some() {
                unavailable.push(number)
            } else {
                missing.push(number)
            };
            markdown.push(format!("## Page {number} · unrecognized"));
            continue;
        }
        let elements = structured(data["blocks"].as_array().map(Vec::as_slice).unwrap_or(&[]));
        let partial = data.get("partial").and_then(Value::as_bool) == Some(true);
        if partial {
            unavailable.push(number)
        }
        let mut row = data;
        row["page"] = json!(number);
        row["elements"] = json!(elements.clone());
        output.push(row);
        markdown.push(format!(
            "## Page {number}{}",
            if partial { " · OCR incomplete" } else { "" }
        ));
        for item in elements {
            let prefix = match item["kind"].as_str() {
                Some("section") => "### ",
                Some("caption") => "> ",
                _ => "",
            };
            markdown.push(prefix.to_owned() + item["text"].as_str().unwrap_or_default());
        }
    }
    Ok(
        json!({"id":id,"key":key,"hash":hash,"parser":format!("rust-pdfium-{VERSION}"),"pages":output,"missing":missing,"unavailable":unavailable,"incomplete":!missing.is_empty()||!unavailable.is_empty(),"markdown":markdown.join("\n\n")}),
    )
}

fn progress(store: &Store) -> Result<Value> {
    let total: i64 = store.db.query_row(
        "SELECT COALESCE(sum(pages),0) FROM papers WHERE trashed=0",
        [],
        |row| row.get(0),
    )?;
    let done:i64=store.db.query_row("SELECT count(*) FROM win_pages i JOIN papers p ON p.id=i.id AND p.hash=i.hash WHERE p.trashed=0 AND i.status='done' AND i.parser>=?",params![VERSION],|row|row.get(0))?;
    let failed:i64=store.db.query_row("SELECT count(*) FROM win_pages i JOIN papers p ON p.id=i.id AND p.hash=i.hash WHERE p.trashed=0 AND i.status IN ('partial','error') AND i.parser>=?",params![VERSION],|row|row.get(0))?;
    let paused: String = store
        .db
        .query_row(
            "SELECT value FROM store_settings WHERE key='paused'",
            [],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "0".into());
    Ok(json!({"done":done,"total":total,"failed":failed,"paused":paused=="1","error":""}))
}

pub fn call(store: &Store, op: &str, args: &Value) -> Result<Value> {
    if !prepare(store)? {
        return match op {
            "page" => Ok(json!({"ocr":false,"blocks":[],"pending":true})),
            "search" => Ok(
                if args.get("details").and_then(Value::as_bool) == Some(true) {
                    json!({"items":[],"truncated":false})
                } else {
                    json!([])
                },
            ),
            _ => bail!("the read-only library has no compatible text index"),
        };
    }
    match op {
        "page" => read_page(store, args),
        "indexPage" => index_page(store, args),
        "indexError" => index_error(store, args),
        "search" => search(store, args),
        "nextPage" => next_page(store, args),
        "correct" => {
            store.sync_correction_trigger()?;
            let id = text(args, "id", 64)?;
            let (hash, pages, _) = paper_fields(store, id)?;
            let page = page(args, pages)?;
            let ordinal = args
                .get("index")
                .and_then(Value::as_i64)
                .filter(|n| *n >= 0)
                .ok_or_else(|| anyhow!("correction index is invalid"))?;
            let value = text(args, "text", 100_000)?;
            let changed=store.db.execute("UPDATE win_blocks SET text=?,corrected=1 WHERE id=? AND page=? AND ordinal=? AND EXISTS(SELECT 1 FROM win_pages WHERE id=? AND page=? AND hash=?)",params![value,id,page,ordinal,id,page,hash])?;
            if changed == 0 {
                bail!("text block was not found")
            }
            Ok(json!(true))
        }
        "outline" => {
            let (hash, _, _) = paper_fields(store, text(args, "id", 64)?)?;
            let key = format!("outline:{hash}");
            let value: Option<String> = store
                .db
                .query_row(
                    "SELECT value FROM store_settings WHERE key=?",
                    params![key],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(value
                .map(|v| parse_json(v, json!([])))
                .unwrap_or_else(|| json!([])))
        }
        "indexOutline" => {
            let id = text(args, "id", 64)?;
            let (hash, pages, _) = paper_fields(store, id)?;
            if text(args, "hash", 128)? != hash {
                bail!("attachment changed")
            }
            let items = args
                .get("items")
                .and_then(Value::as_array)
                .ok_or_else(|| anyhow!("outline is missing"))?;
            if items.len() > 5000 {
                bail!("outline is too large")
            }
            for item in items {
                let n = item["page"].as_i64().unwrap_or_default();
                if n < 1 || n > pages {
                    bail!("outline page is invalid")
                }
            }
            store.db.execute(
                "INSERT OR REPLACE INTO store_settings(key,value) VALUES(?,?)",
                params![format!("outline:{hash}"), serde_json::to_string(items)?],
            )?;
            Ok(json!(true))
        }
        "progress" => progress(store),
        "pause" => {
            store.db.execute("INSERT INTO store_settings(key,value) VALUES('paused',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![if args["paused"].as_bool()==Some(true){"1"}else{"0"}])?;
            Ok(json!(true))
        }
        "retry" => {
            if let Some(id) = args.get("id").and_then(Value::as_str) {
                store.db.execute("UPDATE win_pages SET status='pending',error=NULL WHERE id=? AND status IN ('partial','error')",[id])?;
            } else {
                store.db.execute("UPDATE win_pages SET status='pending',error=NULL WHERE status IN ('partial','error')",[])?;
            }
            Ok(json!(true))
        }
        "markdown" => Ok(json!(document(store, text(args, "id", 64)?)?["markdown"])),
        "json" => Ok(json!(serde_json::to_string_pretty(&document(
            store,
            text(args, "id", 64)?
        )?)?)),
        _ => bail!("unsupported index operation: {op}"),
    }
}

fn sibling(name: &str) -> Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(root) = std::env::var_os("REFSHELF_ENGINE_DIR") {
        return Ok(PathBuf::from(root).join(name));
    }
    let exe = std::env::current_exe()?;
    Ok(exe
        .parent()
        .ok_or_else(|| anyhow!("executable folder is unavailable"))?
        .join(name))
}

pub fn ensure<F>(store: &Store, id: &str, page: u32, check: F) -> Result<()>
where
    F: Fn() -> Result<()>,
{
    ensure_pages(store, id, &[page], check)
}

pub fn ensure_pages<F>(store: &Store, id: &str, requested: &[u32], check: F) -> Result<()>
where
    F: Fn() -> Result<()>,
{
    process_pages(store, id, requested, check, |_| Ok(()))
}

pub(crate) fn process_pages(
    store: &Store,
    id: &str,
    requested: &[u32],
    check: impl Fn() -> Result<()>,
    mut before_page: impl FnMut(u32) -> Result<()>,
) -> Result<()> {
    prepare(store)?;
    check()?;
    let (hash, pages, _) = paper_fields(store, id)?;
    let version = paper(store, id)?["version"].clone();
    let mut statement=store.db.prepare("SELECT page FROM win_pages WHERE id=? AND hash=? AND parser>=? AND status IN ('done','partial','error')")?;
    let complete = statement
        .query_map(params![id, hash, VERSION], |row| row.get::<_, u32>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let pending = requested
        .iter()
        .copied()
        .filter(|page| !complete.contains(page))
        .collect::<Vec<_>>();
    if pending.is_empty() {
        return Ok(());
    }
    if pending
        .iter()
        .any(|page| *page < 1 || i64::from(*page) > pages)
    {
        bail!("page is outside the attachment")
    }
    let bytes = store.pdf(id)?;
    check()?;
    let engine = pdfium()?;
    let document = engine.load_pdf_from_byte_slice(&bytes, None)?;
    let outline = document_outline(&document);
    if !outline.is_empty() {
        index_outline(store, id, &hash, pages, &outline)?;
    }
    for page in pending {
        check()?;
        before_page(page)?;
        match extract_document_page(&document, page) {
            Ok(data) => {
                check()?;
                index_page(
                    store,
                    &json!({"id":id,"hash":hash,"version":version,"page":page,"blocks":data["blocks"],"ocr":data["ocr"],"error":data.get("error")}),
                )?;
            }
            Err(error) => {
                check()?;
                index_error(
                    store,
                    &json!({"id":id,"hash":hash,"page":page,"error":error.to_string()}),
                )?;
            }
        }
    }
    check()?;
    Ok(())
}

pub fn fail_pages(store: &Store, id: &str, requested: &[u32], error: &str) -> Result<()> {
    prepare(store)?;
    let (hash, pages, _) = paper_fields(store, id)?;
    for page in requested.iter().copied() {
        if page < 1 || i64::from(page) > pages {
            bail!("page is outside the attachment");
        }
        let known: bool = store.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM win_pages WHERE id=? AND page=? AND hash=? AND parser>=? AND status IN ('done','partial','error'))",
            params![id,page,hash,VERSION],
            |row| row.get(0),
        )?;
        if !known {
            index_error(
                store,
                &json!({"id":id,"hash":hash,"page":page,"error":error}),
            )?;
        }
    }
    Ok(())
}

fn pdfium() -> Result<&'static pdfium_render::prelude::Pdfium> {
    use pdfium_render::prelude::Pdfium;
    static ENGINE: OnceLock<std::result::Result<Pdfium, String>> = OnceLock::new();
    match ENGINE.get_or_init(|| {
        let local = sibling(if cfg!(windows) {
            "pdfium.dll"
        } else if cfg!(target_os = "macos") {
            "libpdfium.dylib"
        } else {
            "libpdfium.so"
        })
        .map_err(|error| error.to_string())?;
        let bindings = Pdfium::bind_to_library(&local).map_err(|error| {
            format!(
                "packaged PDFium is unavailable: {}: {error}",
                local.display()
            )
        })?;
        Ok(Pdfium::new(bindings))
    }) {
        Ok(engine) => Ok(engine),
        Err(error) => bail!(error.clone()),
    }
}

pub(crate) fn page_count(bytes: &[u8]) -> Result<i64> {
    Ok(pdfium()?
        .load_pdf_from_byte_slice(bytes, None)?
        .pages()
        .len() as i64)
}

fn extract_document_page(
    document: &pdfium_render::prelude::PdfDocument<'_>,
    number: u32,
) -> Result<Value> {
    use pdfium_render::prelude::*;
    let page = document.pages().get((number - 1) as i32)?;
    let coordinates = PdfRenderConfig::new().set_target_width(10_000);
    let visible = page
        .boundaries()
        .crop()
        .map(|boundary| boundary.bounds)
        .unwrap_or_else(|_| page.page_size());
    let page_quad = pixel_quad(&page, &visible, &coordinates)?;
    let text_page = page.text()?;
    let mut rows = Vec::new();
    for segment in text_page.segments().iter() {
        let value = segment.text();
        if value.trim().is_empty() {
            continue;
        }
        let bounds = segment.bounds();
        let Some(box_value) = normalize_quad(page_quad, pixel_quad(&page, &bounds, &coordinates)?)
        else {
            continue;
        };
        rows.push(json!({"text":value,"box":box_value,"words":[],"ocr":false}));
    }
    let has_image = page.objects().iter().any(|object| {
        matches!(
            object.object_type(),
            PdfPageObjectType::Image | PdfPageObjectType::XObjectForm
        )
    });
    if rows.is_empty() || has_image {
        let bitmap = page
            .render_with_config(
                &PdfRenderConfig::new()
                    .set_target_width(2200)
                    .render_form_data(true),
            )?
            .as_image()?
            .to_rgba8();
        let mut data = Vec::new();
        image::codecs::png::PngEncoder::new(&mut data).write_image(
            bitmap.as_raw(),
            bitmap.width(),
            bitmap.height(),
            image::ExtendedColorType::Rgba8,
        )?;
        match ocr(&data) {
            Ok(recognized) if rows.is_empty() => return Ok(recognized),
            Ok(recognized) => {
                for block in recognized["blocks"].as_array().cloned().unwrap_or_default() {
                    if !rows
                        .iter()
                        .any(|native| boxes_overlap(&native["box"], &block["box"]))
                    {
                        rows.push(block);
                    }
                }
            }
            Err(error) if rows.is_empty() => return Err(error),
            Err(error) => {
                rows.sort_by(block_order);
                return Ok(json!({"ocr":false,"blocks":rows,"error":error.to_string()}));
            }
        }
    }
    rows.sort_by(block_order);
    Ok(json!({"ocr":rows.iter().any(|block| block["ocr"].as_bool()==Some(true)),"blocks":rows}))
}

fn pixel_quad(
    page: &pdfium_render::prelude::PdfPage<'_>,
    bounds: &pdfium_render::prelude::PdfRect,
    config: &pdfium_render::prelude::PdfRenderConfig,
) -> Result<[[f64; 2]; 4]> {
    let points = [
        (bounds.left(), bounds.bottom()),
        (bounds.right(), bounds.bottom()),
        (bounds.right(), bounds.top()),
        (bounds.left(), bounds.top()),
    ];
    let mut output = [[0.0; 2]; 4];
    for (index, (x, y)) in points.into_iter().enumerate() {
        let (x, y) = page.points_to_pixels(x, y, config)?;
        output[index] = [f64::from(x), f64::from(y)];
    }
    Ok(output)
}

fn normalize_quad(page: [[f64; 2]; 4], bounds: [[f64; 2]; 4]) -> Option<Value> {
    let extent = |quad: [[f64; 2]; 4], axis: usize| {
        (
            quad.iter()
                .map(|point| point[axis])
                .fold(f64::INFINITY, f64::min),
            quad.iter()
                .map(|point| point[axis])
                .fold(f64::NEG_INFINITY, f64::max),
        )
    };
    let (page_left, page_right) = extent(page, 0);
    let (page_top, page_bottom) = extent(page, 1);
    let (left, right) = extent(bounds, 0);
    let (top, bottom) = extent(bounds, 1);
    let width = page_right - page_left;
    let height = page_bottom - page_top;
    if width <= 0.0 || height <= 0.0 {
        return None;
    }
    let left = left.max(page_left);
    let right = right.min(page_right);
    let top = top.max(page_top);
    let bottom = bottom.min(page_bottom);
    if right <= left || bottom <= top {
        return None;
    }
    Some(json!([
        (left - page_left) / width,
        (top - page_top) / height,
        (right - left) / width,
        (bottom - top) / height
    ]))
}

fn block_order(left: &Value, right: &Value) -> std::cmp::Ordering {
    let coordinate = |value: &Value, index| {
        value["box"]
            .as_array()
            .and_then(|values| values.get(index))
            .and_then(Value::as_f64)
            .unwrap_or_default()
    };
    coordinate(left, 1)
        .total_cmp(&coordinate(right, 1))
        .then_with(|| coordinate(left, 0).total_cmp(&coordinate(right, 0)))
}

fn boxes_overlap(left: &Value, right: &Value) -> bool {
    let values = |value: &Value| {
        value
            .as_array()
            .map(|items| items.iter().filter_map(Value::as_f64).collect::<Vec<_>>())
            .unwrap_or_default()
    };
    let (left, right) = (values(left), values(right));
    if left.len() != 4 || right.len() != 4 {
        return false;
    }
    let width = (left[0] + left[2]).min(right[0] + right[2]) - left[0].max(right[0]);
    let height = (left[1] + left[3]).min(right[1] + right[3]) - left[1].max(right[1]);
    width > 0.0
        && height > 0.0
        && width * height > 0.45 * (left[2] * left[3]).min(right[2] * right[3])
}

fn document_outline(document: &pdfium_render::prelude::PdfDocument<'_>) -> Vec<Value> {
    document
        .bookmarks()
        .iter()
        .take(5_000)
        .filter_map(|bookmark| {
            let title = bookmark
                .title()?
                .trim()
                .chars()
                .take(512)
                .collect::<String>();
            if title.is_empty() {
                return None;
            }
            let page = bookmark.destination()?.page_index().ok()? as i64 + 1;
            let mut parents = Vec::new();
            let mut parent = bookmark.parent();
            while let Some(item) = parent {
                if let Some(title) = item.title() {
                    parents.push(title);
                }
                parent = item.parent();
            }
            parents.reverse();
            parents.push(title.clone());
            Some(json!({"title":title,"path":parents.join(" > "),"page":page}))
        })
        .collect()
}

fn index_outline(store: &Store, id: &str, hash: &str, pages: i64, items: &[Value]) -> Result<()> {
    if items.iter().any(|item| {
        item["page"]
            .as_i64()
            .is_none_or(|page| page < 1 || page > pages)
    }) {
        bail!("outline page is invalid");
    }
    store.db.execute(
        "INSERT OR REPLACE INTO store_settings(key,value) VALUES(?,?)",
        params![format!("outline:{hash}"), serde_json::to_string(items)?],
    )?;
    let _ = id;
    Ok(())
}

pub fn describe(bytes: &[u8], name: &str) -> Result<Value> {
    use pdfium_render::prelude::PdfDocumentMetadataTagType;

    let engine = pdfium()?;
    let document = engine.load_pdf_from_byte_slice(bytes, None)?;
    let pages = document.pages().len();
    let filename = name
        .strip_suffix(".pdf")
        .unwrap_or(name)
        .replace(['_', '-'], " ")
        .trim()
        .to_owned();
    let metadata = document.metadata();
    let embedded = |tag| {
        metadata
            .get(tag)
            .map(|value| value.value().trim().to_owned())
            .unwrap_or_default()
    };
    let embedded_title = embedded(PdfDocumentMetadataTagType::Title);
    let authors = embedded(PdfDocumentMetadataTagType::Author);
    let subject = embedded(PdfDocumentMetadataTagType::Subject);
    let front = if let Ok(page) = document.pages().get(0) {
        page.text()
            .map(|text| text.all().chars().take(20_000).collect::<String>())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let doi = regex::Regex::new(r"(?i)\b10\.\d{4,9}/[-._;()/:a-z0-9]+")?
        .find(&format!("{subject} {front}"))
        .map(|value| value.as_str().trim_end_matches(['.', ';']).to_owned())
        .unwrap_or_default();
    let year = regex::Regex::new(r"(?:19|20)\d{2}")?
        .find(&format!("{subject} {name}"))
        .map(|value| value.as_str().to_owned())
        .unwrap_or_default();
    let title = if embedded_title.is_empty() {
        filename
    } else {
        embedded_title
    };
    let mut sources = serde_json::Map::new();
    sources.insert(
        "title".into(),
        json!(
            if metadata.get(PdfDocumentMetadataTagType::Title).is_some() {
                "pdf.title"
            } else {
                "filename"
            }
        ),
    );
    if !authors.is_empty() {
        sources.insert("authors".into(), json!("pdf.author"));
    }
    if !year.is_empty() {
        sources.insert(
            "year".into(),
            json!(if subject.contains(&year) {
                "pdf.subject"
            } else {
                "filename"
            }),
        );
    }
    if !doi.is_empty() {
        sources.insert(
            "doi".into(),
            json!(if subject.contains(&doi) {
                "pdf.subject"
            } else {
                "pdf.page1"
            }),
        );
    }
    Ok(json!({
        "pages":pages,
        "metadata":{"title":title,"authors":authors,"year":year,"doi":doi,"journal":"","needsReview":authors.is_empty()||year.is_empty()},
        "fieldSources":sources
    }))
}

pub fn ocr(image: &[u8]) -> Result<Value> {
    let executable = sibling(if cfg!(windows) {
        "tesseract.exe"
    } else {
        "tesseract"
    })?;
    let root = executable.parent().unwrap();
    let input = std::env::temp_dir().join(format!("refshelf-{}.png", uuid::Uuid::new_v4()));
    fs::write(&input, image)?;
    let tessdata = root.join("tessdata");
    let language = if tessdata.join("chi_sim.traineddata").is_file() {
        "eng+chi_sim"
    } else {
        "eng"
    };
    let mut command = Command::new(&executable);
    command
        .arg(&input)
        .arg("stdout")
        .args(["-l", language, "--psm", "3", "-c", "tessedit_create_tsv=1"])
        .env("TESSDATA_PREFIX", &tessdata)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command.output();
    let _ = fs::remove_file(&input);
    let output = output.context("Tesseract is unavailable")?;
    if !output.status.success() {
        bail!(
            "OCR failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )
    }
    let tsv = String::from_utf8(output.stdout)?;
    let decoded = image::load_from_memory(image)?;
    let (w, h) = (f64::from(decoded.width()), f64::from(decoded.height()));
    type OcrWord = (String, [f64; 4], f64);
    let mut lines: HashMap<(u32, u32, u32, u32), Vec<OcrWord>> = HashMap::new();
    for row in tsv.lines().skip(1) {
        let fields = row.split('\t').collect::<Vec<_>>();
        if fields.len() < 12 || fields[0] != "5" {
            continue;
        }
        let text = fields[11].trim();
        if text.is_empty() {
            continue;
        }
        let number = |index: usize| fields[index].parse::<f64>().unwrap_or_default();
        let key = (
            fields[1].parse().unwrap_or(0),
            fields[2].parse().unwrap_or(0),
            fields[3].parse().unwrap_or(0),
            fields[4].parse().unwrap_or(0),
        );
        lines.entry(key).or_default().push((
            text.into(),
            [number(6) / w, number(7) / h, number(8) / w, number(9) / h],
            number(10) / 100.0,
        ));
    }
    let mut blocks=lines.into_values().map(|words|{let left=words.iter().map(|w|w.1[0]).fold(1.0,f64::min);let top=words.iter().map(|w|w.1[1]).fold(1.0,f64::min);let right=words.iter().map(|w|w.1[0]+w.1[2]).fold(0.0,f64::max);let bottom=words.iter().map(|w|w.1[1]+w.1[3]).fold(0.0,f64::max);json!({"text":words.iter().map(|w|w.0.as_str()).collect::<Vec<_>>().join(" "),"box":[left,top,right-left,bottom-top],"words":words.iter().map(|w|json!({"text":w.0,"box":w.1})).collect::<Vec<_>>(),"confidence":words.iter().map(|w|w.2).sum::<f64>()/words.len() as f64,"ocr":true})}).collect::<Vec<_>>();
    blocks.sort_by(block_order);
    Ok(json!({"ocr":true,"blocks":blocks}))
}

#[cfg(test)]
mod tests {
    use super::normalize_quad;

    #[test]
    fn normalizes_rotated_and_cropped_coordinates() {
        let page = [[200.0, 100.0], [200.0, 500.0], [0.0, 500.0], [0.0, 100.0]];
        let bounds = [[160.0, 180.0], [160.0, 340.0], [80.0, 340.0], [80.0, 180.0]];
        assert_eq!(
            normalize_quad(page, bounds).unwrap(),
            serde_json::json!([0.4, 0.2, 0.4, 0.4])
        );

        let clipped = [[220.0, 60.0], [220.0, 540.0], [100.0, 540.0], [100.0, 60.0]];
        assert_eq!(
            normalize_quad(page, clipped).unwrap(),
            serde_json::json!([0.5, 0.0, 0.5, 1.0])
        );
    }
}
