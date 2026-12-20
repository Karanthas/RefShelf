use crate::{
    Store,
    attachment::Attachment,
    index, maintenance,
    system::{
        atomic_write, display_path, library_path, local_library, overlap, preferences,
        save_preferences, selected_path, shell, storage_size,
    },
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

#[cfg(feature = "agent")]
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
    open_error: Option<String>,
    file: Attachment,
    preview: bool,
    ready: bool,
    generation: u64,
    events: Option<Sender<Value>>,
    version: i64,
    #[cfg(feature = "agent")]
    grant_count: Option<usize>,
    picked: crate::import::Picks,
    queue: crate::queue::Queue,
    candidates: maintenance::Candidates,
}

impl Desktop {
    pub fn new(base: PathBuf, preview: bool, file: Attachment) -> Self {
        let opened = (|| {
            let selected = if preview {
                Some(base.join("Library"))
            } else {
                selected_path(&base, &preferences(&base)?)?
            };
            selected
                .map(|p| Store::open(&local_library(&p)?, false))
                .transpose()
        })();
        let (store, open_error) = match opened {
            Ok(store) => (store, None),
            Err(e) => (None, Some(e.to_string())),
        };
        let version = store
            .as_ref()
            .and_then(|s| data_version(s).ok())
            .unwrap_or(0);
        Self {
            base,
            store,
            open_error,
            file,
            preview,
            ready: false,
            generation: 0,
            events: None,
            version,
            #[cfg(feature = "agent")]
            grant_count: None,
            picked: Default::default(),
            queue: Default::default(),
            candidates: Default::default(),
        }
    }

    fn storage_info(&self) -> Value {
        let mut info = json!({"defaultPath":display_path(&self.base.join("Library"))});
        let prefs = if self.preview {
            Value::Null
        } else {
            preferences(&self.base).unwrap_or_default()
        };
        if let Some(store) = &self.store {
            if store.root.join("library.sqlite").is_file() && store.root.join("files").is_dir() {
                info["status"] = json!("ready");
            } else {
                info["status"] = json!("unavailable");
                info["error"] = json!("找不到文献库，请检查磁盘和目录");
            }
            info["path"] = json!(display_path(&store.root));
            info["name"] = json!(store.root.file_name().unwrap_or_default().to_string_lossy());
        } else if let Some(error) = &self.open_error {
            info["status"] = json!("unavailable");
            info["path"] = prefs
                .get("library")
                .cloned()
                .unwrap_or_else(|| info["defaultPath"].clone());
            info["error"] = json!(error);
        } else {
            info["status"] = json!("first");
        }
        for (key, field) in [("backup", "backupPath"), ("previous", "previousPath")] {
            if let Some(path) = prefs[key]
                .as_str()
                .map(Path::new)
                .filter(|p| p.is_absolute())
            {
                info[field] = json!(display_path(path));
            }
        }
        info
    }

    fn switch(&mut self, op: &str, args: &Value) -> Result<Value> {
        let restore = op == "restore";
        let create = op == "newLibrary";
        let migrate = op == "migrateLibrary";
        let source = if restore {
            let Some(path) = choose_folder("选择 RefShelf 备份", false)? else {
                return Ok(Value::Null);
            };
            Some(path)
        } else {
            None
        };
        let path = if op == "retryLibrary" {
            library_path(&self.base)?
        } else if create && args["useDefault"] == true {
            let default = self.base.join("Library");
            if !default.try_exists()? {
                fs::create_dir(&default)?;
            }
            default
        } else {
            let title = match op {
                "restore" => "选择空目录恢复",
                "migrateLibrary" => "选择空目录迁移当前库",
                "newLibrary" => "选择空目录新建文献库，原库和论文保留在原位置",
                _ => "打开文献库",
            };
            let Some(path) = choose_folder(title, restore || create || migrate)? else {
                return Ok(Value::Null);
            };
            path
        };
        if migrate {
            let current = self.store.as_ref().context("请先打开文献库")?;
            let target = local_library(&path)?;
            self.check_empty(&target)?;
            if shell(
                "shell.ps1",
                &json!({"action":"confirmMigration",
                 "source":display_path(&current.root),"target":display_path(&target)}),
            )? != true
            {
                return Ok(Value::Null);
            }
            return self.open_selected(&target, op, None);
        }
        self.open_selected(&path, op, source.as_deref())
    }

