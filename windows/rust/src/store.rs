use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use regex::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension, backup::Backup, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

mod library_sync;
mod metadata;
mod sync;

const MAX_PDF_BYTES: usize = 192 * 1024 * 1024;

pub struct Store {
    pub db: Connection,
    pub root: PathBuf,
    library_id: String,
    sync_ticket: RefCell<Option<sync::Ticket>>,
    library_ticket: RefCell<Option<library_sync::Ticket>>,
    dav_pdfs: RefCell<BTreeSet<String>>,
    new_pdfs: RefCell<BTreeSet<String>>,
}

impl Store {
    fn new(db: Connection, root: PathBuf) -> Self {
        Self {
            db,
            root,
            library_id: Uuid::new_v4().to_string(),
            sync_ticket: RefCell::default(),
            library_ticket: RefCell::default(),
            dav_pdfs: RefCell::default(),
            new_pdfs: RefCell::default(),
        }
    }
    pub fn open(root: &Path, create: bool) -> Result<Self> {
        if !root.is_absolute() {
            bail!("文献库路径无效")
        }
        if create {
            fs::create_dir_all(root)?;
        }
        let root = root.canonicalize().context("找不到文献库")?;
        if !root.is_dir() {
            bail!("文献库目录无效")
        }
        let files = root.join("files");
        if create {
            fs::create_dir_all(&files)?;
        }
        if !files.is_dir() || files.canonicalize()? != files {
            bail!("文献库附件目录无效")
        }
        let path = root.join("library.sqlite");
        match path.symlink_metadata() {
            Ok(meta) if !meta.is_file() => bail!("文献库数据库文件无效"),
            Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).context("找不到文献库数据库，请检查磁盘和目录"),
            _ => {}
        }
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NOFOLLOW
                | if create {
                    OpenFlags::SQLITE_OPEN_CREATE
                } else {
                    OpenFlags::empty()
                },
        )?;
        let store = Self::new(db, root);
        store.prepare(create)?;
        Ok(store)
    }

    pub fn read_only(root: &Path) -> Result<Self> {
        let root = root.canonicalize().context("找不到文献库")?;
        let files = root.join("files");
        if !root.is_dir()
            || !files.is_dir()
            || files.canonicalize()? != files
            || !root.join("library.sqlite").symlink_metadata()?.is_file()
        {
            bail!("文献库目录无效")
        }
        let db = Connection::open_with_flags(
            root.join("library.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.pragma_update(None, "trusted_schema", "OFF")?;
        Self::check_schema(&db)?;
        Ok(Self::new(db, root))
    }

    fn prepare(&self, create: bool) -> Result<()> {
        self.db.pragma_update(None, "foreign_keys", "ON")?;
        self.db.pragma_update(None, "trusted_schema", "OFF")?;
        let version: i64 = self
            .db
            .pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version == 0 {
            if !create {
                bail!("文献库格式不兼容")
            }
            let count: i64 = self.db.query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
                [],
                |r| r.get(0),
            )?;
            if count != 0 {
                bail!("这不是空文献库")
            }
            self.db.execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE papers(id TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL,key TEXT UNIQUE NOT NULL,pages INTEGER NOT NULL,created REAL NOT NULL,version INTEGER NOT NULL,trashed INTEGER NOT NULL,data TEXT NOT NULL,source TEXT NOT NULL,actor TEXT NOT NULL DEFAULT 'desktop');
                 CREATE TABLE projects(name TEXT PRIMARY KEY,actor TEXT NOT NULL DEFAULT 'desktop');
                 PRAGMA user_version=1; COMMIT;",
            )?;
        }
        Self::check_schema(&self.db)?;
        if version == 1
            && !table_exists(&self.db, "metadata_batches")?
            && self
                .db
                .query_row("SELECT EXISTS(SELECT 1 FROM papers)", [], |r| {
                    r.get::<_, bool>(0)
                })?
        {
            self.before_upgrade("metadata")?;
        }
        self.db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS drafts(token TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES papers(id),proposal TEXT NOT NULL,created REAL NOT NULL);
             CREATE TABLE IF NOT EXISTS paper_merges(source_id TEXT PRIMARY KEY REFERENCES papers(id),target_id TEXT NOT NULL REFERENCES papers(id),source_key TEXT NOT NULL,target_key TEXT NOT NULL,operation_id TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS reference_queue(token TEXT PRIMARY KEY,payload TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS metadata_batches(batch TEXT PRIMARY KEY,actor TEXT NOT NULL,created REAL NOT NULL,changes TEXT NOT NULL,undone REAL);
             CREATE TABLE IF NOT EXISTS reference_keys(id TEXT PRIMARY KEY REFERENCES papers(id),original TEXT NOT NULL,proposed TEXT NOT NULL,actor TEXT NOT NULL,created REAL NOT NULL,version INTEGER NOT NULL,undo_version INTEGER,undone REAL);
             CREATE TABLE IF NOT EXISTS positions(id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS thumbnails(id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,hash TEXT NOT NULL,data TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS store_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
             INSERT OR IGNORE INTO store_settings(key,value) VALUES('paused','0');",
        )?;
        Ok(())
    }

    fn before_upgrade(&self, feature: &str) -> Result<()> {
        let backup = self.root.join(format!(
            "library.sqlite-before-{feature}-{}",
            Uuid::new_v4()
        ));
        self.db
            .execute("VACUUM INTO ?", [backup.to_str().context("备份路径无效")?])?;
        Ok(())
    }

    fn check_schema(db: &Connection) -> Result<()> {
        let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version != 1 {
            bail!("请用兼容此文献库的版本打开")
        }
        for (table, required) in [
            (
                "papers",
                &[
                    "id", "hash", "key", "pages", "created", "version", "trashed", "data",
                    "source", "actor",
                ][..],
            ),
            ("projects", &["name", "actor"][..]),
        ] {
            let mut statement = db.prepare(&format!("PRAGMA table_info({table})"))?;
            let columns = statement
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<rusqlite::Result<BTreeSet<_>>>()?;
            if !required.iter().all(|name| columns.contains(*name)) {
                bail!("文献库格式不兼容")
            }
        }
        Ok(())
    }

    pub fn call(&self, op: &str, args: &Value, actor: &str) -> Result<Value> {
        if !args.is_object() {
            bail!("参数无效")
        }
        match op {
            "ready" => Ok(json!(true)),
            "snapshot" => crate::references::decorate_snapshot(self, self.snapshot()?),
            "metadataDetail" | "saveMetadata" | "undoMetadata" if actor == "desktop" => {
                self.metadata(op, args)
            }
            "project" => {
                let name = clean(value_str(args, "name")?, 1000)?;
                if name.is_empty() {
                    bail!("请填写项目名称")
                }
                self.db.execute(
                    "INSERT OR IGNORE INTO projects(name,actor) VALUES(?,?)",
                    params![name, actor],
                )?;
                Ok(json!(true))
            }
            "save" => self.save(
                args.get("paper").ok_or_else(|| anyhow!("书目字段不完整"))?,
                actor,
                actor == "desktop",
                args.get("partial")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            ),
            "resolve" => self.resolve(args),
            "importPDF" => self.import_pdf(args, actor),
            "attachPDF" => self.attach_pdf(args, actor),
            "pdf" => Ok(json!(BASE64.encode(self.pdf(value_str(args, "id")?)?))),
            "position" => self.position(args),
            "thumbnail" => self.thumbnail(args),
            "indexThumbnail" => self.write_thumbnail(args),
            "bib" | "export" => self.export(op, args),
            "backup" => {
                self.backup(Path::new(value_str(args, "destination")?))?;
                Ok(json!(true))
            }
            "restore" => {
                Self::restore(
                    Path::new(value_str(args, "source")?),
                    Path::new(value_str(args, "destination")?),
                )?;
                Ok(json!(true))
            }
            _ => bail!("操作不可用 · {op}"),
        }
    }

    pub fn paper(&self, id: &str) -> Result<Value> {
        self.read_paper(id, true)
    }

    fn read_paper(&self, id: &str, detail: bool) -> Result<Value> {
        valid_uuid(id)?;
        let row = self
            .db
            .query_row(
                if detail { "SELECT id,hash,key,pages,created,version,trashed,data FROM papers WHERE id=?" }
                else { "SELECT id,hash,key,pages,created,version,trashed,json_remove(data,'$.evidence','$.fieldRevisions') FROM papers WHERE id=?" },
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, f64>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, bool>(6)?,
                        r.get::<_, String>(7)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| anyhow!("未找到这条文献"))?;
        let mut data = parse_object(&row.7)?;
        data.insert("id".into(), json!(row.0));
        data.insert("hash".into(), json!(if row.3 == 0 { "" } else { &row.1 }));
        data.insert("key".into(), json!(row.2));
        data.insert("pages".into(), json!(row.3));
        data.insert("created".into(), json!(row.4));
        data.insert("version".into(), json!(row.5));
        data.insert("trashed".into(), json!(row.6));
        Ok(Value::Object(data))
    }

    pub fn pdf(&self, id: &str) -> Result<Vec<u8>> {
        let paper = self.paper(id)?;
        let hash = value_str(&paper, "hash")?;
        if hash.is_empty() || paper["pages"].as_i64().unwrap_or(0) < 1 {
            bail!("原件不可用")
        }
        let path = self.pdf_path(id)?;
        check_pdf_metadata(&fs::symlink_metadata(&path).context("原件不可用")?)?;
        let bytes = fs::read(path)?;
        if sha256(&bytes) != hash {
            bail!("附件已损坏或被替换")
        }
        Ok(bytes)
    }

    fn pdf_path(&self, id: &str) -> Result<PathBuf> {
        valid_uuid(id)?;
        let files = self.root.join("files");
        if files.canonicalize()? != files {
            bail!("附件目录无效")
        }
        Ok(files.join(format!("{id}.pdf")))
    }

    #[cfg(feature = "agent")]
    pub(crate) fn open_pdf(&self, id: &str) -> Result<(fs::File, sync::FileId, fs::Metadata)> {
        let (file, identity) = sync::open_checked(&self.pdf_path(id)?, false)?;
        let meta = file.metadata()?;
        check_pdf_metadata(&meta)?;
        Ok((file, identity, meta))
    }

    fn snapshot(&self) -> Result<Value> {
        let mut statement = self
            .db
            .prepare("SELECT id FROM papers ORDER BY created DESC,id")?;
        let ids = statement
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut papers = ids
            .iter()
            .map(|id| self.read_paper(id, false))
            .collect::<Result<Vec<_>>>()?;
        let mut aliases: BTreeMap<String, Vec<String>> = BTreeMap::new();
        if table_exists(&self.db, "paper_merges")? {
            let mut statement = self
                .db
                .prepare("SELECT source_id,target_id FROM paper_merges")?;
            for row in
                statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            {
                let (source, target) = row?;
                if let Some(paper) = papers.iter_mut().find(|p| p["id"] == source) {
                    paper["mergedInto"] = json!(target);
                }
                aliases.entry(target).or_default().push(source);
            }
        }
        if table_exists(&self.db, "drafts")? {
            let mut statement = self
                .db
                .prepare("SELECT token,id,proposal FROM drafts ORDER BY created")?;
            for row in statement.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })? {
                let (token, id, proposal) = row?;
                if let Some(paper) = papers.iter_mut().find(|p| p["id"] == id) {
                    let values = paper
                        .as_object_mut()
                        .unwrap()
                        .entry("drafts")
                        .or_insert(json!([]));
                    values.as_array_mut().unwrap().push(
                        json!({"token":token,"paper":serde_json::from_str::<Value>(&proposal)?}),
                    );
                }
            }
        }
        for paper in &mut papers {
            let id = paper["id"].as_str().unwrap();
            if let Some(values) = aliases.get(id) {
                paper["aliases"] = json!(values);
            }
        }
        // W2 keeps duplicate hints local and deterministic. The user still decides whether to merge.
        let mut groups: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for paper in papers
            .iter()
            .filter(|p| !p["trashed"].as_bool().unwrap_or(false))
        {
            let title = normalized(paper["title"].as_str().unwrap_or(""));
            let doi = normalized_doi(paper["doi"].as_str().unwrap_or(""));
            if !title.is_empty() {
                groups
                    .entry(format!("title:{title}"))
                    .or_default()
                    .push(paper["id"].as_str().unwrap().into());
            }
            if !doi.is_empty() {
                groups
                    .entry(format!("doi:{doi}"))
                    .or_default()
                    .push(paper["id"].as_str().unwrap().into());
            }
        }
        for ids in groups.values().filter(|ids| ids.len() > 1) {
            for id in ids {
                if let Some(paper) = papers.iter_mut().find(|p| p["id"] == *id) {
                    let versions = paper["versions"].as_array().cloned().unwrap_or_default();
                    let related = paper
                        .as_object_mut()
                        .unwrap()
                        .entry("related")
                        .or_insert(json!([]));
                    for peer in ids.iter().filter(|peer| *peer != id) {
                        if !versions.iter().any(|v| v == peer)
                            && !related.as_array().unwrap().iter().any(|v| v == peer)
                        {
                            related.as_array_mut().unwrap().push(json!(peer));
                        }
                    }
                }
            }
        }
        let mut statement = self
            .db
            .prepare("SELECT name FROM projects ORDER BY name COLLATE NOCASE")?;
        let projects = statement
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut snapshot = json!({
            "name": self.root.file_name().and_then(|v| v.to_str()).unwrap_or("RefShelf"),
            "agentEnabled": cfg!(feature = "agent"),
            "libraryID": self.library_id,
            "papers": papers,
            "projects": projects,
            "pending": []
        });
        if table_exists(&self.db,"metadata_batches")? && let Some(batch) = self.db.query_row(
            "SELECT batch FROM metadata_batches WHERE actor='desktop:metadata' AND undone IS NULL ORDER BY rowid DESC LIMIT 1", [], |r| r.get::<_,String>(0)).optional()? {
            snapshot["undoBatch"] = json!(batch);
        }
        self.library_sync_status(&mut snapshot)?;
        Ok(snapshot)
    }

    fn save(
        &self,
        proposal: &Value,
        actor: &str,
        keep_draft: bool,
        partial: bool,
    ) -> Result<Value> {
        let id = value_str(proposal, "id")?;
        valid_uuid(id)?;
        let version = proposal["version"]
            .as_i64()
            .ok_or_else(|| anyhow!("书目字段不完整"))?;
        let current = self.paper(id)?;
        if proposal["hash"].as_str() != current["hash"].as_str() {
            bail!("附件版本已更改，请重新打开")
        }
        let mut input = if partial {
            current.clone()
        } else {
            proposal.clone()
        };
        if partial {
            for (key, value) in proposal
                .as_object()
                .ok_or_else(|| anyhow!("书目字段不完整"))?
            {
                input[key] = value.clone();
            }
        }
        let mut stored = parse_object(&self.db.query_row(
            "SELECT data FROM papers WHERE id=?",
            [id],
            |r| r.get::<_, String>(0),
        )?)?;
        for (field, limit) in [
            ("title", 10_000),
            ("authors", 4_000),
            ("year", 4_000),
            ("doi", 4_000),
            ("journal", 4_000),
        ] {
            stored.insert(
                field.into(),
                json!(clean(value_str(&input, field)?, limit)?),
            );
        }
        if stored["title"].as_str().unwrap_or("").is_empty() {
            bail!("请填写题名")
        }
        for field in ["tags", "projects"] {
            stored.insert(
                field.into(),
                json!(string_array(
                    input.get(field).ok_or_else(|| anyhow!("书目字段不完整"))?
                )?),
            );
        }
        for project in stored["projects"].as_array().unwrap() {
            let exists = self
                .db
                .query_row(
                    "SELECT 1 FROM projects WHERE name=?",
                    [project.as_str().unwrap()],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if !exists {
                bail!("未找到项目 · {}", project.as_str().unwrap())
            }
        }
        stored.insert(
            "favorite".into(),
            json!(
                input["favorite"]
                    .as_bool()
                    .ok_or_else(|| anyhow!("书目字段不完整"))?
            ),
        );
        if actor == "desktop:import" {
            for field in [
                "url",
                "otherURLs",
                "pdfURL",
                "otherPDFURLs",
                "needsReview",
                "versions",
            ] {
                if let Some(value) = input.get(field) {
                    stored.insert(field.into(), value.clone());
                }
            }
        }
        if matches!(actor, "desktop:metadata" | "desktop:undoMetadata") {
            for field in [
                "arxiv",
                "pmid",
                "fieldSources",
                "fieldRevisions",
                "confirmed",
                "needsReview",
                "evidence",
            ] {
                if let Some(value) = input.get(field) {
                    stored.insert(field.into(), value.clone());
                }
            }
        } else {
            metadata::mark_legacy_edits(&mut stored, &current, actor, version + 1);
        }
        stored.insert(
            "marks".into(),
            validate_marks(
                input
                    .get("marks")
                    .ok_or_else(|| anyhow!("书目字段不完整"))?,
                value_str(&current, "hash")?,
                current["pages"].as_i64().unwrap(),
            )?,
        );
        let trashed = input["trashed"]
            .as_bool()
            .ok_or_else(|| anyhow!("书目字段不完整"))?;
        let changed = self.db.execute(
            "UPDATE papers SET data=?,trashed=?,actor=?,version=version+1 WHERE id=? AND version=? AND hash=?",
            params![serde_json::to_string(&stored)?, trashed, actor, id, version, self.db.query_row("SELECT hash FROM papers WHERE id=?", [id], |r| r.get::<_,String>(0))?],
        )?;
        if changed == 0 {
            if keep_draft && actor == "desktop" {
                let mut draft = stored;
                for key in [
                    "id", "hash", "key", "pages", "created", "version", "trashed",
                ] {
                    draft.insert(key.into(), input[key].clone());
                }
                self.db.execute(
                    "INSERT INTO drafts(token,id,proposal,created) VALUES(?,?,?,?)",
                    params![
                        Uuid::new_v4().to_string().to_uppercase(),
                        id,
                        serde_json::to_string(&draft)?,
                        now()
                    ],
                )?;
            }
            bail!(if keep_draft {
                "文献已被修改，草稿已存入待核对"
            } else {
                "文献已被修改"
            })
        }
        self.paper(id)
    }

    fn resolve(&self, args: &Value) -> Result<Value> {
        let paper = args.get("paper").ok_or_else(|| anyhow!("书目字段不完整"))?;
        let id = value_str(paper, "id")?;
        let token = value_str(args, "token")?;
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            if self.db.execute(
                "DELETE FROM drafts WHERE token=? AND id=?",
                params![token, id],
            )? == 0
            {
                bail!("草稿已处理")
            }
            self.save(paper, "desktop", false, false)
        })();
        self.db
            .execute_batch(if result.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
        result
    }

    fn import_pdf(&self, args: &Value, actor: &str) -> Result<Value> {
        let bytes = pdf_bytes(value_str(args, "bytes")?)?;
        let pages = args["pages"]
            .as_i64()
            .filter(|v| *v > 0 && *v <= 100_000)
            .ok_or_else(|| anyhow!("PDF 页数无效"))?;
        let hash = sha256(&bytes);
        self.check_pending_hash("", &hash)?;
        if let Some(id) = self
            .db
            .query_row("SELECT id FROM papers WHERE hash=?", [&hash], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
        {
            if let Some(project) = args
                .get("project")
                .and_then(Value::as_str)
                .filter(|v| !v.trim().is_empty())
            {
                let current = self.paper(&id)?;
                if !current["trashed"].as_bool().unwrap_or(false)
                    && !current["projects"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|v| v == project)
                {
                    let mut changed = current.clone();
                    changed["projects"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(project));
                    self.save(&changed, actor, false, false)?;
                }
            }
            return Ok(
                json!({"added":0,"duplicates":1,"errors":[],"id":id,"ids":[id],"newIDs":[]}),
            );
        }
        let meta = args
            .get("metadata")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let name = args
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("未命名文献.pdf");
        let title = clean(
            meta.get("title")
                .and_then(Value::as_str)
                .unwrap_or(name.trim_end_matches(".pdf")),
            10_000,
        )?;
        let project = args
            .get("project")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty());
        if let Some(project) = project {
            let exists = self
                .db
                .query_row("SELECT 1 FROM projects WHERE name=?", [project], |_| Ok(()))
                .optional()?
                .is_some();
            if !exists {
                bail!("未找到项目 · {project}")
            }
        }
        let id = Uuid::new_v4().to_string().to_uppercase();
        let key = self.citation_key(&meta, &title, &hash, &Default::default())?;
        let mut data = Map::new();
        for (field, limit) in [
            ("authors", 4_000),
            ("year", 100),
            ("doi", 1_000),
            ("journal", 4_000),
        ] {
            data.insert(
                field.into(),
                json!(clean(
                    meta.get(field).and_then(Value::as_str).unwrap_or(""),
                    limit
                )?),
            );
        }
        data.insert("title".into(), json!(title));
        let sources = args
            .get("fieldSources")
            .or_else(|| meta.get("fieldSources"));
        let mut saved_sources = Map::new();
        for field in metadata::FIELDS {
            if let Some(source) = sources.and_then(|s| s[field].as_str()) {
                saved_sources.insert(field.into(), json!(clean(source, 256)?));
            }
        }
        if !meta.contains_key("title") {
            saved_sources.insert("title".into(), json!("filename"));
        }
        data.insert("fieldSources".into(), json!(saved_sources));
        if let Some(parent) = args["versionOf"].as_str() {
            let original = self.paper(parent)?;
            if original["trashed"] != false {
                bail!("原条目已移至废纸篓")
            }
            data.insert("versions".into(), json!([parent]));
        }
        data.insert(
            "tags".into(),
            json!(
                meta.get("tags")
                    .map(string_array)
                    .transpose()?
                    .unwrap_or_default()
            ),
        );
        data.insert(
            "projects".into(),
            json!(project.map(|v| vec![v]).unwrap_or_default()),
        );
        data.insert("marks".into(), json!([]));
        data.insert(
            "favorite".into(),
            json!(
                meta.get("favorite")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
        );
        data.insert(
            "needsReview".into(),
            json!(
                meta.get("needsReview")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
        );
        for field in [
            "origin",
            "referenceID",
            "relatedID",
            "url",
            "pdfURL",
            "arxiv",
            "pmid",
            "originalKey",
        ] {
            if let Some(value) = meta
                .get(field)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            {
                data.insert(field.into(), json!(clean(value, 10_000)?));
            }
        }
        let target = self.root.join("files").join(format!("{id}.pdf"));
        let temporary = target.with_extension("tmp");
        fs::write(&temporary, &bytes)?;
        fs::rename(&temporary, &target)?;
        let result = (|| -> Result<()> {
            // Agent imports already run inside their own transaction.
            let parent = args["versionOf"].as_str();
            let tx = parent
                .map(|_| {
                    rusqlite::Transaction::new_unchecked(
                        &self.db,
                        rusqlite::TransactionBehavior::Immediate,
                    )
                })
                .transpose()?;
            self.db.execute(
                "INSERT INTO papers(id,hash,key,pages,created,version,trashed,data,source,actor) VALUES(?,?,?,?,?,1,0,?,?,?)",
                params![id,hash,key,pages,now(),serde_json::to_string(&data)?,name,actor],
            )?;
            if let (Some(parent), Some(tx)) = (parent, tx) {
                self.link_version(parent, &id)?;
                tx.commit()?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            let _ = fs::remove_file(target);
            return Err(error);
        }
        self.save_cover(args, &id, &hash);
        if actor == "desktop:import" {
            self.new_pdfs.borrow_mut().insert(id.clone());
        }
        Ok(
            json!({"added":1,"duplicates":0,"errors":[],"id":id,"ids":[id],"newIDs":[id],"paper":self.paper(&id)?}),
        )
    }

    fn attach_pdf(&self, args: &Value, actor: &str) -> Result<Value> {
        let id = value_str(args, "id")?;
        let version = args["version"]
            .as_i64()
            .ok_or_else(|| anyhow!("文献已被修改"))?;
        let pages = args["pages"]
            .as_i64()
            .filter(|v| *v > 0 && *v <= 100_000)
            .ok_or_else(|| anyhow!("PDF 页数无效"))?;
        let bytes = pdf_bytes(value_str(args, "bytes")?)?;
        let hash = sha256(&bytes);
        self.attach_bytes(id, version, pages, &bytes, &hash, actor)?;
        self.save_cover(args, id, &hash);
        Ok(json!(true))
    }

    fn attach_bytes(
        &self,
        id: &str,
        version: i64,
        pages: i64,
        bytes: &[u8],
        hash: &str,
        actor: &str,
    ) -> Result<()> {
        if self.paper(id)?["pages"] != 0 {
            bail!("这条文献已有附件")
        }
        if self
            .db
            .query_row("SELECT 1 FROM papers WHERE hash=?", [hash], |_| Ok(()))
            .optional()?
            .is_some()
        {
            bail!("这篇文献已在文献库中")
        }
        let files = self.root.join("files");
        let (_guard, identity) = sync::open_checked(&files, true)?;
        let name = format!("{id}.pdf");
        let target = files.join(&name);
        let check = || {
            if files.canonicalize()? != files
                || target.parent() != Some(files.as_path())
                || sync::open_checked(&files, true)?.1 != identity
            {
                bail!("附件目录无效")
            }
            Ok(())
        };
        check()?;
        let received = actor == "desktop:sync";
        // An interruption may have left the verified archive just before the DB commit.
        let existing = if received && target.try_exists()? {
            let (file, _) = sync::open_checked(&target, false)?;
            if !matches_hash(&file, bytes.len(), hash)? {
                bail!("已有原件与同步记录不符")
            }
            Some(file)
        } else {
            sync::publish(&files, name, bytes, check)?;
            None
        };
        let result = (|| -> Result<()> {
            let tx = rusqlite::Transaction::new_unchecked(
                &self.db,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            let clean = received
                && !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sync_library_dirty WHERE id=?)",
                    [id],
                    |r| r.get::<_, bool>(0),
                )?;
            let marks = self.attachment_marks(id, hash, pages)?;
            let changed=tx.execute("UPDATE papers SET hash=?,pages=?,version=version+1,actor=?,data=json_set(data,'$.marks',json(?)) WHERE id=? AND version=? AND pages=0 AND trashed=0",params![hash,pages,actor,marks.to_string(),id,version])?;
            if changed == 0 {
                bail!("文献已被修改")
            }
            if clean {
                tx.execute("DELETE FROM sync_library_dirty WHERE id=?", [id])?;
            }
            tx.commit()?;
            Ok(())
        })();
        if result.is_err() && existing.is_none() {
            let _ = fs::remove_file(target);
        }
        result
    }

    pub(crate) fn citation_key(
        &self,
        meta: &Map<String, Value>,
        title: &str,
        hash: &str,
        reserved: &std::collections::HashSet<String>,
    ) -> Result<String> {
        let author = meta
            .get("authors")
            .and_then(Value::as_str)
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .split(',')
            .next()
            .unwrap_or("")
            .split_whitespace()
            .last()
            .unwrap_or("");
        let letters = |v: &str| {
            v.chars()
                .filter(char::is_ascii_alphabetic)
                .take(20)
                .collect::<String>()
        };
        let stem = {
            let a = letters(author);
            if a.is_empty() { letters(title) } else { a }
        };
        let base = format!(
            "{}{}",
            if stem.is_empty() {
                format!("ref{}", &hash[..8])
            } else {
                stem
            },
            meta.get("year").and_then(Value::as_str).unwrap_or("")
        );
        if !reserved.contains(&base)
            && self
                .db
                .query_row("SELECT 1 FROM papers WHERE key=?", [&base], |_| Ok(()))
                .optional()?
                .is_none()
        {
            return Ok(base);
        }
        for n in 12..=hash.len() {
            let value = format!("{base}-{}", &hash[..n]);
            if !reserved.contains(&value)
                && self
                    .db
                    .query_row("SELECT 1 FROM papers WHERE key=?", [&value], |_| Ok(()))
                    .optional()?
                    .is_none()
            {
                return Ok(value);
            }
        }
        bail!("无法生成唯一引用键")
    }

    fn position(&self, args: &Value) -> Result<Value> {
        let id = value_str(args, "id")?;
        self.paper(id)?;
        if let Some(value) = args.get("value") {
            let value = clean(
                value.as_str().ok_or_else(|| anyhow!("文本字段无效"))?,
                100_000,
            )?;
            self.db.execute("INSERT INTO positions(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",params![id,value])?;
            Ok(json!(true))
        } else {
            Ok(json!(
                self.db
                    .query_row("SELECT value FROM positions WHERE id=?", [id], |r| r
                        .get::<_, String>(0))
                    .optional()?
                    .unwrap_or_default()
            ))
        }
    }
    fn thumbnail(&self, args: &Value) -> Result<Value> {
        let id = value_str(args, "id")?;
        let p = self.paper(id)?;
        Ok(json!(
            self.db
                .query_row(
                    "SELECT data FROM thumbnails WHERE id=? AND hash=?",
                    params![id, p["hash"].as_str().unwrap_or("")],
                    |r| r.get::<_, String>(0)
                )
                .optional()?
                .unwrap_or_default()
        ))
    }
    fn save_cover(&self, args: &Value, id: &str, hash: &str) {
        if let Some(data) = args["thumbnail"].as_str() {
            // A missing cover must not turn a committed import into a retry.
            let _ = self.write_thumbnail(&json!({"id":id,"hash":hash,"data":data}));
        }
    }
    fn write_thumbnail(&self, args: &Value) -> Result<Value> {
        let id = value_str(args, "id")?;
        let p = self.paper(id)?;
        if args["hash"] != p["hash"] {
            bail!("附件版本已更改")
        };
        let value = value_str(args, "data")?;
        if value.len() > 10 * 1024 * 1024 {
            bail!("封面数据无效")
        };
        BASE64.decode(value)?;
        self.db.execute("INSERT INTO thumbnails(id,hash,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,data=excluded.data",params![id,p["hash"].as_str(),value])?;
        Ok(json!(true))
    }

    fn bib(&self, ids: &Value, format: &str) -> Result<String> {
        let ids = ids
            .as_array()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| anyhow!("请先选择文献"))?;
        if !["bibtex", "biblatex"].contains(&format) {
            bail!("不支持的书目格式")
        };
        let modern = format == "biblatex";
        let valid_key = Regex::new(r"^[A-Za-z0-9_.:+/-]{1,200}$")?;
        let mut output = String::new();
        let mut seen = BTreeSet::new();
        for id in ids {
            let id = id.as_str().ok_or_else(|| anyhow!("条目标识无效"))?;
            if !seen.insert(id) {
                continue;
            }
            let p = self.paper(id)?;
            if p["trashed"].as_bool().unwrap_or(false) {
                bail!("所选文献不可导出")
            };
            let key = value_str(&p, "key")?;
            if !valid_key.is_match(key) {
                bail!("引用键无效")
            };
            let title = latex(value_str(&p, "title")?);
            let journal = latex(p["journal"].as_str().unwrap_or(""));
            let year = latex(p["year"].as_str().unwrap_or(""));
            let authors = p["authors"]
                .as_str()
                .unwrap_or("")
                .split([';', '；', '\n'])
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(latex)
                .collect::<Vec<_>>()
                .join(" and ");
            let kind = if !journal.is_empty() {
                "article"
            } else {
                "misc"
            };
            output += &format!("@{kind}{{{key},\n  title = {{{{{title}}}}}");
            if !authors.is_empty() {
                output += &format!(",\n  author = {{{authors}}}")
            };
            if !journal.is_empty() {
                output += &format!(
                    ",\n  {} = {{{journal}}}",
                    if modern { "journaltitle" } else { "journal" }
                )
            };
            if !year.is_empty() {
                output += &format!(
                    ",\n  {} = {{{year}}}",
                    if modern && year.len() == 4 {
                        "date"
                    } else {
                        "year"
                    }
                )
            };
            let arxiv = p["arxiv"].as_str().unwrap_or("");
            let pmid = p["pmid"].as_str().unwrap_or("");
            if !arxiv.is_empty() {
                output += &format!(
                    ",\n  {} = {{arXiv}},\n  eprint = {{{}}}",
                    if modern {
                        "eprinttype"
                    } else {
                        "archivePrefix"
                    },
                    arxiv.replace(['{', '}', ' '], "")
                );
            } else if modern && !pmid.is_empty() {
                output += &format!(
                    ",\n  eprinttype = {{pubmed}},\n  eprint = {{{}}}",
                    pmid.replace(['{', '}', ' '], "")
                );
            }
            for field in ["doi", "url", "pmid"] {
                if modern && field == "pmid" && arxiv.is_empty() {
                    continue;
                }
                if let Some(v) = p[field].as_str().filter(|v| !v.is_empty()) {
                    output += &format!(",\n  {field} = {{{}}}", v.replace(['{', '}', ' '], ""))
                }
            }
            output += "\n}\n\n";
        }
        Ok(output)
    }
    fn export(&self, op: &str, args: &Value) -> Result<Value> {
        let output = self.bib(
            args.get("ids").ok_or_else(|| anyhow!("请先选择文献"))?,
            args.get("format")
                .and_then(Value::as_str)
                .unwrap_or("bibtex"),
        )?;
        if op == "bib" || args.get("path").is_none() {
            return Ok(json!(output));
        }
        let path = Path::new(value_str(args, "path")?);
        if !path.is_absolute()
            || path.extension().and_then(|v| v.to_str()) != Some("bib")
            || inside(&self.root, path)?
        {
            bail!("导出路径无效")
        };
        fs::write(path, output)?;
        Ok(json!(true))
    }

    pub fn backup(&self, destination: &Path) -> Result<()> {
        self.copy_snapshot(destination, |_| {})
    }

    pub fn restore(source: &Path, destination: &Path) -> Result<()> {
        let _root = sync::open_checked(source, true)?;
        let _files = sync::open_checked(&source.join("files"), true)?;
        sync::database_id(&source.join("library.sqlite"))?;
        Self::read_only(source)?.stage_snapshot(destination, |_| {}, true)
    }

    // Reserve SQLite's writer slot on a second connection. The backup API needs
    // its source connection to remain readable without a write transaction.
    pub(crate) fn reserve_writer(&self) -> Result<Connection> {
        let guard = Connection::open_with_flags(
            self.root.join("library.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        guard.busy_timeout(std::time::Duration::ZERO)?;
        guard
            .execute_batch("BEGIN IMMEDIATE")
            .context("文献库正在写入，请结束相关任务后重试")?;
        Ok(guard)
    }

    pub(crate) fn copy_snapshot(&self, destination: &Path, progress: impl Fn(&str)) -> Result<()> {
        self.stage_snapshot(destination, progress, false)
    }

    fn stage_snapshot(
        &self,
        destination: &Path,
        progress: impl Fn(&str),
        restore: bool,
    ) -> Result<()> {
        if !destination.is_absolute() || inside(&self.root, destination)? {
            bail!("请选择文献库以外的空目录")
        }
        if destination.try_exists()?
            && (!destination.symlink_metadata()?.is_dir()
                || destination.read_dir()?.next().is_some())
        {
            bail!("请选择空目录")
        }
        let parent = destination.parent().context("目标目录无效")?;
        let stage = tempfile::Builder::new()
            .prefix(".refshelf-")
            .tempdir_in(parent)
            .context("无法在目标磁盘创建临时目录，请检查写入权限")?;
        let files = self.root.join("files");
        if files.canonicalize()? != files {
            bail!("附件目录无效")
        }
        let output = stage.path().join("files");
        fs::create_dir(&output)?;
        progress("复制文献库");
        let tx = self.db.unchecked_transaction()?;
        let count: i64 = tx.query_row("SELECT count(*) FROM papers", [], |r| r.get(0))?;
        // read_paper hides the hash of placeholders. Check the raw registration
        // before paper_files can skip a damaged PDF record with zero pages.
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM papers WHERE typeof(pages)<>'integer'
             OR pages<0 OR (pages=0 AND hash IS NOT ('ref:' || id)))",
            [],
            |row| row.get::<_, bool>(0),
        )? {
            bail!("文献库中的 PDF 页数或占位记录无效")
        }
        let mut copy = Connection::open(stage.path().join("library.sqlite"))?;
        Backup::new(&tx, &mut copy)?.run_to_completion(
            100,
            std::time::Duration::from_millis(10),
            None,
        )?;
        drop(copy);
        progress("复制原件");
        let attachments = self.paper_files()?;
        for name in &attachments {
            let attachment = files.join(name);
            let meta = attachment.symlink_metadata().context("找不到库内原件")?;
            if !meta.is_file() || meta.len() > MAX_PDF_BYTES as u64 {
                bail!("库内原件无效")
            }
            let mut copy = fs::File::create_new(output.join(name))?;
            let mut input = if restore {
                sync::open_checked(&attachment, false)?.0
            } else {
                fs::File::open(attachment)?
            };
            std::io::copy(&mut input, &mut copy)?;
            copy.sync_all()?;
        }
        tx.commit()?;
        progress("校验数据库和原件");
        let checked = Self::read_only(stage.path())?;
        let integrity: String = checked
            .db
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        let copied: i64 = checked
            .db
            .query_row("SELECT count(*) FROM papers", [], |r| r.get(0))?;
        if integrity != "ok" || count != copied || checked.paper_files()? != attachments {
            bail!("文献库副本校验失败")
        }
        for entry in attachments {
            let id = entry.strip_suffix(".pdf").unwrap();
            let bytes = checked.pdf(id)?;
            if restore && crate::index::page_count(&bytes)? != checked.paper(id)?["pages"] {
                bail!("备份中的 PDF 页数不符")
            }
        }
        drop(checked);
        if restore {
            let staged = Self::open(stage.path(), false)?;
            staged.detach_sync()?;
            staged.snapshot()?;
        }

        // Never remove a populated destination, even if it changed during the copy.
        let existed = destination.try_exists()?;
        if existed {
            sync::open_checked(destination, true)?;
            fs::remove_dir(destination).context("目标目录必须为空且可写")?;
        }
        if let Err(error) = fs::rename(stage.path(), destination) {
            if existed {
                let _ = fs::create_dir(destination);
            }
            return Err(error.into());
        }
        let _ = stage.keep();
        Ok(())
    }

    pub(crate) fn paper_files(&self) -> Result<Vec<String>> {
        let mut statement = self
            .db
            .prepare("SELECT id FROM papers WHERE pages>0 ORDER BY id")?;
        let ids = statement.query_map([], |r| r.get::<_, String>(0))?;
        ids.map(|id| {
            let id = id?;
            valid_uuid(&id)?;
            Ok(format!("{id}.pdf"))
        })
        .collect()
    }
}

fn table_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db
        .query_row(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
            [name],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}
fn value_str<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{key} 无效"))
}
fn clean(value: &str, max: usize) -> Result<String> {
    if value.contains('\0') || value.chars().count() > max {
        bail!("文本字段无效")
    };
    Ok(value.trim().into())
}
fn parse_object(value: &str) -> Result<Map<String, Value>> {
    serde_json::from_str::<Value>(value)?
        .as_object()
        .cloned()
        .ok_or_else(|| anyhow!("书目数据损坏"))
}
fn valid_uuid(value: &str) -> Result<()> {
    Uuid::parse_str(value)
        .map(|_| ())
        .map_err(|_| anyhow!("条目标识无效"))
}
fn string_array(value: &Value) -> Result<Vec<String>> {
    let values = value.as_array().ok_or_else(|| anyhow!("文本列表无效"))?;
    if values.len() > 1000 {
        bail!("文本列表无效")
    };
    let mut result = BTreeSet::new();
    for v in values {
        let value = clean(v.as_str().ok_or_else(|| anyhow!("文本列表无效"))?, 10_000)?;
        if !value.is_empty() {
            result.insert(value);
        }
    }
    Ok(result.into_iter().collect())
}
fn validate_marks(value: &Value, hash: &str, pages: i64) -> Result<Value> {
    let marks = value.as_array().ok_or_else(|| anyhow!("批注字段无效"))?;
    let mut ids = BTreeSet::new();
    for mark in marks {
        let id = value_str(mark, "id")?;
        if id.is_empty()
            || !ids.insert(id)
            || value_str(mark, "hash")? != hash
            || !mark["note"].is_string()
            || !mark["translation"].is_string()
        {
            bail!("批注与附件或页码不匹配")
        };
        validate_segment(mark, pages)?;
        if let Some(parts) = mark.get("segments") {
            for part in parts.as_array().ok_or_else(|| anyhow!("批注字段无效"))? {
                validate_segment(part, pages)?
            }
        }
    }
    Ok(value.clone())
}
fn validate_segment(value: &Value, pages: i64) -> Result<()> {
    let page = value["page"]
        .as_i64()
        .filter(|v| *v > 0 && *v <= pages)
        .ok_or_else(|| anyhow!("批注页码无效"))?;
    let _ = page;
    if !value["text"].is_string() {
        bail!("批注正文无效")
    };
    for b in value["boxes"]
        .as_array()
        .ok_or_else(|| anyhow!("批注位置无效"))?
    {
        let n = b
            .as_array()
            .filter(|v| v.len() == 4)
            .ok_or_else(|| anyhow!("批注位置无效"))?;
        let v = n
            .iter()
            .map(|v| v.as_f64())
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| anyhow!("批注位置无效"))?;
        if v[0] < 0.
            || v[1] < 0.
            || v[2] <= 0.
            || v[3] <= 0.
            || v[0] + v[2] > 1.0001
            || v[1] + v[3] > 1.0001
        {
            bail!("批注位置无效")
        }
    }
    Ok(())
}
fn pdf_bytes(value: &str) -> Result<Vec<u8>> {
    let bytes = BASE64.decode(value)?;
    if bytes.is_empty() || bytes.len() > MAX_PDF_BYTES || !bytes.starts_with(b"%PDF-") {
        bail!("这不是有效的 PDF")
    };
    Ok(bytes)
}
fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn check_pdf_metadata(meta: &fs::Metadata) -> Result<()> {
    if !meta.is_file() || meta.len() > MAX_PDF_BYTES as u64 {
        bail!("原件不可用")
    }
    Ok(())
}

