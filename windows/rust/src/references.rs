use crate::Store;
use anyhow::{Result, anyhow, bail};
use rusqlite::{OptionalExtension, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

const BIB: [&str; 6] = ["title", "authors", "year", "journal", "doi", "key"];
const PRESERVED: [&str; 12] = [
    "origin",
    "referenceID",
    "relatedID",
    "url",
    "pdfURL",
    "otherURLs",
    "otherPDFURLs",
    "arxiv",
    "pmid",
    "originalKey",
    "format",
    "raw",
];

pub fn stage(
    store: &Store,
    rows: Vec<Value>,
    project: &str,
    replacing: Option<&str>,
) -> Result<Value> {
    if rows.is_empty() || rows.len() > 2000 {
        bail!("请选择 1 至 2000 条书目")
    }
    project_exists(store, project)?;
    ensure_web(store)?;
    let web = rows.len() == 1 && rows[0]["format"] == "web";
    if web {
        store.db.execute("DELETE FROM temp.reference_web", [])?;
    } else {
        store.db.execute_batch("BEGIN IMMEDIATE")?
    }
    let result = (|| {
        let batch = if let Some(token) = replacing {
            queued(store, token)?["batch"]
                .as_str()
                .unwrap_or("")
                .to_owned()
        } else {
            Uuid::new_v4().to_string()
        };
        let mut catalog = Catalog::new(store)?;
        if let Some(replacing) = replacing {
            for prior in pending(store)? {
                if prior["batch"] == batch
                    && prior["token"] != replacing
                    && !prior["key"].as_str().unwrap_or("").is_empty()
                    && !prior["error"].is_string()
                    && !prior["duplicate"].is_string()
                {
                    catalog.include(&prior)
                }
            }
        }
        let mut output = Vec::new();
        for input in rows {
            let mut row = input
                .as_object()
                .cloned()
                .ok_or_else(|| anyhow!("书目条目无效"))?;
            let token = replacing
                .map(str::to_owned)
                .unwrap_or_else(|| Uuid::new_v4().to_string().to_uppercase());
            row.insert("token".into(), json!(token));
            row.insert("project".into(), json!(project));
            row.insert("batch".into(), json!(batch));
            row.insert("revision".into(), json!(Uuid::new_v4().to_string()));
            if row.get("provider").is_some()
                && row.get("title").is_none()
                && row.get("error").is_none()
            {
                row.insert("pending".into(), json!(true));
            }
            let fingerprint = BIB
                .iter()
                .chain(["url", "key"].iter())
                .map(|f| text(&row, f))
                .collect::<Vec<_>>()
                .join("\n");
            row.insert(
                "referenceID".into(),
                json!(format!("{:x}", Sha256::digest(fingerprint.as_bytes()))),
            );
            let preview = preview(Value::Object(row), &catalog)?;
            if !preview["duplicate"].is_string()
                && !preview["error"].is_string()
                && preview["pending"] != true
            {
                catalog.include(&preview);
            }
            save_preview(store, &preview, web)?;
            output.push(preview);
        }
        Ok(json!(output))
    })();
    if !web {
        store
            .db
            .execute_batch(if result.is_ok() { "COMMIT" } else { "ROLLBACK" })?
    }
    result
}

pub fn call(store: &Store, op: &str, args: &Value) -> Result<Value> {
    match op {
        "getReference" => queued(store, value(args, "token")?),
        "commitReferences" => commit(store, args),
        "discardReferences" => {
            ensure_web(store)?;
            for token in args["tokens"].as_array().cloned().unwrap_or_default() {
                if let Some(token) = token.as_str() {
                    store
                        .db
                        .execute("DELETE FROM reference_queue WHERE token=?", [token])?;
                    store
                        .db
                        .execute("DELETE FROM temp.reference_web WHERE token=?", [token])?;
                }
            }
            Ok(Value::Null)
        }
        "undoReference" => undo(store, args),
        _ => bail!("题录操作不可用"),
    }
}

pub fn decorate_snapshot(store: &Store, mut snapshot: Value) -> Result<Value> {
    ensure_web(store)?;
    let reversible=store.db.prepare("SELECT k.id FROM reference_keys k JOIN papers p ON p.id=k.id AND p.version=k.version WHERE k.undone IS NULL AND p.trashed=0")?.query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<BTreeSet<_>>>()?;
    if let Some(papers) = snapshot["papers"].as_array_mut() {
        for paper in papers {
            if reversible.contains(paper["id"].as_str().unwrap_or("")) {
                paper["canUndoImport"] = json!(true)
            }
        }
    }
    snapshot["pending"] = json!(pending(store)?);
    Ok(snapshot)
}

fn ensure_web(store: &Store) -> Result<()> {
    store.db.execute_batch("CREATE TEMP TABLE IF NOT EXISTS reference_web(token TEXT PRIMARY KEY,payload TEXT NOT NULL)")?;
    Ok(())
}
fn pending(store: &Store) -> Result<Vec<Value>> {
    let mut result = Vec::new();
    for table in ["reference_queue", "temp.reference_web"] {
        let mut s = store
            .db
            .prepare(&format!("SELECT payload FROM {table} ORDER BY rowid"))?;
        for row in s.query_map([], |r| r.get::<_, String>(0))? {
            result.push(serde_json::from_str(&row?)?)
        }
    }
    Ok(result)
}
fn queued(store: &Store, token: &str) -> Result<Value> {
    ensure_web(store)?;
    for table in ["reference_queue", "temp.reference_web"] {
        if let Some(payload) = store
            .db
            .query_row(
                &format!("SELECT payload FROM {table} WHERE token=?"),
                [token],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(serde_json::from_str(&payload)?);
        }
    }
    bail!("待收录条目已变化")
}
fn save_preview(store: &Store, row: &Value, web: bool) -> Result<()> {
    let table = if web {
        "temp.reference_web"
    } else {
        "reference_queue"
    };
    store.db.execute(&format!("INSERT INTO {table}(token,payload) VALUES(?,?) ON CONFLICT(token) DO UPDATE SET payload=excluded.payload"),params![value(row,"token")?,serde_json::to_string(row)?])?;
    Ok(())
}
fn project_exists(store: &Store, project: &str) -> Result<()> {
    if !project.is_empty()
        && store
            .db
            .query_row("SELECT 1 FROM projects WHERE name=?", [project], |_| Ok(()))
            .optional()?
            .is_none()
    {
        bail!("目标项目已不存在")
    }
    Ok(())
}

fn preview(mut row: Value, catalog: &Catalog) -> Result<Value> {
    if row["error"].is_string() || row["pending"].as_bool() == Some(true) {
        return Ok(row);
    }
    if text(row.as_object().unwrap(), "title").is_empty() {
        row["error"] = json!("缺少题名");
        return Ok(row);
    }
    let original = text(row.as_object().unwrap(), "key").to_owned();
    if !original.is_empty() {
        row["originalKey"] = json!(original)
    }
    row["missing"] = json!(
        ["authors", "year", "journal"]
            .iter()
            .filter(|f| text(row.as_object().unwrap(), f).is_empty())
            .copied()
            .collect::<Vec<_>>()
    );
    if let Some(existing) = catalog.duplicate(&row) {
        row["duplicate"] = existing["id"].clone();
        row["expectedVersion"] = existing["version"].clone();
        row["key"] = existing["key"].clone();
        let mut differences = Vec::new();
        for field in BIB {
            if !text(row.as_object().unwrap(), field).is_empty() && row[field] != existing[field] {
                differences.push(format!(
                    "{field} · 保留 {}",
                    existing[field].as_str().unwrap_or("空值")
                ))
            }
        }
        if !original.is_empty() && original != existing["key"].as_str().unwrap_or("") {
            differences.push("保留原库引用键".into())
        }
        row["differences"] = json!(differences);
        return Ok(row);
    }
    if let Some(other) = catalog.related(&row) {
        row["related"] = other["title"].clone();
        row["relatedID"] = other["id"].clone();
    }
    let author = text(row.as_object().unwrap(), "authors")
        .split(';')
        .next()
        .unwrap_or("")
        .split(',')
        .next()
        .unwrap_or("")
        .split_whitespace()
        .last()
        .unwrap_or("")
        .to_owned();
    let letters = |s: &str| {
        s.chars()
            .filter(char::is_ascii_alphabetic)
            .take(22)
            .collect::<String>()
    };
    let prefix = letters(if author.is_empty() {
        text(row.as_object().unwrap(), "title")
    } else {
        &author
    });
    let year = text(row.as_object().unwrap(), "year")
        .chars()
        .filter(char::is_ascii_digit)
        .take(4)
        .collect::<String>();
    let generated = format!(
        "{}{year}",
        if prefix.is_empty() {
            format!("ref{}", &value(&row, "referenceID")?[..8])
        } else {
            prefix
        }
    );
    let base = if valid_key(&original) {
        original.to_owned()
    } else {
        generated
    };
    let mut key = base.clone();
    let mut count = 1;
    while catalog.keys.contains(&key) {
        count += 1;
        key = format!("{}-{count}", base.chars().take(180).collect::<String>())
    }
    row["key"] = json!(key);
    row["keyConflict"] = json!(!original.is_empty() && key != original);
    Ok(row)
}

fn commit(store: &Store, args: &Value) -> Result<Value> {
    ensure_web(store)?;
    let items = args["items"].as_array().cloned().unwrap_or_default();
    let mut added = 0;
    let mut duplicates = 0;
    let mut errors = Vec::new();
    let mut ids = Vec::new();
    let mut new_ids = Vec::new();
    store.db.execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        let mut catalog = Catalog::new(store)?;
        let mut selected = Vec::new();
        for choice in items {
            let row = queued(store, value(&choice, "token")?)?;
            selected.push((choice, row));
        }
        // A duplicate can be checked before its source in the preview.
        selected.sort_by_key(|(_, row)| row["duplicate"].is_string());
        for (choice, row) in selected {
            let token = value(&choice, "token")?;
            let destination = args
                .get("project")
                .and_then(Value::as_str)
                .unwrap_or_else(|| row["project"].as_str().unwrap_or(""));
            project_exists(store, destination)?;
            if row["error"].is_string() || row["pending"].as_bool() == Some(true) {
                errors.push(row);
                continue;
            }
            if row["keyConflict"].as_bool() == Some(true)
                && choice["acceptKey"].as_bool() != Some(true)
            {
                let mut failed = row;
                failed["error"] = json!("请确认建议引用键");
                errors.push(failed);
                continue;
            }
            let matched = catalog.duplicate(&row);
            let duplicate = matched.as_ref().and_then(|r| r["id"].as_str());
            let key = value(&row, "key")?;
            if duplicate != row["duplicate"].as_str()
                || matched.is_some_and(|p| {
                    !ids.contains(&p["id"]) && p["version"] != row["expectedVersion"]
                })
                || (duplicate.is_none() && catalog.keys.contains(key))
            {
                let mut retry = row;
                for field in [
                    "duplicate",
                    "expectedVersion",
                    "related",
                    "relatedID",
                    "differences",
                    "keyConflict",
                ] {
                    retry.as_object_mut().unwrap().remove(field);
                }
                retry["key"] = retry["originalKey"].clone();
                let retry = preview(retry, &catalog)?;
                save_preview(store, &retry, retry["format"] == "web")?;
                errors.push(retry);
                continue;
            }
            if let Some(id) = duplicate {
                let current = store.paper(id)?;
                let mut changed = current.clone();
                let mut dirty = false;
                if !destination.is_empty()
                    && !changed["projects"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|v| v == destination)
                {
                    changed["projects"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(destination));
                    dirty = true;
                }
                if row["differences"].as_array().is_some_and(|v| !v.is_empty())
                    && changed["needsReview"].as_bool() != Some(true)
                {
                    changed["needsReview"] = json!(true);
                    dirty = true;
                }
                for (field, others) in [("url", "otherURLs"), ("pdfURL", "otherPDFURLs")] {
                    if let Some(incoming) = row[field].as_str().filter(|v| !v.is_empty()) {
                        if changed[field].as_str().unwrap_or("").is_empty() {
                            changed[field] = json!(incoming);
                            dirty = true;
                        } else if changed[field] != incoming {
                            let list = changed
                                .as_object_mut()
                                .unwrap()
                                .entry(others)
                                .or_insert(json!([]));
                            if !list.as_array().unwrap().iter().any(|v| v == incoming) {
                                list.as_array_mut().unwrap().push(json!(incoming));
                                dirty = true;
                            }
                        }
                    }
                }
                if dirty {
                    store.call("save", &json!({"paper":changed}), "desktop:import")?;
                }
                if !ids.contains(&json!(id)) {
                    ids.push(json!(id));
                }
                duplicates += 1
            } else {
                if !valid_key(key) {
                    bail!("无效引用键")
                }
                let mut data = Map::new();
                for field in PRESERVED {
                    if let Some(v) = row.get(field) {
                        data.insert(field.into(), v.clone());
                    }
                }
                for field in ["title", "authors", "year", "journal", "doi"] {
                    data.insert(field.into(), json!(text(row.as_object().unwrap(), field)));
                }
                let mut sources = Map::new();
                for field in [
                    "title", "authors", "year", "journal", "doi", "arxiv", "pmid",
                ] {
                    if row[field].as_str().is_some_and(|v| !v.is_empty()) {
                        sources.insert(
                            field.into(),
                            row.get("origin").unwrap_or(&row["format"]).clone(),
                        );
                    }
                }
                data.insert("fieldSources".into(), json!(sources));
                let parent = catalog.version_of(&row);
                if let Some(id) = parent {
                    data.insert("versions".into(), json!([id]));
                    data.remove("relatedID");
                }
                data.insert("favorite".into(), json!(false));
                data.insert(
                    "needsReview".into(),
                    json!(
                        row["missing"].as_array().is_some_and(|v| !v.is_empty())
                            || row["related"].is_string()
                    ),
                );
                data.insert(
                    "projects".into(),
                    json!(if destination.is_empty() {
                        vec![]
                    } else {
                        vec![destination]
                    }),
                );
                data.insert("marks".into(), json!([]));
                data.insert("tags".into(), json!([]));
                let now = now();
                store.db.execute("INSERT INTO papers(id,hash,key,pages,created,version,trashed,data,source,actor) VALUES(?,?,?,0,?,1,0,?,?,'desktop:import')",params![token,format!("ref:{token}"),key,now,serde_json::to_string(&data)?,row["origin"].as_str().unwrap_or("")])?;
                if row["keyConflict"].as_bool() == Some(true) {
                    store.db.execute("INSERT INTO reference_keys(id,original,proposed,actor,created,version) VALUES(?,?,?,'desktop:import',?,1)",params![token,row["originalKey"].as_str().unwrap_or(""),key,now])?
                    ;
                }
                if let Some(id) = parent {
                    store.link_version(id, token)?;
                }
                catalog.include(&store.paper(token)?);
                ids.push(json!(token));
                new_ids.push(json!(token));
                added += 1;
            }
            store
                .db
                .execute("DELETE FROM reference_queue WHERE token=?", [token])?;
            store
                .db
                .execute("DELETE FROM temp.reference_web WHERE token=?", [token])?;
        }
        Ok(
            json!({"added":added,"duplicates":duplicates,"errors":errors,"ids":ids,"newIDs":new_ids}),
        )
    })();
    store
        .db
        .execute_batch(if result.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
    result
}
fn undo(store: &Store, args: &Value) -> Result<Value> {
    let id = value(args, "id")?;
    let version = args["version"]
        .as_i64()
        .ok_or_else(|| anyhow!("版本无效"))?;
    store.db.execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        let key = store
            .db
            .query_row(
                "SELECT 1 FROM reference_keys WHERE id=? AND version=? AND undone IS NULL",
                params![id, version],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        let paper = store.paper(id)?;
        let drafts = store
            .db
            .query_row("SELECT 1 FROM drafts WHERE id=?", [id], |_| Ok(()))
            .optional()?
            .is_some();
        if !key || paper["version"] != version || drafts {
            bail!("条目有新修订，已保留")
        }
        store.db.execute("UPDATE papers SET trashed=1,actor='desktop:undoImport',version=version+1 WHERE id=? AND version=?",params![id,version])?;
        store.db.execute(
            "UPDATE reference_keys SET undone=?,undo_version=? WHERE id=?",
            params![now(), version + 1, id],
        )?;
        Ok(json!(true))
    })();
    store
        .db
        .execute_batch(if result.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
    result
}

