# RefShelf v1.2.0

2026-12-18 · [中文](#本次更新) · [English](#whats-new)

## 本次更新

**连续阅读**　两端的 PDF 阅读器首次打开论文时自动适宽。放大图表时，阅读器围绕指针缩放，优先绘制可见区域。PageUp 和 PageDown 每次滚动约九成屏。点目录或文内引用后，用「返回上一处」回到刚才的段落。已有高亮、笔记和阅读位置可继续使用。

**选择或迁移文献库**　首次使用可选默认位置、另选位置新建或打开已有库。想给论文换盘，在「设置 → 存储管理」点「迁移当前库…」。RefShelf 复制并校验数据库和托管 PDF 后切到新库。原库仍占磁盘空间，之后两份库各自保存修改。磁盘断开时可以重试、重新定位或从备份恢复副本。

**Windows 安装位置**　首次安装可选择程序目录。升级沿用原目录。程序换盘时，先卸载再重新安装。若 MCP 客户端使用绝对路径，请更新 `refshelf-agent.exe` 的位置并保留 `--mcp`。

**Windows Agent 修复**　合并只补齐主条目缺失的作者、年份或期刊，保留题名和 DOI。另一个任务重新获得原项目、来源文件和已收录条目的相应权限后，可以撤销该次收录。

## 升级提醒

- 从旧版将文献库备份到库外，另存偏好设置、Word 文稿和外部 `.bib` 文件，然后退出 RefShelf 和所有 Agent。
- 迁移不会移动导入来源、Word 文稿或外部 `.bib`。请在新库重新绑定项目书目自动更新，重启 Agent 并重新授权。
- 曾在 Windows v1.1.0 用 Agent 合并过文献的用户，请对照操作记录核实主条目。升级不会自动改写历史合并结果。

## What's new

**Read continuously.** Papers open at page width on first use. Zoom around the pointer to inspect a figure. The reader renders visible details first. Page Up and Page Down scroll about 90% of the viewport. After following an outline entry or an internal link, choose 返回上一处 to return to your passage. Existing highlights, notes and reading positions carry over.

**Choose or move a library.** At first launch, use the default folder, create a library elsewhere or open an existing one. To move your papers, choose 设置 → 存储管理 → 迁移当前库…. RefShelf verifies the database and managed PDFs before opening the copy. The original stays on disk. Each copy keeps its own edits. If a drive is offline, you can retry, locate the library or restore a backup.

**Choose the Windows app folder.** Upgrades reuse the installed location. To move the app, uninstall and reinstall it. Update any absolute MCP path to `refshelf-agent.exe` and keep the `--mcp` argument.

**Windows Agent fixes.** Merges fill only missing authors, year or journal on the primary record. They preserve its title and DOI. A later task can undo an import after receiving approval for the original project, source file and imported record.

## Before upgrading

- Back up the library to a separate folder. Save preferences, Word documents and external `.bib` files separately. Quit RefShelf and all Agents.
- Moving a library leaves source files, Word documents and external bibliographies in place. Reconnect automatic bibliography exports in the new library. Restart Agents and grant access again.
- If you merged papers with the Windows v1.1.0 Agent, check the primary records against the operation history. This upgrade leaves those earlier merges untouched.

## 安装文件 · Packages

| 系统 · System | 安装包 · Installer | ZIP |
| --- | --- | --- |
| macOS 26+ · Apple Silicon | `RefShelf-1.2.0-macOS-arm64.pkg` | `RefShelf-1.2.0-macOS-arm64.zip` |
| Windows x64 · WebView2 Evergreen | `RefShelf-1.2.0-Windows-x64.exe` | `RefShelf-1.2.0-Windows-x64.zip` |

Mac 应用采用本地临时签名，未经 Apple 公证。Windows 版在 macOS 上交叉构建，未签名、未在 Windows 实机验证，建议先用库副本试用。Windows 用户如需浏览器收录和原文回链，请用安装包。浏览器扩展仍为 `RefShelf-Connector-0.4.0.zip`。

The Mac app has an ad hoc signature and has not been notarized. The unsigned Windows build was cross-compiled on macOS and has not been tested on a Windows PC. Try it with a library copy first. Use the Windows installer for browser capture and `refshelf://` links. The browser connector remains at 0.4.0.

安装与恢复说明见 `INSTALL.txt`。文件校验值见 `SHA256SUMS.txt`。See `INSTALL.txt` for setup and recovery and `SHA256SUMS.txt` for checksums.
