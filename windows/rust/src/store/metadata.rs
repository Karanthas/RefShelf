use super::*;
use anyhow::ensure;

pub(crate) const FIELDS: [&str; 7] = [
    "title", "authors", "year", "journal", "doi", "arxiv", "pmid",
];
const SAVE: &str = "desktop:metadata";
const UNDO: &str = "desktop:undoMetadata";

fn set_field(
    paper: &mut Value,
    key: &str,
    value: &str,
    source: Option<&str>,
    evidence: Option<&Value>,
    revision: i64,
) {
    paper[key] = json!(value);
    for (group, entry) in [
        ("fieldSources", source.map(Value::from)),
        ("evidence", evidence.cloned()),
    ] {
        if let Some(v) = entry {
            paper[group][key] = v;
        } else if let Some(map) = paper[group].as_object_mut() {
            map.remove(key);
        }
    }
    paper["fieldRevisions"][key] = json!(revision);
}

pub(super) fn mark_legacy_edits(
    data: &mut Map<String, Value>,
    current: &Value,
    actor: &str,
    revision: i64,
) {
    for key in FIELDS {
        if let Some(value) = data.get(key).and_then(Value::as_str)
            && current[key] != value
        {
            let source = if actor != "desktop" {
                actor
            } else if value.is_empty() {
                "cleared"
            } else {
                "manual"
            };
            data.entry("fieldSources").or_insert(json!({}))[key] = json!(source);
            let revisions = data.entry("fieldRevisions").or_insert(json!({}));
            revisions[key] = json!(revision);
            revisions["confirmed"] = json!(revision);
            data.insert("confirmed".into(), json!(false));
            if let Some(map) = data.get_mut("evidence").and_then(Value::as_object_mut) {
                map.remove(key);
            }
        }
    }
}

fn audit(p: &Value, keys: &[&str]) -> Value {
    let mut out = json!({"confirmed": p["confirmed"]==true, "needsReview":p["needsReview"]==true,
        "fieldSources":{}, "fieldRevisions":{}, "evidence":{}});
    for key in keys {
        out[*key] = json!(p[*key].as_str().unwrap_or(""));
        for group in ["fieldSources", "fieldRevisions", "evidence"] {
            if let Some(value) = p[group].get(*key) {
                out[group][*key] = value.clone();
            }
        }
    }
    if let Some(rev) = p["fieldRevisions"].get("confirmed") {
        out["fieldRevisions"]["confirmed"] = rev.clone();
    }
    out
}