    // Only the native chooser or the host's default location supplies these paths.
    pub fn open_selected(&mut self, path: &Path, op: &str, source: Option<&Path>) -> Result<Value> {
        ensure!(!self.preview, "预览仅可操作临时副本");
        let create = op == "newLibrary";
        let target = local_library(path)?;
        let migrate = op == "migrateLibrary";
        if create || source.is_some() || migrate {
            self.check_empty(&target)?;
        }
        let _lock = crate::system::session_lock(&self.base, true)?;
        self.queue.stop();
        let result = (|| {
            let _writer = if migrate {
                let store = self.store.as_ref().context("请先打开文献库")?;
                self.progress("检查目标目录");
                ensure!(
                    library_path(&self.base)?.canonicalize()? == store.root,
                    "当前文献库已变化，请重新打开"
                );
                let guard = store.reserve_writer()?;
                drop(tempfile::tempfile_in(&target).context("目标目录不可写，请选择其他目录")?);
                #[cfg(windows)]
                crate::system::check_space(&target, storage_size(&store.root)?)?;
                store.copy_snapshot(&target, |step| self.progress(step))?;
                self.progress("打开新库");
                Some(guard)
            } else {
                if let Some(source) = source {
                    Store::restore(source, &target)?;
                }
                None
            };
            self.activate(Store::open(&target, create)?, op, source)
        })();
        if result.is_err()
            && self.ready
            && let Some(store) = &self.store
        {
            self.queue.start(&store.root);
        }
        result
    }

    fn progress(&self, stage: &str) {
        if let Some(tx) = &self.events {
            let _ = tx.send(self.event("storageprogress", json!(stage)));
        }
    }

    fn check_empty(&self, target: &Path) -> Result<()> {
        ensure!(target.read_dir()?.next().is_none(), "请选择空目录");
        if let Some(store) = &self.store {
            ensure!(!overlap(target, &store.root), "请选择文献库以外的目录");
        }
        for ancestor in target.ancestors().skip(1) {
            ensure!(
                !ancestor.join("library.sqlite").is_file(),
                "请选择文献库以外的目录"
            );
        }
        Ok(())
    }

