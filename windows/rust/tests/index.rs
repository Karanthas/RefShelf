use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use refshelf::{Store, index};
use serde_json::json;
use tempfile::tempdir;

fn fixture_pdf() -> Vec<u8> {
    b"%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF".to_vec()
}

#[test]
fn upgrades_legacy_index_and_preserves_reviewed_text() -> anyhow::Result<()> {
    let root = tempdir()?;
    let store = Store::open(&root.path().join("Library"), true)?;
    store.call("project", &json!({"name":"Review"}), "desktop")?;
    store.call("project", &json!({"name":"Other"}), "desktop")?;
    let imported = store.call(
        "importPDF",
        &json!({
            "name":"Evidence.pdf", "bytes":BASE64.encode(fixture_pdf()), "pages":2,
            "project":"Review", "metadata":{"title":"Evidence"}
        }),
        "desktop:import",
    )?;
    let id = imported["id"].as_str().unwrap();
    let hash = imported["paper"]["hash"].as_str().unwrap();

    store.db.execute_batch(
        "CREATE TABLE win_pages(id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,page INTEGER NOT NULL,hash TEXT NOT NULL,status TEXT NOT NULL,ocr INTEGER NOT NULL,error TEXT,updated REAL NOT NULL,PRIMARY KEY(id,page));
         CREATE TABLE win_blocks(block_id INTEGER PRIMARY KEY,id TEXT NOT NULL,page INTEGER NOT NULL,ordinal INTEGER NOT NULL,text TEXT NOT NULL,raw_text TEXT NOT NULL,box TEXT NOT NULL,confidence REAL,words TEXT NOT NULL,ocr INTEGER NOT NULL,corrected INTEGER NOT NULL DEFAULT 0,UNIQUE(id,page,ordinal),FOREIGN KEY(id,page) REFERENCES win_pages(id,page) ON DELETE CASCADE);
         CREATE VIRTUAL TABLE win_text USING fts5(text,content='win_blocks',content_rowid='block_id',tokenize='trigram');
         CREATE TRIGGER win_insert AFTER INSERT ON win_blocks BEGIN INSERT INTO win_text(rowid,text) VALUES(new.block_id,new.text); END;
         CREATE TRIGGER win_delete AFTER DELETE ON win_blocks BEGIN INSERT INTO win_text(win_text,rowid,text) VALUES('delete',old.block_id,old.text); END;
         CREATE TRIGGER win_correct AFTER UPDATE OF text ON win_blocks BEGIN INSERT INTO win_text(win_text,rowid,text) VALUES('delete',old.block_id,old.text); INSERT INTO win_text(rowid,text) VALUES(new.block_id,new.text); END;",
    )?;
    store.db.execute(
        "INSERT INTO win_pages VALUES(?,1,?,'done',0,NULL,1)",
        rusqlite::params![id, hash],
    )?;
    store.db.execute(
        "INSERT INTO win_blocks(id,page,ordinal,text,raw_text,box,confidence,words,ocr,corrected) VALUES(?,1,0,'Reviewed proof','Alpha proof','[0.1,0.1,0.4,0.05]',1,'[]',0,1)",
        [id],
    )?;

    assert_eq!(
        index::call(&store, "page", &json!({"id":id,"page":1}))?["pending"],
        true
    );
    assert_eq!(
        index::call(&store, "nextPage", &json!({"id":id}))?["page"],
        1
    );
    index::call(
        &store,
        "indexPage",
        &json!({"id":id,"hash":hash,"page":1,"blocks":[{"text":"Alpha proof","box":[0.1,0.1,0.4,0.05]}]}),
    )?;
    let page = index::call(&store, "page", &json!({"id":id,"page":1}))?;
    assert_eq!(page["blocks"][0]["text"], "Reviewed proof");
    assert_eq!(page["blocks"][0]["corrected"], true);

    let hits = index::call(
        &store,
        "search",
        &json!({"query":"Reviewed","project":"Review","firstPage":1,"lastPage":1,"details":true}),
    )?;
    assert_eq!(hits["items"][0]["id"], id);
    assert_eq!(hits["truncated"], false);
    assert_eq!(
        index::call(
            &store,
            "search",
            &json!({"query":"Reviewed","project":"Other"})
        )?,
        json!([])
    );

    index::call(
        &store,
        "indexError",
        &json!({"id":id,"hash":hash,"page":2,"error":"OCR unavailable"}),
    )?;
    assert_eq!(
        index::call(&store, "progress", &json!({}))?,
        json!({"done":1,"total":2,"failed":1,"paused":false,"error":""})
    );
    index::call(&store, "retry", &json!({"id":id}))?;
    assert_eq!(
        index::call(&store, "page", &json!({"id":id,"page":2}))?["pending"],
        true
    );
    index::call(
        &store,
        "indexPage",
        &json!({"id":id,"hash":hash,"page":2,"error":"OCR incomplete","ocr":true,"blocks":[{"text":"partial evidence","box":[0.2,0.2,0.3,0.05],"confidence":0.5,"ocr":true}]}),
    )?;
    let partial = index::call(&store, "page", &json!({"id":id,"page":2}))?;
    assert_eq!(partial["partial"], true);
    assert_eq!(partial["blocks"][0]["text"], "partial evidence");

    index::call(
        &store,
        "indexOutline",
        &json!({"id":id,"hash":hash,"items":[{"title":"Methods","path":"Methods","page":2}]}),
    )?;
    assert_eq!(
        index::call(&store, "outline", &json!({"id":id}))?[0]["title"],
        "Methods"
    );
    index::call(&store, "pause", &json!({"paused":true}))?;
    assert!(index::call(&store, "nextPage", &json!({}))?.is_null());
    assert!(
        index::call(&store, "json", &json!({"id":id}))?
            .as_str()
            .unwrap()
            .contains("partial evidence")
    );
    Ok(())
}

