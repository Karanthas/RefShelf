# RefShelf 1.3.0

## 题录、版本与引用

导入 PDF 后即可阅读。RefShelf 在本机核对 PDF 属性、首页和已有 OCR 结果。可靠的结果可补入新条目，其他建议留给你选择。旧库不会在启动时重扫。**升级前请备份文献库**，另存外部书目和 Word 文稿，退出旧版应用和正在运行的 Agent。

- **查找与编辑**　点「查看本次导入」核对新增和关联的条目。点列名排序，拖动分隔线调宽，双击复位。单击一行编辑，双击或按 Enter 打开原文。作者按原顺序用分号分隔。
- **版本**　同一文件复用原条目。纯题录补附件保留引用键。已有附件时可「添加新版本」，用独立的键引用，原批注和链接仍指向原件。BibTeX 和 BibLaTeX 保留完整 arXiv 版本号。
- **状态**　进度环表示处理中，感叹号打开待核对内容，重试箭头只重查当前行，地球放大镜查询一篇，对勾表示已经确认。批量按钮显示可查询的篇数。
- **查询**　点击查询或主动收录编号时，DOI 交给 Crossref，arXiv ID 交给 arXiv，PMID 交给 PubMed。只发送对应编号。导入 PDF、打开详情、重新识别和恢复网络都不会触发题录查询。应用更新检查仍单独运行。
- **采纳与撤销**　核对当前值、建议和来源，按字段勾选后应用，也可整批应用。已填写、人工清空和已确认的内容受保护。撤销只恢复本批写入且此后未变的字段。Word 里请点「刷新全部」。

Windows 修正同批同版题录可能重复占用引用键的问题，并合并同页识别请求，避免反复轮询丢弃已完成的 OCR。

## What's new

Read a PDF as soon as it is registered. RefShelf checks local PDF metadata, page text and available OCR. Click a row to edit, double-click or press Enter to read. Click a heading to sort, drag a divider to resize or double-click to reset. Attach a missing PDF to keep its key, or add a linked version with its own key and annotations.

The spinner indicates work in progress. The exclamation mark opens review, the arrow retries one request and the check mark shows confirmation. Use the globe to look up one paper or the selection count to look up a batch. Only the requested identifier goes to Crossref, arXiv or PubMed. Review and apply fields before saving. Undo keeps later edits. Refresh citations in Word after changes.

Windows now handles same-batch duplicates and repeated OCR requests for the same page. Before upgrading, back up your library, save external bibliographies and Word documents separately, then quit RefShelf and any running Agents.

## 安装文件 · Packages

| 系统 · System | 安装包 · Installer | ZIP |
| --- | --- | --- |
| macOS 26+ · Apple Silicon | `RefShelf-1.3.0-macOS-arm64.pkg` | `RefShelf-1.3.0-macOS-arm64.zip` |
| Windows x64 · WebView2 Evergreen | `RefShelf-1.3.0-Windows-x64.exe` | `RefShelf-1.3.0-Windows-x64.zip` |

四个包均保留 CLI、MCP、任务授权和撤权入口。日常使用无需启动 Agent。Windows 便携版请完整解压到新位置，保留 `RefShelf` 目录名和所有文件。「直接更新」会启动安装器。

All four packages retain CLI, MCP, authorization and revocation controls. You can use the desktop app without running an Agent. For portable Windows use, extract the entire `RefShelf` folder to a fresh location. **直接更新** launches the installer.

- 浏览器扩展 · Browser connector — `RefShelf-Connector-0.4.0.zip`
- 安装与恢复 · Installation and recovery — `INSTALL.txt`
- 文件校验 · SHA-256 checksums — `SHA256SUMS.txt`

## 构建与验证 · Build and verification

Mac 两个包包含同一份应用（构建号 14）。应用采用本地临时签名，PKG 未签名，本版未经 Apple 公证。Windows 版在 macOS 上交叉构建，未签名。已核对 EXE 与便携 ZIP 中 506 个应用文件，均与清单一致。

在临时库中用 Swift 核心和 Chromium 界面验证了两版入库、编辑、阅读、查询、采纳和撤销。Windows 完成了同批 RIS 和桥接检查。原生窗口、Windows 慢速扫描页、安装、卸载和 Office 集成本轮未实机复测。

Both Mac packages contain the same ad hoc signed app (build 14). The PKG is unsigned and Apple has not notarized this build. The unsigned Windows packages were cross-compiled on macOS. All 506 application files matched across the EXE, the portable ZIP and its manifest. Native installation, removal, Windows OCR on slow pages and Office integration still need on-device verification.

### 从源码构建纯桌面版 · Desktop-only builds

macOS

```sh
REFSHELF_AGENT=0 npm run build
```

Windows PowerShell

```powershell
$env:REFSHELF_AGENT="0"
npm run release:windows
```
