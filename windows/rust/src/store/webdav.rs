use super::*;
use std::{io::Read, process::Stdio};

#[cfg(windows)]
mod vault {
    use super::*;
    use windows_sys::Win32::{
        Foundation::{ERROR_NOT_FOUND, GetLastError},
        Security::Credentials::*,
    };
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    pub fn read(key: &str) -> Result<Option<Value>> {
        let mut ptr = std::ptr::null_mut();
        // CredReadW allocates both the record and its blob. Copy before CredFree.
        unsafe {
            if CredReadW(wide(key).as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) == 0 {
                ensure!(GetLastError() == ERROR_NOT_FOUND, "无法读取系统凭据");
                return Ok(None);
            }
            let cred = &*ptr;
            let bytes = if cred.CredentialBlob.is_null() {
                vec![]
            } else {
                std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
                    .to_vec()
            };
            CredFree(ptr.cast());
            Ok(Some(
                serde_json::from_slice(&bytes).context("系统凭据无效")?,
            ))
        }
    }
    pub fn set(key: &str, value: Option<&Value>) -> Result<()> {
        let mut name = wide(key);
        if let Some(value) = value {
            let mut bytes = serde_json::to_vec(value)?;
            let cred = CREDENTIALW {
                Type: CRED_TYPE_GENERIC,
                TargetName: name.as_mut_ptr(),
                Persist: CRED_PERSIST_LOCAL_MACHINE,
                CredentialBlobSize: bytes.len().try_into()?,
                CredentialBlob: bytes.as_mut_ptr(),
                ..Default::default()
            };
            ensure!(unsafe { CredWriteW(&cred, 0) } != 0, "无法保存系统凭据");
        } else {
            ensure!(
                unsafe {
                    CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) != 0
                        || GetLastError() == ERROR_NOT_FOUND
                },
                "无法删除系统凭据"
            );
        }
        Ok(())
    }
}

#[cfg(all(not(windows), debug_assertions))]
mod vault {
    use super::*;
    thread_local! {static TEST:RefCell<BTreeMap<String,Value>>=const{RefCell::new(BTreeMap::new())};}
    pub fn read(key: &str) -> Result<Option<Value>> {
        Ok(TEST.with_borrow(|map| map.get(key).cloned()))
    }
    pub fn set(key: &str, value: Option<&Value>) -> Result<()> {
        TEST.with_borrow_mut(|map| match value {
            Some(v) => map.insert(key.into(), v.clone()),
            None => map.remove(key),
        });
        Ok(())
    }
}

#[cfg(all(not(windows), not(debug_assertions)))]
mod vault {
    use super::*;
    pub fn read(_: &str) -> Result<Option<Value>> {
        bail!("系统凭据不可用")
    }
    pub fn set(_: &str, _: Option<&Value>) -> Result<()> {
        bail!("系统凭据不可用")
    }
}

pub(super) struct Dav {
    key: String,
    config: Value,
    enabled: bool,
}

fn validate(config: &Value) -> Result<()> {
    let raw = value_str(config, "url")?;
    let url = url::Url::parse(raw).context("WebDAV 地址无效")?;
    let (host, path) = raw
        .strip_prefix("https://")
        .and_then(|rest| rest.split_once('/'))
        .context("请填写 HTTPS 文件夹地址")?;
    ensure!(
        raw.len() <= 2048
            && url.has_host()
            && url.port() != Some(0)
            && !host.contains([' ', '%'])
            && !raw.contains(['@', '?', '#', '\\', '"'])
            && !raw.chars().any(char::is_control)
            && !path.replace("%20", " ").contains('%')
            && !path.trim_end_matches('/').trim().is_empty()
            && !path.contains("//")
            && !path.starts_with('/')
            && !path.split('/').any(|s| matches!(s, "." | ".."))
            && !raw.starts_with("https:///"),
        "请填写有效的 HTTPS 文件夹地址"
    );
    let user = value_str(config, "username")?;
    let password = value_str(config, "password")?;
    ensure!(
        !user.trim().is_empty()
            && !password.is_empty()
            && !user.contains(':')
            && !user.chars().chain(password.chars()).any(char::is_control)
            && config["pdfs"].is_boolean()
            && serde_json::to_vec(config)?.len() <= 2560,
        "请检查账号或密码及 PDF 授权"
    );
    Ok(())
}

