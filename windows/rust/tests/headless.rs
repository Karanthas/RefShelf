use refshelf::{
    Store,
    agent::{Agent, AgentOptions},
    desktop::validate_link,
};
use serde_json::json;
use std::process::Command;

#[test]
#[ignore = "requires REFSHELF_ENGINE_DIR containing the host PDFium build"]
fn authorize_and_find_unindexed_second_page_without_a_window() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(&dir.path().join("Library"), true)?;
    store.call("project", &json!({"name":"Review"}), "desktop")?;
    let pdf=Command::new("node").current_dir(env!("CARGO_MANIFEST_DIR")).args(["--input-type=module","-e",
        "import {pdf} from '../../scripts/windows-fixture.mjs'; process.stdout.write(pdf('First page contains the introduction 10.1234/real', 'The measured sample contained tungsten in the final analysis.'))"]).output()?;
    assert!(
        pdf.status.success(),
        "{}",
        String::from_utf8_lossy(&pdf.stderr)
    );
    let source = dir.path().join("Trial 2025.pdf");
    std::fs::write(&source, pdf.stdout)?;
    let mut agent = Agent::new(
        &store,
        AgentOptions {
            approve: Box::new(|_| Ok(true)),
            now: Box::new(|| 1000),
            begin_session: Box::new(|_| Ok("session".into())),
            session_active: Box::new(|_| true),
            end_session: Box::new(|_| {}),
            client: "Headless".into(),
            process_id: 100,
        },
    )?;
    agent.request(&json!({"op":"authorize","project":"Review","permissions":["import"],"ids":[],"sources":[source]}))?;
    let mut operation =
        json!({"op":"plan","kind":"import","operationID":"import-1","items":[{"source":source}]});
    let plan = agent.request(&operation)?;
    operation["op"] = json!("apply");
    let added = agent.request(&operation)?;
    let item = &added["items"][0];
    assert_eq!(item["status"], "added", "{added}");
    assert_eq!(item["key"], plan["items"][0]["key"]);
    assert_eq!(item["fieldSources"]["doi"], "pdf.page1");
    let id = &item["id"];
    assert!(
        agent
            .request(&json!({"op":"read","id":id,"page":1}))
            .is_err()
    );
    agent.request(
        &json!({"op":"authorize","project":"Review","permissions":["evidence","fulltext"],"ids":[id]}),
    )?;
    let evidence = agent.request(&json!({"op":"evidence","id":id,"query":"tungsten"}))?;
    let hit = &evidence["hits"][0];
    assert_eq!(hit["page"], 2, "{evidence}");
    assert!(hit["text"].as_str().unwrap().contains("tungsten"));
    assert_eq!(validate_link(hit["url"].as_str().unwrap())?["id"], *id);
    assert!(!evidence["key"].as_str().unwrap().is_empty());
    let full = agent.request(&json!({"op":"fulltext","id":id}))?;
    assert_eq!(full["indexedPages"], 2);
    agent.revoke();
    assert!(
        agent
            .request(&json!({"op":"read","id":id,"page":2}))
            .is_err()
    );
    let undo = json!({"op":"undo","operationID":"import-1"});
    let mut scope = json!({"op":"authorize","project":"Review","permissions":["import"],"ids":[],"sources":[source]});
    agent.request(&scope)?;
    assert!(
        agent
            .request(&undo)
            .unwrap_err()
            .to_string()
            .contains("已收录")
    );
    scope["ids"] = json!([id]);
    agent.request(&scope)?;
    assert_eq!(agent.request(&undo)?["items"][0]["status"], "undone");
    assert_eq!(store.paper(id.as_str().unwrap())?["trashed"], true);
    let response: String = store.db.query_row(
        "SELECT response FROM agent_operations WHERE operation_id='import-1'",
        [],
        |r| r.get(0),
    )?;
    let saved: serde_json::Value = serde_json::from_str(&response)?;
    assert_eq!(
        saved["reversed"][source.to_str().unwrap()]["client"],
        "Headless"
    );
    Ok(())
}