impl Store {
    pub(crate) fn link_version(&self, original: &str, new: &str) -> Result<()> {
        ensure!(original != new, "不能关联同一条目");
        let mut parent = self.paper(original)?;
        ensure!(parent["trashed"] == false, "原条目已移至废纸篓");
        if !parent["versions"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == new))
        {
            parent
                .as_object_mut()
                .unwrap()
                .entry("versions")
                .or_insert(json!([]))
                .as_array_mut()
                .context("版本关联无效")?
                .push(json!(new));
            self.save(&parent, "desktop:import", false, false)?;
        }
        Ok(())
    }

    pub(super) fn metadata(&self, op: &str, args: &Value) -> Result<Value> {
        if args["libraryID"] != self.library_id {
            ensure!(op == "saveMetadata", "文献库已切换");
            let conflicts = args["items"]
                .as_array()
                .context("缺少条目")?
                .iter()
                .map(|item| json!({"id":item["id"],"status":"conflict","message":"文献库已切换"}))
                .collect::<Vec<_>>();
            return Ok(json!({"results":conflicts}));
        }
        if op == "metadataDetail" {
            let mut paper = self.paper(value_str(args, "id")?)?;
            ensure!(paper["trashed"] == false, "条目已移至废纸篓");
            paper.as_object_mut().unwrap().remove("fieldRevisions");
            return Ok(paper);
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let undo = op == "undoMetadata";
        let mut out = json!({});
        let mut changes = Vec::new();
        let mut results = Vec::new();
        if undo {
            let batch = value_str(args, "batch")?;
            let encoded:String=tx.query_row(
                "SELECT changes FROM metadata_batches WHERE batch=? AND actor=? AND undone IS NULL",
                params![batch,SAVE], |r|r.get(0),
            ).optional()?.context("批次已撤销或不可用")?;
            for item in serde_json::from_str::<Vec<Value>>(&encoded)? {
                results.push(self.undo_item(&item)?);
            }
            tx.execute(
                "UPDATE metadata_batches SET undone=? WHERE batch=?",
                params![now(), batch],
            )?;
        } else {
            let mode = value_str(args, "mode")?;
            ensure!(
                matches!(mode, "edit" | "apply" | "confirm" | "auto"),
                "保存方式无效"
            );
            let items = args["items"].as_array().context("缺少条目")?;
            ensure!(!items.is_empty(), "请先选择条目");
            for item in items {
                results.push(self.save_item(mode, item, &mut changes).unwrap_or_else(
                    |e| json!({"id":item["id"],"status":"failed","message":e.to_string()}),
                ));
            }
            if !changes.is_empty() {
                let batch = Uuid::new_v4().to_string();
                tx.execute(
                    "INSERT INTO metadata_batches(batch,actor,created,changes) VALUES(?,?,?,?)",
                    params![batch, SAVE, now(), serde_json::to_string(&changes)?],
                )?;
                out["batch"] = json!(batch);
            }
        }
        tx.commit()?;
        out["results"] = json!(results);
        Ok(out)
    }

    fn save_item(&self, mode: &str, item: &Value, changes: &mut Vec<Value>) -> Result<Value> {
        let id = value_str(item, "id")?;
        let current = self.paper(id)?;
        if current["trashed"] != false
            || item["version"] != current["version"]
            || item["hash"] != current["hash"]
        {
            return Ok(json!({"id":id,"status":"conflict","message":"条目或附件已变化"}));
        }
        let revision = current["version"].as_i64().context("缺少条目版本")? + 1;
        let mut next = current.clone();
        let mut changed = Vec::new();
        if mode == "confirm" {
            ensure!(
                item.get("fields")
                    .is_none_or(|v| v.as_object().is_some_and(Map::is_empty)),
                "确认时不能修改字段"
            );
            if current["confirmed"] != true || current["needsReview"] == true {
                next["confirmed"] = json!(true);
                next["needsReview"] = json!(false);
                next["fieldRevisions"]["confirmed"] = json!(revision);
            }
        } else {
            for (field, raw) in item["fields"].as_object().context("字段无效")? {
                let key = field.as_str();
                if mode == "edit" && matches!(key, "tags" | "projects") {
                    next[key] = json!(string_array(raw)?);
                    continue;
                }
                ensure!(FIELDS.contains(&key), "不能修改字段 {key}");
                let mut value = clean(
                    raw.as_str().context("字段类型无效")?,
                    if key == "title" { 10000 } else { 4000 },
                )?;
                let old = current[key].as_str().unwrap_or("");
                let previous = current["fieldSources"][key].as_str().unwrap_or("");
                if mode == "auto"
                    && (!self.new_pdfs.borrow().contains(id)
                        || value.is_empty()
                        || current["confirmed"] == true
                        || matches!(previous, "manual" | "cleared")
                        || (!old.trim().is_empty() && !(key == "title" && previous == "filename")))
                {
                    continue;
                }
                if !value.is_empty() && matches!(key, "doi" | "arxiv" | "pmid") {
                    value = crate::references::normalize_id(&value, key);
                    let pattern = match key {
                        "doi" => r"^10\.[0-9]{4,9}/\S+$",
                        "arxiv" => {
                            r"^(?:[0-9]{4}\.[0-9]{4,5}|[a-z][a-z0-9.+-]*/[0-9]{7})(?:v[0-9]+)?$"
                        }
                        _ => r"^[1-9][0-9]{0,11}$",
                    };
                    ensure!(Regex::new(pattern)?.is_match(&value), "标识符格式不正确");
                }
                ensure!(key != "title" || !value.is_empty(), "请填写题名");
                if old == value {
                    continue;
                }
                let source = if value.is_empty() {
                    "cleared"
                } else if mode == "edit" {
                    "manual"
                } else {
                    item["fieldSources"][key].as_str().context("缺少字段来源")?
                };
                ensure!(
                    !source.trim().is_empty() && source.len() <= 256 && !source.contains('\0'),
                    "字段来源无效"
                );
                if mode == "auto" {
                    ensure!(
                        source.starts_with("pdf.") || source.starts_with("xmp.") || source == "ocr",
                        "自动补全仅可使用本机识别结果"
                    );
                }
                let evidence = item["evidence"]
                    .get(key)
                    .filter(|_| mode != "edit" && !value.is_empty());
                if let Some(e) = evidence {
                    ensure!(
                        e["page"]
                            .as_u64()
                            .is_some_and(|n| n > 0 && n <= current["pages"].as_u64().unwrap_or(0))
                            && e.get("box").is_none_or(crate::index::valid_box)
                            && e.as_object().is_some_and(|m| m
                                .keys()
                                .all(|k| matches!(k.as_str(), "page" | "box"))),
                        "证据位置无效"
                    );
                }
                set_field(&mut next, key, &value, Some(source), evidence, revision);
                changed.push(key);
            }
            if !changed.is_empty() {
                next["confirmed"] = json!(false);
                next["fieldRevisions"]["confirmed"] = json!(revision);
            }
        }
        if next == current {
            return Ok(json!({"id":id,"status":"unchanged"}));
        }
        let saved = self.save(&next, SAVE, false, false)?;
        if mode == "apply" {
            changes.push(json!({"id":id,"hash":current["hash"],"before":audit(&current,&changed),"after":audit(&saved,&changed)}));
        }
        Ok(json!({"id":id,"status":"saved"}))
    }

    fn undo_item(&self, item: &Value) -> Result<Value> {
        let id = value_str(item, "id")?;
        let mut next = self.paper(id)?;
        if next["hash"] != item["hash"] || next["trashed"] != false {
            return Ok(json!({"id":id,"status":"conflict","message":"条目或附件已变化"}));
        }
        let before = &item["before"];
        let after = &item["after"];
        let revision = next["version"].as_i64().context("缺少条目版本")? + 1;
        let mut skipped = Vec::new();
        let mut count = 0;
        for key in FIELDS {
            if after.get(key).is_none() {
                continue;
            }
            if !after["fieldRevisions"][key].is_i64()
                || next[key] != after[key]
                || ["fieldRevisions", "fieldSources", "evidence"]
                    .iter()
                    .any(|group| next[*group][key] != after[*group][key])
            {
                skipped.push(key);
                continue;
            }
            set_field(
                &mut next,
                key,
                value_str(before, key)?,
                before["fieldSources"][key].as_str(),
                before["evidence"].get(key),
                revision,
            );
            count += 1;
        }
        if count == 0 {
            return Ok(json!({"id":id,"status":"conflict","message":"字段已修改，已保留当前值"}));
        }
        if skipped.is_empty()
            && next["fieldRevisions"]["confirmed"] == after["fieldRevisions"]["confirmed"]
            && next["confirmed"] == after["confirmed"]
            && next["needsReview"] == after["needsReview"]
        {
            next["confirmed"] = before["confirmed"].clone();
            next["needsReview"] = before["needsReview"].clone();
            next["fieldRevisions"]["confirmed"] = json!(revision);
        }
        self.save(&next, UNDO, false, false)?;
        let mut result = json!({"id":id,"status":"saved"});
        if !skipped.is_empty() {
            result["message"] = json!(format!("保留后续修改的字段 {}", skipped.join("、")));
        }
        Ok(result)
    }
}
