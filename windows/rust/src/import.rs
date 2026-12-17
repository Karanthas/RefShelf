use crate::{Store, network, references, system::shell};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{collections::HashMap, fs, path::PathBuf, time::Instant};
use uuid::Uuid;

pub type Picks = HashMap<String, (PathBuf, Instant)>;

fn files(title: &str, filter: &str, multiple: bool) -> Result<Vec<PathBuf>> {
    let paths = shell(
        "shell.ps1",
        &json!({"action":"openFiles","title":title,"filter":filter,"multiple":multiple}),
    )?;
    Ok(serde_json::from_value(paths)?)
}

fn pick(picked: &mut Picks, args: &Value) -> Result<Value> {
    picked.clear();
    let mut paths = Vec::new();
    if args["folder"] == true {
        let selection = shell(
            "shell.ps1",
            &json!({"action":"openFolder","title":"选择 PDF 文件夹","create":false}),
        )?;
        let Some(folder) = selection.as_str() else {
            return Ok(json!([]));
        };
        let mut folders = vec![PathBuf::from(folder).canonicalize()?];
        while let Some(path) = folders.pop() {
            for entry in path.read_dir()? {
                let entry = entry?;
                let kind = entry.file_type()?;
                let path = entry.path();
                if kind.is_symlink() || path.canonicalize()? != path {
                    continue;
                }
                if kind.is_dir() {
                    folders.push(path)
                } else if kind.is_file()
                    && path
                        .extension()
                        .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
                {
                    paths.push(path);
                    ensure!(paths.len() <= 2000, "一次最多选择 2000 篇 PDF");
                }
            }
        }
        paths.sort();
    } else {
        paths = files(
            "选择 PDF",
            "PDF 文件 (*.pdf)|*.pdf",
            args["multiple"] == true,
        )?;
    }
    let mut rows = Vec::new();
    for path in paths.into_iter().take(2000) {
        let path = path.canonicalize()?;
        ensure!(
            path.is_file()
                && path
                    .extension()
                    .is_some_and(|s| s.eq_ignore_ascii_case("pdf")),
            "请选择 PDF 文件"
        );
        let token = Uuid::new_v4().to_string();
        rows.push(json!({"name":path.file_name().unwrap().to_string_lossy(),"token":token}));
        picked.insert(token, (path, Instant::now()));
    }
    Ok(Value::Array(rows))
}

pub fn call(store: &Store, picked: &mut Picks, op: &str, args: &Value) -> Result<Value> {
    let url = || args["url"].as_str().context("来源网址不可用");
    match op {
        "pickPDF" => pick(picked, args),
        "readPickedPDF" => {
            let (path, created) = picked
                .get(args["token"].as_str().context("请重新选择 PDF")?)
                .context("请重新选择 PDF")?;
            ensure!(
                created.elapsed().as_secs() < 1800
                    && path.canonicalize()? == *path
                    && path.is_file(),
                "请重新选择 PDF"
            );
            ensure!(
                path.metadata()?.len() <= 190 * 1024 * 1024,
                "PDF 超过 190 MiB"
            );
            let bytes = fs::read(path)?;
            ensure!(bytes.starts_with(b"%PDF-"), "文件不是 PDF");
            Ok(json!(STANDARD.encode(bytes)))
        }
        "importPDF" | "attachPDF" => store.call(op, args, "desktop:import"),
        "readBibliographies" => {
            let mut entries = Vec::new();
            for path in files(
                "导入书目",
                "BibTeX / RIS (*.bib;*.bibtex;*.ris)|*.bib;*.bibtex;*.ris",
                true,
            )? {
                let format = match path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "ris" => "ris",
                    "bib" | "bibtex" => "bib",
                    _ => bail!("请选择 BibTeX 或 RIS 文件"),
                };
                ensure!(
                    path.is_file() && path.metadata()?.len() <= 16 * 1024 * 1024,
                    "书目文件超过 16 MiB"
                );
                let text = fs::read_to_string(path).context("请选择 UTF-8 书目文件")?;
                entries.push(json!({"text":text.trim_start_matches('\u{feff}'),"format":format}));
            }
            Ok(Value::Array(entries))
        }
        "stageReferences" => {
            let rows = args["rows"].as_array().context("题录无效")?;
            for row in rows {
                ensure!(
                    row.is_object() && row.get("path").is_none() && row.get("file").is_none(),
                    "题录无效"
                );
                for field in ["url", "pdfURL"] {
                    if let Some(raw) = row[field].as_str().filter(|v| !v.is_empty()) {
                        network::safe_url(raw)?;
                    }
                }
            }
            references::stage(
                store,
                rows.clone(),
                args["project"].as_str().unwrap_or_default(),
                args["token"].as_str(),
            )
        }
        "lookupMetadata" => Ok(Value::String(String::from_utf8(network::fetch(
            url()?,
            true,
        )?)?)),
        "openSource" | "downloadReference" => {
            let download = op == "downloadReference";
            let paper = store.paper(args["id"].as_str().context("文献无效")?)?;
            let (main, other) = if download {
                ("pdfURL", "otherPDFURLs")
            } else {
                ("url", "otherURLs")
            };
            ensure!(
                paper["trashed"] == false
                    && (args["url"] == paper[main]
                        || paper[other]
                            .as_array()
                            .is_some_and(|links| links.contains(&args["url"]))),
                "条目来源已变化"
            );
            let url = network::safe_url(url()?)?;
            if !download {
                return shell(
                    "shell.ps1",
                    &json!({"action":"openSource","url":url.as_str()}),
                );
            }
            ensure!(
                paper["pages"] == 0 && args["version"] == paper["version"],
                "条目已更改，请重新打开"
            );
            Ok(json!(STANDARD.encode(network::fetch(url.as_str(), false)?)))
        }
        _ => bail!("操作不可用 · {op}"),
    }
}
