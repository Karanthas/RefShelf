mod common;
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use refshelf::Store;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;
use tempfile::tempdir;

fn pdf() -> Vec<u8> {
    common::PDF.to_vec()
}

#[test]
fn migration_retains_original_and_reopens_verified_copy() -> anyhow::Result<()> {
    use refshelf::{attachment::Attachment, desktop::Desktop, library_path, system};
    #[cfg(feature = "agent")]
    use std::{
        io::{BufRead, BufReader, Write},
        process::{Command, Stdio},
    };
    let tmp = tempdir()?;
    let base = &tmp.path().join("RefShelf");
    fs::create_dir(base)?;
    let original = base.join("Research");
    let target = base.join("New location");
    let backup = base.join("Backup");
    fs::create_dir(&original)?;
    fs::create_dir(&target)?;
    let file = Attachment::default();
    let mut app = Desktop::new(base.to_owned(), false, file.clone());
    app.open_selected(&original, "newLibrary", None)?;
    let row = app.call(&json!({"op":"importPDF","name":"Evidence.pdf","pages":1,
        "bytes":BASE64.encode(pdf()),"metadata":{"title":"Evidence"}}))?;
    let id = row["id"].as_str().unwrap();
    let hash = &row["paper"]["hash"];
    let mark = json!({"id":"mark","hash":hash,"page":1,"text":"Evidence","note":"核对",
        "translation":"","boxes":[[0.1,0.1,0.4,0.05]]});
    let mut paper = row["paper"].clone();
    paper["marks"] = json!([mark]);
    app.call(&json!({"op":"save","paper":paper}))?;
    drop(app);
    Store::read_only(&original)?.backup(&backup)?;
    let mut prefs = system::preferences(base)?;
    prefs["backup"] = json!(backup);
    system::save_preferences(base, &prefs)?;
    let external = base.join("Draft.bib");
    fs::write(&external, "existing bibliography")?;
    // This empty target previously hosted a different library.
    fs::write(
        base.join("Preferences/project-bib.json"),
        json!({"version":1,"bindings":[{
            "library":target.canonicalize()?,"target":external,"project":"Old",
            "format":"bibtex","expected":"","status":"ok"
        }]})
        .to_string(),
    )?;
    #[cfg(feature = "agent")]
    let (mut command, mut agent, mut responses, request_line) = {
        let mut command = Command::new(env!("CARGO_BIN_EXE_refshelf-agent"));
        command
            .env("LOCALAPPDATA", tmp.path())
            .arg("--cli")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut agent = command.spawn()?;
        let mut responses = BufReader::new(agent.stdout.take().unwrap()).lines();
        let request_line = json!({"op":"end"});
        writeln!(agent.stdin.as_mut().unwrap(), "{request_line}")?;
        assert_eq!(
            responses.next().unwrap()?,
            json!({"ended":true}).to_string()
        );
        (command, agent, responses, request_line)
    };
    let mut app = Desktop::new(base.to_owned(), false, file.clone());
    let ticket = app.call(&json!({"op":"pdfTicket","id":id,"hash":hash}))?;
    let request = format!("{}/0/4", ticket["token"].as_str().unwrap());
    let grant = base.join("Agent/task.grant");
    fs::create_dir(base.join("Agent"))?;
    fs::write(&grant, "active")?;
    let conflict = target.join("keep");
    fs::write(&conflict, "keep")?;
    assert!(app.open_selected(&target, "migrateLibrary", None).is_err());
    assert_eq!(fs::read_to_string(&conflict)?, "keep");
    assert_eq!(
        library_path(base)?.canonicalize()?,
        original.canonicalize()?
    );
    fs::remove_file(conflict)?;
    let snapshot = app.open_selected(&target, "migrateLibrary", None);
    assert!(snapshot.is_ok(), "migration failed: {snapshot:?}");
    let snapshot = snapshot?;
    assert_eq!(snapshot["agentEnabled"], cfg!(feature = "agent"));
    assert_eq!(snapshot["papers"][0]["marks"][0]["note"], "核对");
    assert!(file.read(&request).is_none());
    assert_eq!(grant.exists(), !cfg!(feature = "agent"));
    drop(app);
    #[cfg(feature = "agent")]
    {
        writeln!(agent.stdin.take().unwrap(), "{request_line}")?;
        let response = responses.next().unwrap()?;
        agent.wait()?;
        assert!(
            response.contains("文献库已切换"),
            "old CLI session still active: {response}"
        );
        let mut fresh = command.spawn()?;
        writeln!(fresh.stdin.take().unwrap(), "{request_line}")?;
        let output = fresh.wait_with_output()?;
        assert_eq!(
            String::from_utf8(output.stdout)?.trim(),
            json!({"ended":true}).to_string()
        );
    }
    let mut reopened = Desktop::new(base.to_owned(), false, file);
    let info = reopened.call(&json!({"op":"storageInfo"}))?;
    assert_eq!(info["path"], system::display_path(&target.canonicalize()?));
    assert_eq!(
        info["previousPath"],
        system::display_path(&original.canonicalize()?)
    );
    assert_eq!(info["backupPath"], system::display_path(&backup));
    assert_eq!(reopened.call(&json!({"op":"bibSync"}))?, json!([]));
    assert_eq!(fs::read_to_string(external)?, "existing bibliography");
    let active = Store::read_only(&library_path(base)?)?;
    assert_eq!(active.pdf(id)?, pdf());
    assert_eq!(active.paper(id)?["marks"][0], mark);
    assert_eq!(Store::read_only(&original)?.pdf(id)?, pdf());
    Ok(())
}

