use crate::{
    Store,
    system::{self, display_path, preferences, save_preferences},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

const CURRENT: &str = env!("CARGO_PKG_VERSION");
const LATEST: &str = "https://api.github.com/repos/Karanthas/RefShelf/releases/latest";

fn parse_version(raw: &str) -> Result<[u32; 3]> {
    let mut split = raw.split('.');
    let mut numbers = [0; 3];
    for number in &mut numbers {
        let part = split.next().context("版本号缺失")?;
        *number = part.parse().context("版本号无效")?;
        ensure!(number.to_string() == part, "版本号无效");
    }
    ensure!(split.next().is_none(), "版本号无效");
    Ok(numbers)
}

fn stable(release: &Value) -> Result<&str> {
    ensure!(
        release["draft"] == false && release["prerelease"] == false,
        "不是稳定版本"
    );
    let tag = release["tag_name"].as_str().context("找不到版本号")?;
    Ok(tag.strip_prefix(['v', 'V']).unwrap_or(tag))
}

fn installer<'a>(release: &'a Value, version: &str) -> Result<(&'a str, &'a str)> {
    ensure!(
        stable(release)? == version && parse_version(version)? > parse_version(CURRENT)?,
        "版本已变化，请重新检查更新"
    );
    let name = format!("RefShelf-{version}-Windows-x64.exe");
    let asset = release["assets"]
        .as_array()
        .and_then(|assets| assets.iter().find(|a| a["name"] == name))
        .context("找不到 Windows x64 安装包")?;
    let tag = release["tag_name"].as_str().unwrap();
    let url = asset["browser_download_url"]
        .as_str()
        .context("缺少下载地址")?;
    ensure!(
        url == format!("https://github.com/Karanthas/RefShelf/releases/download/{tag}/{name}"),
        "安装包来源无效"
    );
    let digest = asset["digest"]
        .as_str()
        .and_then(|d| d.strip_prefix("sha256:"))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .context("缺少有效的 SHA-256 校验值")?;
    Ok((url, digest))
}

pub fn skip(base: &Path, version: &str) -> Result<Value> {
    ensure!(
        parse_version(version)? > parse_version(CURRENT)?,
        "版本号无效"
    );
    let _lock = system::session_lock(base, true)?;
    let mut prefs = preferences(base)?;
    prefs["skippedUpdate"] = json!(version);
    save_preferences(base, &prefs)?;
    Ok(json!(true))
}

fn available(base: &Path, release: &Value, automatic: bool) -> Result<Value> {
    let version = stable(release)?;
    if parse_version(version)? <= parse_version(CURRENT)?
        || (automatic && preferences(base)?["skippedUpdate"] == version)
    {
        return Ok(json!({"version":null}));
    }
    installer(release, version)?;
    Ok(json!({"version":version}))
}

// curl does not follow redirects. Only the exact repository asset URL can
// redirect, once, to GitHub's HTTPS release asset host.
fn download(url: &str, path: &Path) -> Result<()> {
    let metadata = url == LATEST;
    let limit = if metadata { 2_097_152 } else { 268_435_456u64 };
    let mut next = url.to_owned();
    for hop in 0..=1 {
        let mut cmd = crate::network::curl()?;
        let response = cmd
            .args([
                "--max-time",
                if metadata {
                    "15"
                } else if hop == 0 {
                    "45"
                } else {
                    "420"
                },
                "--max-filesize",
                &limit.to_string(),
                "--user-agent",
                "RefShelf",
                "--output",
            ])
            .arg(path)
            .args([
                "--write-out",
                "%{response_code}|%{redirect_url}",
                "--url",
                &next,
            ])
            .output()?;
        ensure!(response.status.success(), "下载失败，请检查网络或稍后重试");
        let out = String::from_utf8(response.stdout)?;
        let (status, redirect) = out.split_once('|').context("下载响应无效")?;
        if status == "200" {
            ensure!(
                path.symlink_metadata()?.is_file() && fs::metadata(path)?.len() <= limit,
                "下载文件无效"
            );
            return Ok(());
        }
        ensure!(
            !metadata
                && hop == 0
                && matches!(status, "301" | "302" | "303" | "307" | "308")
                && crate::network::safe_url(redirect)?.domain()
                    == Some("release-assets.githubusercontent.com"),
            "更新服务不可用或跳转地址无效 (HTTP {status})"
        );
        next = redirect.to_owned();
    }
    anyhow::bail!("下载跳转次数过多")
}

fn latest(base: &Path) -> Result<Value> {
    let temp = tempfile::tempdir_in(base)?;
    let path = temp.path().join("latest.json");
    download(LATEST, &path)?;
    serde_json::from_slice(&fs::read(path)?).context("版本信息无效")
}

