use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use refshelf::Store;
use serde_json::{Value, json};
use std::{env, fs, path::Path};

fn run(store: &Store, shared: &Path, request: &Value) -> Result<Value> {
    let snapshot = store.call("snapshot", &json!({}), "desktop")?;
    let library = &snapshot["libraryID"];
    if request["op"] == "snapshot" {
        return Ok(snapshot);
    }
    if request["op"] == "recover" || request["op"] == "crossRecover" {
        let cross = request["op"] == "crossRecover";
        let backup = shared.with_file_name(if cross {
            "MacRebackup"
        } else {
            "WindowsBackup"
        });
        let target = shared.with_file_name(if cross {
            "WindowsCross"
        } else {
            "WindowsRestored"
        });
        if !cross {
            store.backup(&backup)?;
        }
        fs::create_dir(&target)?;
        Store::restore(&backup, &target)?;
        let restored = Store::open(&target, false)?;
        if !cross {
            restored.backup(&shared.with_file_name("WindowsRebackup"))?;
        }
        let snapshot = restored.call("snapshot", &json!({}), "desktop")?;
        ensure!(
            cfg!(all(not(windows), debug_assertions)),
            "仅供本机隔离测试"
        );
        let status =
            restored.sync_dav("syncDavStatus", &json!({"libraryID":snapshot["libraryID"]}))?;
        ensure!(
            status.is_null() && snapshot["librarySync"]["paired"] != true,
            "恢复继承了同步配置"
        );
        if cross {
            return Ok(snapshot);
        }
        return Ok(json!({"snapshot":snapshot,"status":status}));
    }
    let dav = request["op"] == "dav";
    if dav || request["op"] == "transfer" {
        let args = json!({"libraryID":library});
        let open = if dav {
            ensure!(
                cfg!(all(not(windows), debug_assertions)),
                "仅供本机隔离测试"
            );
            let open=store.sync_dav("syncDavTest",&json!({"libraryID":library,"url":request["url"],"username":request["username"],"password":request["password"],"pdfs":request["pdfs"]}))?;
            if request["enable"] == true {
                store.sync_dav(
                    "syncDavEnable",
                    &json!({"libraryID":library,"ticket":open["ticket"]}),
                )?;
            }
            open
        } else {
            store.sync_library_open(&json!({"libraryID":library,"pdfs":true}), || {
                Ok(Some(shared.to_owned()))
            })?
        };
        let mut steps = vec![];
        let mut step = |key: &str, ticket: &Value| -> Result<()> {
            if let Some(ids) = request[key].as_array() {
                for id in ids {
                    steps
                        .push(store.sync_pdf_step(
                            &json!({"libraryID":library,"ticket":ticket,"id":id}),
                        )?);
                }
            }
            Ok(())
        };
        step("up", &open["ticket"])?;
        let mut reply = json!({});
        if let Some(mut args) = request.get("commit").cloned() {
            args["ticket"] = open["ticket"].clone();
            args["libraryID"] = library.clone();
            args["pdfs"] = json!(!dav || request["pdfs"] == true);
            reply["result"] = store.sync_library_commit(&args)?;
        }
        step("down", &reply["result"]["pdfTicket"])?;
        if dav {
            let token = reply["result"].get("pdfTicket").unwrap_or(&open["ticket"]);
            store.sync_library_close(&json!({"libraryID":library,"ticket":token}))?;
            if request["disable"] == true {
                let other = Store::open(&store.root, false)?;
                let id = other.call("snapshot", &json!({}), "desktop")?["libraryID"].clone();
                let session = other.sync_dav("syncDavOpen", &json!({"libraryID":id}))?;
                other.sync_library_close(&json!({"libraryID":id,"ticket":session["ticket"]}))?;
                other.sync_dav("syncDavDisable", &json!({"libraryID":id}))?;
                ensure!(
                    store.sync_dav("syncDavOpen", &args).is_err(),
                    "停用后不应允许打开"
                );
            }
            reply["status"] = store.sync_dav("syncDavStatus", &args)?;
        }
        reply["open"] = open;
        reply["steps"] = json!(steps);
        reply["snapshot"] = store.call("snapshot", &json!({}), "desktop")?;
        return Ok(reply);
    }
    if request["op"] == "library" {
        let mut result = store.sync_library_open(&json!({"libraryID":library}), || {
            Ok(Some(shared.to_owned()))
        })?;
        if let Some(mut args) = request.get("commit").cloned() {
            args["ticket"] = result["ticket"].take();
            args["libraryID"] = library.clone();
            result = store.sync_library_commit(&args)?;
        }
        result["snapshot"] = store.call("snapshot", &json!({}), "desktop")?;
        return Ok(result);
    }
    let id = request
        .get("id")
        .unwrap_or(&snapshot["papers"][0]["id"])
        .as_str()
        .context("缺少样例")?;
    let mut paper = store.paper(id)?;
    match request["op"].as_str() {
        Some("read") => Ok(paper),
        Some("change") => {
            if let Some(project) = request.get("project") {
                store.call("project", &json!({"name":project}), "desktop")?;
            }
            for (key, value) in request["patch"].as_object().context("缺少修改字段")? {
                paper[key] = value.clone();
            }
            store.call("save", &json!({"paper":paper}), "desktop")
        }
        Some("edit") => {
            for field in ["note", "translation"] {
                if let Some(text) = request[field].as_str() {
                    paper["marks"][0][field] = json!(text);
                }
            }
            store.call("save", &json!({"paper":paper}), "desktop")
        }
        Some("sync" | "stale") => {
            let opened = store.sync_open(
                &json!({"libraryID":library, "id":id,
                "hash":paper["hash"], "version":paper["version"]}),
                || Ok(Some(shared.to_owned())),
            )?;
            let marks = if request["op"] == "stale" {
                let mut newer = paper.clone();
                newer["marks"][0]["note"] = json!("newer");
                store.call("save", &json!({"paper":newer}), "desktop")?;
                Some(&paper["marks"])
            } else {
                request.get("marks")
            };
            if let Some(marks) = marks {
                let mut result = store.sync_commit(&json!({"libraryID":library,
                    "ticket":opened["ticket"], "marks":marks}))?;
                result["paper"] = store.paper(id)?;
                return Ok(result);
            }
            Ok(json!({"base":opened["base"], "remote":opened["remote"], "paper":paper}))
        }
        _ => bail!("不支持的样例操作"),
    }
}