#[test]
fn old_library_roundtrip_conflict_and_backup() -> anyhow::Result<()> {
    let root = tempdir()?;
    let library = root.path().join("Old Library");
    let store = Store::open(&library, true)?;
    store.call("project", &json!({"name":"Review"}), "desktop")?;
    let imported = store.call(
        "importPDF",
        &json!({
            "name":"Evidence.pdf", "bytes":BASE64.encode(pdf()), "pages":1,
            "project":"Review", "metadata":{"title":"Evidence", "authors":"Ada Lee", "doi":"10.1/example"}
        }),
        "desktop:import",
    )?;
    let id = imported["id"].as_str().unwrap();
    let original = store.paper(id)?;
    let hash = original["hash"].as_str().unwrap();
    let mark = json!({
        "id":"note-1","hash":hash,"page":1,"text":"Evidence","note":"核对","translation":"",
        "boxes":[[0.1,0.1,0.4,0.05]]
    });
    let saved = store.call(
        "save",
        &json!({"paper":{
            "id":id,"hash":hash,"version":original["version"],"title":"Evidence revised",
            "authors":"Ada Lee","year":"2026","doi":"10.1/example","journal":"Journal",
            "tags":["read"],"projects":["Review"],"marks":[mark],"favorite":true,
            "needsReview":false,"trashed":false
        }}),
        "desktop",
    )?;
    assert_eq!(saved["version"], 2);

    let stale = store.call(
        "save",
        &json!({"partial":true,"paper":{
            "id":id,"hash":hash,"version":1,"title":"Stale title"
        }}),
        "desktop",
    );
    assert!(stale.unwrap_err().to_string().contains("草稿"));
    let snapshot = store.call("snapshot", &json!({}), "desktop")?;
    assert_eq!(
        snapshot["papers"][0]["drafts"][0]["paper"]["title"],
        "Stale title"
    );
    assert_eq!(snapshot["papers"][0]["marks"][0]["note"], "核对");

    store.call(
        "position",
        &json!({"id":id,"value":"{\"page\":1}"}),
        "desktop",
    )?;
    assert_eq!(
        store.call("position", &json!({"id":id}), "desktop")?,
        "{\"page\":1}"
    );
    let bib = store.call(
        "bib",
        &json!({"ids":[id,id],"format":"biblatex"}),
        "desktop",
    )?;
    assert_eq!(bib.as_str().unwrap().matches("@article{").count(), 1);

    let backup = root.path().join("Backup");
    store.backup(&backup)?;
    drop(store);
    let restored = root.path().join("Restored");
    common::restore(&backup, &restored)?;
    let store = Store::open(&restored, false)?;
    assert_eq!(store.paper(id)?["key"], original["key"]);
    assert_eq!(store.pdf(id)?, pdf());

    fs::write(backup.join("files").join(format!("{id}.pdf")), b"changed")?;
    assert!(Store::restore(&backup, &root.path().join("Rejected")).is_err());
    Ok(())
}

