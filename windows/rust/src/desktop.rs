use crate::{
    Store,
    attachment::Attachment,
    index,
    system::{atomic_write, library_path, preferences, shell},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::mpsc::{Receiver, RecvTimeoutError, Sender},
    time::{Duration, Instant},
};
use url::Url;
use uuid::Uuid;

pub fn validate_link(raw: &str) -> Result<Value> {
    ensure!(raw.len() <= 24576, "链接过长");
    let url = Url::parse(raw)?;
    ensure!(
        url.scheme() == "refshelf"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.fragment().is_none(),
        "链接无效"
    );
    if url.host_str() == Some("import") {
        ensure!(
            matches!(url.path(), "" | "/") && url.query().is_some(),
            "收录链接无效"
        );
        return Ok(json!({"web":raw}));
    }
    let path = url
        .path()
        .trim_start_matches('/')
        .split('/')
        .collect::<Vec<_>>();
    ensure!(
        url.host_str() == Some("open")
            && path.len() == 3
            && path[1].len() == 64
            && path[1].bytes().all(|c| c.is_ascii_hexdigit()),
        "链接无效"
    );
    let id = Uuid::parse_str(path[0])?.to_string().to_ascii_uppercase();
    let page = path[2].parse::<u32>()?;
    ensure!(page > 0 && page < 1_000_000, "页码无效");
    let mut hit = json!({"id":id,"hash":path[1].to_ascii_lowercase(),"page":page});
    if let Some(query) = url.query() {
        let b = query
            .split(',')
            .map(str::parse::<f64>)
            .collect::<Result<Vec<_>, _>>()?;
        ensure!(
            b.len() == 4
                && b[0] >= 0.
                && b[1] >= 0.
                && b[2] > 0.
                && b[3] > 0.
                && b[0] + b[2] <= 1.0001
                && b[1] + b[3] <= 1.0001,
            "位置无效"
        );
        hit["box"] = json!(b)
    }
    Ok(hit)
}

pub fn forward(base: &Path, link: Option<&str>) -> Result<()> {
    let folder = base.join("Links");
    fs::create_dir_all(&folder)?;
    atomic_write(
        &folder.join(format!("{}.link", Uuid::new_v4())),
        link.unwrap_or("").as_bytes(),
    )
}

fn grants(base: &Path, revoke: bool) -> Result<usize> {
    let dir = base.join("Agent");
    if !dir.exists() {
        return Ok(0);
    }
    let mut n = 0;
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.extension().is_some_and(|x| x == "grant") && path.symlink_metadata()?.is_file() {
            let expired = path
                .metadata()?
                .modified()?
                .elapsed()
                .is_ok_and(|age| age.as_secs() >= 600);
            if !expired {
                n += 1;
            }
            if revoke || expired {
                match fs::remove_file(path) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                    _ => {}
                }
            }
        }
    }
    Ok(n)
}

fn choose_folder(title: &str, create: bool) -> Result<Option<PathBuf>> {
    Ok(shell(
        "shell.ps1",
        &json!({"action":"openFolder","title":title,"create":create}),
    )?
    .as_str()
    .filter(|s| !s.is_empty())
    .map(PathBuf::from))
}

fn data_version(store: &Store) -> Result<i64> {
    Ok(store
        .db
        .pragma_query_value(None, "data_version", |r| r.get(0))?)
}

pub struct Desktop {
    base: PathBuf,
    store: Option<Store>,
    file: Attachment,
    preview: bool,
    ready: bool,
    generation: u64,
    version: i64,
    grant_count: Option<usize>,
    picked: crate::import::Picks,
    queue: crate::queue::Queue,
}

impl Desktop {
    pub fn new(base: PathBuf, preview: bool, file: Attachment) -> Self {
        let store = if !base.join("Preferences/host.json").exists()
            && !base.join("Library/library.sqlite").exists()
            && !preview
        {
            Store::open(&base.join("Library"), true)
        } else {
            library_path(&base).and_then(|path| Store::open(&path, false))
        }
        .ok();
        let version = store
            .as_ref()
            .and_then(|s| data_version(s).ok())
            .unwrap_or(0);
        Self {
            base,
            store,
            file,
            preview,
            ready: false,
            generation: 0,
            version,
            grant_count: None,
            picked: Default::default(),
            queue: Default::default(),
        }
    }

