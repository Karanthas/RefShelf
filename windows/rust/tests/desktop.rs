mod common;
use base64::{Engine, engine::general_purpose::STANDARD};
use refshelf::{
    Store,
    attachment::Attachment,
    desktop::{Desktop, validate_link},
};
use serde_json::json;

#[test]
fn desktop_uses_the_same_attachments_and_isolates_preview() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().to_owned();
    let file = Attachment::default();
    let mut app = Desktop::new(root.clone(), false, file.clone());
    assert!(
        !root.join("Library").exists(),
        "first launch must wait for a library choice"
    );
    let info = app.call(&json!({"op":"storageInfo"}))?;
    assert_eq!(info["status"], "first");
    assert_eq!(info["defaultPath"], json!(root.join("Library")));
    assert!(!root.join("Library").exists());
    let chosen = root.join("Research");
    std::fs::create_dir(&chosen)?;
    refshelf::system::save_preferences(&root, &json!({"other": "preserved"}))?;
    app.open_selected(&chosen, "newLibrary", None)?;
    assert_eq!(refshelf::system::preferences(&root)?["other"], "preserved");
    let pdf = common::PDF;
    let row=app.call(&json!({"op":"importPDF","name":"Testing.pdf","pages":1,"bytes":STANDARD.encode(pdf),"thumbnail":"YWJj","metadata":{"title":"Testing"}}))?;
    let id = &row["id"];
    let hash = &row["paper"]["hash"];
    drop(app);
    let mut app = Desktop::new(root.clone(), false, file.clone());
    let info = app.call(&json!({"op":"storageInfo"}))?;
    assert_eq!(info["status"], "ready");
    assert_eq!(
        info["path"],
        refshelf::system::display_path(&chosen.canonicalize()?)
    );
    assert!(app.call(&json!({"op":"storageSize"}))?.as_u64().unwrap() >= pdf.len() as u64);
    assert_eq!(app.call(&json!({"op":"thumbnail","id":id}))?, "YWJj");
    assert!(
        app.call(&json!({"op":"pdfTicket","id":id,"hash":"other"}))
            .is_err()
    );
    let ticket = app.call(&json!({"op":"pdfTicket","id":id,"hash":hash}))?;
    let path = format!("{}/0/4", ticket["token"].as_str().unwrap());
    assert_eq!(file.read(&path).unwrap(), b"%PDF");
    app.call(&json!({"op":"closePDF","token":ticket["token"]}))?;
    assert!(file.read(&path).is_none());
    assert!(
        app.call(&json!({"op":"snapshot","path":"C:/untrusted"}))
            .is_err()
    );
    let link = format!(
        "refshelf://open/{}/{}/1",
        id.as_str().unwrap(),
        hash.as_str().unwrap()
    );
    assert_eq!(validate_link(&link)?["id"], *id);
    assert!(validate_link(&format!("{link}?0.1,0.5,0.5,0.9")).is_err());
    assert!(validate_link("refshelf://import?title=Study&url=https%3A%2F%2Fexample.org").is_ok());
    let preview_base = root.join("Preview");
    std::fs::create_dir(&preview_base)?;
    let new_root = preview_base.join("Library");
    common::restore(&chosen, &new_root)?;
    let mut preview = Desktop::new(preview_base, true, file);
    assert_eq!(
        preview.call(&json!({"op":"storageInfo"}))?["status"],
        "ready"
    );
    for op in [
        "syncDavTest",
        "syncDavOpen",
        "wordRead",
        "bibBind",
        "openSource",
        "importPDF",
        "openLibrary",
        "newLibrary",
        "retryLibrary",
        "migrateLibrary",
        "backup",
        "restore",
        "revokeAgents",
    ] {
        assert!(preview.call(&json!({"op":op})).is_err())
    }
    assert_eq!(Store::read_only(&new_root)?.pdf(id.as_str().unwrap())?, pdf);
    drop(app);
    let moved = root.join("Disconnected");
    std::fs::rename(&chosen, &moved)?;
    let mut offline = Desktop::new(root.clone(), false, Attachment::default());
    let unavailable = offline.call(&json!({"op":"storageInfo"}))?;
    assert_eq!(unavailable["status"], "unavailable");
    assert_eq!(unavailable["path"], info["path"]);
    assert!(unavailable["error"].is_string() && !root.join("Library").exists());
    std::fs::rename(moved, chosen)?;
    assert_eq!(
        offline.call(&json!({"op":"retryLibrary"}))?["papers"][0]["id"],
        *id
    );
    Ok(())
}
