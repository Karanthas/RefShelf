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
    let pdf = b"%PDF-1.4\n%%EOF";
    let row=app.call(&json!({"op":"importPDF","name":"Testing.pdf","pages":1,"bytes":STANDARD.encode(pdf),"thumbnail":"YWJj","metadata":{"title":"Testing"}}))?;
    let id = &row["id"];
    let hash = &row["paper"]["hash"];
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
    let mut preview = Desktop::new(root.clone(), true, file);
    for op in [
        "wordRead",
        "bibBind",
        "openSource",
        "importPDF",
        "openLibrary",
        "revokeAgents",
    ] {
        assert!(preview.call(&json!({"op":op})).is_err())
    }
    let new_root = root.join("Copy");
    Store::restore(&root.join("Library"), &new_root)?;
    assert_eq!(Store::read_only(&new_root)?.pdf(id.as_str().unwrap())?, pdf);
    Ok(())
}
