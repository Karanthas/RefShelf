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
            ensure!(prefs.is_object(), "文献库设置无效");
            Ok(prefs)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(e.into()),
    }
}

pub fn selected_path(base: &Path, prefs: &Value) -> Result<Option<PathBuf>> {
    if let Some(saved) = prefs.get("library") {
        let path = PathBuf::from(saved.as_str().context("文献库路径无效")?);
        ensure!(path.is_absolute(), "文献库路径无效");
        return Ok(Some(path));
    }
    let default = base.join("Library");
    Ok(default
        .join("library.sqlite")
        .try_exists()?
        .then_some(default))
}

pub fn library_path(base: &Path) -> Result<PathBuf> {
    let path = selected_path(base, &preferences(base)?)?.context("请先在 RefShelf 中打开文献库")?;
    ensure!(
        path.join("library.sqlite").is_file(),
        "找不到已保存的文献库，请检查磁盘和目录"
    );
    Ok(path)
}

pub fn save_preferences(base: &Path, prefs: &Value) -> Result<()> {
    let dir = base.join("Preferences");
    fs::create_dir_all(&dir)?;
    atomic_write(&dir.join("host.json"), &serde_json::to_vec(prefs)?)
}

// Canonical Windows paths use the verbatim prefix, which Explorer does not display.
pub fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

pub fn local_library(path: &Path) -> Result<PathBuf> {
    library_folder(path, false)
}

pub(crate) fn library_folder(path: &Path, _for_recycling: bool) -> Result<PathBuf> {
    ensure!(path.is_absolute(), "文献库路径无效");
    let root = path
        .canonicalize()
        .context("找不到文献库，请检查磁盘和目录")?;
    ensure!(
        root.is_dir() && root.parent().is_some(),
        "请选择文献库目录，不能使用磁盘根目录"
    );
    ensure!(
        !overlap(&root, &bundle()?.canonicalize()?),
        "文献库不能与程序目录重叠"
    );
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumePathNameW};
        let name: Vec<_> = root.as_os_str().encode_wide().chain([0]).collect();
        let mut volume = vec![0u16; 32768];
        // The Windows recycle helper requires a fixed volume.
        ensure!(
            unsafe { GetVolumePathNameW(name.as_ptr(), volume.as_mut_ptr(), volume.len() as u32) }
                != 0,
            "无法核对磁盘位置"
        );
        let drive = unsafe { GetDriveTypeW(volume.as_ptr()) };
        ensure!(
            drive == 3 || (!_for_recycling && drive == 2),
            "请选择本机磁盘上的文献库目录"
        );
    }
    Ok(root)
}

pub fn overlap(a: &Path, b: &Path) -> bool {
    let within = |child: &Path, parent: &Path| {
        child.ancestors().any(|p| {
            p == parent || (cfg!(windows) && p.as_os_str().eq_ignore_ascii_case(parent.as_os_str()))
        })
    };
    within(a, b) || within(b, a)
}

pub fn storage_size(root: &Path) -> Result<u64> {
    let mut total = 0;
    for item in root.read_dir()? {
        let item = item?;
        let kind = item.file_type()?;
        if kind.is_file() {
            total += item.metadata()?.len();
        } else if kind.is_dir() && item.path().canonicalize()? == item.path() {
            total += storage_size(&item.path())?;
        }
    }
    Ok(total)
}

#[cfg(windows)]
pub fn check_space(target: &Path, required: u64) -> Result<()> {
    ensure!(
        free_space(target)? >= required,
        "目标磁盘空间不足，请选择其他目录"
    );
    Ok(())
}

#[cfg(windows)]
pub(crate) fn free_space(target: &Path) -> Result<u64> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let name: Vec<_> = target.as_os_str().encode_wide().chain([0]).collect();
    let mut available = 0;
    // Request the caller's quota-aware byte count for this directory.
    ensure!(
        unsafe { GetDiskFreeSpaceExW(name.as_ptr(), &mut available, null_mut(), null_mut()) } != 0,
        "无法检查目标磁盘可用空间"
    );
    Ok(available)
}

// Agents hold a shared lock only for startup or a single request. Idle MCP
// sessions cannot prevent a switch, and have to recheck the saved generation.
pub fn session_lock(base: &Path, exclusive: bool) -> Result<fs::File> {
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(base.join("library-session.lock"))?;
    let result = if exclusive {
        file.try_lock()
    } else {
        file.try_lock_shared()
    };
    result.context("文献库正忙，请结束相关任务后重试")?;
    Ok(file)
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
    let mut child = powershell(&script)?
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

pub(crate) fn powershell(script: &str) -> Result<Command> {
    let mut cmd = Command::new(
        PathBuf::from(std::env::var_os("SystemRoot").context("系统目录不可用")?)
            .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        script,
    ]);
    Ok(cmd)
}