#[cfg(all(not(windows), debug_assertions))]
#[test]
fn dav_status() -> Result<()> {
    use refshelf::{attachment::Attachment, desktop::Desktop};
    let temp = tempfile::tempdir()?;
    let mut app = Desktop::new(temp.path().to_owned(), false, Attachment::default());
    let path = temp.path().join("library");
    fs::create_dir(&path)?;
    app.open_selected(&path, "newLibrary", None)?;
    let library = app.call(&json!({"op":"snapshot"}))?["libraryID"].clone();
    let result = app.call(&json!({"op":"syncDavStatus","libraryID":library}));
    assert!(
        matches!(result, Ok(Value::Null)),
        "expected offline unconfigured status, got {result:?}"
    );
    assert!(
        app.call(&json!({"op":"syncDavOpen","libraryID":library,"url":"https://example.invalid/"}))
            .is_err()
    );
    assert!(
        app.call(&json!({"op":"syncDavStatus","libraryID":"old"}))
            .is_err()
    );
    assert!(
        app.call(&json!({"op":"syncDavEnable","libraryID":library,"ticket":"old"}))
            .is_err()
    );
    Ok(())
}

#[cfg(all(not(windows), debug_assertions))]
#[test]
fn dav_exchange() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::open(&temp.path().join("library"), true)?;
    for url in [
        "http://nas/dir",
        "https://nas/",
        "https://test@nas/dir",
        "https://nas/dir?a",
        "https://nas/dir#tag",
        "https://nas/a/../dir",
        "https://nas/a%2fdir",
        "https://nas/dir//child",
        "https://nas/a\\b",
    ] {
        let error = run(
            &store,
            temp.path(),
            &json!({"op":"dav","url":url,"username":"test",
            "password":"fake","pdfs":false}),
        )
        .unwrap_err();
        assert!(
            error.to_string().contains("地址"),
            "expected rejection of ambiguous address, got {error}"
        );
    }
    Ok(())
}