    fn switch(&mut self, op: &str) -> Result<Value> {
        let restore = op == "restore";
        let create = op == "newLibrary";
        let source = if restore {
            let Some(path) = choose_folder("选择 RefShelf 备份", false)? else {
                return Ok(Value::Null);
            };
            Some(path)
        } else {
            None
        };
        let title = match op {
            "restore" => "选择空目录恢复",
            "newLibrary" => "新建文献库",
            _ => "打开文献库",
        };
        let Some(path) = choose_folder(title, restore || create)? else {
            return Ok(Value::Null);
        };
        let target = path.canonicalize()?;
        if restore || create {
            ensure!(target.read_dir()?.next().is_none(), "请选择空目录");
            if let Some(store) = &self.store {
                ensure!(!target.starts_with(&store.root), "请选择文献库以外的目录");
            }
        }
        if let Some(source) = source {
            Store::restore(&source, &target)?;
        }
        let store = Store::open(&target, create)?;
        let snapshot = store.call("snapshot", &json!({}), "desktop")?;
        let version = data_version(&store)?;
        let mut prefs = preferences(&self.base).unwrap_or_else(|_| json!({}));
        prefs["library"] = json!(path);
        self.queue.stop();
        grants(&self.base, true)?;
        atomic_write(
            &self.base.join("Preferences/host.json"),
            &serde_json::to_vec(&prefs)?,
        )?;
        self.file.clear(None)?;
        self.picked.clear();
        self.ready = false;
        self.grant_count = None;
        self.generation += 1;
        self.version = version;
        self.store = Some(store);
        Ok(snapshot)
    }

    pub fn call(&mut self, args: &Value) -> Result<Value> {
        let op = args["op"].as_str().context("操作无效")?;
        for key in [
            "path",
            "file",
            "source",
            "sourcePath",
            "destination",
            "target",
            "directory",
        ] {
            ensure!(args.get(key).is_none(), "网页不能指定本机路径");
        }
        if self.preview {
            if op == "hasBackup" {
                return Ok(json!(false));
            }
            if op == "bibSync" {
                return Ok(json!([]));
            }
            ensure!(
                matches!(
                    op,
                    "snapshot"
                        | "save"
                        | "pdfTicket"
                        | "closePDF"
                        | "ready"
                        | "position"
                        | "thumbnail"
                        | "page"
                        | "search"
                        | "progress"
                        | "retry"
                        | "pause"
                        | "correct"
                        | "outline"
                        | "copy"
                        | "ocrPage"
                ),
                "预览仅可操作临时副本"
            );
        }
        match op {
            "newLibrary" | "openLibrary" | "restore" => return self.switch(op),
            "revokeAgents" => return Ok(json!(grants(&self.base, true)?)),
            "hasBackup" | "showBackup" => {
                let prefs = preferences(&self.base).unwrap_or_default();
                let path = prefs["backup"]
                    .as_str()
                    .map(Path::new)
                    .filter(|p| p.is_absolute() && p.join("library.sqlite").is_file());
                if op == "hasBackup" {
                    return Ok(json!(path.is_some()));
                }
                return shell(
                    "shell.ps1",
                    &json!({"action":"openFolderPath","path":path.context("备份不可用")?}),
                );
            }
            _ => {}
        }
        let store = self
            .store
            .as_ref()
            .context("无法打开文献库，请重新选择或恢复备份")?;
        let id = || args["id"].as_str().context("文献 ID 无效");
        let value = match op {
            "copy" => {
                let text = args["text"].as_str().context("复制内容无效")?;
                shell("shell.ps1", &json!({"action":"copy","text":text}))?
            }
            "ready" => {
                self.ready = true;
                self.queue.start(&store.root);
                Value::Null
            }
            "snapshot" | "position" | "thumbnail" | "save" | "resolve" | "project" => {
                store.call(op, args, "desktop")?
            }
            "pdfTicket" => {
                self.file
                    .issue(store, id()?, args["hash"].as_str().context("缺少附件版本")?)?
            }
            "closePDF" => {
                self.file
                    .clear(Some(args["token"].as_str().context("缺少令牌")?))?;
                Value::Null
            }
            "search" | "outline" | "progress" | "correct" | "pause" | "retry" | "page" => {
                let mut result = index::call(store, op, args)?;
                if op == "page" && result["pending"] == true {
                    self.queue
                        .prefer(id()?, args["page"].as_u64().unwrap_or(0) as u32);
                }
                if op == "progress"
                    && let Some(error) = self.queue.error()
                {
                    result["error"] = error.into()
                }
                result
            }
            "backup" => {
                let Some(target) = choose_folder("选择空目录保存备份", true)? else {
                    return Ok(Value::Null);
                };
                store.backup(&target)?;
                let mut prefs = preferences(&self.base)?;
                prefs["backup"] = json!(target);
                atomic_write(
                    &self.base.join("Preferences/host.json"),
                    &serde_json::to_vec(&prefs)?,
                )?;
                json!(true)
            }
            "showLibrary" => shell(
                "shell.ps1",
                &json!({"action":"openFolderPath","path":store.root}),
            )?,
            "original" | "reveal" => {
                store.pdf(id()?)?;
                let path = store.root.join("files").join(format!("{}.pdf", id()?));
                shell(
                    "shell.ps1",
                    &json!({"action":if op=="original"{"open"}else{"reveal"},"path":path}),
                )?
            }
            _ => crate::writing::call(store, &self.base, &mut self.picked, op, args)?,
        };
        if matches!(
            op,
            "pause" | "retry" | "save" | "resolve" | "importPDF" | "attachPDF" | "commitReferences"
        ) {
            self.queue.wake();
        }
        Ok(value)
    }

