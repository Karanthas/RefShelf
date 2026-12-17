use crate::{
    Store, bib, index, references,
    system::{atomic_write, shell},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};
use std::{fs, path::Path};

fn word(op: &str, args: &Value) -> Result<Value> {
    if op == "wordRead" {
        return shell("word.ps1", &json!({"action":op}));
    }
    let valid = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    let token = args["token"].as_str().context("Word 文稿令牌无效")?;
    ensure!(token.len() == 43 && valid(token), "Word 文稿已变化");
    let mut request = json!({"action":op,"token":token});
    if op == "wordApply" {
        let updates = args["updates"].as_array().context("无效的引文")?;
        ensure!(
            updates.len() <= 10000
                && (!updates.is_empty()
                    || args.get("insert").is_some()
                    || args.get("bibliography").is_some()),
            "Word 更新无效"
        );
        let field = |value: &Value, update: bool| -> Result<Value> {
            let code = value["code"].as_str().context("引文代码无效")?;
            let text = value["text"].as_str().context("引文内容无效")?;
            ensure!(
                code.starts_with("RS1_") && (5..=24000).contains(&code.len()) && valid(code),
                "引文代码无效"
            );
            ensure!(
                !text.is_empty()
                    && !text
                        .chars()
                        .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t')),
                "引文内容无效"
            );
            let mut result = json!({"code":code,"text":text});
            if update {
                result["index"] = json!(
                    value["index"]
                        .as_u64()
                        .filter(|i| *i > 0)
                        .context("引文位置无效")?
                );
            }
            Ok(result)
        };
        request["updates"] = Value::Array(
            updates
                .iter()
                .map(|v| field(v, true))
                .collect::<Result<_>>()?,
        );
        for key in ["insert", "bibliography"] {
            if let Some(value) = args.get(key) {
                request[key] = field(value, false)?;
            }
        }
    }
    shell("word.ps1", &request)
}
pub fn call(
    store: &Store,
    base: &Path,
    picked: &mut crate::import::Picks,
    op: &str,
    args: &Value,
) -> Result<Value> {
    let settings = base.join("Preferences/project-bib.json");
    match op {
        "wordRead" | "wordCopy" | "wordApply" => word(op, args),
        "bibSync" | "bibUnbind" => bib::call(store, &settings, op, args, None),
        "bibBind" => {
            let choice = shell(
                "shell.ps1",
                &json!({"action":"saveFile","name":"References.bib","filter":"BibTeX / BibLaTeX (*.bib)|*.bib","title":"关联项目书目","overwrite":false}),
            )?;
            let Some(path) = choice.as_str() else {
                return Ok(Value::Null);
            };
            bib::call(store, &settings, op, args, Some(Path::new(path)))
        }
        "json" | "markdown" | "export" => {
            let (ext, name) = match op {
                "json" => ("json", "Paper.json"),
                "markdown" => ("md", "Paper.md"),
                _ => ("bib", "References.bib"),
            };
            let choice = shell(
                "shell.ps1",
                &json!({"action":"saveFile","name":name,"filter":format!("*.{ext}|*.{ext}"),"title":"导出"}),
            )?;
            let Some(path) = choice.as_str().map(Path::new) else {
                return Ok(Value::Null);
            };
            ensure!(
                path.extension()
                    .is_some_and(|x| x.eq_ignore_ascii_case(ext))
                    && !path
                        .parent()
                        .context("路径无效")?
                        .canonicalize()?
                        .starts_with(&store.root),
                "请选择文献库以外的文件"
            );
            if op == "export" && settings.exists() {
                let prefs: Value = serde_json::from_slice(&fs::read(settings)?)?;
                for item in prefs["bindings"].as_array().context("项目书目设置已损坏")? {
                    let target = Path::new(item["target"].as_str().context("书目路径无效")?);
                    ensure!(
                        !target.as_os_str().eq_ignore_ascii_case(path.as_os_str())
                            && (!path.exists()
                                || target.canonicalize().ok() != path.canonicalize().ok()),
                        "文件由项目自动更新，请选择其他文件名"
                    );
                }
            }
            let output = if op == "export" {
                store.call("bib", args, "desktop")?
            } else {
                index::call(store, op, args)?
            };
            atomic_write(path, output.as_str().context("导出失败")?.as_bytes())?;
            Ok(json!(true))
        }
        "ocrPage" => {
            let image = args["image"].as_str().context("缺少选区图像")?;
            ensure!(image.len() <= 48 * 1024 * 1024, "选区图像过大");
            let bytes = B64.decode(image)?;
            ensure!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "无效的选区图像");
            index::ocr(&bytes)
        }
        "getReference" | "commitReferences" | "undoReference" | "discardReferences" => {
            references::call(store, op, args)
        }
        _ => crate::import::call(store, picked, op, args),
    }
}
