use super::sync::{
    Cursor, FileId, check_marks, fields, last_revision, open_checked, publish, read_revision,
};
use super::*;
use anyhow::ensure;

#[path = "transfer.rs"]
mod transfer;
#[path = "webdav.rs"]
mod webdav;
use webdav::Folder;

const LIMIT: u64 = 64 * 1024 * 1024;
const PREFIX: &str = "refshelf-library-";
const DATA: &[&str] = &[
    "title",
    "authors",
    "year",
    "doi",
    "journal",
    "tags",
    "projects",
    "marks",
    "favorite",
    "needsReview",
    "confirmed",
    "fieldSources",
    "evidence",
    "versions",
    "origin",
    "url",
    "pdfURL",
    "otherURLs",
    "otherPDFURLs",
    "arxiv",
    "pmid",
    "originalKey",
    "referenceID",
    "relatedID",
    "format",
];

type Items = BTreeMap<String, Value>;
type Names = BTreeSet<String>;

#[derive(PartialEq)]
struct Anchor {
    pair: String,
    head: Cursor,
    generation: i64,
}

pub(super) struct Ticket {
    token: String,
    folder: Folder,
    anchor: Anchor,
    head: Cursor,
    pair: String,
    local: Items,
    remote: Items,
    local_projects: Names,
    remote_projects: Names,
    pdfs: Option<transfer::Jobs>,
}

fn uuid(s: &str) -> Result<Uuid> {
    let id = Uuid::parse_str(s)?;
    ensure!(id.to_string().eq_ignore_ascii_case(s), "同步标识无效");
    Ok(id)
}

fn names(value: &Value) -> Result<Names> {
    let mut result = Names::new();
    for v in value.as_array().context("同步列表无效")? {
        let s = v.as_str().context("同步名称无效")?;
        ensure!(
            !s.is_empty() && clean(s, 1000)? == s && result.insert(s.into()),
            "同步名称无效或重复"
        );
    }
    Ok(result)
}

fn location(v: &Value, pages: i64) -> bool {
    v["page"].as_i64().is_some_and(|p| p > 0 && p <= pages)
        && v.get("box").is_none_or(crate::index::valid_box)
}

fn check_url(v: &Value) -> Result<()> {
    let text = v.as_str().context("链接格式无效")?;
    if !text.is_empty() {
        let url = url::Url::parse(text).context("共享链接无效")?;
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
                && !text.contains('\0'),
            "仅可共享不含凭据的网页链接"
        );
    }
    Ok(())
}