    fn event(&self, name: &str, detail: Value) -> Value {
        json!({"event":name,"detail":detail,"generation":self.generation})
    }
    fn poll(&mut self, tx: &Sender<Value>) -> Result<()> {
        if !self.ready {
            return Ok(());
        }
        let Some(store) = self.store.as_ref() else {
            return Ok(());
        };
        let version = data_version(store)?;
        if self.version != version {
            self.version = version;
            let _ = tx.send(self.event("paperchanged", Value::Null));
            self.queue.wake();
        }
        let count = grants(&self.base, false)?;
        if self.grant_count != Some(count) {
            self.grant_count = Some(count);
            let _ = tx.send(self.event("papergrants", json!(count)));
        }
        let Ok(links) = self.base.join("Links").read_dir() else {
            return Ok(());
        };
        for item in links.take(16) {
            let path = item?.path();
            if path.extension().is_none_or(|s| s != "link") || !path.symlink_metadata()?.is_file() {
                continue;
            }
            let raw = fs::read_to_string(&path)?;
            fs::remove_file(&path)?;
            let _ = tx.send(self.event("activate", Value::Null));
            if raw.is_empty() {
                continue;
            }
            let Ok(hit) = validate_link(&raw) else {
                continue;
            };
            if hit["web"].is_string() {
                let _ = tx.send(self.event("webLink", hit["web"].clone()));
            } else {
                let _ = tx.send(self.event("paperhit", hit));
            }
        }
        Ok(())
    }
}

pub fn run(base: PathBuf, preview: bool, file: Attachment, rx: Receiver<Value>, tx: Sender<Value>) {
    let mut desktop = Desktop::new(base, preview, file);
    let mut translation: Option<crate::translation::Translation> = None;
    let mut last = Instant::now();
    loop {
        if let Some(reply) = translation.as_mut().and_then(|job| job.poll(false)) {
            translation = None;
            if tx.send(reply).is_err() {
                break;
            }
        }
        match rx.recv_timeout(Duration::from_millis(if translation.is_some() {
            80
        } else {
            500
        })) {
            Ok(Value::Null) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(frame) => {
                if let Some(url) = frame["external"].as_str() {
                    if !preview && crate::network::safe_url(url).is_ok() {
                        let _ = shell("shell.ps1", &json!({"action":"openSource","url":url}));
                    }
                    continue;
                }
                let result = if frame["generation"] == desktop.generation {
                    let op = frame["message"]["op"].as_str().unwrap_or("");
                    if matches!(
                        op,
                        "localTranslation"
                            | "localTranslationStatus"
                            | "stopTranslation"
                            | "newLibrary"
                            | "openLibrary"
                            | "restore"
                    ) && let Some(reply) = translation.take().and_then(|mut job| job.poll(true))
                    {
                        let _ = tx.send(reply);
                    }
                    match op {
                        "localTranslation" | "localTranslationStatus" => {
                            match crate::translation::Translation::start(&frame) {
                                Ok(job) => {
                                    translation = Some(job);
                                    continue;
                                }
                                Err(_) if op == "localTranslationStatus" => Ok(json!(false)),
                                Err(e) => Err(e),
                            }
                        }
                        "stopTranslation" => Ok(Value::Null),
                        _ => desktop.call(&frame["message"]),
                    }
                } else {
                    Err(anyhow::anyhow!("文献库已切换"))
                };
                let mut reply = json!({"id":frame["id"],"generation":desktop.generation});
                match result {
                    Ok(value) => reply["value"] = value,
                    Err(e) => reply["error"] = json!(e.to_string()),
                }
                if tx.send(reply).is_err() {
                    break;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        if last.elapsed() >= Duration::from_millis(500) {
            let _ = desktop.poll(&tx);
            last = Instant::now();
        }
    }
    if let Some(mut job) = translation {
        job.poll(true);
    }
    desktop.queue.stop();
    let _ = desktop.file.clear(None);
}