#[cfg(all(not(windows), debug_assertions))]
#[test]
fn recover_snapshot() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let source = Store::open(&temp.path().join("source"), true)?;
    let target = Store::open(&temp.path().join("target"), true)?;
    let row = source.call(
        "importPDF",
        &json!({"name":"Test.pdf","pages":2,
        "bytes":STANDARD.encode(b"%PDF-1.4\n%%EOF")}),
        "desktop",
    )?;
    let preview = json!({"op":"library"});
    let mut items = run(&source, &shared, &preview)?["local"].clone();
    items[0]["marks"] = json!([{"id":"read","hash":row["paper"]["hash"],"page":1,"text":"line",
        "boxes":[[0.1,0.3,0.25,0.1]],"note":"saved","translation":"译文",
        "segments":[{"page":2,"text":"next","boxes":[[0.2,0.2,0.25,0.1]]}]}]);
    items[0]["corrections"] = json!([{"page":2,"raw":"ocr","text":"edit","box":[0,0,0.5,0.1]}]);
    let commit = |push: Value| json!({"op":"library","commit":{"items":items,"push":push,"projects":[],"pushProjects":[]}});
    run(&source, &shared, &commit(json!([row["id"]])))?;
    run(&target, &shared, &commit(json!([])))?;
    let result = run(&target, &shared, &json!({"op":"recover"}))?;
    assert_eq!(
        result["snapshot"]["librarySync"]["paired"], false,
        "recovered library retained pairing"
    );
    assert_eq!(result["snapshot"]["papers"][0]["pendingPDF"], true);
    let backup = temp.path().join("WindowsBackup");
    let restored = temp.path().join("WindowsRestored");
    assert!(Store::restore(&backup, &restored).is_err());
    for store in [&target, &Store::read_only(&backup)?] {
        assert_eq!(
            run(store, &shared, &json!({"op":"snapshot"}))?["librarySync"]["paired"],
            true
        );
    }
    let again = temp.path().join("Again");
    Store::restore(&restored, &again)?;
    for path in [restored, again] {
        let copy = Store::open(&path, false)?;
        let preserved: String =
            copy.db
                .query_row("SELECT data FROM sync_library_base", [], |r| r.get(0))?;
        assert_eq!(
            serde_json::from_str::<Value>(&preserved)?,
            items[0],
            "recovery must retain a full portable record"
        );
        let fresh = run(&copy, &shared, &preview)?;
        assert_eq!(fresh["first"], true);
        assert_eq!(fresh["base"], json!([]));
        assert_eq!(fresh["local"], items);
    }
    Ok(())
}

#[test]
fn transfer_upload() -> Result<()> {
    use sha2::{Digest, Sha256};
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("Windows");
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let store = Store::open(&root, true)?;
    let mut bytes = b"%PDF-1.4\n".to_vec();
    let chunk = 4 * 1024 * 1024;
    bytes.resize(chunk, b' ');
    bytes.extend_from_slice(b"%%EOF");
    let row = store.call(
        "importPDF",
        &json!({"name":"Test.pdf","pages":1,"bytes":STANDARD.encode(&bytes)}),
        "desktop",
    )?;
    let id = &row["id"];
    let preview = json!({"op":"transfer"});
    let result = run(&store, &shared, &preview);
    assert!(
        result.is_ok(),
        "expected a PDF transfer preview, got {result:?}"
    );
    let open = &result?["open"];
    assert_eq!(open["pdfs"]["sameVolume"], true);
    let jobs = &open["pdfs"]["jobs"];
    assert_eq!(jobs[0]["direction"], "upload");
    assert_eq!(jobs[0]["size"], bytes.len());
    assert_eq!(shared.read_dir()?.count(), 0);
    let commit = json!({"items":open["local"],"push":[id],"projects":[],"pushProjects":[]});
    assert!(run(&store, &shared, &json!({"op":"transfer","commit":commit})).is_err());
    let step = json!({"op":"transfer","up":[id]});
    let partial = run(&store, &shared, &step)?;
    assert_eq!(partial["steps"][0], json!({"done":chunk,"complete":false}));
    let hash = row["paper"]["hash"].as_str().unwrap();
    let manifest = shared.join(format!("refshelf-pdf-{hash}.json"));
    assert!(!manifest.exists());
    drop(store);
    let store = Store::open(&root, false)?;
    let done = run(
        &store,
        &shared,
        &json!({"op":"transfer","up":[id],"commit":commit}),
    )?;
    assert_eq!(done["open"]["pdfs"]["jobs"][0]["done"], chunk);
    assert_eq!(
        done["steps"][0],
        json!({"done":bytes.len(),"complete":true})
    );
    let chunks: Vec<_> = bytes
        .chunks(chunk)
        .map(|part| format!("{:x}", Sha256::digest(part)))
        .collect();
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(manifest)?)?,
        json!({"schema":1,"hash":hash,"size":bytes.len(),"chunks":chunks})
    );
    let reopened = run(&store, &shared, &preview)?;
    assert_eq!(reopened["open"]["pdfs"]["jobs"], json!([]));
    Ok(())
}

