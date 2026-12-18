use refshelf::{
    Store,
    agent::{Agent, AgentOptions},
    index,
};
use serde_json::json;
use std::{cell::Cell, rc::Rc};

fn options(active: Rc<Cell<bool>>) -> AgentOptions {
    AgentOptions {
        approve: Box::new(|_| Ok(true)),
        now: Box::new(|| 1_000),
        begin_session: Box::new(|_| Ok("fixture".into())),
        session_active: Box::new(move |_| active.get()),
        end_session: Box::new(|_| {}),
        client: "AgentCheck".into(),
        process_id: 42,
    }
}

fn fixture() -> anyhow::Result<(tempfile::TempDir, Store, String)> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path(), true)?;
    store.call("project", &json!({"name":"Review"}), "test")?;
    let report=store.call("importPDF",&json!({"name":"A.pdf","bytes":base64::Engine::encode(&base64::engine::general_purpose::STANDARD,b"%PDF-1.4\n%%EOF"),"pages":2,"project":"Review","metadata":{"title":"Evidence","authors":"Ada Lee","year":"","doi":"10.1234/a"}}),"test")?;
    Ok((root, store, report["id"].as_str().unwrap().into()))
}

#[test]
fn evidence_supports_sections_paragraphs_cursors_and_links() -> anyhow::Result<()> {
    let (_root, store, id) = fixture()?;
    let hash = store.paper(&id)?["hash"].clone();
    index::call(
        &store,
        "indexPage",
        &json!({"id":id,"hash":hash,"page":1,"blocks":[
            {"text":"1 Methods","box":[0.1,0.1,0.4,0.05]},
            {"text":"first paragraph","box":[0.1,0.2,0.7,0.05]}
        ],"ocr":false}),
    )?;
    index::call(
        &store,
        "indexPage",
        &json!({"id":id,"hash":hash,"page":2,"blocks":[
            {"text":"second page evidence","box":[0.1,0.2,0.7,0.05]}
        ],"ocr":false}),
    )?;
    index::call(
        &store,
        "indexOutline",
        &json!({"id":id,"hash":hash,"items":[{"title":"1 Methods","path":"Methods","page":1}]}),
    )?;
    let mut agent = Agent::new(&store, options(Rc::new(Cell::new(true))))?;
    agent.request(
        &json!({"op":"authorize","project":"Review","permissions":["evidence","fulltext"],"ids":[id]}),
    )?;

    let sections = agent.request(&json!({"op":"sections","id":id}))?;
    assert_eq!(sections["sections"][0]["endPage"], 2);
    assert!(
        sections["sections"][0]["url"]
            .as_str()
            .unwrap()
            .starts_with("refshelf://open/")
    );
    let read = agent
        .request(&json!({"op":"read","id":id,"section":"Methods","cursor":"1","paragraph":2}))?;
    assert_eq!(read["paragraphs"][0]["text"], "second page evidence");
    assert!(
        read["paragraphs"][0]["url"]
            .as_str()
            .unwrap()
            .contains("/2?")
    );
    let evidence = agent
        .request(&json!({"op":"evidence","id":id,"section":"1 Methods","query":"second page"}))?;
    assert_eq!(evidence["hits"][0]["page"], 2);
    assert!(evidence["hits"][0]["url"].as_str().unwrap().contains("/2?"));
    assert_eq!(
        agent.request(&json!({"op":"fulltext","id":id}))?["indexedPages"],
        2
    );
    Ok(())
}

