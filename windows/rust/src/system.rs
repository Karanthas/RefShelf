use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use uuid::Uuid;

pub fn data_root() -> Result<PathBuf> {
    let base = PathBuf::from(std::env::var_os("LOCALAPPDATA").context("无法定位本机数据目录")?);
    ensure!(base.is_absolute(), "本机目录无效");
    Ok(base.join("RefShelf"))
}

pub fn preferences(base: &Path) -> Result<Value> {
    match fs::read(base.join("Preferences/host.json")) {
        Ok(bytes) => {
            let prefs: Value = serde_json::from_slice(&bytes).context("文献库设置损坏")?;
            ensure!(
                prefs.is_object() && prefs["library"].is_string(),
                "文献库设置无效"
            );
            Ok(prefs)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok(json!({"library":base.join("Library")}))
        }
        Err(e) => Err(e.into()),
    }
}

pub fn library_path(base: &Path) -> Result<PathBuf> {
    let prefs = preferences(base)?;
    let path = PathBuf::from(prefs["library"].as_str().context("文献库路径无效")?);
    ensure!(
        path.is_absolute() && path.join("library.sqlite").is_file(),
        "请先在 RefShelf 中打开文献库"
    );
    Ok(path)
}

pub fn atomic_write(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path.parent().context("无效文件路径")?;
    let tmp = parent.join(format!(".refshelf-{}.tmp", Uuid::new_v4()));
    let mut file = fs::File::create_new(&tmp)?;
    let result = (|| -> Result<()> {
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub fn bundle() -> Result<PathBuf> {
    let exe = std::env::current_exe()?;
    Ok(exe.parent().context("无法定位安装目录")?.to_owned())
}

pub fn shell(script: &str, args: &Value) -> Result<Value> {
    ensure!(cfg!(windows), "此操作只在 Windows 桌面应用中可用");
    let max = match script {
        "approval.ps1" => 256 * 1024,
        "word.ps1" => 8 * 1024 * 1024,
        "shell.ps1" => 65536,
        _ => bail!("系统操作不可用"),
    };
    let payload = serde_json::to_vec(args)?;
    ensure!(payload.len() <= max, "系统请求过大");
    let script = fs::read_to_string(bundle()?.join("windows").join(script))?;
    let mut cmd = Command::new(
        PathBuf::from(std::env::var_os("SystemRoot").context("系统目录不可用")?)
            .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-Command",
            &script,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let sent = child
        .stdin
        .take()
        .context("无法连接系统操作")?
        .write_all(&payload);
    let out = child.wait_with_output()?;
    ensure!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr).trim()
    );
    sent?;
    ensure!(out.stdout.len() <= 8 * 1024 * 1024, "系统返回数据过大");
    if out.stdout.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&out.stdout).context("系统返回无效结果")
}