#[test]
fn transfer_download() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let source = Store::open(&temp.path().join("source"), true)?;
    let destination = Store::open(&temp.path().join("destination"), true)?;
    let bytes = b"%PDF-1.4\n1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj\n2 0 obj <</Type /Pages /Count 1 /Kids [3 0 R]>> endobj\n3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200]>> endobj\ntrailer <</Root 1 0 R /Size 4>>\n%%EOF";
    let row = source.call(
        "importPDF",
        &json!({"name":"Paper.pdf","pages":1,"bytes":STANDARD.encode(bytes)}),
        "desktop",
    )?;
    let id = &row["id"];
    let preview = json!({"op":"transfer"});
    let items = &run(&source, &shared, &preview)?["open"]["local"];
    run(
        &source,
        &shared,
        &json!({"op":"library","commit":{"items":items,"push":[id],"projects":[],"pushProjects":[]}}),
    )?;
    let waiting = run(
        &destination,
        &shared,
        &json!({"op":"transfer","commit":{"items":items,"push":[],"projects":[],"pushProjects":[]}}),
    )?;
    assert_eq!(waiting["open"]["pdfs"]["jobs"][0]["direction"], "waiting");
    assert!(waiting["result"].get("pdfTicket").is_none());
    run(&source, &shared, &json!({"op":"transfer","up":[id]}))?;
    let commit = json!({"items":[],"push":[],"projects":[],"pushProjects":[]});
    let transfer = json!({"op":"transfer","commit":commit});
    let manifest = shared.join(format!(
        "refshelf-pdf-{}.json",
        row["paper"]["hash"].as_str().unwrap()
    ));
    let valid = fs::read(&manifest)?;
    fs::write(&manifest, b"\xff")?;
    for store in [&destination, &source] {
        let blocked = run(store, &shared, &preview)?;
        assert_eq!(
            blocked["open"]["pdfs"]["blocked"],
            json!([row["paper"]["key"]])
        );
        assert_eq!(blocked["open"]["pdfs"]["jobs"], json!([]));
    }
    assert_eq!(fs::read(&manifest)?, b"\xff");
    let mut duplicate = br#"{"schema":2,"#.to_vec();
    duplicate.extend_from_slice(&valid[1..]);
    fs::write(&manifest, duplicate)?;
    assert_eq!(
        run(&destination, &shared, &preview)?["open"]["pdfs"]["blocked"],
        json!([row["paper"]["key"]])
    );
    fs::write(&manifest, valid)?;
    let ready = run(&destination, &shared, &transfer)?;
    assert_eq!(ready["open"]["pdfs"]["jobs"][0]["direction"], "download");
    let step = |ticket: &Value| {
        destination.sync_pdf_step(
            &json!({"libraryID":ready["snapshot"]["libraryID"],"ticket":ticket,"id":id}),
        )
    };
    assert!(step(&ready["open"]["ticket"]).is_err());
    let token = &ready["result"]["pdfTicket"];
    assert!(token.is_string());
    destination.sync_library_close(
        &json!({"libraryID":ready["snapshot"]["libraryID"],"ticket":ready["open"]["ticket"]}),
    )?;
    let saved = temp.path().join("saved");
    fs::rename(&shared, &saved)?;
    fs::create_dir(&shared)?;
    assert!(step(token).is_err());
    fs::remove_dir(&shared)?;
    fs::rename(&saved, &shared)?;
    let part = shared.join(format!(
        "refshelf-pdf-{}-0.part",
        row["paper"]["hash"].as_str().unwrap()
    ));
    fs::write(&part, b"broken")?;
    assert!(step(token).is_err());
    assert_eq!(destination.paper(id.as_str().unwrap())?["pages"], 0);
    run(&source, &shared, &json!({"op":"transfer","up":[id]}))?;
    if env::var_os("REFSHELF_ENGINE_DIR").is_some() {
        let target = destination
            .root
            .join("files")
            .join(format!("{}.pdf", id.as_str().unwrap()));
        fs::write(&target, b"keep")?;
        assert!(step(token).is_err());
        assert_eq!(fs::read(&target)?, b"keep");
        fs::write(&target, bytes)?;
        let incoming = destination.root.join(format!(
            ".refshelf-incoming-{}-0.part",
            row["paper"]["hash"].as_str().unwrap()
        ));
        fs::write(incoming, b"broken")?;
        assert!(step(token).is_err());
        destination.call("project", &json!({"name":"unsent"}), "desktop")?;
        assert_eq!(step(token)?["complete"], true);
        assert_eq!(destination.pdf(id.as_str().unwrap())?, bytes);
        let after = run(&destination, &shared, &preview)?;
        assert_eq!(after["snapshot"]["librarySync"]["pending"], 1);
        assert_eq!(after["open"]["localProjects"], json!(["unsent"]));
        assert_eq!(after["open"]["local"], json!([]));
    }
    Ok(())
}