#[test]
fn scoped_metadata_year_audit_and_undo() -> anyhow::Result<()> {
    let (_root, store, id) = fixture()?;
    let active = Rc::new(Cell::new(true));
    let mut agent = Agent::new(&store, options(active))?;
    agent.request(
        &json!({"op":"authorize","project":"Review","permissions":["metadata","year"],"ids":[id]}),
    )?;
    assert_eq!(
        agent.request(&json!({"op":"search","query":"Evidence"}))?["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let paper = agent.request(&json!({"op":"get","id":id}))?;
    let applied=agent.request(&json!({"op":"apply","operationID":"year-1","items":[{"id":id,"version":paper["version"],"year":"2026","source":"publisher"}]}))?;
    assert_eq!(applied["items"][0]["status"], "applied");
    assert_eq!(
        agent.request(&json!({"op":"audit","operationID":"year-1"}))?["client"],
        "AgentCheck"
    );
    assert_eq!(
        agent.request(&json!({"op":"undo","operationID":"year-1"}))?["items"][0]["status"],
        "undone"
    );
    let repeated = agent.request(&json!({"op":"undo","operationID":"year-1"}))?;
    assert_eq!(repeated["items"][0]["status"], "already-undone");
    assert_eq!(repeated["items"][0]["undo"]["client"], "AgentCheck");
    assert_eq!(
        agent.request(&json!({"op":"audit","operationID":"year-1"}))?["items"][0]["undo"]["client"],
        "AgentCheck"
    );
    Ok(())
}

#[test]
fn revocation_while_approval_is_open_prevents_a_grant() -> anyhow::Result<()> {
    let (_root, store, id) = fixture()?;
    let active = Rc::new(Cell::new(true));
    let revoke = active.clone();
    let check = active.clone();
    let options = AgentOptions {
        approve: Box::new(move |_| {
            revoke.set(false);
            Ok(true)
        }),
        now: Box::new(|| 1_000),
        begin_session: Box::new(|_| Ok("pending".into())),
        session_active: Box::new(move |_| check.get()),
        end_session: Box::new(|_| {}),
        client: "AgentCheck".into(),
        process_id: 42,
    };
    let mut agent = Agent::new(&store, options)?;
    assert!(
        agent
            .request(
                &json!({"op":"authorize","project":"Review","permissions":["metadata"],"ids":[id]})
            )
            .unwrap_err()
            .to_string()
            .contains("撤销")
    );
    assert!(agent.request(&json!({"op":"get","id":id})).is_err());
    Ok(())
}

#[test]
fn history_is_bound_to_the_authorized_project() -> anyhow::Result<()> {
    let (_root, store, id) = fixture()?;
    store.call("project", &json!({"name":"Other"}), "test")?;
    let mut paper = store.paper(&id)?;
    paper["projects"] = json!(["Review", "Other"]);
    store.call("save", &json!({"paper":paper}), "test")?;

    let mut review = Agent::new(&store, options(Rc::new(Cell::new(true))))?;
    review
        .request(&json!({"op":"authorize","project":"Review","permissions":["year"],"ids":[id]}))?;
    let version = store.paper(&id)?["version"].clone();
    review.request(&json!({"op":"apply","operationID":"review-only","items":[{"id":id,"version":version,"year":"2026","source":"publisher"}]}))?;
    review.revoke();

    let mut other = Agent::new(&store, options(Rc::new(Cell::new(true))))?;
    other
        .request(&json!({"op":"authorize","project":"Other","permissions":["year"],"ids":[id]}))?;
    assert!(
        other
            .request(&json!({"op":"audit","operationID":"review-only"}))
            .unwrap_err()
            .to_string()
            .contains("操作编号不可用")
    );
    store.db.execute(
        "INSERT INTO agent_operations(operation_id,kind,digest,response,created) VALUES('legacy-year','year','x',?,1)",
        [json!({"operationID":"legacy-year","items":[],"request":[],"client":"OldAgent"}).to_string()],
    )?;
    assert!(
        other
            .request(&json!({"op":"audit","operationID":"legacy-year"}))
            .unwrap_err()
            .to_string()
            .contains("操作编号不可用")
    );
    Ok(())
}

#[test]
fn revoked_session_blocks_work() -> anyhow::Result<()> {
    let (_root, store, id) = fixture()?;
    let active = Rc::new(Cell::new(true));
    let mut agent = Agent::new(&store, options(active.clone()))?;
    agent.request(
        &json!({"op":"authorize","project":"Review","permissions":["metadata"],"ids":[id]}),
    )?;
    active.set(false);
    assert!(
        agent
            .request(&json!({"op":"get","id":id}))
            .unwrap_err()
            .to_string()
            .contains("撤销")
    );
    assert!(
        agent
            .request(&json!({"op":"get","id":id}))
            .unwrap_err()
            .to_string()
            .contains("尚未授权")
    );
    Ok(())
}

#[test]
fn revoked_before_commit_rolls_back_year() -> anyhow::Result<()> {
    let (_root, store, id) = fixture()?;
    let checks = Rc::new(Cell::new(0));
    let active = checks.clone();
    let options = AgentOptions {
        approve: Box::new(|_| Ok(true)),
        now: Box::new(|| 1_000),
        begin_session: Box::new(|_| Ok("fixture".into())),
        session_active: Box::new(move |_| {
            let n = active.get() + 1;
            active.set(n);
            n < 5
        }),
        end_session: Box::new(|_| {}),
        client: "AgentCheck".into(),
        process_id: 42,
    };
    let mut agent = Agent::new(&store, options)?;
    agent
        .request(&json!({"op":"authorize","project":"Review","permissions":["year"],"ids":[id]}))?;
    let version = store.paper(&id)?["version"].clone();
    assert!(agent.request(&json!({"op":"apply","operationID":"revoked","items":[{"id":id,"version":version,"year":"2026","source":"publisher"}]})).is_err());
    assert_eq!(store.paper(&id)?["year"], "");
    let count: i64 = store.db.query_row(
        "SELECT count(*) FROM agent_operations WHERE operation_id='revoked'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(count, 0);
    Ok(())
}

#[test]
fn merge_plan_apply_and_legacy_keyed_undo_roundtrip() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path(), true)?;
    store.call("project", &json!({"name":"Review"}), "test")?;
    let target=store.call("importPDF",&json!({"name":"Target.pdf","bytes":base64::Engine::encode(&base64::engine::general_purpose::STANDARD,b"%PDF-1.4\ntarget\n%%EOF"),"pages":1,"project":"Review","metadata":{"title":"Target","authors":"","year":"","doi":"10.1234/same","journal":""}}),"test")?;
    let source=store.call("importPDF",&json!({"name":"Source.pdf","bytes":base64::Engine::encode(&base64::engine::general_purpose::STANDARD,b"%PDF-1.4\nsource\n%%EOF"),"pages":1,"project":"Review","metadata":{"title":"Source","authors":"Ada Lee","year":"2024","doi":"10.1234/same","journal":"Journal"}}),"test")?;
    let target_id = target["id"].as_str().unwrap();
    let source_id = source["id"].as_str().unwrap();
    let mut agent = Agent::new(&store, options(Rc::new(Cell::new(true))))?;
    agent.request(&json!({"op":"authorize","project":"Review","permissions":["merge"],"ids":[target_id,source_id],"merges":[{"target":target_id,"source":source_id}]}))?;
    let item = json!({"target":target_id,"source":source_id,"targetVersion":target["paper"]["version"],"sourceVersion":source["paper"]["version"]});
    let plan = agent
        .request(&json!({"op":"plan","kind":"merge","operationID":"merge-1","items":[item]}))?;
    assert_eq!(plan["items"][0]["status"], "ready");
    assert_eq!(plan["items"][0]["attachments"].as_array().unwrap().len(), 2);
    assert!(
        plan["items"][0]["fields"]
            .as_array()
            .unwrap()
            .iter()
            .any(|field| field["field"] == "title" && field["action"] == "keep")
    );
    assert!(
        plan["items"][0]["fields"]
            .as_array()
            .unwrap()
            .iter()
            .any(|field| field["field"] == "authors" && field["action"] == "fill")
    );

    let applied = agent
        .request(&json!({"op":"apply","kind":"merge","operationID":"merge-1","items":[item]}))?;
    assert_eq!(applied["items"][0]["status"], "merged");
    let saved = store.paper(target_id)?;
    assert_eq!(saved["title"], "Target");
    assert_eq!(saved["authors"], "Ada Lee");
    assert_eq!(saved["year"], "2024");
    let undone = agent.request(&json!({"op":"undo","operationID":"merge-1"}))?;
    assert_eq!(undone["items"][0]["status"], "undone");
    let restored = store.paper(target_id)?;
    assert_eq!(restored["title"], "Target");
    assert_eq!(restored["authors"], "");
    assert_eq!(restored["year"], "");
    let response: String = store.db.query_row(
        "SELECT response FROM agent_operations WHERE operation_id='merge-1'",
        [],
        |row| row.get(0),
    )?;
    let response: serde_json::Value = serde_json::from_str(&response)?;
    assert_eq!(response["reversed"][source_id]["client"], "AgentCheck");
    assert_eq!(
        agent.request(&json!({"op":"undo","operationID":"merge-1"}))?["items"][0]["status"],
        "already-undone"
    );
    Ok(())
}
