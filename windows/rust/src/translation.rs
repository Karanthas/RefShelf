use crate::system;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Instant,
};

const PACK: &str = "Translation/en-zh-1.9";

fn python(base: &Path) -> PathBuf {
    let portable = base.join(PACK).join("python.exe");
    if portable.is_file() {
        portable
    } else {
        base.join("Translation/Scripts/python.exe")
    }
}

fn activate(stage: &Path) -> Result<()> {
    ensure!(stage.join("python.exe").is_file(), "语言包不完整");
    let root = stage.parent().context("暂存目录无效")?;
    let dir = root.join("Translation");
    fs::create_dir_all(&dir)?;
    ensure!(
        dir.canonicalize()? == root.canonicalize()?.join("Translation"),
        "语言包目录无效"
    );
    let target = root.join(PACK);
    let backup = dir.join(format!("previous-{}", uuid::Uuid::new_v4()));
    let replacing = target.try_exists()?;
    if replacing {
        fs::rename(&target, &backup)?;
    }
    if let Err(e) = fs::rename(stage, &target) {
        if replacing {
            fs::rename(backup, target)?;
        }
        return Err(e.into());
    }
    Ok(())
}

enum Task {
    Install {
        stage: tempfile::TempDir,
        checking: bool,
    },
    Probe,
    Translate(File),
}

fn adapter(python: PathBuf) -> Result<Command> {
    let mut cmd = Command::new(python);
    cmd.arg("-I")
        .arg(system::bundle()?.join("windows/translate.py"));
    Ok(cmd)
}

fn spawn(cmd: &mut Command) -> Result<Child> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.stderr(Stdio::null())
        .spawn()
        .context("无法启动本机划译，请重试")
}

// A single optional translator per window. Keep the message loop free to cancel it.
pub struct Translation {
    child: Child,
    task: Task,
    reply: Value,
    started: Instant,
}

