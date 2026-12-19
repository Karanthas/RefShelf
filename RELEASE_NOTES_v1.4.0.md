# RefShelf 1.4.0

## Mac 与 Windows 双端同步

你可以在 Mac 上给论文写笔记，离线时在 Windows 上继续整理，联网后再交换修改。**同步默认关闭，PDF 原件单独授权。** 两台电脑各用一份本地库，第二台可以用空库接收，或从同一份备份恢复副本。

**升级前**请备份文献库，另存 Word 文稿和外部书目，再退出旧版 RefShelf 和正在运行的 Agent。

- **只同步一篇**　在两端打开同一条目和原件，点「高亮与笔记 → 同步」，选择同一个专用文件夹。高亮、跨页摘录、笔记和已保存的译文会随批注一起同步。
- **按需同步整库**　在「设置 → 文件夹同步」核对并配对。首次交换题录，之后只传变更。项目、标签、收藏、版本关系、回收站和人工校对都会保留。需要原件时先勾选「含 PDF」。
- **通过 NAS 自动同步**　在两端分别打开「设置 → WebDAV」，填写 HTTPS 专用目录和账号，点「测试连接」。核对范围后点「启用自动同步」。凭据存入本机钥匙串或 Windows 凭据管理器。应用运行时会在恢复联网后重试，退出后下次打开继续。可暂停、立即同步或停用并移除凭据。
- **断点续传**　WebDAV 的「自动同步 PDF」默认关闭。附件按 4 MiB 分块，单份上限 192 MiB。中断后沿用已校验的块，完整性和页数校验通过后归档。
- **冲突与恢复**　两端改了同一内容时可对照选择，冲突批注可「保留两份」。从备份恢复的副本保留引用键、批注和校对，清除旧配对，需重新授权同步。备份时尚未收到的 PDF 仍需补齐。

**请使用私有目录。** 同步文件和历史修订以明文保存。工作库放在本机磁盘，独立备份另存。WebDAV 需要受信任的 HTTPS 证书、Basic 认证和独占创建文件的能力。请使用无需跳转的最终地址。

## Sync between Mac and Windows

Sync is off by default. Back up your library, save Word documents and external bibliographies separately, then quit RefShelf and any running Agents before upgrading. Keep a local library on each computer. Start the second one with an empty library or a restored copy of the first.

- **One paper** — Open the same record and PDF on both computers. Use 高亮与笔记 → 同步 with the same private folder to exchange highlights, notes and saved translations.
- **Whole library** — Pair through 设置 → 文件夹同步. Subsequent exchanges send changes to records, projects, tags, versions, annotations and OCR corrections. Check 含 PDF each time you want to transfer originals.
- **Automatic sync** — In 设置 → WebDAV, test the dedicated HTTPS folder on each computer and confirm the scope before enabling sync. Credentials go to macOS Keychain or Windows Credential Manager. Offline changes are retried when you reconnect or reopen the library. You can pause, sync now or disable sync and remove the credentials.
- **PDFs and recovery** — Automatic PDF sync requires separate consent. Files up to 192 MiB resume from verified 4 MiB blocks. Compare competing edits and keep both annotations when needed. Restored copies keep keys, notes and corrections. Pair them again and retrieve any missing PDFs.

Restrict the sync folder to your own devices. It stores readable records, revision history and any shared PDFs. Keep a separate backup. WebDAV requires a trusted HTTPS certificate, Basic authentication and conditional file creation. Use the final URL without redirects.

## 安装文件 · Packages

| 系统 · System | 安装包 · Installer | ZIP |
| --- | --- | --- |
| macOS 26+ · Apple Silicon | `RefShelf-1.4.0-macOS-arm64.pkg` | `RefShelf-1.4.0-macOS-arm64.zip` |
| Windows x64 · WebView2 Evergreen | `RefShelf-1.4.0-Windows-x64.exe` | `RefShelf-1.4.0-Windows-x64.zip` |

四个包均保留 CLI 与 MCP。日常使用无需启动 Agent。Windows 便携版请完整解压到新位置，保留 `RefShelf` 目录名。需要浏览器收录和原文回跳时请选择 EXE 安装包。

All four packages include CLI and MCP support. The desktop app runs without an Agent. For portable Windows use, extract the entire `RefShelf` folder to a fresh location. Use the EXE installer for browser capture and links back to the original page.

- 浏览器扩展 · Browser connector — `RefShelf-Connector-0.4.0.zip`
- 安装与恢复 · Installation and recovery — `INSTALL.txt`
- 文件校验 · SHA-256 checksums — `SHA256SUMS.txt`

## 构建与验证 · Build and verification

Mac 两个包包含同一份应用，构建号 15。应用采用本地临时签名，PKG 未签名，未经 Apple 公证。Windows 在 macOS 上交叉构建，未签名。EXE 与便携 ZIP 内的 506 个应用文件均与清单一致。

在 Mac 上用隔离库、临时 HTTPS 服务和模拟凭据验证了 Swift 与 Windows Rust 核心之间的离线往返、竞争写入保护、PDF 续传和跨端备份恢复。真实 NAS、系统凭据读写、Windows 实机及本版安装与卸载尚未实测。

Both Mac packages contain the same ad hoc signed app (build 15). The PKG is unsigned and Apple has not notarized this build. Windows packages are unsigned and were cross-compiled on macOS. All 506 application files matched across the installer, portable ZIP and manifest.

Local tests on Mac used isolated libraries, a loopback HTTPS server and simulated credential storage. They covered offline edits, competing writes, resumable PDFs and cross-platform recovery with the Swift and Rust cores. Actual NAS hardware, system credential stores, Windows devices, installation and removal remain untested for this build.
