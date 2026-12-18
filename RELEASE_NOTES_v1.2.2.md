# RefShelf v1.2.2

2026-12-19 · [中文](#本次更新) · [English](#whats-new)

## 本次更新

**旧版用户请先手动安装 v1.2.2。** 升级前请备份文献库，另存偏好设置、Word 文稿和外部 `.bib` 文件，再退出 RefShelf 和所有 Agent 进程。

### 检查更新

从本版开始，RefShelf 会在启动时向 GitHub 查询最新稳定版。检查时不会发送文献库内容。在「设置」或选库页点「检查更新」，也能查看跳过的版本。

| 操作 | 效果 |
| --- | --- |
| 直接更新 | 下载对应平台的安装包，核对 SHA-256 后打开系统安装器。请按系统提示完成安装。 |
| 暂不更新 | 关闭本次提醒，下次启动仍会检查。 |
| 跳过此版本 | 停止自动提醒这一版，后续新版本仍会提示。 |

### 卸载与文献库

在「设置」或选库页点「卸载…」。默认仅卸载软件。需要同时清理文献库时，逐个勾选并在系统确认窗口核对路径。所选库及其托管 PDF、批注和笔记会移到废纸篓或回收站。未选库、独立备份和库外原件保留。

清单只列出能从已知位置和打开记录中核实的库。离线磁盘、混有其他文件的目录以及 Windows 可移动磁盘上的库不参与清理。通过 Windows 系统卸载程序卸载时，所有库都会保留。

## What's new

**Install v1.2.2 manually if you use an earlier version.** Back up your library, save preferences, Word documents and external `.bib` files separately, then quit RefShelf and all Agent processes.

### Check for updates

RefShelf now checks GitHub for the latest stable release at startup without sending library contents. Choose **检查更新** in Settings (设置) or on the library selection screen to check manually, including versions you skipped.

| Action | Result |
| --- | --- |
| 直接更新 · Update now | Downloads the installer for your platform, verifies its SHA-256 digest and opens the system installer. Follow its prompts to finish. |
| 暂不更新 · Not now | Dismisses this reminder. RefShelf checks again on the next launch. |
| 跳过此版本 · Skip this version | Suppresses automatic reminders for this version only. |

### Uninstall and manage libraries

Choose **卸载…** in Settings or on the library selection screen. The default **仅卸载软件** keeps every library. To remove libraries too, select each one and confirm the paths in the system dialog. Selected libraries, including managed PDFs, annotations and notes, go to the Trash or Recycle Bin. Unselected libraries, separate backups and external originals stay in place.

RefShelf lists libraries it can verify from known locations and opening history. It excludes offline drives, folders containing unrelated files and libraries on removable Windows drives. Uninstalling through Windows Settings keeps all libraries.

## 安装文件 · Packages

| 系统 · System | 安装包 · Installer | ZIP |
| --- | --- | --- |
| macOS 26+ · Apple Silicon | `RefShelf-1.2.2-macOS-arm64.pkg` | `RefShelf-1.2.2-macOS-arm64.zip` |
| Windows x64 · WebView2 Evergreen | `RefShelf-1.2.2-Windows-x64.exe` | `RefShelf-1.2.2-Windows-x64.zip` |

Windows 便携版用户如需继续使用 ZIP，请将新版完整解压到新位置，并保留原目录名 `RefShelf` 和全部文件，以便在应用内卸载。「直接更新」会启动安装程序。

To keep using the Windows portable version, extract the new ZIP into a fresh location. Keep the `RefShelf` folder name and all files intact for in-app removal. **直接更新** launches the installer.

Mac 应用采用临时签名，未经 Apple 公证。Windows 版在 macOS 上交叉构建，未签名。两端启动系统安装器和移除文献库的完整流程仍待实机验证。

The Mac app has an ad hoc signature and has not been notarized by Apple. The unsigned Windows build was cross-compiled on macOS. Installer handoff and library removal still need end-to-end verification on both platforms.

- 浏览器扩展 · Browser connector `RefShelf-Connector-0.4.0.zip`
- 安装与恢复 · Installation and recovery `INSTALL.txt`
- 文件校验 · Checksums `SHA256SUMS.txt`
