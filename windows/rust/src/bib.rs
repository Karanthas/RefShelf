use crate::{Store, system::atomic_write};
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

pub fn call(
    store: &Store,
    settings: &Path,
    op: &str,
    args: &Value,
    target: Option<&Path>,
) -> Result<Value> {
    let library = store.root.canonicalize()?;
    let mut config = read_settings(settings)?;
    match op {
        "bibBind" => {
            let project = value(args, "project")?;
            let format = format(value(args, "format")?)?;
            let target = target.ok_or_else(|| anyhow!("未选择书目文件"))?;
            bind(store, &library, &mut config, project, format, target)?;
            write_settings(settings, &config)?;
            links(&config, &library)
        }
        "bibUnbind" => {
            let project = value(args, "project")?;
            let format = format(value(args, "format")?)?;
            let before = config["bindings"].as_array().unwrap().len();
            config["bindings"].as_array_mut().unwrap().retain(|b| {
                !(same_path(&b["library"], &library)
                    && b["project"] == project
                    && b["format"] == format)
            });
            if config["bindings"].as_array().unwrap().len() == before {
                bail!("找不到项目书目绑定")
            }
            write_settings(settings, &config)?;
            links(&config, &library)
        }
        "bibSync" => {
            let snapshot = store.call("snapshot", &json!({}), "desktop")?;
            let before = config.clone();
            for binding in config["bindings"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .filter(|b| same_path(&b["library"], &library))
            {
                sync_one(store, &snapshot, &library, binding)?;
            }
            if config != before {
                write_settings(settings, &config)?
            }
            links(&config, &library)
        }
        _ => bail!("项目书目操作不可用"),
    }
}

fn bind(
    store: &Store,
    library: &Path,
    config: &mut Value,
    project: &str,
    format: &str,
    target: &Path,
) -> Result<()> {
    if project.is_empty() {
        bail!("项目无效")
    }
    let target = normal_target(target)?;
    if target
        .extension()
        .and_then(|v| v.to_str())
        .map(str::to_lowercase)
        .as_deref()
        != Some("bib")
    {
        bail!("请选择 .bib 文件")
    }
    if target.starts_with(library) {
        bail!("不能将自动书目保存在文献库内部")
    }
    if target.exists() {
        bail!("请选择新的 .bib 文件名，已有文件不会被覆盖")
    }
    if config["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| same_path(&b["target"], &target))
    {
        bail!("这个文件已由 RefShelf 自动管理")
    }
    let output = output(store, project, format, None)?;
    let temp = stage(&target, output.as_bytes())?;
    match fs::hard_link(&temp, &target) {
        Ok(_) => {}
        Err(e) => {
            let _ = fs::remove_file(temp);
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                bail!("请选择新的 .bib 文件名，已有文件不会被覆盖")
            }
            return Err(e.into());
        }
    }
    let _ = fs::remove_file(temp);
    let binding = json!({"library":library,"project":project,"format":format,"target":target,"expected":digest(output.as_bytes()),"status":"ok"});
    let bindings = config["bindings"].as_array_mut().unwrap();
    if let Some(index) = bindings.iter().position(|b| {
        same_path(&b["library"], library) && b["project"] == project && b["format"] == format
    }) {
        bindings[index] = binding
    } else {
        bindings.push(binding)
    }
    Ok(())
}
fn sync_one(store: &Store, snapshot: &Value, library: &Path, binding: &mut Value) -> Result<()> {
    if matches!(binding["status"].as_str(), Some("conflict" | "missing")) {
        return Ok(());
    }
    let target = PathBuf::from(value(binding, "target")?);
    if normal_target(&target).is_ok_and(|p| p.starts_with(library)) {
        binding["status"] = json!("error");
        binding["message"] = json!("自动书目路径不安全");
        return Ok(());
    }
    let current = match safe_file(&target) {
        Ok(v) => v,
        Err(e) => {
            binding["status"] = json!(if target.exists() { "error" } else { "missing" });
            binding["message"] = json!(if target.exists() {
                e.to_string()
            } else {
                "书目文件已移走，自动更新已暂停".to_owned()
            });
            return Ok(());
        }
    };
    if digest(&current) != value(binding, "expected")? {
        binding["status"] = json!("conflict");
        binding["message"] = json!("文件已在 RefShelf 外修改，自动更新已暂停");
        return Ok(());
    }
    let output = output(
        store,
        value(binding, "project")?,
        format(value(binding, "format")?)?,
        Some(snapshot),
    )?;
    if digest(output.as_bytes()) == value(binding, "expected")? {
        binding["status"] = json!("ok");
        binding.as_object_mut().unwrap().remove("message");
        return Ok(());
    }
    let before = keys(std::str::from_utf8(&current)?);
    let after = keys(&output);
    let moves = snapshot["papers"]
        .as_array()
        .unwrap_or(&vec![])
        .iter()
        .filter_map(|p| {
            let key = p["key"].as_str()?;
            if before.contains(key) && !after.contains(key) {
                let target = p["mergedInto"].as_str()?;
                let main = snapshot["papers"]
                    .as_array()?
                    .iter()
                    .find(|v| v["id"] == target)
                    .and_then(|v| v["key"].as_str())
                    .unwrap_or(target);
                Some(format!("{key} → {main}"))
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    if !moves.is_empty() {
        binding["status"] = json!("conflict");
        binding["message"] = json!(format!("已保留原文件，请迁移引用键 · {}", moves.join("、")));
        return Ok(());
    }
    let temporary = stage(&target, output.as_bytes())?;
    let latest = safe_file(&target)?;
    if digest(&latest) != value(binding, "expected")? {
        let _ = fs::remove_file(temporary);
        binding["status"] = json!("conflict");
        binding["message"] = json!("文件已在 RefShelf 外修改，自动更新已暂停");
        return Ok(());
    }
    fs::rename(temporary, &target)?;
    binding["expected"] = json!(digest(output.as_bytes()));
    binding["status"] = json!("ok");
    binding.as_object_mut().unwrap().remove("message");
    Ok(())
}

fn output(store: &Store, project: &str, format: &str, supplied: Option<&Value>) -> Result<String> {
    let owned;
    let snapshot = if let Some(snapshot) = supplied {
        snapshot
    } else {
        owned = store.call("snapshot", &json!({}), "desktop")?;
        &owned
    };
    if !snapshot["projects"]
        .as_array()
        .is_some_and(|p| p.iter().any(|v| v == project))
    {
        bail!("未找到项目 · {project}")
    }
    let active = snapshot["papers"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| {
            !p["trashed"].as_bool().unwrap_or(false)
                && p["projects"]
                    .as_array()
                    .is_some_and(|v| v.iter().any(|n| n == project))
        })
        .collect::<Vec<_>>();
    let ids = active
        .iter()
        .filter(|p| {
            !p["mergedInto"]
                .as_str()
                .is_some_and(|id| active.iter().any(|candidate| candidate["id"] == id))
        })
        .map(|p| p["id"].clone())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        Ok(String::new())
    } else {
        Ok(store
            .call("bib", &json!({"ids":ids,"format":format}), "desktop")?
            .as_str()
            .unwrap_or("")
            .to_owned())
    }
}
// An empty folder can reuse the path of a library that was moved away.
// Its old bindings must never drive exports for the new occupant.
pub(crate) fn detach_reused_path(base: &Path, library: &Path) -> Result<()> {
    let path = base.join("Preferences/project-bib.json");
    let mut config = read_settings(&path)?;
    let bindings = config["bindings"].as_array_mut().unwrap();
    let before = bindings.len();
    bindings.retain(|binding| !same_path(&binding["library"], library));
    if bindings.len() != before {
        write_settings(&path, &config)?;
    }
    Ok(())
}
fn read_settings(path: &Path) -> Result<Value> {
    if !path.exists() {
        return Ok(json!({"version":1,"bindings":[]}));
    }
    let data: Value =
        serde_json::from_slice(&fs::read(path)?).map_err(|_| anyhow!("项目书目设置已损坏"))?;
    if data["version"] != 1 || !data["bindings"].is_array() {
        bail!("项目书目设置已损坏")
    }
    for b in data["bindings"].as_array().unwrap() {
        if !Path::new(value(b, "library")?).is_absolute()
            || !Path::new(value(b, "target")?).is_absolute()
            || !value(b, "target")?.to_ascii_lowercase().ends_with(".bib")
        {
            bail!("项目书目路径无效")
        }
        for field in ["project", "format", "expected", "status"] {
            if !b[field].is_string() {
                bail!("项目书目设置已损坏")
            }
        }
    }
    Ok(data)
}
fn write_settings(path: &Path, value: &Value) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?
    }
    atomic_write(path, &serde_json::to_vec(value)?)
}
fn links(config: &Value, library: &Path) -> Result<Value> {
    Ok(json!(config["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|b| same_path(&b["library"], library))
        .map(|b| {
            let mut link = json!({
                "project":b["project"],
                "format":b["format"],
                "file":Path::new(b["target"].as_str().unwrap()).file_name().unwrap().to_string_lossy(),
                "status":b["status"]
            });
            if let Some(message) = b.get("message") {
                link["message"] = message.clone();
            }
            link
        })
        .collect::<Vec<_>>()))
}
fn normal_target(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        bail!("书目路径无效")
    }
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("书目路径无效"))?
        .canonicalize()?;
    Ok(parent.join(path.file_name().ok_or_else(|| anyhow!("书目路径无效"))?))
}
fn safe_file(path: &Path) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.nlink() != 1 {
        bail!("书目文件已被替换")
    }
    Ok(fs::read(path)?)
}
#[cfg(unix)]
trait Links {
    fn nlink(&self) -> u64;
}
#[cfg(unix)]
impl Links for fs::Metadata {
    fn nlink(&self) -> u64 {
        use std::os::unix::fs::MetadataExt;
        MetadataExt::nlink(self)
    }
}
#[cfg(windows)]
trait Links {
    fn nlink(&self) -> u64;
}
#[cfg(windows)]
impl Links for fs::Metadata {
    fn nlink(&self) -> u64 {
        1
    }
}
fn stage(target: &Path, data: &[u8]) -> Result<PathBuf> {
    let tmp = target
        .parent()
        .unwrap()
        .join(format!(".refshelf-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    use std::io::Write;
    let mut f = options.write(true).create_new(true).open(&tmp)?;
    f.write_all(data)?;
    f.sync_all()?;
    drop(f);
    if fs::read(&tmp)? != data {
        let _ = fs::remove_file(&tmp);
        bail!("临时书目校验失败")
    }
    Ok(tmp)
}
fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
fn keys(text: &str) -> BTreeSet<String> {
    text.lines()
        .filter_map(|line| {
            line.strip_prefix('@')?
                .split_once('{')?
                .1
                .strip_suffix(',')
                .map(str::to_owned)
        })
        .collect()
}
fn value<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{key}无效"))
}
fn format(v: &str) -> Result<&str> {
    if ["bibtex", "biblatex"].contains(&v) {
        Ok(v)
    } else {
        bail!("书目格式无效")
    }
}
fn same_path(value: &Value, path: &Path) -> bool {
    value.as_str().is_some_and(|v| {
        let stored = Path::new(v);
        stored == path
            || normal_target(stored)
                .is_ok_and(|p| p.as_os_str().eq_ignore_ascii_case(path.as_os_str()))
    })
}