struct Catalog {
    keys: BTreeSet<String>,
    records: BTreeMap<String, Vec<Value>>,
    related: BTreeMap<String, Value>,
}
impl Catalog {
    fn new(store: &Store) -> Result<Self> {
        let snapshot = store.call("snapshot", &json!({}), "desktop")?;
        let mut out = Self {
            keys: BTreeSet::new(),
            records: BTreeMap::new(),
            related: BTreeMap::new(),
        };
        for paper in snapshot["papers"].as_array().unwrap() {
            out.include(paper)
        }
        Ok(out)
    }
    fn include(&mut self, row: &Value) {
        if let Some(k) = row["key"].as_str() {
            self.keys.insert(k.into());
        }
        if row["trashed"].as_bool() == Some(true) {
            return;
        }
        let mut record = json!({});
        for field in BIB.into_iter().chain(["id", "version", "arxiv", "pmid"]) {
            if let Some(value) = row.get(field) {
                record[field] = value.clone();
            }
        }
        if !record["id"].is_string() {
            record["id"] = row["token"].clone();
            record["version"] = json!(1);
        }
        for id in identities(row) {
            self.records.entry(id).or_default().push(record.clone());
        }
        for key in related_keys(row) {
            self.related.insert(key, record.clone());
        }
    }
    fn related(&self, row: &Value) -> Option<&Value> {
        related_keys(row)
            .into_iter()
            .find_map(|key| self.related.get(&key))
    }
    fn version_of(&self, row: &Value) -> Option<&str> {
        if let Some(base) = arxiv_base(row)
            && let Some(existing) = self.related.get(&base)
        {
            return (id_field(existing, "arxiv") != id_field(row, "arxiv"))
                .then(|| existing["id"].as_str())
                .flatten();
        }
        let existing = self.related.get(&format!("doi:{}", id_field(row, "doi")))?;
        if id_field(existing, "arxiv").is_empty() == id_field(row, "arxiv").is_empty() {
            return None;
        }
        existing["id"].as_str()
    }
    fn duplicate(&self, row: &Value) -> Option<&Value> {
        let mut found: Option<&Value> = None;
        for id in identities(row) {
            for candidate in self.records.get(&id).into_iter().flatten() {
                if ["doi", "pmid"].iter().any(|field| {
                    let a = id_field(row, field);
                    let b = id_field(candidate, field);
                    !a.is_empty() && !b.is_empty() && a != b
                }) {
                    continue;
                }
                if found.is_some_and(|other| other["id"] != candidate["id"]) {
                    return None;
                }
                found = Some(candidate);
            }
        }
        found
    }
}
fn id_field(row: &Value, field: &str) -> String {
    normalize_id(row[field].as_str().unwrap_or(""), field)
}
fn arxiv_base(row: &Value) -> Option<String> {
    let value = id_field(row, "arxiv");
    if value.is_empty() {
        return None;
    }
    let base = value
        .rsplit_once('v')
        .filter(|(_, v)| !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit()))
        .map_or(value.as_str(), |(s, _)| s);
    Some(format!("arxiv:{base}"))
}
fn related_keys(row: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(base) = arxiv_base(row) {
        out.push(base)
    }
    for key in ["doi", "title"] {
        let id = id_field(row, key);
        if !id.is_empty() {
            out.push(format!("{key}:{id}"))
        }
    }
    out
}
fn identities(row: &Value) -> Vec<String> {
    let arxiv = id_field(row, "arxiv");
    if !arxiv.is_empty() {
        return vec![format!("arxiv:{arxiv}")];
    }
    let mut out = Vec::new();
    for field in ["doi", "pmid"] {
        if let Some(v) = row[field]
            .as_str()
            .map(|value| normalize_id(value, field))
            .filter(|v| !v.is_empty())
        {
            out.push(format!("{field}:{v}"))
        }
    }
    if out.is_empty()
        && let Some(v) = row["referenceID"].as_str().filter(|v| !v.is_empty())
    {
        out.push(format!("record:{v}"))
    }
    out
}
pub(crate) fn normalize_id(value: &str, field: &str) -> String {
    let value = value.trim().to_lowercase();
    if field == "arxiv" {
        return value
            .trim_start_matches("arxiv:")
            .trim_start_matches("https://arxiv.org/abs/")
            .trim_start_matches("https://arxiv.org/pdf/")
            .trim_end_matches(".pdf")
            .trim()
            .to_owned();
    }
    if field == "pmid" {
        return value
            .trim_start_matches("pmid:")
            .trim_start_matches("https://pubmed.ncbi.nlm.nih.gov/")
            .trim_end_matches('/')
            .trim()
            .to_owned();
    }
    if field == "doi" {
        return value
            .trim_start_matches("doi:")
            .trim_start_matches("https://doi.org/")
            .trim_start_matches("http://doi.org/")
            .trim_start_matches("https://dx.doi.org/")
            .trim()
            .to_owned();
    }
    value
}
fn valid_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.:+/-".contains(c))
}
fn text<'a>(row: &'a Map<String, Value>, field: &str) -> &'a str {
    row.get(field).and_then(Value::as_str).unwrap_or("")
}
fn value<'a>(row: &'a Value, field: &str) -> Result<&'a str> {
    row.get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{field}无效"))
}
fn now() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