#[test]
fn transfer_restore() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let source = Store::open(&temp.path().join("source"), true)?;
    let target = Store::open(&temp.path().join("target"), true)?;
    let row = source.call(
        "importPDF",
        &json!({"name":"Test.pdf","pages":1,"bytes":STANDARD.encode(b"%PDF-1.4\n%%EOF")}),
        "desktop",
    )?;
    let id = &row["id"];
    let change = |trashed: bool| {
        run(
            &source,
            &shared,
            &json!({"op":"change","id":id,"patch":{"trashed":trashed}}),
        )
    };
    let preview = json!({"op":"transfer"});
    change(true)?;
    let deleted = run(&source, &shared, &preview)?;
    assert_eq!(deleted["open"]["pdfs"]["jobs"], json!([]));
    let commit = |items: &Value, push: Value| json!({"items":items,"projects":[],"push":push,"pushProjects":[]});
    let items = &deleted["open"]["local"];
    run(
        &source,
        &shared,
        &json!({"op":"library","commit":commit(items,json!([id]))}),
    )?;
    run(
        &target,
        &shared,
        &json!({"op":"library","commit":commit(items,json!([]))}),
    )?;
    change(false)?;
    let restored = run(&source, &shared, &json!({"op":"transfer","up":[id]}))?;
    assert_eq!(restored["open"]["pdfs"]["jobs"][0]["direction"], "upload");
    let complete = run(&source, &shared, &preview)?;
    assert_eq!(complete["open"]["pdfs"]["jobs"], json!([]));
    fs::remove_file(shared.join(format!(
        "refshelf-pdf-{}-0.part",
        row["paper"]["hash"].as_str().unwrap()
    )))?;
    let plan = commit(&complete["open"]["local"], json!([id]));
    let mut stale = plan.clone();
    stale["libraryID"] = complete["snapshot"]["libraryID"].clone();
    stale["ticket"] = complete["open"]["ticket"].clone();
    stale["pdfs"] = json!(true);
    assert!(source.sync_library_commit(&stale).is_err());
    run(
        &source,
        &shared,
        &json!({"op":"transfer","up":[id],"commit":plan}),
    )?;
    let restored = run(&target, &shared, &preview)?;
    assert_eq!(restored["open"]["pdfs"]["jobs"][0]["direction"], "download");
    target.sync_library_close(
        &json!({"libraryID":restored["snapshot"]["libraryID"],"ticket":restored["open"]["ticket"]}),
    )?;
    let mut closed = commit(&restored["open"]["remote"], json!([]));
    closed["libraryID"] = restored["snapshot"]["libraryID"].clone();
    closed["ticket"] = restored["open"]["ticket"].clone();
    closed["pdfs"] = json!(true);
    assert!(target.sync_library_commit(&closed).is_err());
    Ok(())
}

