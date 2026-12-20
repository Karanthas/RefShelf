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

#[test]
fn research_scoped_pages_context_and_disable() -> anyhow::Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use refshelf::{
        attachment::Attachment,
        desktop::{Desktop, validate_link},
        references,
    };
    use serde_json::Value;
    let root = tempfile::tempdir()?;
    let store = Store::open(&root.path().join("Library"), true)?;
    store.call("project", &json!({"name":"Review"}), "test")?;
    let mut sample: Value =
        serde_json::from_str(include_str!("../../../scripts/research-sample.json"))?;
    sample["A"].as_array_mut().unwrap().extend([
        json!("Results"),
        json!("The observed effect was small."),
        json!("Discussion"),
        json!("One possible interpretation follows."),
    ]);
    let mut ids = json!({});
    let pdf = |lines: &[Value]| -> anyhow::Result<Vec<u8>> {
        let source = std::process::Command::new("node")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .args([
                "--input-type=module",
                "-e",
                r#"import {pdf} from '../../scripts/windows-fixture.mjs';
                const bytes = pdf(process.argv.slice(1).join('\n'))
                bytes.write('10', bytes.indexOf('16 Tf'))
                process.stdout.write(bytes)"#,
            ])
            .args(lines.iter().map(|line| line.as_str().unwrap()))
            .output()?;
        assert!(source.status.success());
        Ok(source.stdout)
    };
    for name in ["A", "B", "D"] {
        let lines = sample[name].as_array().unwrap();
        let paper = store.call(
            "importPDF",
            &json!({"name":format!("{name}.pdf"), "project":"Review",
            "bytes":STANDARD.encode(pdf(lines)?), "pages":1}),
            "test",
        )?;
        ids[name] = paper["id"].clone();
        let blocks = lines
            .iter()
            .enumerate()
            .map(|(i, text)| {
                json!({
                    "text":text, "box":[0.116,0.104 + 0.076 * i as f64,0.68,0.019], "confidence":1.0
                })
            })
            .collect::<Vec<_>>();
        index::call(
            &store,
            "indexPage",
            &json!({"id":ids[name], "page":1, "hash":paper["paper"]["hash"], "blocks":blocks}),
        )?;
    }
    let rows = references::stage(
        &store,
        vec![json!({"format":"bib","title":"Metadata only","key":"C","raw":"","origin":"C.bib"})],
        "Review",
        None,
    )?;
    ids["C"] =
        references::call(&store, "commitReferences", &json!({"items":rows}))?["newIDs"][0].clone();
    let file = Attachment::default();
    let mut desktop = Desktop::new(root.path().into(), false, file.clone());
    assert_eq!(desktop.call(&json!({"op":"researchEnabled"}))?, false);
    desktop.call(&json!({"op":"researchEnabled","enabled":true}))?;
    let mut agent = Agent::new(&store, options(Rc::new(Cell::new(true))))?;
    agent.set_research_runtime(
        root.path().into(),
        env!("CARGO_BIN_EXE_refshelf-agent").into(),
    );
    let auth = json!({"op":"authorize","project":"Review","permissions":["metadata","evidence"],"ids":[ids["A"],ids["B"],ids["C"]]});
    agent.request(&auth)?;
    let query = json!({"op":"research.search","terms":["accountability"],"limit":1});
    let first = agent.request(&query)?;
    let last = agent.request(&json!({"op":"research.search","cursor":first["nextCursor"]}))?;
    assert_eq!(first["truncated"], true);
    assert_eq!(last["truncated"], false);
    for page in [&first, &last] {
        assert_eq!(
            page["coverage"],
            json!({"inScope":3,"complete":2,"partial":0,"unindexed":0,"noPdf":1,"matchedPapers":2})
        );
        assert_eq!(page["incomplete"], true);
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert_eq!(page["gaps"][0]["id"], ids["C"]);
    }
    let mut hits = [&first["items"][0], &last["items"][0]];
    if hits[0]["id"] != ids["A"] {
        hits.swap(0, 1);
    }
    assert_eq!(hits[0]["id"], ids["A"]);
    assert_eq!(hits[1]["id"], ids["B"]);

    let inspect = json!({"op":"research.inspect","evidenceId":hits[0]["evidenceId"]});
    let detail = agent.request(&inspect)?;
    assert_eq!(detail["before"], json!([sample["A"][0]]));
    assert_eq!(detail["text"], sample["A"][1]);
    assert_eq!(detail["after"], json!([sample["A"][2]]));
    assert_eq!(detail["url"], hits[0]["url"]);
    let link = validate_link(detail["url"].as_str().unwrap())?;
    assert_eq!(link["id"], ids["A"]);
    assert_eq!(link["page"], 1);
    assert_eq!(link["hash"], detail["hash"]);
    index::call(
        &store,
        "correct",
        &json!({"id":ids["A"],"page":1,"index":1,"text":"The board retained accountability after correction."}),
    )?;
    assert!(
        agent
            .request(&inspect)
            .unwrap_err()
            .to_string()
            .starts_with("stale_evidence")
    );

    agent.request(&json!({"op":"end"}))?;
    assert!(
        agent
            .request(&inspect)
            .unwrap_err()
            .to_string()
            .starts_with("authorization_required")
    );
    agent.request(&auth)?;
    desktop.call(&json!({"op":"researchEnabled","enabled":false}))?;
    assert!(
        agent
            .request(&query)
            .unwrap_err()
            .to_string()
            .starts_with("research_disabled")
    );
    assert_eq!(
        agent.request(&json!({"op":"search"}))?["items"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    drop(desktop);
    let mut reopened = Desktop::new(root.path().into(), false, file.clone());
    let ticket = reopened.call(&json!({"op":"pdfTicket","id":link["id"],"hash":link["hash"]}))?;
    assert_eq!(
        file.read(&format!("{}/0/4", ticket["token"].as_str().unwrap()))
            .unwrap(),
        b"%PDF"
    );

    reopened.call(&json!({"op":"researchEnabled","enabled":true}))?;
    agent.request(&json!({"op":"authorize","project":"Review","permissions":["metadata","evidence"],"ids":[ids["A"],ids["B"]]}))?;
    let search = |term: &str| json!({"op":"research.search","terms":[term]});
    let original = agent.request(&search("accountability"))?;
    let pending = agent.request(
        &json!({"op":"research.search","terms":["accountability","after correction"],"limit":1}),
    )?;
    let b = original["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == ids["B"])
        .unwrap();
    std::fs::write(
        store
            .root
            .join("files")
            .join(format!("{}.pdf", ids["B"].as_str().unwrap())),
        pdf(&[json!("Freshly changed document")])?,
    )?;
    let remaining =
        agent.request(&json!({"op":"research.search","cursor":pending["nextCursor"]}))?;
    assert_eq!(remaining["items"], json!([]));
    assert_eq!(remaining["truncated"], false);
    assert_eq!(remaining["coverage"]["matchedPapers"], 1);
    assert_eq!(remaining["gaps"][0]["reason"], "attachment_changed");
    for (term, matched) in [("Freshly", 0), ("accountability", 1)] {
        let result = agent.request(&search(term))?;
        assert_eq!(
            result["coverage"],
            json!({"inScope":2,"complete":1,"partial":0,"unindexed":1,"noPdf":0,"matchedPapers":matched})
        );
        assert_eq!(result["incomplete"], true);
        assert_eq!(
            result["gaps"],
            json!([{"id":ids["B"],"key":b["key"],"state":"unindexed","reason":"attachment_changed"}])
        );
        assert_eq!(result["items"].as_array().unwrap().len(), matched);
        if matched == 1 {
            assert_eq!(result["items"][0]["id"], ids["A"]);
        }
    }
    assert!(
        agent
            .request(&json!({"op":"research.inspect","evidenceId":b["evidenceId"]}))
            .unwrap_err()
            .to_string()
            .starts_with("stale_evidence")
    );

    let mut outline = json!({"id":ids["A"],"hash":detail["hash"],"items":[
        {"title":"Results","path":"Results","page":1,"elementIndex":3},
        {"title":"Discussion","path":["Discussion"],"page":1}
    ]});
    index::call(&store, "indexOutline", &outline)?;
    for (term, section) in [
        ("observed effect", "Results"),
        ("possible interpretation", "Discussion"),
    ] {
        let result = agent.request(&search(term))?;
        let item = &result["items"][0];
        assert_eq!(item["section"], json!([section]));
        let expanded =
            agent.request(&json!({"op":"research.inspect","evidenceId":item["evidenceId"]}))?;
        assert_eq!(expanded["section"], item["section"]);
    }
    outline["items"][1]["title"] = json!("Unlocated heading");
    index::call(&store, "indexOutline", &outline)?;
    let uncertain = agent.request(&search("possible interpretation"))?;
    let item = &uncertain["items"][0];
    assert_eq!(item["section"], json!([]));
    assert_eq!(item["text"], sample["A"][6]);
    assert_eq!(item["page"], 1);
    assert_eq!(
        validate_link(item["url"].as_str().unwrap())?["id"],
        ids["A"]
    );
    Ok(())
}
