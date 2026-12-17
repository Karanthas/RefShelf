use crate::system;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Read, Seek, Write},
    process::{Child, Command, Stdio},
    time::Instant,
};

// A single optional translator per window. Keep the message loop free to cancel it.
pub struct Translation {
    child: Child,
    output: File,
    reply: Value,
    started: Instant,
    probe: bool,
}

impl Translation {
    pub fn start(request: &Value) -> Result<Self> {
        let python = system::data_root()?.join("Translation/Scripts/python.exe");
        ensure!(python.is_file(), "未安装本机英中语言包");
        let message = &request["message"];
        let probe = message["op"] == "localTranslationStatus";
        let text = if probe {
            ""
        } else {
            message["text"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 65536)
                .context("请选择一段英文")?
        };
        let output = tempfile::tempfile()?;
        let mut cmd = Command::new(python);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd
            .arg("-I")
            .arg(system::bundle()?.join("windows/translate.py"))
            .stdin(Stdio::piped())
            .stdout(output.try_clone()?)
            .stderr(Stdio::null())
            .spawn()?;
        child.stdin.take().unwrap().write_all(text.as_bytes())?;
        Ok(Self {
            child,
            output,
            started: Instant::now(),
            probe,
            reply: json!({"generation":request["generation"],"id":request["id"]}),
        })
    }

    pub fn poll(&mut self, cancel: bool) -> Option<Value> {
        if cancel || self.started.elapsed().as_secs() > 60 {
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.reply["error"] = json!(if cancel {
                "划译已取消"
            } else {
                "划译超时"
            });
        } else {
            let status = match self.child.try_wait() {
                Ok(None) => return None,
                Ok(Some(status)) => status.success(),
                Err(_) => false,
            };
            let mut result = String::new();
            if self.probe {
                self.reply["value"] = json!(status)
            } else if status
                && self.output.rewind().is_ok()
                && self.output.read_to_string(&mut result).is_ok()
                && !result.trim().is_empty()
            {
                self.reply["value"] = json!(result.trim());
            } else {
                self.reply["error"] = json!("本机划译失败，请检查英中语言包")
            }
        }
        Some(self.reply.take())
    }
}