#[test]
fn reject_invalid_page_registration() -> anyhow::Result<()> {
    let temp = tempdir()?;
    let source = Store::open(&temp.path().join("Source"), true)?;
    let backup = temp.path().join("Backup");
    let target = temp.path().join("Target");
    source.call(
        "importPDF",
        &json!({"name":"sample.pdf","pages":1,"bytes":BASE64.encode(pdf())}),
        "desktop",
    )?;
    source.backup(&backup)?;
    for pages in [0, -1, 2] {
        rusqlite::Connection::open(backup.join("library.sqlite"))?
            .execute("UPDATE papers SET pages=?", [pages])?;
        assert!(
            Store::restore(&backup, &target).is_err(),
            "recovery accepted invalid page registration {pages}"
        );
        assert!(!target.exists());
    }
    Ok(())
}

#[test]
fn attachment_hash_and_duplicate_hints_are_protected() -> anyhow::Result<()> {
    let root = tempdir()?;
    let store = Store::open(&root.path().join("Library"), true)?;
    let a = store.call(
        "importPDF",
        &json!({
            "name":"A.pdf","bytes":BASE64.encode(pdf()),"pages":1,
            "metadata":{"title":"First title","doi":"https://doi.org/10.2/SAME"}
        }),
        "desktop:import",
    )?;
    let mut second = pdf();
    second.push(b' ');
    let b = store.call(
        "importPDF",
        &json!({
            "name":"B.pdf","bytes":BASE64.encode(&second),"pages":1,
            "metadata":{"title":"Different title","doi":"doi:10.2/same"}
        }),
        "desktop:import",
    )?;
    let snapshot = store.call("snapshot", &json!({}), "desktop")?;
    let papers = snapshot["papers"].as_array().unwrap();
    for id in [a["id"].as_str().unwrap(), b["id"].as_str().unwrap()] {
        assert_eq!(
            papers.iter().find(|p| p["id"] == id).unwrap()["related"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    let id = a["id"].as_str().unwrap();
    fs::write(
        root.path().join("Library/files").join(format!("{id}.pdf")),
        b"%PDF-broken",
    )?;
    assert!(store.pdf(id).unwrap_err().to_string().contains("损坏"));
    Ok(())
}

#[test]
fn reads_node_v1_schema_without_migration() -> anyhow::Result<()> {
    let root = tempdir()?;
    let path = root.path().join("Library");
    fs::create_dir_all(path.join("files"))?;
    let db = rusqlite::Connection::open(path.join("library.sqlite"))?;
    db.execute_batch("CREATE TABLE papers(id TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL,key TEXT UNIQUE NOT NULL,pages INTEGER NOT NULL,created REAL NOT NULL,version INTEGER NOT NULL,trashed INTEGER NOT NULL,data TEXT NOT NULL,source TEXT NOT NULL,actor TEXT NOT NULL DEFAULT 'desktop'); CREATE TABLE projects(name TEXT PRIMARY KEY,actor TEXT NOT NULL DEFAULT 'desktop'); PRAGMA user_version=1;")?;
    let id = uuid::Uuid::new_v4().to_string().to_uppercase();
    db.execute("INSERT INTO papers VALUES(?,?,?,0,1,1,0,?,'RIS','desktop')",rusqlite::params![id,format!("ref:{id}"),"Legacy2024",serde_json::to_string(&json!({"title":"Legacy","authors":"","year":"2024","doi":"","journal":"","tags":[],"projects":[],"marks":[],"favorite":false,"needsReview":false}))?])?;
    drop(db);
    let store = Store::open(&path, false)?;
    assert_eq!(store.paper(&id)?["title"], "Legacy");
    let before: i64 = store
        .db
        .pragma_query_value(None, "user_version", |r| r.get(0))?;
    assert_eq!(before, 1);
    let digest = format!(
        "{:x}",
        Sha256::digest(fs::read(path.join("library.sqlite"))?)
    );
    assert_eq!(digest.len(), 64);
    Ok(())
}