    fn activate(&mut self, store: Store, op: &str, source: Option<&Path>) -> Result<Value> {
        let snapshot = store.call("snapshot", &json!({}), "desktop")?;
        let version = data_version(&store)?;
        let mut prefs = preferences(&self.base)?;
        if let Some(backup) = source {
            maintenance::remember(&mut prefs, backup, true);
        }
        if let Some(previous) = prefs["previous"].as_str().map(PathBuf::from)
            && prefs["libraryHistory"]
                .get(display_path(&previous))
                .is_none()
        {
            maintenance::remember(&mut prefs, &previous, false);
        }
        if let Some(current) = &self.store {
            maintenance::remember(&mut prefs, &current.root, false);
        }
        maintenance::remember(&mut prefs, &store.root, false);
        if matches!(op, "newLibrary" | "restore" | "migrateLibrary") {
            crate::bib::detach_reused_path(&self.base, &store.root)?;
        }
        if op == "migrateLibrary" {
            prefs["previous"] = json!(display_path(
                &self.store.as_ref().context("请先打开文献库")?.root
            ));
        } else if prefs["library"] != display_path(&store.root) {
            prefs.as_object_mut().unwrap().remove("previous");
        }
        prefs["library"] = json!(display_path(&store.root));
        prefs["libraryGeneration"] = json!(Uuid::new_v4().to_string());
        #[cfg(feature = "agent")]
        {
            grants(&self.base, true)?;
            self.grant_count = None;
        }
        self.file.clear(None)?;
        save_preferences(&self.base, &prefs)?;
        self.candidates.clear();
        self.picked.clear();
        self.ready = false;
        self.generation += 1;
        self.version = version;
        self.store = Some(store);
        self.open_error = None;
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
                    "storageInfo"
                        | "storageSize"
                        | "snapshot"
                        | "save"
                        | "metadataDetail"
                        | "metadataPDF"
                        | "saveMetadata"
                        | "undoMetadata"
                        | "indexPage"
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
            "skipUpdate" => {
                return maintenance::skip(
                    &self.base,
                    args["version"].as_str().context("版本无效")?,
                );
            }
            "installUpdate" => {
                return maintenance::install(
                    &self.base,
                    args["version"].as_str().context("版本无效")?,
                );
            }
            "uninstallLibraries" => {
                self.candidates = maintenance::candidates(&self.base)?;
                return Ok(json!(self.candidates.keys().collect::<Vec<_>>()));
            }
            "uninstallApp" => {
                let mut closed = None;
                let result = maintenance::uninstall(
                    &self.base,
                    &self.candidates,
                    &args["libraries"],
                    || {
                        self.queue.stop();
                        closed = self.store.take().map(|s| s.root);
                    },
                );
                if result.is_err()
                    && let Some(root) = closed
                {
                    match Store::open(&root, false) {
                        Ok(store) => {
                            if self.ready {
                                self.queue.start(&store.root);
                            }
                            self.store = Some(store);
                        }
                        Err(e) => self.open_error = Some(e.to_string()),
                    }
                }
                return result;
            }
            "storageInfo" => return Ok(self.storage_info()),
            "newLibrary" | "openLibrary" | "restore" | "retryLibrary" | "migrateLibrary" => {
                return self.switch(op, args);
            }
            #[cfg(feature = "agent")]
            "revokeAgents" => return Ok(json!(grants(&self.base, true)?)),
            #[cfg(feature = "agent")]
            "researchEnabled" => {
                let mut prefs = preferences(&self.base)?;
                let active = prefs["researchGeneration"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty());
                let Some(value) = args.get("enabled") else {
                    return Ok(json!(active));
                };
                let enabled = value.as_bool().context("开关值无效")?;
                if enabled != active {
                    if enabled {
                        prefs["researchGeneration"] = json!(Uuid::new_v4().to_string());
                    } else {
                        prefs.as_object_mut().unwrap().remove("researchGeneration");
                    }
                    save_preferences(&self.base, &prefs)?;
                }
                return Ok(json!(enabled));
            }
            "hasBackup" | "showBackup" | "showPrevious" => {
                let prefs = preferences(&self.base).unwrap_or_default();
                let key = if op == "showPrevious" {
                    "previous"
                } else {
                    "backup"
                };
                let path = prefs[key]
                    .as_str()
                    .map(Path::new)
                    .filter(|p| p.is_absolute() && p.join("library.sqlite").is_file());
                if op == "hasBackup" {
                    return Ok(json!(path.is_some()));
                }
                return shell(
                    "shell.ps1",
                    &json!({"action":"openFolderPath","path":display_path(path.context("目录不可用")?)}),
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
            "syncOpen" => {
                store.cancel_library_sync();
                store.sync_open(args, || {
                    choose_folder("选择目录，以明文共享本篇摘录、笔记和译文", true)
                })?
            }
            "syncCommit" => store.sync_commit(args)?,
            "syncDavStatus" | "syncDavTest" | "syncDavEnable" | "syncDavOpen"
            | "syncDavDisable" => store.sync_dav(op, args)?,
            "syncLibraryOpen" => store.sync_library_open(args, || {
                let title = if args["pdfs"] == true {
                    "选择可信目录，以明文共享整库题录、批注、人工校对及 PDF 原件"
                } else {
                    "选择可信目录，以明文共享整库题录、批注和人工校对"
                };
                choose_folder(title, true)
            })?,
            "syncPDFStep" => store.sync_pdf_step(args)?,
            "syncLibraryClose" => store.sync_library_close(args)?,
            "syncLibraryCommit" => store.sync_library_commit(args)?,
            "storageSize" => json!(storage_size(&store.root)?),
            "copy" => {
                let text = args["text"].as_str().context("复制内容无效")?;
                shell("shell.ps1", &json!({"action":"copy","text":text}))?
            }
            "ready" => {
                self.ready = true;
                self.queue.start(&store.root);
                Value::Null
            }
            "snapshot" | "position" | "thumbnail" | "save" | "resolve" | "project"
            | "metadataDetail" | "saveMetadata" | "undoMetadata" => {
                store.call(op, args, "desktop")?
            }
            "metadataPDF" => {
                let paper = store.paper(id()?)?;
                ensure!(
                    paper["trashed"] == false && paper["hash"] == args["hash"],
                    "原文版本已变化"
                );
                store.call("pdf", args, "desktop")?
            }
            "indexPage" => index::indexed_page(store, args)?,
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
                if let Some(old) = prefs["backup"].as_str().map(PathBuf::from) {
                    maintenance::remember(&mut prefs, &old, true);
                }
                prefs["backup"] = json!(target);
                maintenance::remember(&mut prefs, &target, true);
                save_preferences(&self.base, &prefs)?;
                json!(true)
            }
            "showLibrary" => shell(
                "shell.ps1",
                &json!({"action":"openFolderPath","path":display_path(&store.root)}),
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
        ) || (op == "syncPDFStep" && value["complete"] == true)
        {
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
        #[cfg(feature = "agent")]
        {
            let count = grants(&self.base, false)?;
            if self.grant_count != Some(count) {
                self.grant_count = Some(count);
                let _ = tx.send(self.event("papergrants", json!(count)));
            }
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
    desktop.events = Some(tx.clone());
    let mut translation: Option<crate::translation::Translation> = None;
    let cancel = |job: Option<crate::translation::Translation>| {
        if let Some(reply) = job.and_then(|mut job| job.poll(true)) {
            let _ = tx.send(reply);
        }
    };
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
                let result = if frame["generation"] == desktop.generation
                    || frame["message"]["op"] == "storageInfo"
                {
                    let op = frame["message"]["op"].as_str().unwrap_or("");
                    if matches!(
                        op,
                        "stopTranslation"
                            | "newLibrary"
                            | "openLibrary"
                            | "retryLibrary"
                            | "migrateLibrary"
                            | "restore"
                    ) {
                        cancel(translation.take());
                    }
                    match op {
                        "checkUpdate" if !preview => {
                            let tx = tx.clone();
                            let base = desktop.base.clone();
                            std::thread::spawn(move || {
                                let mut reply =
                                    json!({"id":frame["id"],"generation":frame["generation"]});
                                match maintenance::check(
                                    &base,
                                    frame["message"]["automatic"] == true,
                                ) {
                                    Ok(value) => reply["value"] = value,
                                    Err(e) => reply["error"] = json!(e.to_string()),
                                }
                                let _ = tx.send(reply);
                            });
                            continue;
                        }
                        "storageSize" if desktop.store.is_some() => {
                            let root = desktop.store.as_ref().unwrap().root.clone();
                            let tx = tx.clone();
                            std::thread::spawn(move || {
                                let mut reply =
                                    json!({"id":frame["id"], "generation":frame["generation"]});
                                match storage_size(&root) {
                                    Ok(bytes) => reply["value"] = json!(bytes),
                                    Err(e) => reply["error"] = json!(e.to_string()),
                                }
                                let _ = tx.send(reply);
                            });
                            continue;
                        }
                        "installLocalTranslation" if preview => {
                            Err(anyhow::anyhow!("预览不能安装英中语言包"))
                        }
                        "installLocalTranslation"
                            if frame["message"].as_object().is_none_or(|m| m.len() != 1) =>
                        {
                            Err(anyhow::anyhow!("安装请求不能指定参数"))
                        }
                        "localTranslationStatus" if translation.is_some() => Ok(json!(false)),
                        "localTranslation" | "installLocalTranslation"
                            if translation.as_ref().is_some_and(|job| job.installing()) =>
                        {
                            Err(anyhow::anyhow!("正在准备英中语言包"))
                        }
                        "localTranslation"
                        | "localTranslationStatus"
                        | "installLocalTranslation" => {
                            cancel(translation.take());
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
                let exit = matches!(
                    frame["message"]["op"].as_str(),
                    Some("installUpdate" | "uninstallApp")
                ) && matches!(&result, Ok(Value::Bool(true)));
                match result {
                    Ok(value) => reply["value"] = value,
                    Err(e) => reply["error"] = json!(e.to_string()),
                }
                if tx.send(reply).is_err() {
                    break;
                }
                if exit {
                    let _ = tx.send(json!({"event":"exit"}));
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
    cancel(translation);
    desktop.queue.stop();
    let _ = desktop.file.clear(None);
}