#[test]
fn library_roundtrip() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("Windows");
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let store = Store::open(&root, true)?;
    let row = store.call(
        "importPDF",
        &json!({"name":"Test.pdf", "pages":1,
        "bytes":STANDARD.encode(b"%PDF-1.4\n%%EOF"), "metadata":{"title":"Test"}}),
        "desktop",
    )?;
    let open = json!({"op":"library"});
    let opened = run(&store, &shared, &open);
    assert!(opened.is_ok(), "library open failed: {opened:?}");
    let opened = opened?;
    assert_eq!(opened["creating"], true);
    assert_eq!(opened["local"][0]["id"], row["id"]);
    let commit = json!({"op":"library","commit":{"items":opened["local"],"push":[row["id"]],
        "projects":[], "pushProjects":[]}});
    let mut unsafe_commit = commit.clone();
    unsafe_commit["commit"]["items"][0]["url"] = json!("https://test:secret@example.invalid/");
    assert!(run(&store, &shared, &unsafe_commit).is_err());
    assert_eq!(shared.read_dir()?.count(), 0);
    let result = run(&store, &shared, &commit)?;
    assert_eq!(result["published"], true);
    assert_eq!(result["changed"], 0);
    drop(store);
    let store = Store::open(&root, false)?;
    let reopened = run(&store, &shared, &open)?;
    assert_eq!(reopened["first"], false);
    assert_eq!(reopened["snapshot"]["librarySync"]["paired"], true);
    assert_eq!(reopened["local"], json!([]));
    assert_eq!(shared.read_dir()?.count(), 1);
    let other = temp.path().join("other");
    fs::create_dir(&other)?;
    assert!(run(&store, &other, &open).is_err());
    Ok(())
}

#[test]
fn library_correction() -> Result<()> {
    use refshelf::index;
    let temp = tempfile::tempdir()?;
    let source = Store::open(&temp.path().join("source"), true)?;
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let bytes = STANDARD.encode(b"%PDF-1.4\n%%EOF");
    let row = source.call(
        "importPDF",
        &json!({"name":"Test.pdf","pages":1,"bytes":bytes}),
        "desktop",
    )?;
    let id = &row["id"];
    let page = json!({"id":id,"hash":row["paper"]["hash"],"page":1,"index":0,"text":"corrected",
        "blocks":[{"text":"original","box":[0,0,0.5,0.1],"ocr":true}]});
    let open = json!({"op":"library"});
    let initial = run(&source, &shared, &open)?;
    let commit = |items: &Value, push: Value| {
        json!({"op":"library","commit":{
        "items":items,"push":push,"projects":[],"pushProjects":[]}})
    };
    run(&source, &shared, &commit(&initial["local"], json!([id])))?;
    index::call(&source, "indexPage", &page)?;
    let stale = run(&source, &shared, &open)?;
    index::call(&source, "correct", &page)?;
    assert!(
        source
            .sync_library_commit(
                &json!({"libraryID":stale["snapshot"]["libraryID"],"ticket":stale["ticket"],
        "items":[],"push":[],"projects":[],"pushProjects":[]})
            )
            .is_err(),
        "manual correction did not invalidate the ticket"
    );
    let pending = run(&source, &shared, &open)?;
    assert_eq!(pending["snapshot"]["librarySync"]["pending"], 1);
    assert_eq!(pending["local"][0]["corrections"][0]["text"], "corrected");
    run(&source, &shared, &commit(&pending["local"], json!([id])))?;
    let destination = Store::open(&temp.path().join("destination"), true)?;
    let incoming = run(&destination, &shared, &open)?;
    let received = run(
        &destination,
        &shared,
        &commit(&incoming["remote"], json!([])),
    )?;
    assert_eq!(received["snapshot"]["papers"][0]["pendingPDF"], true);
    assert!(
        destination
            .call(
                "importPDF",
                &json!({"name":"Duplicate.pdf","pages":1,"bytes":bytes}),
                "desktop"
            )
            .is_err()
    );
    let attach = |data: &str| {
        destination.call(
            "attachPDF",
            &json!({"id":id,"pages":1,"version":1,"bytes":data}),
            "desktop",
        )
    };
    assert!(attach(&STANDARD.encode(b"%PDF-other")).is_err());
    attach(&bytes)?;
    index::call(&destination, "indexPage", &page)?;
    assert_eq!(
        index::call(&destination, "page", &page)?["blocks"][0]["text"],
        "corrected"
    );
    let again = run(&destination, &shared, &open)?;
    assert_eq!(again["local"], again["remote"]);
    let result = run(&destination, &shared, &commit(&again["local"], json!([])))?;
    assert_eq!(result["published"], false);
    assert_eq!(result["changed"], 0);
    assert_eq!(result["snapshot"]["librarySync"]["pending"], 0);
    let mut edit = page.clone();
    edit["text"] = json!("revised");
    index::call(&destination, "correct", &edit)?;
    let update = run(&destination, &shared, &open)?;
    run(
        &destination,
        &shared,
        &commit(&update["local"], json!([id])),
    )?;
    let update = run(&source, &shared, &open)?;
    let applied = run(&source, &shared, &commit(&update["remote"], json!([])))?;
    assert_eq!(applied["snapshot"]["librarySync"]["pending"], 0);
    assert_eq!(
        index::call(&source, "page", &page)?["blocks"][0]["text"],
        "revised"
    );
    Ok(())
}

