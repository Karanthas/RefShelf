#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[cfg(not(windows))]
fn main() {
    eprintln!("RefShelf 桌面窗口仅支持 Windows");
}

#[cfg(windows)]
fn main() {
    if let Err(error) = window::run() {
        let message: Vec<_> = format!("{error:#}\n请检查 WebView2 Runtime 和安装目录。\0")
            .encode_utf16()
            .collect();
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW(
                std::ptr::null_mut(),
                message.as_ptr(),
                windows_sys::w!("RefShelf"),
                0x10,
            );
        }
    }
}

#[cfg(windows)]
mod window {
    use anyhow::{Context, Result, ensure};
    use refshelf::{Store, attachment::Attachment, desktop, system};
    use serde_json::{Value, json};
    use std::{cell::RefCell, fs, path::PathBuf, ptr, sync::mpsc, thread};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IsIconic, KillTimer, PostMessageW, SW_RESTORE, SetForegroundWindow, SetTimer, ShowWindow,
        WM_CLOSE,
    };
    use windows_webview::{
        EnvironmentOptions, HostResourceAccessKind, WebResourceResponse, WebView, WebViewWindow,
    };

    const HOME: &str = "https://refshelf.local/index.html";
    const PDF: &str = "https://pdf.refshelf.invalid/";
    struct Outbox {
        webview: WebView,
        rx: mpsc::Receiver<Value>,
        hwnd: *mut core::ffi::c_void,
    }
    thread_local! {static OUTBOX:RefCell<Option<Outbox>>=const{RefCell::new(None)};}
    // All WebView2 COM calls stay on the owning STA. The worker owns SQLite.
    unsafe extern "system" fn drain(_: *mut core::ffi::c_void, _: u32, _: usize, _: u32) {
        OUTBOX.with(|slot| {
            let Ok(borrow) = slot.try_borrow() else {
                return;
            };
            let Some(out) = borrow.as_ref() else { return };
            for value in out.rx.try_iter().take(32) {
                if value["event"] == "exit" {
                    unsafe {
                        PostMessageW(out.hwnd, WM_CLOSE, 0, 0);
                    }
                } else if value["event"] == "activate" {
                    unsafe {
                        if IsIconic(out.hwnd) != 0 {
                            ShowWindow(out.hwnd, SW_RESTORE);
                        }
                        SetForegroundWindow(out.hwnd);
                    }
                } else if out.webview.source() == HOME
                    || out.webview.source() == format!("{HOME}?preview")
                {
                    let _ = out.webview.post_web_message_as_json(&value.to_string());
                }
            }
        })
    }

    pub fn run() -> Result<()> {
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        let (copy, link) = match args.as_slice() {
            [] => (None, None),
            [flag, path] if flag == "--library-copy" => (Some(PathBuf::from(path)), None),
            [flag, link] if flag == "--link" => {
                (None, Some(link.to_str().context("链接无效")?.to_string()))
            }
            _ => anyhow::bail!("启动参数无效"),
        };
        let preview = copy.is_some();
        let temp = if preview {
            Some(
                tempfile::Builder::new()
                    .prefix("refshelf-preview-")
                    .tempdir()?,
            )
        } else {
            None
        };
        let base = if let Some(temp) = &temp {
            temp.path().to_owned()
        } else {
            system::data_root()?
        };
        fs::create_dir_all(base.join("Preferences"))?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(base.join("desktop.lock"))?;
        if let Some(value) = &link {
            desktop::validate_link(value)?;
        }
        if let Err(e) = lock.try_lock() {
            if let std::fs::TryLockError::Error(e) = e {
                return Err(e.into());
            }
            desktop::forward(&base, link.as_deref())?;
            return Ok(());
        }
        // The v1 launcher checks this PID before opening the same database.
        use std::{io::Write, os::windows::fs::OpenOptionsExt};
        let mut legacy = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .custom_flags(0x04000000) // FILE_FLAG_DELETE_ON_CLOSE
            .open(base.join(".host.lock"))
            .context("请先退出旧版 RefShelf")?;
        legacy.write_all(json!({"pid":std::process::id()}).to_string().as_bytes())?;
        if let Some(source) = copy {
            Store::restore(&source, &base.join("Library"))?;
        }
        if link.is_some() {
            desktop::forward(&base, link.as_deref())?;
        }
        let web = system::bundle()?.join("web");
        ensure!(web.join("index.html").is_file(), "找不到网页资源");
        let options = EnvironmentOptions::new()
            .user_data_folder(base.join("WebView2").to_string_lossy().to_string())
            .allow_single_sign_on_using_os_primary_account(false)
            .are_browser_extensions_enabled(false);
        let home = if preview {
            format!("{HOME}?preview")
        } else {
            HOME.to_string()
        };
        let (request, rx) = mpsc::channel();
        let (response, events) = mpsc::channel();
        let file = Attachment::default();
        let worker_file = file.clone();
        let worker = thread::spawn(move || desktop::run(base, preview, worker_file, rx, response));
        let shutdown = request.clone();
        let timer = unsafe { SetTimer(ptr::null_mut(), 0, 32, Some(drain)) };
        ensure!(timer != 0, "无法启动窗口消息处理");
        let title = if preview {
            "RefShelf · 临时副本"
        } else {
            "RefShelf"
        };
        let result = WebViewWindow::new(title)
            .client_size(1180, 760)
            .environment_options(options)
            .run(move |host| {
                let view = host.webview();
                let allowed = home.clone();
                host.retain(view.on_navigation_starting(move |args| {
                    if args.uri() != allowed { let _ = args.set_cancel(true); }
                })?);
                let open = request.clone();
                host.retain(view.on_new_window_requested(move |args| {
                    let _ = args.set_handled(true);
                    if !preview && args.is_user_initiated() && args.uri().starts_with("https://") {
                        let _ = open.send(json!({"external":args.uri()}));
                    }
                })?);
                host.retain(view.on_download_starting(|args| { let _ = args.set_cancel(true); })?);
                host.retain(view.on_permission_requested(|args| {
                    let _ = args.set_state(windows_webview::PermissionState::Deny);
                })?);
                let source = home.clone();
                host.retain(view.on_web_message_received(move |args| {
                    if args.source() != source { return }
                    let Ok(value) = serde_json::from_str::<Value>(&args.web_message_as_json()) else { return };
                    if value["id"].is_u64() && value["message"].is_object() && value["generation"].is_u64() {
                        // Internal browser events, e.g. "external", are never accepted from JS.
                        let _ = request.send(json!({
                            "id":value["id"],"generation":value["generation"],"message":value["message"]
                        }));
                    }
                })?);
                host.retain(view.on_web_resource_requested(&format!("{PDF}*"), move |req| {
                    let data = req.uri().strip_prefix(PDF)
                        .filter(|_| req.method() == "GET")
                        .and_then(|path| file.read(path));
                    Some(match data {
                        Some(bytes) => WebResourceResponse::new(bytes)
                            .content_type("application/octet-stream")
                            .header("Cache-Control","no-store")
                            .header("Access-Control-Allow-Origin","https://refshelf.local")
                            .header("X-Content-Type-Options","nosniff"),
                        None => WebResourceResponse::new(Vec::new()).status(403,"Forbidden")
                    })
                })?);
                view.set_virtual_host_name_to_folder_mapping("refshelf.local", &web.to_string_lossy(), HostResourceAccessKind::Deny)?;
                let settings = view.settings()?;
                settings.set_dev_tools_enabled(false)?;
                settings.set_default_context_menus_enabled(false)?;
                host.controller().set_allow_external_drop(!preview)?;
                OUTBOX.with(|slot|slot.replace(Some(Outbox{
                    webview:view.clone(),rx:events,hwnd:host.window().hwnd()
                })));
                view.navigate(&home)
            });
        unsafe {
            KillTimer(ptr::null_mut(), timer);
        }
        OUTBOX.with(|slot| slot.take());
        let _ = shutdown.send(Value::Null);
        let _ = worker.join();
        result.map_err(|e| anyhow::anyhow!("无法打开 RefShelf · {e}"))?;
        Ok(())
    }
}