impl Translation {
    pub fn start(request: &Value) -> Result<Self> {
        let root = system::data_root()?;
        let message = &request["message"];
        let (mut cmd, task, text) = if message["op"] == "installLocalTranslation" {
            let stage = tempfile::tempdir_in(root).context("无法暂存英中语言包，请重试")?;
            let mut cmd = Command::new(
                PathBuf::from(std::env::var_os("SystemRoot").context("系统目录不可用")?)
                    .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
            );
            cmd.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                include_str!("../../install-translation.ps1"),
            ])
            .env("REFSHELF_STAGE", stage.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null());
            (
                cmd,
                Task::Install {
                    stage,
                    checking: false,
                },
                "",
            )
        } else {
            let python = python(&root);
            ensure!(python.is_file(), "未安装本机英中语言包");
            let mut cmd = adapter(python)?;
            cmd.stdin(Stdio::piped());
            if message["op"] == "localTranslationStatus" {
                cmd.stdout(Stdio::null());
                (cmd, Task::Probe, "")
            } else {
                let text = message["text"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty() && s.len() <= 65536)
                    .context("请选择一段英文")?;
                let output = tempfile::tempfile()?;
                cmd.stdout(output.try_clone()?);
                (cmd, Task::Translate(output), text)
            }
        };
        let mut child = spawn(&mut cmd)?;
        if let Some(mut stdin) = child.stdin.take()
            && stdin.write_all(text.as_bytes()).is_err()
        {
            let _ = child.kill();
            let _ = child.wait();
            bail!("无法发送划译内容，请重试");
        }
        Ok(Self {
            child,
            task,
            started: Instant::now(),
            reply: json!({"generation":request["generation"],"id":request["id"]}),
        })
    }

    pub fn installing(&self) -> bool {
        matches!(self.task, Task::Install { .. })
    }

    pub fn poll(&mut self, cancel: bool) -> Option<Value> {
        let timeout = if self.installing() { 540 } else { 60 };
        let result = if cancel || self.started.elapsed().as_secs() >= timeout {
            let _ = self.child.kill();
            let _ = self.child.wait();
            if cancel && self.installing() {
                Ok(Some(json!(false)))
            } else if cancel {
                Err(anyhow::anyhow!("划译已取消"))
            } else {
                Err(anyhow::anyhow!("划译超时，请重试"))
            }
        } else {
            let code = match self.child.try_wait() {
                Ok(None) => return None,
                Ok(Some(status)) => status.code(),
                Err(_) => None,
            };
            self.finish(code)
        };
        match result {
            Ok(None) => return None,
            Ok(Some(value)) => self.reply["value"] = value,
            Err(e) => self.reply["error"] = json!(e.to_string()),
        }
        Some(self.reply.take())
    }

    fn finish(&mut self, code: Option<i32>) -> Result<Option<Value>> {
        let value = match &mut self.task {
            Task::Install {
                stage,
                checking: true,
            } => {
                ensure!(code == Some(0), "英中语言包无法运行，请重试");
                activate(stage.path()).context("无法启用英中语言包，请重试")?;
                json!(true)
            }
            Task::Install { stage, checking } => match code {
                Some(0) => {
                    // Own the probe directly so cancellation waits for it before removing the files.
                    self.child = spawn(
                        adapter(stage.path().join("python.exe"))?
                            .arg("--check")
                            .stdin(Stdio::null())
                            .stdout(Stdio::null()),
                    )?;
                    *checking = true;
                    return Ok(None);
                }
                Some(2) => json!(false),
                Some(3) => bail!("英中语言包校验失败，请重新下载"),
                _ => bail!("英中语言包下载失败，请检查网络和磁盘空间后重试"),
            },
            Task::Probe => json!(code == Some(0)),
            Task::Translate(output) => {
                let mut result = String::new();
                ensure!(
                    code == Some(0)
                        && output.rewind().is_ok()
                        && output.read_to_string(&mut result).is_ok()
                        && !result.trim().is_empty(),
                    "本机划译失败，请检查英中语言包"
                );
                json!(result.trim())
            }
        };
        Ok(Some(value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_portable_over_manual() -> Result<()> {
        let root = tempfile::tempdir()?;
        let manual = root.path().join("Translation/Scripts/python.exe");
        let portable = root.path().join("Translation/en-zh-1.9/python.exe");
        for path in [&manual, &portable] {
            fs::create_dir_all(path.parent().unwrap())?;
            File::create(path)?;
            assert_eq!(python(root.path()), *path);
        }
        Ok(())
    }

    #[test]
    fn replaces_only_with_a_complete_pack() -> Result<()> {
        let root = tempfile::tempdir()?;
        let stage = tempfile::tempdir_in(root.path())?;
        let target = root.path().join(PACK);
        fs::create_dir_all(&target)?;
        fs::write(target.join("unknown"), "old")?;
        assert!(activate(stage.path()).is_err());
        assert_eq!(fs::read_to_string(target.join("unknown"))?, "old");
        File::create(stage.path().join("python.exe"))?;
        assert!(activate(stage.path()).is_ok());
        assert_eq!(python(root.path()), target.join("python.exe"));
        assert!(
            target
                .parent()
                .unwrap()
                .read_dir()?
                .flatten()
                .any(|entry| { entry.path() != target && entry.path().join("unknown").is_file() })
        );
        Ok(())
    }

    #[test]
    fn cancel_beats_a_completed_installer() -> Result<()> {
        let root = tempfile::tempdir()?;
        let stage = tempfile::tempdir_in(root.path())?;
        let python = stage.path().join("python.exe");
        File::create(&python)?;
        // Use the test binary as a harmless child that exits successfully.
        let mut child = Command::new(std::env::current_exe()?)
            .arg("--list")
            .stdout(Stdio::null())
            .spawn()?;
        assert!(child.wait()?.success());
        let mut job = Translation {
            child,
            task: Task::Install {
                stage,
                checking: false,
            },
            reply: json!({"id":1, "generation":2}),
            started: Instant::now(),
        };
        assert!(job.finish(Some(3)).is_err());
        assert_eq!(job.finish(Some(2))?, Some(json!(false)));
        // A successfully downloaded but unlaunchable Python must not be activated.
        assert!(job.finish(Some(0)).is_err());
        assert!(!root.path().join(PACK).exists());
        // Stand in for the probe. Starting it must not publish the stage.
        fs::copy(std::env::current_exe()?, &python)?;
        assert_eq!(job.finish(Some(0))?, None);
        assert!(matches!(job.task, Task::Install { checking: true, .. }));
        assert!(!root.path().join(PACK).exists());
        assert_eq!(
            job.poll(true),
            Some(json!({"id":1, "generation":2, "value":false}))
        );
        drop(job);
        assert!(root.path().read_dir()?.next().is_none());
        Ok(())
    }
}