pub fn check(base: &Path, automatic: bool) -> Result<Value> {
    available(base, &latest(base)?, automatic)
}

fn verified_file(path: &Path, hash: &str) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ only, held through CreateProcess.
    }
    let mut file = options.open(path)?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest)?;
    ensure!(
        format!("{:x}", digest.finalize()).eq_ignore_ascii_case(hash),
        "安装包 SHA-256 校验失败"
    );
    Ok(file)
}

pub fn install(base: &Path, version: &str) -> Result<Value> {
    let release = latest(base)?;
    let (url, hash) = installer(&release, version)?;
    if system::shell(
        "shell.ps1",
        &json!({"action":"confirmUpdate","version":version}),
    )? != true
    {
        return Ok(json!(false));
    }
    // A running installer can hold its executable open past RefShelf's exit.
    let dir = tempfile::tempdir()?;
    let path = dir
        .path()
        .join(format!("RefShelf-{version}-Windows-x64.exe"));
    download(url, &path)?;
    let _verified = verified_file(&path, hash)?;
    Command::new(&path)
        .current_dir(dir.path())
        .spawn()
        .context("无法打开安装程序")?;
    Ok(json!(true))
}

pub type Candidates = BTreeMap<String, String>;

fn ordinary(path: &Path) -> Result<fs::Metadata> {
    let info = path.symlink_metadata()?;
    ensure!(!info.is_symlink(), "不能回收链接");
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(info.file_attributes() & 0x400 == 0, "不能回收重解析点");
    }
    Ok(info)
}