pub(crate) fn matches_hash(file: &fs::File, size: usize, hash: &str) -> Result<bool> {
    use std::io::Read;
    if file.metadata()?.len() != size as u64 {
        return Ok(false);
    }
    let mut digest = Sha256::new();
    if std::io::copy(&mut file.take(size as u64 + 1), &mut digest)? != size as u64 {
        bail!("文件长度已变化")
    }
    Ok(format!("{:x}", digest.finalize()) == hash)
}
fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
fn normalized(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}
fn normalized_doi(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .trim_start_matches("doi:")
        .trim_start_matches("https://doi.org/")
        .into()
}
fn latex(value: &str) -> String {
    value
        .replace('\\', "\\textbackslash{}")
        .replace('&', "\\&")
        .replace('%', "\\%")
        .replace('$', "\\$")
        .replace('#', "\\#")
        .replace('_', "\\_")
        .replace('{', "\\textbraceleft{}")
        .replace('}', "\\textbraceright{}")
}
fn inside(root: &Path, path: &Path) -> Result<bool> {
    let root = root.canonicalize()?;
    let candidate = if path.exists() {
        path.canonicalize()?
    } else {
        path.parent()
            .ok_or_else(|| anyhow!("路径无效"))?
            .canonicalize()?
            .join(path.file_name().ok_or_else(|| anyhow!("路径无效"))?)
    };
    Ok(candidate.starts_with(root))
}
