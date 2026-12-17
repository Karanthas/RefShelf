use base64::Engine;
use refshelf::{
    Store,
    agent::{Agent, AgentOptions},
};
use serde_json::{Value, json};
use std::{path::PathBuf, process::Command};

fn fixture_script() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("scripts/windows-native-fixture.mjs")
}

fn node(mode: &str, library: &std::path::Path, id: Option<&str>) -> anyhow::Result<Value> {
    let mut command =
        Command::new(std::env::var_os("REFSHELF_NODE").unwrap_or_else(|| "node".into()));
    command.arg(fixture_script()).arg(mode).arg(library);
    if let Some(id) = id {
        command.arg(id);
    }
    let output = command.output()?;
    anyhow::ensure!(
        output.status.success(),
        "legacy fixture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

#[test]
fn node_v1_rust_node_roundtrip_preserves_pdf_marks_and_conflicts() -> anyhow::Result<()> {
    let temporary = tempfile::tempdir()?;
    let library = temporary.path().join("Library");
    let created = node("create", &library, None)?;
    let id = created["id"].as_str().unwrap();

    let store = Store::open(&library, false)?;
    let mut agent = Agent::new(
        &store,
        AgentOptions {
            approve: Box::new(|_| Ok(true)),
            now: Box::new(|| 1000),
            begin_session: Box::new(|_| Ok("fixture".into())),
            session_active: Box::new(|_| true),
            end_session: Box::new(|_| {}),
            client: "Rust".into(),
            process_id: 42,
        },
    )?;
    agent
        .request(&json!({"op":"authorize","project":"Review","ids":[id],"permissions":["year"]}))?;
    let replay = agent.request(&created["operation"])?;
    assert_eq!(replay["items"][0]["status"], "applied");
    assert_eq!(store.paper(id)?["version"], 3);
    let audit = agent.request(&json!({"op":"audit","operationID":"legacy-year-1"}))?;
    assert_eq!(audit["client"], "Legacy");
    let undo = agent.request(&json!({"op":"undo","operationID":"legacy-year-1"}))?;
    assert_eq!(undo["items"][0]["status"], "undone");
    drop(agent);
    let original = store.paper(id)?;
    assert_eq!(original["year"], "");
    assert_eq!(original["version"], 4);
    assert_eq!(original["marks"][0]["note"], "旧版批注");
    assert_eq!(
        store.pdf(id)?,
        base64::engine::general_purpose::STANDARD.decode(created["pdf"].as_str().unwrap())?
    );

    let mut updated = original.clone();
    updated["title"] = json!("Rust updated");
    updated["year"] = json!("2026");
    let saved = store.call("save", &json!({"paper":updated}), "desktop")?;
    assert_eq!(saved["version"], 5);

    let stale = store.call(
        "save",
        &json!({"partial":true,"paper":{
            "id":id,"hash":original["hash"],"version":2,"title":"Stale from Rust"
        }}),
        "desktop",
    );
    assert!(stale.unwrap_err().to_string().contains("草稿"));
    drop(store);

    assert_eq!(node("verify", &library, Some(id))?["ok"], true);
    Ok(())
}