#[cfg(windows)]
fn file_id(path: &Path) -> Result<String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        GetFileInformationByHandle,
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    ensure!(
        unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } != 0
            && info.dwFileAttributes & 0x400 == 0
            && info.nNumberOfLinks == 1,
        "文件标识无效"
    );
    Ok(format!(
        "{}-{}-{}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}

#[cfg(unix)]
fn file_id(path: &Path) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    let info = ordinary(path)?;
    Ok(format!("{}-{}", info.dev(), info.ino()))
}

fn identity(path: &Path) -> Result<String> {
    ensure!(
        path.is_absolute() && path.parent().is_some(),
        "无效的文献库路径"
    );
    for part in path.ancestors() {
        ensure!(ordinary(part)?.is_dir(), "目录无效");
    }
    let db = path.join("library.sqlite");
    ensure!(
        ordinary(&db)?.is_file() && ordinary(&path.join("files"))?.is_dir(),
        "库结构无效"
    );
    Ok(format!("{}/{}", file_id(path)?, file_id(&db)?))
}

pub fn remember(prefs: &mut Value, root: &Path, backup: bool) {
    let Ok(id) = identity(root) else { return };
    let key = if backup {
        "backupHistory"
    } else {
        "libraryHistory"
    };
    if !prefs[key].is_object() {
        prefs[key] = json!({});
    }
    prefs[key][display_path(root)] = json!(id);
}

fn known(base: &Path, prefs: &Value) -> BTreeSet<String> {
    let mut names = BTreeSet::from([display_path(&base.join("Library"))]);
    for key in ["library", "previous"] {
        if let Some(path) = prefs[key].as_str() {
            names.insert(path.to_owned());
        }
    }
    if let Some(history) = prefs["libraryHistory"].as_object() {
        names.extend(history.keys().cloned());
    }
    names
}

fn candidate(path: &Path, prefs: &Value) -> Result<String> {
    let id = identity(path)?;
    let root = system::library_folder(path, true)?;
    let name = display_path(&root);
    ensure!(
        name == display_path(path) && !name.chars().any(char::is_control),
        "文献库路径已变化"
    );
    if let Some(saved) = prefs["libraryHistory"].get(&name) {
        ensure!(saved == &id, "文献库已替换");
    }
    let history = prefs["backupHistory"].as_object();
    ensure!(
        !history.is_some_and(|saved| saved.values().any(|value| value == &id)),
        "不能回收备份"
    );
    let backups = history
        .into_iter()
        .flat_map(|m| m.keys().map(String::as_str))
        .chain(prefs["backup"].as_str());
    for backup in backups {
        let backup = Path::new(backup);
        ensure!(
            !system::overlap(path, backup)
                && !backup
                    .canonicalize()
                    .is_ok_and(|p| system::overlap(&root, &p)),
            "不能回收备份"
        );
    }
    for entry in root.read_dir()? {
        let entry = entry?;
        let meta = ordinary(&entry.path())?;
        ensure!(
            match entry.file_name().to_str() {
                Some("library.sqlite" | "library.sqlite-shm" | "library.sqlite-wal") =>
                    meta.is_file(),
                Some("files") => meta.is_dir(),
                _ => false,
            },
            "文献库包含其他文件"
        );
    }
    let store = Store::read_only(&root)?;
    let mut expected: BTreeSet<_> = store.paper_files()?.into_iter().collect();
    for entry in root.join("files").read_dir()? {
        let entry = entry?;
        ensure!(
            ordinary(&entry.path())?.is_file()
                && expected.remove(entry.file_name().to_str().unwrap_or("")),
            "发现非文献库附件"
        );
    }
    ensure!(expected.is_empty(), "文献库附件缺失");
    Ok(id)
}

pub fn candidates(base: &Path) -> Result<Candidates> {
    let Ok(prefs) = preferences(base) else {
        return Ok(Candidates::new());
    };
    let mut ids = BTreeSet::new();
    let mut result = Candidates::new();
    for name in known(base, &prefs) {
        if let Ok(id) = candidate(Path::new(&name), &prefs)
            && ids.insert(id.clone())
        {
            result.insert(name, id);
        }
    }
    Ok(result)
}

pub fn select(base: &Path, shown: &Candidates, request: &Value) -> Result<Vec<String>> {
    let rows = request.as_array().context("请选择要回收的文献库")?;
    if rows.is_empty() {
        return Ok(vec![]);
    }
    let prefs = preferences(base)?;
    let valid = known(base, &prefs);
    let mut selected = vec![];
    for row in rows {
        let name = row.as_str().context("文献库路径无效")?.to_owned();
        let id = shown.get(&name).context("请重新选择文献库")?;
        ensure!(
            valid.contains(&name)
                && !selected.contains(&name)
                && candidate(Path::new(&name), &prefs)? == *id,
            "文献库已变化，请重新选择"
        );
        selected.push(name);
    }
    Ok(selected)
}

// No destructive operation is authorized until the native dialog returns,
// the SQLite owner has closed all handles, and every selection passes again.
pub fn uninstall(
    base: &Path,
    shown: &Candidates,
    request: &Value,
    close: impl FnOnce(),
) -> Result<Value> {
    ensure!(cfg!(windows), "仅 Windows 支持");
    let libraries = select(base, shown, request)?;
    let app = system::bundle()?;
    ensure!(
        std::env::current_exe()?
            .file_name()
            .is_some_and(|n| n == "RefShelf.exe")
            && !system::overlap(&app.canonicalize()?, &base.canonicalize()?),
        "无法验证当前程序目录"
    );
    let input = json!({"app":display_path(&app),"libraries":libraries,"version":CURRENT,
        "agentEnabled":cfg!(feature="agent"),"parent":std::process::id()});
    let mut cmd = system::powershell(include_str!("../../uninstall.ps1"))?;
    let mut child = cmd
        .current_dir(base)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    writeln!(stdin, "{input}")?;
    let mut reply = || -> Result<String> {
        let line = lines.next().context("卸载助手未响应")??;
        ensure!(
            !line.starts_with("ERROR "),
            "{}",
            line.trim_start_matches("ERROR ")
        );
        Ok(line)
    };
    let confirm = reply()?;
    if confirm == "cancel" {
        return Ok(json!(false));
    }
    ensure!(confirm == "confirmed", "无法验证卸载请求");
    let _lock = system::session_lock(base, true)?;
    close();
    select(base, shown, request)?;
    for path in &libraries {
        let root = Path::new(path);
        let store = Store::read_only(root)?;
        for name in store.paper_files()? {
            store.pdf(name.strip_suffix(".pdf").unwrap())?;
        }
        drop(store);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            for dir in [root.to_owned(), root.join("files")] {
                for entry in dir.read_dir()? {
                    let entry = entry?;
                    if ordinary(&entry.path())?.is_file() {
                        fs::OpenOptions::new()
                            .read(true)
                            .share_mode(0)
                            .open(entry.path())
                            .context("文献库正在使用，请先退出 Agent 或其他程序")?;
                    }
                }
            }
        }
        ensure!(identity(root)? == shown[path], "文献库已变化");
    }
    select(base, shown, request)?;
    writeln!(stdin, "proceed")?;
    ensure!(reply()? == "started", "未能启动卸载");
    // The uninstaller already accepted the handoff. Never close the app on
    // a failed handoff, or clear preferences before confirmed recycling.
    if !libraries.is_empty()
        && let Ok(mut prefs) = preferences(base)
    {
        for path in &libraries {
            if let Some(history) = prefs["libraryHistory"].as_object_mut() {
                history.remove(path);
            }
            for key in ["library", "previous"] {
                if prefs[key] == *path {
                    prefs.as_object_mut().unwrap().remove(key);
                    if key == "library" {
                        prefs["libraryGeneration"] = json!(uuid::Uuid::new_v4().to_string());
                    }
                }
            }
        }
        let _ = save_preferences(base, &prefs);
    }
    Ok(json!(true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{attachment::Attachment, desktop::Desktop};

    #[test]
    fn release_identity_digest_and_skip() -> Result<()> {
        let root = tempfile::tempdir()?;
        let version = "99.10.2";
        let asset = "RefShelf-99.10.2-Windows-x64.exe";
        let mut release = json!({"tag_name":"V99.10.2","prerelease":false,"draft":false,
            "assets":[{"name":asset,"browser_download_url":format!("https://github.com/Karanthas/RefShelf/releases/download/V99.10.2/{asset}"),
            "digest":format!("sha256:{:x}", Sha256::digest(b"installer"))}]});
        assert!(parse_version("1.10.0")? > parse_version("1.9.9")?);
        for invalid in ["", "1.2", "01.2.3", "1.2.3-beta", "1.2.3.4", "1.+2.3"] {
            assert!(parse_version(invalid).is_err());
        }
        let file = root.path().join("fake.exe");
        fs::write(&file, b"different")?;
        let (_, hash) = installer(&release, version)?;
        assert!(verified_file(&file, hash).is_err());
        fs::write(&file, b"installer")?;
        assert!(verified_file(&file, hash).is_ok());
        assert!(installer(&release, "99.10.3").is_err());
        let switching = system::session_lock(root.path(), true)?;
        assert!(skip(root.path(), version).is_err());
        drop(switching);
        skip(root.path(), version)?;
        assert_eq!(
            available(root.path(), &release, true)?["version"],
            Value::Null
        );
        assert_eq!(available(root.path(), &release, false)?["version"], version);
        let mut missing = release.clone();
        missing["assets"][0]["digest"] = Value::Null;
        assert!(installer(&missing, version).is_err());
        release["assets"][0]["browser_download_url"] = json!("https://example.org/setup.exe");
        assert!(installer(&release, version).is_err());
        release["prerelease"] = json!(true);
        assert!(available(root.path(), &release, false).is_err());
        Ok(())
    }

    #[test]
    fn selected_libraries_are_scoped_and_revalidated() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().canonicalize()?;
        let mut app = Desktop::new(base.clone(), false, Attachment::default());
        let list = json!({"op":"uninstallLibraries"});
        assert_eq!(app.call(&list)?, json!([]));
        let first = base.join("Library");
        let second = base.join("second");
        let backup = base.join("backup");
        for root in [&first, &second, &backup] {
            fs::create_dir(root)?;
            app.open_selected(root, "newLibrary", None)?;
        }
        let mut prefs = preferences(&base)?;
        prefs["backup"] = json!(display_path(&backup));
        remember(&mut prefs, &backup, true);
        save_preferences(&base, &prefs)?;
        let visible = app.call(&list)?;
        assert_eq!(visible.as_array().unwrap().len(), 2);
        app.open_selected(&first, "openLibrary", None)?;
        let moved = base.join("archived");
        fs::rename(&backup, &moved)?;
        app.open_selected(&moved, "openLibrary", None)?;
        assert!(!candidates(&base)?.contains_key(&display_path(&moved)));
        let mut known = candidates(&base)?;
        let a = display_path(&first);
        let b = display_path(&second);
        assert!(select(&base, &known, &json!([a, b])).is_ok());
        for wrong in [
            json!([a, a]),
            json!([a, backup]),
            json!(null),
            json!([true]),
        ] {
            assert!(select(&base, &known, &wrong).is_err());
        }
        fs::write(first.join("files/unrelated.pdf"), b"original")?;
        assert!(select(&base, &known, &json!([a])).is_err());
        fs::rename(&second, base.join("previous"))?;
        drop(Store::open(&second, true)?);
        assert!(select(&base, &known, &json!([b])).is_err());
        #[cfg(unix)]
        {
            let alias = base.join("alias");
            std::os::unix::fs::symlink(&second, &alias)?;
            assert!(identity(&alias).is_err());
        }
        known.clear();
        assert!(select(&base, &known, &json!([b])).is_err());
        fs::write(base.join("Preferences/host.json"), b"damaged")?;
        assert_eq!(app.call(&list)?, json!([]));
        assert!(select(&base, &known, &json!([]))?.is_empty());
        let mut preview = Desktop::new(base, true, Attachment::default());
        for op in [
            "uninstallApp",
            "uninstallLibraries",
            "skipUpdate",
            "checkUpdate",
            "installUpdate",
        ] {
            assert!(preview.call(&json!({"op":op})).is_err());
        }
        Ok(())
    }
}