fn check_item(item: &Value) -> Result<()> {
    let id = value_str(item, "id")?;
    uuid(id)?;
    let key = value_str(item, "key")?;
    ensure!(
        !key.is_empty()
            && key.len() <= 200
            && key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_.:+/-".contains(c)),
        "引用键无效"
    );
    let pages = item["pages"]
        .as_i64()
        .filter(|n| (0..=100000).contains(n))
        .context("页数无效")?;
    let hash = value_str(item, "hash")?;
    ensure!(
        if pages == 0 {
            hash.is_empty()
        } else {
            digest(hash)
        },
        "原件摘要无效"
    );
    ensure!(
        item["created"].is_number()
            && item["trashed"].is_boolean()
            && item["favorite"].is_boolean()
            && !value_str(item, "title")?.trim().is_empty(),
        "同步题录无效"
    );
    for key in ["authors", "year", "journal", "doi"] {
        value_str(item, key)?;
    }
    for key in ["tags", "projects"] {
        ensure!(
            string_array(&item[key])?.len() == item[key].as_array().unwrap().len(),
            "标签或项目为空或重复"
        );
    }
    for (key, v) in item.as_object().context("同步条目无效")? {
        match key.as_str() {
            "id" | "key" | "hash" | "pages" | "created" | "trashed" | "favorite" | "tags"
            | "projects" => (),
            "marks" => check_marks(v, item)?,
            "needsReview" | "confirmed" => ensure!(v.is_boolean(), "核对状态无效"),
            "url" | "pdfURL" => check_url(v)?,
            "otherURLs" | "otherPDFURLs" => {
                for url in v.as_array().context("链接列表无效")? {
                    check_url(url)?;
                }
            }
            "versions" => {
                for version in names(v)? {
                    uuid(&version)?;
                    ensure!(version != id, "版本关联无效");
                }
            }
            "fieldSources" | "evidence" => {
                fields(v, &metadata::FIELDS)?;
                for entry in v.as_object().unwrap().values() {
                    if key == "evidence" {
                        fields(entry, &["page", "box"])?;
                        ensure!(location(entry, pages), "证据位置无效");
                    } else {
                        clean(entry.as_str().context("来源无效")?, 256)?;
                    }
                }
            }
            "merge" => {
                fields(v, &["target", "operation"])?;
                uuid(value_str(v, "target")?)?;
                ensure!(
                    v["target"] != id && !clean(value_str(v, "operation")?, 1000)?.is_empty(),
                    "合并关系无效"
                );
            }
            "corrections" => {
                let mut positions = BTreeSet::new();
                for row in v
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .context("校对列表无效")?
                {
                    fields(row, &["page", "box", "raw", "text"])?;
                    ensure!(
                        row.get("box").is_some() && location(row, pages),
                        "校对位置无效"
                    );
                    let text = value_str(row, "text")?;
                    let raw = value_str(row, "raw")?;
                    let rect = row["box"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|n| n.as_f64().unwrap().to_bits())
                        .collect::<Vec<_>>();
                    ensure!(
                        !text.is_empty()
                            && !text.contains('\0')
                            && text.len() <= 100_000
                            && !raw.is_empty()
                            && positions.insert((row["page"].as_i64(), rect, raw)),
                        "校对内容无效或重复"
                    );
                }
            }
            k if DATA.contains(&k) => {
                clean(v.as_str().context("题录字段无效")?, 10000)?;
            }
            _ => bail!("不允许同步字段 {key}"),
        }
    }
    ensure!(item["marks"].is_array(), "批注无效");
    Ok(())
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn items(value: &Value) -> Result<Items> {
    let mut result = Items::new();
    for item in value.as_array().context("同步条目列表无效")? {
        check_item(item)?;
        ensure!(
            result
                .insert(value_str(item, "id")?.into(), item.clone())
                .is_none(),
            "同步条目重复"
        );
    }
    Ok(result)
}

fn compatible(old: &Value, new: &Value) -> Result<()> {
    ensure!(old["key"] == new["key"], "同一文献的引用键不符");
    ensure!(
        old["hash"] == "" || (old["hash"] == new["hash"] && old["pages"] == new["pages"]),
        "同一文献的 PDF 版本不符"
    );
    Ok(())
}

fn history(folder: &Folder, anchor: &Anchor) -> Result<(Cursor, String, Items, Names)> {
    let end = match folder {
        Folder::Local(path, _) => last_revision(path, PREFIX, anchor.head.0)?,
        Folder::Dav(_) => i64::MAX,
    };
    let mut last = 0;
    let mut pair = anchor.pair.clone();
    let mut parent = String::new();
    let mut batches = BTreeSet::new();
    let mut remote = Items::new();
    let mut projects = Names::new();
    for revision in anchor.head.0.max(1)..=end {
        let Some(bytes) = folder.get(&format!("{PREFIX}{revision}.json"), LIMIT)? else {
            ensure!(
                matches!(folder, Folder::Dav(_)) && revision > anchor.head.0,
                "共享锚点已丢失"
            );
            break;
        };
        last = revision;
        let row: Value = serde_json::from_slice(&bytes).context("共享批次格式无效")?;
        fields(
            &row,
            &[
                "schema", "pair", "batch", "revision", "parent", "items", "projects",
            ],
        )?;
        if pair.is_empty() {
            pair = value_str(&row, "pair")?.into();
            uuid(&pair)?;
        }
        ensure!(
            row["schema"] == 1
                && row["pair"] == pair
                && row["revision"] == revision
                && batches.insert(uuid(value_str(&row, "batch")?)?),
            "共享配对、序号或批次无效"
        );
        if revision != anchor.head.0 || revision == 1 {
            ensure!(row["parent"] == parent, "共享历史不连续");
        }
        parent = sha256(&bytes);
        if revision == anchor.head.0 {
            ensure!(parent == anchor.head.1, "共享锚点与上次同步不符");
            continue;
        }
        for (id, item) in items(&row["items"])? {
            if let Some(old) = remote.insert(id, item.clone()) {
                compatible(&old, &item)?;
            }
        }
        projects.extend(names(&row["projects"])?);
    }
    Ok(((last, parent), pair, remote, projects))
}

// JSON numbers such as 0.0 round-trip through the WebView as 0.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(v, w)| same(v, w))
        }
        _ => a == b,
    }
}

