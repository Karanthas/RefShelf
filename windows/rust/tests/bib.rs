use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use refshelf::{Store, bib};
use serde_json::json;
use std::fs;
use tempfile::tempdir;

fn pdf(extra: u8) -> String {
    let mut data = b"%PDF-1.4\n%%EOF".to_vec();
    data.push(extra);
    BASE64.encode(data)
}

#[test]
fn binding_preserves_external_edit_and_removed_merge_key() -> anyhow::Result<()> {
    let root = tempdir()?;
    let library = root.path().join("Library");
    let store = Store::open(&library, true)?;
    store.call("project", &json!({"name":"Review"}), "desktop")?;
    let a=store.call("importPDF",&json!({"name":"A.pdf","bytes":pdf(1),"pages":1,"project":"Review","metadata":{"title":"Alpha","authors":"Ada","year":"2025"}}),"desktop:import")?;
    let b=store.call("importPDF",&json!({"name":"B.pdf","bytes":pdf(2),"pages":1,"project":"Review","metadata":{"title":"Beta","authors":"Bob","year":"2024"}}),"desktop:import")?;
    let settings = root.path().join("Preferences/project-bib.json");
    fs::create_dir_all(settings.parent().unwrap())?;
    let target = root.path().join("Writing.bib");
    let links = bib::call(
        &store,
        &settings,
        "bibBind",
        &json!({"project":"Review","format":"bibtex"}),
        Some(&target),
    )?;
    assert_eq!(links[0]["status"], "ok");
    let original = fs::read_to_string(&target)?;
    store.db.execute("INSERT INTO paper_merges(source_id,target_id,source_key,target_key,operation_id) VALUES(?,?,?,?,?)",rusqlite::params![a["id"].as_str(),b["id"].as_str(),a["paper"]["key"].as_str(),b["paper"]["key"].as_str(),"merge-1"])?;
    let links = bib::call(&store, &settings, "bibSync", &json!({}), None)?;
    assert_eq!(links[0]["status"], "conflict");
    assert!(links[0]["message"].as_str().unwrap().contains('→'));
    assert_eq!(fs::read_to_string(&target)?, original);

    let fresh = root.path().join("Fresh.bib");
    bib::call(
        &store,
        &settings,
        "bibBind",
        &json!({"project":"Review","format":"bibtex"}),
        Some(&fresh),
    )?;
    fs::write(&fresh, "manual\n")?;
    let links = bib::call(&store, &settings, "bibSync", &json!({}), None)?;
    assert_eq!(links[0]["status"], "conflict");
    assert_eq!(fs::read_to_string(&fresh)?, "manual\n");
    Ok(())
}