#[test]
fn read_only_search_uses_index_without_schema_writes() -> anyhow::Result<()> {
    let root = tempdir()?;
    let library = root.path().join("Library");
    let store = Store::open(&library, true)?;
    let imported = store.call(
        "importPDF",
        &json!({"name":"ReadOnly.pdf","bytes":BASE64.encode(fixture_pdf()),"pages":1,"metadata":{"title":"Read only"}}),
        "desktop:import",
    )?;
    let id = imported["id"].as_str().unwrap();
    let hash = imported["paper"]["hash"].as_str().unwrap();
    index::call(
        &store,
        "indexPage",
        &json!({"id":id,"hash":hash,"page":1,"blocks":[{"text":"read only evidence","box":[0.1,0.1,0.4,0.05]}]}),
    )?;
    drop(store);

    let store = Store::read_only(&library)?;
    let before: i64 = store
        .db
        .pragma_query_value(None, "schema_version", |row| row.get(0))?;
    assert_eq!(
        index::call(&store, "search", &json!({"query":"evidence"}))?[0]["id"],
        id
    );
    assert_eq!(
        store
            .db
            .pragma_query_value::<i64, _>(None, "schema_version", |row| row.get(0))?,
        before
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn parses_offline_tesseract_words() -> anyhow::Result<()> {
    use image::ImageEncoder;
    use std::{fs, os::unix::fs::PermissionsExt};

    let root = tempdir()?;
    let executable = root.path().join("tesseract");
    fs::write(
        &executable,
        "#!/bin/sh\nprintf 'level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n5\\t1\\t1\\t1\\t1\\t1\\t1\\t2\\t3\\t4\\t90\\tOffline\\n5\\t1\\t1\\t1\\t1\\t2\\t5\\t2\\t3\\t4\\t80\\tOCR\\n'\n",
    )?;
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o755))?;
    let old = std::env::var_os("REFSHELF_ENGINE_DIR");
    unsafe { std::env::set_var("REFSHELF_ENGINE_DIR", root.path()) };
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png).write_image(
        &[255; 10 * 10 * 4],
        10,
        10,
        image::ExtendedColorType::Rgba8,
    )?;
    let result = index::ocr(&png);
    if let Some(value) = old {
        unsafe { std::env::set_var("REFSHELF_ENGINE_DIR", value) };
    } else {
        unsafe { std::env::remove_var("REFSHELF_ENGINE_DIR") };
    }
    let result = result?;
    assert_eq!(result["blocks"][0]["text"], "Offline OCR");
    assert_eq!(result["blocks"][0]["ocr"], true);
    Ok(())
}

#[test]
fn headless_pdfium_fixture_when_configured() -> anyhow::Result<()> {
    let Some(path) = std::env::var_os("REFSHELF_PDF_FIXTURE") else {
        return Ok(());
    };
    let bytes = std::fs::read(&path)?;
    let name = std::path::Path::new(&path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("Fixture.pdf");
    let described = index::describe(&bytes, name)?;
    let pages = described["pages"].as_u64().unwrap();
    assert!(pages > 0);
    assert!(!described["metadata"]["title"].as_str().unwrap().is_empty());

    let root = tempdir()?;
    let store = Store::open(&root.path().join("Library"), true)?;
    let imported = store.call(
        "importPDF",
        &json!({"name":name,"bytes":BASE64.encode(bytes),"pages":pages,"metadata":described["metadata"]}),
        "desktop:import",
    )?;
    let id = imported["id"].as_str().unwrap();
    index::ensure(&store, id, 1, || Ok(()))?;
    let page = index::call(&store, "page", &json!({"id":id,"page":1}))?;
    assert!(!page["blocks"].as_array().unwrap().is_empty());
    Ok(())
}
