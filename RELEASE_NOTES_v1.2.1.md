# RefShelf v1.2.1

2026-12-19 · [中文](#本次更新) · [English](#whats-new)

## 本次更新

**放大图表时保留指针位置**　修复了连续滚轮放大时，右栏图表逐步偏离指针的问题。页面较窄时仍会居中。放大到可以横向滚动后，阅读器会在滚动范围内把最初指向的细节移回指针下方。页面重绘时也会校正位置。

**Windows 划译可按需安装**　选中英文后按 `Ctrl+Enter`。若没有可用的本机翻译功能，点击选区里的「下载离线包」并确认。首次下载约 107 MB，包含英译简中模型和运行时，无需自行安装 Python。下载可取消或重试。译包通过校验和试译后启用，之后可断网使用。

选区原文只在本机处理。关闭选区或切换文献库会取消当前请求。需要保留译文时，点「保存」或「保存笔记」。临时副本模式不支持安装译包。

**升级前**　请备份文献库，另存偏好设置、Word 文稿和外部 `.bib` 文件，然后退出 RefShelf 和所有 Agent 进程。

## What's new

**Keep a figure under the pointer.** Repeated wheel zooms could move a chart away from the pointer, especially in the right column of a paper. The reader now remembers the original point while a narrow page stays centered. Once the page can scroll horizontally, the reader realigns that point within the available scroll range and corrects for changes during redraw.

**Set up offline translation on Windows.** Select English text and press `Ctrl+Enter`. If no local translator is available, choose **下载离线包** (Download offline pack) and confirm. The one-time download is about 107 MB and includes the English-to-Simplified-Chinese model and Python runtime. You can cancel or retry. RefShelf checks the files and runs a test translation before enabling the pack for offline use.

Selected text stays on your device. Closing the selection or switching libraries cancels the request. Choose 保存 (Save) to keep a translation in your notes. Offline pack installation is disabled in temporary library copies.

**Before upgrading**, back up your library, save preferences, Word documents and external `.bib` files separately, then quit RefShelf and all Agent processes.

## 安装文件 · Packages

| 系统 · System | 安装包 · Installer | ZIP |
| --- | --- | --- |
| macOS 26+ · Apple Silicon | `RefShelf-1.2.1-macOS-arm64.pkg` | `RefShelf-1.2.1-macOS-arm64.zip` |
| Windows x64 · WebView2 Evergreen | `RefShelf-1.2.1-Windows-x64.exe` | `RefShelf-1.2.1-Windows-x64.zip` |

Mac 应用采用临时签名，未经 Apple 公证。Windows 版在 macOS 上交叉构建，未签名。Windows 原生滚轮定位、首次安装译包及断网重启划译仍待实机复测。需要浏览器收录和原文回链时，请使用 Windows 安装包。

The Mac app has an ad hoc signature and has not been notarized by Apple. The unsigned Windows build was cross-compiled on macOS. Native wheel zoom, first-time pack installation and offline translation after restarting still need verification on a Windows PC. Use the Windows installer for browser capture and links back to PDF pages.

- 浏览器扩展 · Browser connector `RefShelf-Connector-0.4.0.zip`
- 安装与恢复 · Setup and recovery `INSTALL.txt`
- 文件校验 · Checksums `SHA256SUMS.txt`
