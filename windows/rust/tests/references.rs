use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use refshelf::{Store, references};
use serde_json::json;
use tempfile::tempdir;

#[test]
fn same_batch_doi() -> anyhow::Result<()> {
    let root = tempdir()?;
    let store = Store::open(&root.path().join("Library"), true)?;
    let ris = "TY  - JOUR\nTI  - Evidence\nDO  - 10.1000/example\nER  - \n".repeat(2);
    let parsed = std::process::Command::new("node")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args(["--input-type=module","-e",
            "import {parseReferences} from '../parse-bib.js'; console.log(JSON.stringify(parseReferences(process.argv[1], 'ris')))", &ris])
        .output()?;
    assert!(
        parsed.status.success(),
        "{}",
        String::from_utf8_lossy(&parsed.stderr)
    );
    let rows = references::stage(&store, serde_json::from_slice(&parsed.stdout)?, "", None)?;
    assert_eq!(rows[1]["duplicate"], rows[0]["token"]);
    let result = references::call(&store, "commitReferences", &json!({"items":rows}))?;
    assert_eq!(result["added"], 1);
    assert_eq!(result["duplicates"], 1);
    assert_eq!(result["newIDs"], json!([rows[0]["token"]]));
    assert_eq!(result["ids"], result["newIDs"]);
    Ok(())
}

#[test]
fn stages_commits_exposes_and_undoes_reference() -> anyhow::Result<()> {
    let root = tempdir()?;
    let store = Store::open(&root.path().join("Library"), true)?;
    store.call("project", &json!({"name":"Review"}), "desktop")?;
    let staged = references::stage(
        &store,
        vec![json!({
            "format":"bib", "raw":"", "origin":"Imported.bib", "key":"bad key",
            "title":"Offline record", "authors":"Ada Lee", "year":"2026", "journal":"Journal",
            "doi":"10.3/offline"
        })],
        "Review",
        None,
    )?;
    let token = staged[0]["token"].as_str().unwrap();
    assert_eq!(staged[0]["keyConflict"], true);
    assert_eq!(references::decorate_snapshot(&store, store.call("snapshot", &json!({}), "desktop")?)?["pending"].as_array().unwrap().len(), 1);
    let committed = references::call(
        &store,
        "commitReferences",
        &json!({"items":[{"token":token,"acceptKey":true}]}),
    )?;
    assert_eq!(committed["added"], 1);
    let snapshot = store.call("snapshot", &json!({}), "desktop")?;
    let paper = snapshot["papers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == token)
        .unwrap();
    assert_eq!(paper["canUndoImport"], true);
    references::call(&store, "undoReference", &json!({"id":token,"version":1}))?;
    assert_eq!(store.paper(token)?["trashed"], true);
    Ok(())
}

#[test]
fn web_preview_uses_connection_local_temp_storage() -> anyhow::Result<()> {
    let root = tempdir()?;
    let library = root.path().join("Library");
    let store = Store::open(&library, true)?;
    let web = references::stage(
        &store,
        vec![
            json!({"format":"web","raw":"","origin":"https://example.test","title":"Web paper","authors":"Ada","year":"2026","journal":"","doi":"10.4/web"}),
        ],
        "",
        None,
    )?;
    assert_eq!(
        references::call(&store, "getReference", &json!({"token":web[0]["token"]}))?["title"],
        "Web paper"
    );
    drop(store);
    let reopened = Store::open(&library, false)?;
    assert!(
        reopened.call("snapshot", &json!({}), "desktop")?["pending"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    Ok(())
}

#[test]
fn doi_with_trailing_digit_is_not_truncated_for_duplicate_detection() -> anyhow::Result<()> {
    let root = tempdir()?;
    let store = Store::open(&root.path().join("Library"), true)?;
    let imported = store.call(
        "importPDF",
        &json!({
            "name":"Numeric DOI.pdf",
            "bytes":BASE64.encode(b"%PDF-1.4\n%%EOF"),
            "pages":1,
            "metadata":{"title":"Existing", "doi":"10.3/ending7"}
        }),
        "desktop:import",
    )?;
    let staged = references::stage(
        &store,
        vec![json!({
            "format":"bib", "raw":"", "origin":"Imported.bib",
            "title":"Incoming", "doi":"https://doi.org/10.3/ending7"
        })],
        "",
        None,
    )?;
    assert_eq!(staged[0]["duplicate"], imported["id"]);
    Ok(())
}