#[test]
fn exchange() -> Result<()> {
    if let Some(work) = env::var_os("REFSHELF_SYNC_CHECK") {
        let work = Path::new(&work).canonicalize()?;
        ensure!(work.parent() == Some(env::temp_dir().canonicalize()?.as_path()));
        let request: Value = serde_json::from_slice(&fs::read(work.join("request.json"))?)?;
        let empty = request["empty"] == true;
        let library = work.join(if empty { "EmptyWindows" } else { "Windows" });
        if empty && !library.try_exists()? {
            fs::create_dir(&library)?;
        }
        ensure!(library.canonicalize()? == library);
        let result = run(
            &Store::open(&library, empty)?,
            &work.join("shared"),
            &request,
        )
        .unwrap_or_else(|error| json!({"error":error.to_string()}));
        let mut output = fs::File::create_new(work.join("response.json"))?;
        serde_json::to_writer(&mut output, &result)?;
        return Ok(());
    }

    let temp = tempfile::tempdir()?;
    let store = Store::open(&temp.path().join("Windows"), true)?;
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let row = store.call(
        "importPDF",
        &json!({"name":"Test.pdf", "pages":1,
        "bytes":STANDARD.encode(b"%PDF-1.4\n%%EOF"), "metadata":{"title":"Test"}}),
        "desktop",
    )?;
    let marks = json!([{"id":"A","hash":row["paper"]["hash"],"note":"base","translation":"",
        "text":"Test","page":1,"boxes":[[0,0,0.2,0.1]]}]);
    let result = run(&store, &shared, &json!({"op":"sync", "marks":marks}));
    assert!(result.is_ok(), "first publication failed: {result:?}");
    let result = result?;
    assert_eq!(result["published"], true);
    assert_eq!(result["paper"]["marks"], marks);
    assert!(
        run(&store, &shared, &json!({"op":"stale"})).is_err(),
        "stale ticket accepted after a local edit"
    );
    let reopened = run(&store, &shared, &json!({"op":"sync"}))?;
    assert_eq!(reopened["paper"]["marks"][0]["note"], "newer");
    assert_eq!(reopened["base"], marks);
    assert_eq!(reopened["remote"], marks);
    fs::rename(&shared, temp.path().join("previous"))?;
    fs::create_dir(&shared)?;
    assert!(run(&store, &shared, &json!({"op":"sync"})).is_err());
    Ok(())
}