impl Dav {
    fn status(&self) -> Value {
        json!({"url":self.config["url"],"username":self.config["username"],"pdfs":self.config["pdfs"]})
    }

    fn request(
        &self,
        method: &str,
        name: &str,
        data: Option<&[u8]>,
        limit: u64,
    ) -> Result<(u16, Vec<u8>)> {
        ensure!(
            name.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-.".contains(&c))
                && !name.starts_with('.')
                && (self.config["pdfs"] == true || !name.starts_with("refshelf-pdf-")),
            "同步文件请求无效"
        );
        let mut cmd = crate::network::curl()?;
        for key in [
            "CURL_CA_BUNDLE",
            "SSL_CERT_DIR",
            "SSL_CERT_FILE",
            "SSLKEYLOGFILE",
        ] {
            cmd.env_remove(key);
        }
        #[cfg(all(not(windows), debug_assertions))]
        cmd.arg("--cacert")
            .arg(std::env::var_os("REFSHELF_DAV_CA").context("缺少测试证书")?);
        let base = value_str(&self.config, "url")?.trim_end_matches('/');
        let file = url::Url::parse(&format!("{base}/{name}"))?;
        let mut upload;
        if let Some(data) = data {
            upload = tempfile::NamedTempFile::new()?;
            upload.write_all(data)?;
            cmd.args(["--header", "If-None-Match: *", "--upload-file"])
                .arg(upload.path());
        }
        let mut child = cmd
            .args([
                "--request",
                method,
                "--max-redirs",
                "0",
                "--connect-timeout",
                "5",
                "--max-time",
                "25",
                "--max-filesize",
                &limit.to_string(),
                "--write-out",
                "%{response_code}",
                "--config",
                "-",
            ])
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .context("WebDAV 连接失败")?;
        let auth = BASE64.encode(format!(
            "{}:{}",
            value_str(&self.config, "username")?,
            value_str(&self.config, "password")?
        ));
        let sent = writeln!(
            child.stdin.take().unwrap(),
            "url = \"{file}\"\nheader = \"Authorization: Basic {auth}\""
        );
        let mut bytes = Vec::new();
        let read = child
            .stdout
            .take()
            .unwrap()
            .take(limit + 4)
            .read_to_end(&mut bytes);
        let status = child.wait()?;
        ensure!(
            sent.is_ok()
                && read.is_ok()
                && status.success()
                && bytes.len() >= 3
                && bytes.len() as u64 <= limit + 3,
            "WebDAV 连接失败，请检查证书或网络"
        );
        let code = std::str::from_utf8(&bytes[bytes.len() - 3..])?.parse()?;
        bytes.truncate(bytes.len() - 3);
        ensure!(!matches!(code, 401 | 403), "请检查 WebDAV 账号或密码");
        Ok((code, bytes))
    }

    pub(super) fn get(&self, name: &str, limit: u64) -> Result<Option<Vec<u8>>> {
        let (status, bytes) = self.request("GET", name, None, limit.max(8192))?;
        match status {
            200 if bytes.len() as u64 <= limit => Ok(Some(bytes)),
            404 => Ok(None),
            _ => bail!("WebDAV 连接异常，请核对目录"),
        }
    }

    pub(super) fn publish(&self, name: &str, bytes: &[u8]) -> Result<()> {
        ensure!(self.enabled, "请先启用 WebDAV");
        match self.request("PUT", name, Some(bytes), 8192)?.0 {
            201 => (),
            412 => bail!("共享目录已更新，请重新同步"),
            _ => bail!("WebDAV 连接异常，未确认发布"),
        }
        ensure!(
            self.get(name, bytes.len() as u64)?.as_deref() == Some(bytes),
            "WebDAV 回读校验失败"
        );
        Ok(())
    }

