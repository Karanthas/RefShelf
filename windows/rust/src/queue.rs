use crate::{Store, index};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};

type Request = Option<(String, u32)>;
const STOPPED: &str = "索引已停止";
const PAUSED: &str = "索引已暂停";
const PRIORITY: &str = "优先处理阅读页";
const CHANGED: &str = "文献版本已更新";

fn paper_version(store: &Store, id: &str) -> Result<(String, i64, u32)> {
    let paper = store.paper(id)?;
    Ok((
        paper["hash"].as_str().context("缺少附件版本")?.into(),
        paper["version"].as_i64().context("缺少文献版本")?,
        paper["pages"].as_u64().context("缺少页数")? as u32,
    ))
}

fn run_document<F>(
    store: &Store,
    id: &str,
    first: u32,
    check: F,
    priority: &Mutex<Request>,
) -> Result<()>
where
    F: Fn() -> Result<()>,
{
    let (hash, version, pages) = paper_version(store, id)?;
    ensure!(first >= 1 && first <= pages, "页码无效");
    let requested = std::iter::once(first)
        .chain((1..=pages).filter(|page| *page != first))
        .collect::<Vec<_>>();
    let guarded = || {
        check()?;
        let current = paper_version(store, id)?;
        ensure!(current.0 == hash && current.1 == version, CHANGED);
        Ok(())
    };
    // Idle poll requests for the page just written or about to start coalesce here.
    // Only stop, pause and version guards can interrupt an in-flight extraction.
    let mut previous = 0;
    let before_page = |page| {
        let mut request = priority.lock().unwrap();
        if let Some((paper, wanted)) = request.as_ref() {
            ensure!(
                paper == id && (*wanted == previous || *wanted == page),
                PRIORITY
            );
            *request = None;
        }
        previous = page;
        Ok(())
    };
    match index::process_pages(store, id, &requested, guarded, before_page) {
        Ok(()) => Ok(()),
        Err(error)
            if matches!(
                error.to_string().as_str(),
                STOPPED | PAUSED | PRIORITY | CHANGED
            ) =>
        {
            Err(error)
        }
        Err(error) => {
            let current = paper_version(store, id)?;
            if current.0 == hash && current.1 == version {
                index::fail_pages(store, id, &requested, &error.to_string())?;
            }
            Ok(())
        }
    }
}

#[derive(Default)]
pub struct Queue {
    tx: Option<mpsc::Sender<()>>,
    handle: Option<thread::JoinHandle<()>>,
    stop: Arc<AtomicBool>,
    failure: Arc<Mutex<Option<String>>>,
    preferred: Arc<Mutex<Option<(String, u32)>>>,
}

impl Queue {
    pub fn start(&mut self, root: &Path) {
        self.stop();
        self.stop.store(false, Ordering::Release);
        *self.failure.lock().unwrap() = None;
        *self.preferred.lock().unwrap() = None;
        let stop = self.stop.clone();
        let failure = self.failure.clone();
        let priority = self.preferred.clone();
        let path = root.to_owned();
        let (tx, rx) = mpsc::channel::<()>();
        self.tx = Some(tx);
        self.handle = Some(thread::spawn(move || {
            let step = |store: &Store, preferred: Request| -> Result<bool> {
                let next = index::call(store, "nextPage", &json!({}))?;
                if next.is_null() {
                    return Ok(false);
                }
                let (id, page) = if let Some(item) = preferred {
                    item
                } else {
                    (
                        next["id"].as_str().context("缺少文献")?.into(),
                        next["page"].as_u64().context("缺少页码")? as u32,
                    )
                };
                let check = || {
                    ensure!(!stop.load(Ordering::Acquire), STOPPED);
                    let paused: String = store.db.query_row(
                        "SELECT value FROM store_settings WHERE key='paused'",
                        [],
                        |row| row.get(0),
                    )?;
                    ensure!(paused != "1", PAUSED);
                    Ok(())
                };
                run_document(store, &id, page, check, &priority)?;
                Ok(true)
            };
            let mut store = None;
            while rx.recv().is_ok() {
                if stop.load(Ordering::Acquire) {
                    return;
                }
                if store.is_none() {
                    match Store::open(&path, false) {
                        Ok(db) => store = Some(db),
                        Err(e) => {
                            *failure.lock().unwrap() = Some(e.to_string());
                            break;
                        }
                    }
                }
                *failure.lock().unwrap() = None;
                loop {
                    if stop.load(Ordering::Acquire) {
                        return;
                    }
                    while rx.try_recv().is_ok() {}
                    let preferred = priority.lock().unwrap().take();
                    match step(store.as_ref().unwrap(), preferred) {
                        Ok(true) => {}
                        Ok(false) => break,
                        Err(e) if e.to_string() == STOPPED => return,
                        Err(e) if e.to_string() == PAUSED => break,
                        Err(e) if matches!(e.to_string().as_str(), PRIORITY | CHANGED) => continue,
                        Err(e) => {
                            *failure.lock().unwrap() = Some(e.to_string());
                            break;
                        }
                    }
                }
            }
        }));
        self.wake()
    }
    pub fn error(&self) -> Option<String> {
        self.failure.lock().unwrap().clone()
    }
    pub fn prefer(&self, id: &str, page: u32) {
        let mut pending = self.preferred.lock().unwrap();
        if pending
            .as_ref()
            .is_some_and(|(paper, p)| paper == id && *p == page)
        {
            return;
        }
        *pending = Some((id.into(), page));
        self.wake();
    }
    pub fn wake(&self) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(());
        }
    }
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for Queue {
    fn drop(&mut self) {
        self.stop()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
    use tempfile::tempdir;

    #[test]
    fn bad_document_is_failed_once_and_queue_can_advance() -> Result<()> {
        let root = tempdir()?;
        let store = Store::open(&root.path().join("Library"), true)?;
        for name in ["Broken A.pdf", "Broken B.pdf"] {
            store.call(
                "importPDF",
                &json!({"name":name,"bytes":BASE64.encode(b"%PDF-broken"),"pages":2,"metadata":{"title":name}}),
                "desktop:import",
            )?;
        }
        let first = index::call(&store, "nextPage", &json!({}))?;
        let first_id = first["id"].as_str().unwrap().to_owned();
        assert!(run_document(&store, &first_id, 1, || Ok(()), &Mutex::default()).is_ok());
        let next = index::call(&store, "nextPage", &json!({}))?;
        assert_ne!(next["id"], first_id);
        assert_eq!(index::call(&store, "progress", &json!({}))?["failed"], 2);
        Ok(())
    }
}