impl Store {
    pub(super) fn detach_sync(&self) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        if table_exists(&tx, "sync_marks")? {
            tx.execute("DELETE FROM sync_marks", [])?;
        }
        if table_exists(&tx, "sync_library_state")? {
            self.anchor()?;
            // Keep only local reading data that has no papers/blocks representation.
            tx.execute_batch(
                "DELETE FROM sync_library_dirty;
                DELETE FROM sync_library_projects;
                UPDATE sync_library_state SET pair='',revision=0,digest='',generation=0;
                DELETE FROM sync_library_base WHERE id NOT IN (SELECT id FROM papers WHERE pages=0)
                    AND json_extract(data,'$.corrections') IS NULL;",
            )?;
            for id in self.strings("SELECT id FROM sync_library_base")? {
                let retained = self.sync_base(&id)?.context("缺少原件记录")?;
                check_item(&retained)?;
                ensure!(retained["id"] == id, "备份的原件记录无效");
                self.sync_item(&id, Some(&retained))?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    fn sync_init(&self) -> Result<()> {
        let existing:i64=self.db.query_row("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN
            ('sync_library_state','sync_library_base','sync_library_dirty','sync_library_projects')",[],|r|r.get(0))?;
        if existing == 4 {
            return Ok(());
        }
        ensure!(existing == 0, "本机同步锚点丢失");
        self.before_upgrade("library-sync")?;
        let tx = self.db.unchecked_transaction()?;
        tx.execute_batch("CREATE TABLE sync_library_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),pair TEXT NOT NULL DEFAULT '',revision INTEGER NOT NULL DEFAULT 0,digest TEXT NOT NULL DEFAULT '',generation INTEGER NOT NULL DEFAULT 0);
        INSERT INTO sync_library_state(singleton) VALUES(1);
        CREATE TABLE sync_library_base(id TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE sync_library_dirty(id TEXT PRIMARY KEY);
        CREATE TABLE sync_library_projects(name TEXT PRIMARY KEY);")?;
        for (name, event, id) in [
            ("paper_insert", "INSERT ON papers", "NEW.id"),
            ("paper_update", "UPDATE ON papers", "NEW.id"),
            ("merge_insert", "INSERT ON paper_merges", "NEW.source_id"),
            ("merge_delete", "DELETE ON paper_merges", "OLD.source_id"),
            ("project_insert", "INSERT ON projects", "NEW.name"),
        ] {
            let table = if name == "project_insert" {
                "sync_library_projects"
            } else {
                "sync_library_dirty"
            };
            tx.execute_batch(&format!(
                "CREATE TRIGGER sync_lib_{name} AFTER {event} BEGIN
                INSERT INTO {table} VALUES({id}) ON CONFLICT DO NOTHING;
                UPDATE sync_library_state SET generation=generation+1 WHERE singleton=1;
                END;"
            ))?;
        }
        if table_exists(&self.db, "win_blocks")? {
            self.sync_correction_trigger()?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn sync_correction_trigger(&self) -> Result<()> {
        if table_exists(&self.db, "sync_library_state")? {
            self.db.execute_batch("CREATE TRIGGER IF NOT EXISTS sync_lib_win_correct AFTER UPDATE OF text,corrected ON win_blocks
                WHEN NEW.corrected=1 AND (OLD.text<>NEW.text OR OLD.corrected=0) BEGIN
                INSERT INTO sync_library_dirty VALUES(NEW.id) ON CONFLICT DO NOTHING;
                UPDATE sync_library_state SET generation=generation+1 WHERE singleton=1;
                END;")?;
        }
        Ok(())
    }

    pub(super) fn attachment_marks(&self, id: &str, hash: &str, pages: i64) -> Result<Value> {
        self.check_pending_hash(id, hash)?;
        if table_exists(&self.db, "sync_library_base")?
            && let Some(base) = self.sync_base(id)?
            && base["hash"] != ""
        {
            ensure!(
                base["hash"] == hash && base["pages"] == pages,
                "附件与同步记录中的 PDF 版本不符"
            );
            check_marks(&base["marks"], &base)?;
            return Ok(base["marks"].clone());
        }
        Ok(json!([]))
    }

    pub(super) fn check_pending_hash(&self, id: &str, hash: &str) -> Result<()> {
        if !hash.is_empty() && table_exists(&self.db, "sync_library_base")? {
            ensure!(
                !self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM papers p JOIN sync_library_base b ON p.id=b.id
                WHERE p.pages=0 AND p.id<>? AND json_extract(b.data,'$.hash')=?)",
                    params![id, hash],
                    |r| r.get::<_, bool>(0)
                )?,
                "已有同步题录等待此 PDF，请在原条目上补齐附件"
            );
        }
        Ok(())
    }

    pub(crate) fn carry_corrections(
        &self,
        id: &str,
        hash: &str,
        page: i64,
        blocks: &[Value],
        carried: &mut std::collections::HashMap<usize, String>,
    ) -> Result<()> {
        if !table_exists(&self.db, "sync_library_base")? {
            return Ok(());
        }
        let Some(base) = self.sync_base(id)? else {
            return Ok(());
        };
        if base["hash"] == hash
            && let Some(rows) = base["corrections"].as_array()
        {
            for c in rows.iter().filter(|c| c["page"] == page) {
                if let Some(i) = blocks
                    .iter()
                    .position(|b| b["text"] == c["raw"] && same(&b["box"], &c["box"]))
                {
                    carried.entry(i).or_insert(value_str(c, "text")?.into());
                }
            }
        }
        Ok(())
    }

    fn sync_corrections(&self, item: &mut Value, base: Option<&Value>) -> Result<()> {
        let mut edits = base
            .and_then(|b| b["corrections"].as_array())
            .cloned()
            .unwrap_or_default();
        if item["pages"] != 0 && table_exists(&self.db, "win_blocks")? {
            let mut stmt=self.db.prepare("SELECT b.page,b.box,b.raw_text,b.text FROM win_blocks b
                JOIN win_pages p USING(id,page) WHERE b.id=? AND p.hash=? AND b.corrected=1 ORDER BY b.page,b.ordinal")?;
            let mut rows = stmt.query(params![item["id"].as_str(), item["hash"].as_str()])?;
            while let Some(row) = rows.next()? {
                let rect: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
                let incoming = json!({"page":row.get::<_,i64>(0)?,"box":rect,"raw":row.get::<_,String>(2)?,"text":row.get::<_,String>(3)?});
                if let Some(old) = edits.iter_mut().find(|e| {
                    e["page"] == incoming["page"]
                        && e["raw"] == incoming["raw"]
                        && same(&e["box"], &incoming["box"])
                }) {
                    old["text"] = incoming["text"].clone();
                } else {
                    edits.push(incoming);
                }
            }
        }
        if !edits.is_empty() {
            item["corrections"] = Value::Array(edits);
        }
        Ok(())
    }

    fn apply_corrections(&self, id: &str, item: &Value, old: &Value) -> Result<()> {
        if same(&item["corrections"], &old["corrections"]) || !table_exists(&self.db, "win_blocks")?
        {
            return Ok(());
        }
        let mut stmt = self.db.prepare(
            "SELECT b.block_id,b.page,b.box,b.raw_text,b.text,b.corrected FROM win_blocks b
            JOIN win_pages p USING(id,page) WHERE b.id=? AND p.hash=?",
        )?;
        let mut rows = stmt.query(params![id, item["hash"].as_str()])?;
        while let Some(row) = rows.next()? {
            let page: i64 = row.get(1)?;
            let rect: Value = serde_json::from_str(&row.get::<_, String>(2)?)?;
            let raw: String = row.get(3)?;
            let matched = item["corrections"].as_array().and_then(|edits| {
                edits
                    .iter()
                    .find(|c| c["page"] == page && c["raw"] == raw && same(&c["box"], &rect))
            });
            let text = matched
                .map(|c| value_str(c, "text"))
                .transpose()?
                .unwrap_or(&raw);
            if matched.is_some() != row.get::<_, bool>(5)? || text != row.get::<_, String>(4)? {
                self.db.execute(
                    "UPDATE win_blocks SET text=?,corrected=? WHERE block_id=?",
                    params![text, matched.is_some(), row.get::<_, i64>(0)?],
                )?;
            }
        }
        Ok(())
    }

    fn anchor(&self) -> Result<Anchor> {
        let state = self
            .db
            .query_row(
                "SELECT pair,revision,digest,generation FROM sync_library_state WHERE singleton=1",
                [],
                |r| {
                    Ok(Anchor {
                        pair: r.get(0)?,
                        head: (r.get(1)?, r.get(2)?),
                        generation: r.get(3)?,
                    })
                },
            )
            .context("本机同步锚点丢失")?;
        if state.pair.is_empty() {
            ensure!(state.head == (0, String::new()), "本机同步锚点丢失");
        } else {
            uuid(&state.pair)?;
            ensure!(
                state.head.0 > 0 && digest(&state.head.1),
                "本机同步锚点无效"
            );
        }
        Ok(state)
    }

    fn strings(&self, sql: &str) -> Result<Names> {
        Ok(self
            .db
            .prepare(sql)?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn library_sync_status(&self, snapshot: &mut Value) -> Result<()> {
        if !table_exists(&self.db, "sync_library_state")? {
            return Ok(());
        }
        let paired: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_library_state WHERE revision>0)",
            [],
            |r| r.get(0),
        )?;
        let missing=self.strings("SELECT p.id FROM papers p JOIN sync_library_base b ON b.id=p.id WHERE p.pages=0 AND json_extract(b.data,'$.pages')>0")?;
        for paper in snapshot["papers"].as_array_mut().unwrap() {
            if missing.contains(value_str(paper, "id")?) {
                paper["pendingPDF"] = json!(true);
            }
        }
        let pending:i64=self.db.query_row(if paired {
            "SELECT (SELECT count(*) FROM sync_library_dirty)+(SELECT count(*) FROM sync_library_projects)"
        } else {"SELECT (SELECT count(*) FROM papers)+(SELECT count(*) FROM projects)"},[],|r|r.get(0))?;
        snapshot["librarySync"] =
            json!({"paired":paired,"pending":pending,"missing":missing.len()});
        Ok(())
    }

    fn sync_base(&self, id: &str) -> Result<Option<Value>> {
        let row: Option<String> = self
            .db
            .query_row("SELECT data FROM sync_library_base WHERE id=?", [id], |r| {
                r.get(0)
            })
            .optional()?;
        Ok(row.map(|s| serde_json::from_str(&s)).transpose()?)
    }

    fn sync_item(&self, id: &str, base: Option<&Value>) -> Result<Value> {
        let mut item = self.paper(id)?;
        item.as_object_mut().unwrap().retain(|k, _| {
            DATA.contains(&k.as_str())
                || matches!(
                    k.as_str(),
                    "id" | "hash" | "key" | "pages" | "created" | "trashed"
                )
        });
        if let Some(merge) = self
            .db
            .query_row(
                "SELECT target_id,operation_id FROM paper_merges WHERE source_id=?",
                [id],
                |r| Ok(json!({"target":r.get::<_,String>(0)?,"operation":r.get::<_,String>(1)?})),
            )
            .optional()?
        {
            item["merge"] = merge;
        }
        self.sync_corrections(&mut item, base)?;
        if let Some(base) = base {
            if item["pages"] == 0 && base["hash"] != "" {
                for k in ["hash", "pages", "marks"] {
                    item[k] = base[k].clone();
                }
            }
            compatible(base, &item)?;
        }
        check_item(&item)?;
        Ok(item)
    }

    pub(crate) fn cancel_library_sync(&self) {
        self.library_ticket.take();
    }

    pub fn sync_library_close(&self, args: &Value) -> Result<Value> {
        fields(args, &["op", "libraryID", "ticket"])?;
        if args["libraryID"] == self.library_id {
            self.library_ticket
                .borrow_mut()
                .take_if(|t| args["ticket"] == t.token);
        }
        Ok(Value::Null)
    }

    pub fn sync_library_open(
        &self,
        args: &Value,
        choose: impl FnOnce() -> Result<Option<PathBuf>>,
    ) -> Result<Value> {
        self.cancel_library_sync();
        fields(args, &["op", "libraryID", "pdfs"])?;
        ensure!(
            args.get("pdfs").is_none_or(Value::is_boolean),
            "附件授权无效"
        );
        ensure!(args["libraryID"] == self.library_id, "文献库已切换");
        let Some(path) = choose()? else {
            return Ok(Value::Null);
        };
        ensure!(path.is_absolute(), "请选择共享目录");
        let (_dir, folder_id) = open_checked(&path, true)?;
        let folder = path.canonicalize()?;
        ensure!(
            !folder.ancestors().any(|p| p == self.root
                || (cfg!(windows) && p.as_os_str().eq_ignore_ascii_case(self.root.as_os_str()))),
            "请选择文献库以外的目录"
        );
        self.open_sync_folder(Folder::Local(folder, folder_id), args["pdfs"] == true)
    }

    fn open_sync_folder(&self, folder: Folder, pdfs: bool) -> Result<Value> {
        self.sync_init()?;
        let anchor = self.anchor()?;
        let first = anchor.pair.is_empty();
        let (head, pair, mut remote, remote_projects) = history(&folder, &anchor)?;
        let tx = self.db.unchecked_transaction()?;
        ensure!(anchor == self.anchor()?, "本机文献已更改，请重新同步");
        let mut ids = self.strings(if first {
            "SELECT id FROM papers"
        } else {
            "SELECT id FROM sync_library_dirty"
        })?;
        let local_projects = self.strings(if first {
            "SELECT name FROM projects"
        } else {
            "SELECT name FROM sync_library_projects"
        })?;
        ids.extend(remote.keys().cloned());
        let mut base = Vec::new();
        let mut local = Items::new();
        let mut common = false;
        for id in ids {
            let prior = self.sync_base(&id)?;
            if let Some(old) = &prior {
                check_item(old)?;
                ensure!(old["id"] == id, "本机同步基线无效");
                if !first {
                    compatible(old, remote.entry(id.clone()).or_insert_with(|| old.clone()))?;
                }
            }
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM papers WHERE id=?)",
                [&id],
                |r| r.get(0),
            )?;
            ensure!(exists || prior.is_none(), "本机条目丢失");
            if exists {
                let item = self.sync_item(&id, prior.as_ref())?;
                if let Some(other) = remote.get(&id) {
                    if item["hash"] == "" {
                        compatible(&item, other)?;
                    } else {
                        compatible(other, &item)?;
                    }
                    common |= item["hash"] == other["hash"];
                }
                local.insert(id, item);
            }
            if !first && let Some(old) = prior {
                base.push(old);
            }
        }
        ensure!(
            !first || local.is_empty() || remote.is_empty() || common,
            "两库没有相同标识、引用键和原件的共同文献"
        );
        tx.commit()?;
        let token = Uuid::new_v4().to_string();
        let mut reply = json!({"ticket":token,"first":first,"creating":head.0==0,"base":base,
            "local":local.values().collect::<Vec<_>>(),"remote":remote.values().collect::<Vec<_>>(),
            "localProjects":local_projects,"remoteProjects":remote_projects});
        let pdfs = if pdfs {
            let jobs = self.pdf_jobs(&folder, &remote, &local)?;
            reply["pdfs"] = jobs.preview(&self.root, &folder);
            Some(jobs)
        } else {
            None
        };
        self.library_ticket.replace(Some(Ticket {
            token,
            folder,
            anchor,
            head,
            pair,
            local,
            remote,
            local_projects,
            remote_projects,
            pdfs,
        }));
        Ok(reply)
    }

    fn check_selection(
        &self,
        t: &Ticket,
        merged: &Items,
        projects: &Names,
        push: &Names,
        push_projects: &Names,
    ) -> Result<()> {
        let ids: Names = t.local.keys().chain(t.remote.keys()).cloned().collect();
        ensure!(
            ids.iter().eq(merged.keys())
                && *projects == &t.local_projects | &t.remote_projects
                && *push_projects == &t.local_projects - &t.remote_projects,
            "同步条目或项目不完整"
        );
        let mut keys = Names::new();
        let mut hashes = Names::new();
        for (id, item) in merged {
            let local = t.local.get(id);
            let remote = t.remote.get(id);
            ensure!(
                push.contains(id) == remote.is_none_or(|r| !same(r, item)),
                "待传列表与合并结果不符"
            );
            let key = value_str(item, "key")?;
            let hash = value_str(item, "hash")?;
            let mut known = false;
            for old in local.into_iter().chain(remote) {
                compatible(old, item)?;
                known |= old["hash"] == hash;
            }
            ensure!(
                known
                    && remote
                        .or(local)
                        .is_some_and(|p| same(&item["created"], &p["created"])),
                "不能替换原件或修改创建时间"
            );
            if local.is_none_or(|p| p["hash"] != hash) {
                self.check_pending_hash(id, hash)?;
            }
            ensure!(
                keys.insert(key.into())
                    && (hash.is_empty() || hashes.insert(hash.into()))
                    && !self.db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM papers WHERE (key=? OR hash=?) AND id<>?)",
                        params![key, hash, id],
                        |r| r.get::<_, bool>(0)
                    )?,
                "引用键或原件与其他条目冲突"
            );
            if local.is_some() && self.paper(id)?["pages"] != 0 {
                if t.pdfs.is_some() {
                    // Old libraries can contain books over the transfer cap. Verify
                    // metadata against the file without loading or sharing its bytes.
                    let (file, _) = open_checked(&self.original(id)?, false)?;
                    let size = file.metadata()?.len().try_into()?;
                    ensure!(matches_hash(&file, size, hash)?, "附件已损坏或被替换");
                } else {
                    self.pdf(id)?;
                }
            }
            for project in names(&item["projects"])? {
                ensure!(
                    projects.contains(&project)
                        || self.db.query_row(
                            "SELECT EXISTS(SELECT 1 FROM projects WHERE name=?)",
                            [project],
                            |r| r.get::<_, bool>(0)
                        )?,
                    "所属项目不存在"
                );
            }
            if let Some(versions) = item.get("versions") {
                for version in names(versions)? {
                    ensure!(
                        merged.contains_key(&version)
                            || self.db.query_row(
                                "SELECT EXISTS(SELECT 1 FROM papers WHERE id=?)",
                                [version],
                                |r| r.get::<_, bool>(0)
                            )?,
                        "关联版本不存在"
                    );
                }
            }
            if let Some(merge) = item.get("merge") {
                let mut aliases = self
                    .db
                    .prepare("SELECT source_id FROM paper_merges WHERE target_id=?")?;
                for source in aliases.query_map([id], |r| r.get::<_, String>(0))? {
                    ensure!(merged.contains_key(&source?), "合并关系不能形成链");
                }
                let target = value_str(merge, "target")?;
                ensure!(
                    if let Some(other) = merged.get(target) {
                        other.get("merge").is_none()
                    } else {
                        self.db.query_row("SELECT EXISTS(SELECT 1 FROM papers WHERE id=? AND id NOT IN (SELECT source_id FROM paper_merges))",[target],|r|r.get(0))?
                    },
                    "合并目标无效"
                );
            }
        }
        ensure!(push.is_subset(&ids), "待传条目无效");
        Ok(())
    }

    fn apply_item(&self, id: &str, item: &Value, local: Option<&Value>) -> Result<()> {
        let current = local.map(|_| self.paper(id)).transpose()?;
        let mut data = if let Some(p) = &current {
            if p["pages"] != 0 {
                self.apply_corrections(id, item, local.unwrap())?;
            }
            let mut data = p.clone();
            data.as_object_mut().unwrap().retain(|k, _| {
                !matches!(
                    k.as_str(),
                    "id" | "key" | "hash" | "pages" | "version" | "trashed" | "created"
                )
            });
            let revision = p["version"].as_i64().context("条目版本无效")? + 1;
            for k in metadata::FIELDS {
                if item[k] != p[k]
                    || item["fieldSources"][k] != p["fieldSources"][k]
                    || !same(&item["evidence"][k], &p["evidence"][k])
                {
                    data["fieldRevisions"][k] = json!(revision);
                    data["fieldRevisions"]["confirmed"] = json!(revision);
                }
            }
            if item["confirmed"] != p["confirmed"] || item["needsReview"] != p["needsReview"] {
                data["fieldRevisions"]["confirmed"] = json!(revision);
            }
            data
        } else {
            json!({})
        };
        for &k in DATA {
            if let Some(v) = item.get(k) {
                data[k] = v.clone();
            } else {
                data.as_object_mut().unwrap().remove(k);
            }
        }
        if current.as_ref().is_none_or(|p| p["pages"] == 0) {
            data["marks"] = json!([]);
        }
        self.db.execute("INSERT INTO papers(id,hash,key,pages,created,version,trashed,data,source,actor)
            VALUES(?,?,?,0,?,1,?,?,'','desktop:sync') ON CONFLICT(id) DO UPDATE SET
            created=excluded.created,trashed=excluded.trashed,data=excluded.data,version=version+1,actor=excluded.actor",
            params![id,format!("ref:{id}"),item["key"].as_str(),item["created"].as_f64(),item["trashed"].as_bool(),data.to_string()])?;
        Ok(())
    }

    pub fn sync_library_commit(&self, args: &Value) -> Result<Value> {
        let mut ticket = self.library_ticket.take().context("请重新选择共享目录")?;
        fields(
            args,
            &[
                "op",
                "libraryID",
                "ticket",
                "items",
                "projects",
                "push",
                "pushProjects",
                "pdfs",
            ],
        )?;
        ensure!(
            args["ticket"] == ticket.token
                && args["libraryID"] == self.library_id
                && args.get("pdfs").is_none_or(Value::is_boolean)
                && (args["pdfs"] == true) == ticket.pdfs.is_some(),
            "同步请求已失效"
        );
        let folder = &ticket.folder;
        let _guard = folder.check(self)?;
        let check = || -> Result<()> {
            folder.check(self)?;
            ensure!(
                self.anchor()? == ticket.anchor,
                "本机文献已更改，请重新同步"
            );
            Ok(())
        };
        check()?;
        let merged = items(&args["items"])?;
        let projects = names(&args["projects"])?;
        let push = names(&args["push"])?;
        let push_projects = names(&args["pushProjects"])?;
        self.check_selection(&ticket, &merged, &projects, &push, &push_projects)?;
        let (mut head, mut pair, _, _) = history(folder, &ticket.anchor)?;
        ensure!(
            head == ticket.head && pair == ticket.pair,
            "共享目录已更新，请重新同步"
        );
        if let Some(jobs) = &mut ticket.pdfs {
            jobs.verify_uploads(&self.root, folder, &push)?;
        }
        let published = head.0 == 0 || !push.is_empty() || !push_projects.is_empty();
        if published {
            if pair.is_empty() {
                pair = Uuid::new_v4().to_string();
            }
            let revision = head.0.checked_add(1).context("修订号无效")?;
            let bytes = serde_json::to_vec(
                &json!({"schema":1,"pair":pair,"batch":Uuid::new_v4().to_string(),
                "revision":revision,"parent":head.1,"items":push.iter().map(|id|&merged[id]).collect::<Vec<_>>(),"projects":push_projects}),
            )?;
            ensure!(bytes.len() as u64 <= LIMIT, "单批共享数据超过 64 MiB");
            folder.publish(format!("{PREFIX}{revision}.json"), &bytes, check)?;
            head = (revision, sha256(&bytes));
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        check()?;
        let mut changed = 0;
        for name in projects {
            changed += tx.execute(
                "INSERT OR IGNORE INTO projects(name,actor) VALUES(?,'desktop:sync')",
                [&name],
            )?;
            tx.execute("DELETE FROM sync_library_projects WHERE name=?", [name])?;
        }
        for (id, item) in &merged {
            let local = ticket.local.get(id);
            if local.is_none_or(|old| !same(old, item)) {
                self.apply_item(id, item, local)?;
                changed += 1;
            }
        }
        // Apply aliases after every target exists, independent of batch order.
        for (id, item) in &merged {
            if ticket.local.get(id).and_then(|p| p.get("merge")) != item.get("merge") {
                tx.execute("DELETE FROM paper_merges WHERE source_id=?", [id])?;
                if let Some(m) = item.get("merge") {
                    tx.execute("INSERT INTO paper_merges(source_id,target_id,source_key,target_key,operation_id)
                        SELECT ?,id,?,key,? FROM papers WHERE id=?",params![id,item["key"].as_str(),m["operation"].as_str(),m["target"].as_str()])?;
                }
            }
            tx.execute(
                "INSERT OR REPLACE INTO sync_library_base(id,data) VALUES(?,?)",
                params![id, item.to_string()],
            )?;
            tx.execute("DELETE FROM sync_library_dirty WHERE id=?", [id])?;
        }
        tx.execute(
            "UPDATE sync_library_state SET pair=?,revision=?,digest=? WHERE singleton=1",
            params![pair, head.0, head.1],
        )?;
        tx.commit()?;
        let mut reply = json!({"changed":changed,"published":published});
        if let Some(jobs) = &mut ticket.pdfs
            && jobs.begin_downloads()
        {
            ticket.token = Uuid::new_v4().to_string();
            ticket.anchor = self.anchor()?;
            ticket.head = head;
            ticket.pair = pair;
            ticket.local.clear();
            ticket.remote.clear();
            reply["pdfTicket"] = json!(ticket.token);
            self.library_ticket.replace(Some(ticket));
        }
        Ok(reply)
    }
}