    fn probe(&self) -> Result<()> {
        let name = format!("refshelf-test-{}.tmp", Uuid::new_v4());
        let token = Uuid::new_v4();
        let bytes = token.as_bytes();
        ensure!(
            self.request("PUT", &name, Some(bytes), 8192)?.0 == 201,
            "WebDAV 连接失败，请检查写入权限"
        );
        let result = (|| -> Result<()> {
            ensure!(
                self.get(&name, 16)?.as_deref() == Some(bytes),
                "WebDAV 连接测试失败"
            );
            ensure!(
                self.request("PUT", &name, Some(b"second"), 8192)?.0 == 412
                    && self.get(&name, 16)?.as_deref() == Some(bytes),
                "目录不支持独占写入"
            );
            Ok(())
        })();
        let cleanup = self.request("DELETE", &name, None, 8192);
        result?;
        ensure!(matches!(cleanup?.0, 200 | 204), "无法清理 WebDAV 测试文件");
        Ok(())
    }
}

impl Store {
    fn dav_key(&self) -> Result<String> {
        let root = open_checked(&self.root, true)?.1;
        let db = sync::database_id(&self.root.join("library.sqlite"))?;
        Ok(format!(
            "RefShelf/WebDAV/{}",
            sha256(format!("{:?}/{root:?}/{db:?}", self.root).as_bytes())
        ))
    }

    pub fn sync_dav(&self, op: &str, args: &Value) -> Result<Value> {
        ensure!(args["libraryID"] == self.library_id, "文献库已切换");
        let key = self.dav_key()?;
        match op {
            "syncDavTest" => {
                fields(
                    args,
                    &["op", "libraryID", "url", "username", "password", "pdfs"],
                )?;
                self.cancel_library_sync();
                self.dav_pdfs.borrow_mut().clear();
                let config = json!({"url":args["url"],"username":args["username"],"password":args["password"],"pdfs":args["pdfs"]});
                validate(&config)?;
                ensure!(vault::read(&key)?.is_none(), "请先停用 WebDAV");
                let dav = Dav {
                    key,
                    config,
                    enabled: false,
                };
                dav.probe()?;
                self.open_sync_folder(Folder::Dav(dav), args["pdfs"] == true)
            }
            "syncDavEnable" => {
                fields(args, &["op", "libraryID", "ticket"])?;
                let mut slot = self.library_ticket.borrow_mut();
                let ticket = slot.as_mut().context("请重新测试连接")?;
                let Folder::Dav(dav) = &mut ticket.folder else {
                    bail!("请重新测试连接")
                };
                ensure!(
                    args["ticket"] == ticket.token
                        && !dav.enabled
                        && key == dav.key
                        && self.anchor()? == ticket.anchor
                        && vault::read(&key)?.is_none(),
                    "请重新测试连接"
                );
                vault::set(&key, Some(&dav.config))?;
                dav.enabled = true;
                Ok(dav.status())
            }
            "syncDavDisable" => {
                fields(args, &["op", "libraryID"])?;
                self.cancel_library_sync();
                self.dav_pdfs.borrow_mut().clear();
                vault::set(&key, None)?;
                Ok(Value::Null)
            }
            "syncDavOpen" | "syncDavStatus" => {
                fields(args, &["op", "libraryID"])?;
                let status = op == "syncDavStatus";
                if !status {
                    self.cancel_library_sync();
                }
                let Some(config) = vault::read(&key)? else {
                    ensure!(status, "尚未启用 WebDAV");
                    return Ok(Value::Null);
                };
                validate(&config)?;
                let pdfs = config["pdfs"] == true;
                let dav = Dav {
                    key,
                    config,
                    enabled: true,
                };
                if status {
                    Ok(dav.status())
                } else {
                    self.open_sync_folder(Folder::Dav(dav), pdfs)
                }
            }
            _ => bail!("同步操作无效"),
        }
    }
}

pub(super) enum Folder {
    Local(PathBuf, FileId),
    Dav(Dav),
}

impl Folder {
    pub(super) fn polling(&self) -> bool {
        matches!(self, Self::Dav(dav) if dav.enabled)
    }

    pub(super) fn check(&self, store: &Store) -> Result<Option<fs::File>> {
        match self {
            Self::Local(path, id) => {
                let (guard, current) = open_checked(path, true)?;
                ensure!(
                    *id == current && path.canonicalize()? == *path,
                    "共享目录已更改"
                );
                Ok(Some(guard))
            }
            Self::Dav(dav) => {
                ensure!(
                    dav.enabled
                        && store.dav_key()? == dav.key
                        && vault::read(&dav.key)?.as_ref() == Some(&dav.config),
                    "请先启用 WebDAV"
                );
                Ok(None)
            }
        }
    }

    pub(super) fn get(&self, name: &str, limit: u64) -> Result<Option<Vec<u8>>> {
        match self {
            Self::Local(path, _) => {
                let file = path.join(name);
                match file.symlink_metadata() {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                    _ => Ok(Some(read_revision(&file, limit)?)),
                }
            }
            Self::Dav(dav) => dav.get(name, limit),
        }
    }

    pub(super) fn publish(
        &self,
        name: String,
        bytes: &[u8],
        check: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        match self {
            Self::Local(path, _) => publish(path, name, bytes, check),
            Self::Dav(dav) => {
                check()?;
                dav.publish(&name, bytes)
            }
        }
    }
}

#[cfg(all(test, not(windows), debug_assertions))]
#[test]
fn dav_consent_is_bound_to_the_live_copy() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let source = Store::open(&temp.path().join("source"), true)?;
    let shared = temp.path().join("shared");
    fs::create_dir(&shared)?;
    let args = json!({"libraryID":source.library_id});
    let config = json!({"url":"https://nas:5006/文献 A%20B/","username":"test","password":"fake","pdfs":false});
    validate(&config)?;
    assert_eq!(
        url::Url::parse(value_str(&config, "url")?)?.as_str(),
        "https://nas:5006/%E6%96%87%E7%8C%AE%20A%20B/"
    );
    // Exercise the approval boundary without sending requests or touching system credentials.
    let preview = || -> Result<Value> {
        let open = source.sync_library_open(&args, || Ok(Some(shared.clone())))?;
        source.library_ticket.borrow_mut().as_mut().unwrap().folder = Folder::Dav(Dav {
            key: source.dav_key()?,
            config: config.clone(),
            enabled: false,
        });
        Ok(json!({"libraryID":source.library_id,"ticket":open["ticket"]}))
    };
    let old = preview()?;
    source.sync_library_close(&old)?;
    assert!(source.sync_dav("syncDavEnable", &old).is_err());
    let ticket = preview()?;
    assert!(
        source
            .library_ticket
            .borrow()
            .as_ref()
            .unwrap()
            .folder
            .check(&source)
            .is_err()
    );
    let status = source.sync_dav("syncDavEnable", &ticket)?;
    assert!(status.get("password").is_none());
    let backup = temp.path().join("backup");
    let copy = temp.path().join("copy");
    source.backup(&backup)?;
    Store::restore(&backup, &copy)?;
    let restored = Store::open(&copy, false)?;
    assert!(
        restored
            .sync_dav("syncDavStatus", &json!({"libraryID":restored.library_id}))?
            .is_null()
    );
    let second = Store::open(&source.root, false)?;
    let reopened = json!({"libraryID":second.library_id});
    assert_eq!(second.sync_dav("syncDavStatus", &reopened)?, status);
    second.sync_dav("syncDavDisable", &reopened)?;
    assert!(
        source
            .library_ticket
            .borrow()
            .as_ref()
            .unwrap()
            .folder
            .check(&source)
            .is_err()
    );
    Ok(())
}
