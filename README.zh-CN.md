<img src="web/refshelf.png" width="80" alt="" align="right">

# RefShelf 中文快速指南

[English README](README.md) · [v1.3.0 发布说明](RELEASE_NOTES_v1.3.0.md) · [安装与恢复速查](INSTALL.txt) · [备份与恢复](#备份与恢复)

RefShelf 将文献和笔记保存在本机。你可以在整个文献库中查一句话，点进原页，选中段落写笔记。两个平台都支持先收题录、稍后补 PDF，兼容构建还提供按任务授权的本地工具。

## 安装 v1.3.0

升级前先[备份文献库](#备份与恢复)，另存偏好设置、外部 `.bib` 和 Word 文稿，退出 RefShelf 及正在运行的 Agent。v1.2.2 起支持检查更新，更早版本请手动升级。

在 [GitHub Releases](https://github.com/Karanthas/RefShelf/releases) 查看已发布的版本。按平台任选一份文件。安装包和 ZIP 都保留 CLI 和 MCP，日常阅读、管理和引用文献无需启动 Agent。

| 平台 | 安装包 | ZIP |
| --- | --- | --- |
| macOS 26 及以上，Apple Silicon | `RefShelf-1.3.0-macOS-arm64.pkg` | `RefShelf-1.3.0-macOS-arm64.zip` |
| Windows x64，WebView2 Evergreen | `RefShelf-1.3.0-Windows-x64.exe` | `RefShelf-1.3.0-Windows-x64.zip` |

如需校验下载文件，在 Mac 终端输入 `shasum -a 256`，或在 Windows PowerShell 输入 `Get-FileHash -Algorithm SHA256`，后接文件路径。将结果与 `SHA256SUMS.txt` 中同名文件的摘要比对。

## 更新与卸载

在「设置」或选库页底部操作。启动时，RefShelf 会向 GitHub 查询本项目的最新稳定版，不发送文献库内容。

- **检查更新**　「直接更新」下载对应平台的安装包，核对 SHA-256 后打开系统安装器。想继续使用便携版，请将新版 ZIP 解压到新目录。「暂不更新」仅关闭本次提醒。「跳过此版本」只关闭该版的自动提醒，仍可手动检查。
- **卸载…**　默认「仅卸载软件」。如需同时移除文献库，请逐个勾选，核对路径后确认。所选库及其托管 PDF、笔记会移到系统废纸篓或回收站。独立备份、库外原件和未选库保留。
- 列表只显示能从已知位置和打开记录中核实的库，不扫描硬盘。Windows 可移动磁盘上的库不参与清理。Windows ZIP 版需保留原目录名 `RefShelf` 和完整文件，才能在应用内卸载。

## 在 Windows 上使用

Windows x64 原生版需要 WebView2 Evergreen Runtime。向导默认把程序安装在 `%LOCALAPPDATA%\Programs\RefShelf Native`，也可选择单独的可写空目录。升级沿用原目录。要换盘，先卸载程序，再选新目录安装。选择「仅卸载软件」会保留库、备份和偏好。MCP 客户端使用绝对路径时，请把 `refshelf-agent.exe` 改为新路径并保留 `--mcp`。

需要浏览器收录或从链接返回原文时，请用 EXE 安装包。使用便携版时，将 ZIP 完整解压到新位置，保留 `RefShelf` 目录名和全部文件，打开其中的 `RefShelf.exe`。

- **收录**　拖入 PDF 或文件夹，按 Ctrl+O 选择 PDF。在 PDF 按钮旁展开菜单，可导入 BibTeX、RIS，或粘贴 DOI、arXiv ID 和 PMID。核对后确认收录。失败的条目可在「待核对」里单独重试。稍后补 PDF 时保留原引用键。
- **阅读**　在文献库按 Ctrl+F 查全库，在阅读器里按同一快捷键查当前论文。阅读器使用本地 PDF.js Viewer，后台由 PDFium 提取正文，扫描页由 Tesseract 识别，随包提供英文和简体中文两种数据。
- **划译**　选中英文后按 Ctrl+Enter。若出现「下载离线包」，点击并确认下载。首次约需下载 107 MB，可取消或重试。准备完成后可断网使用，无需预装 Python。选区只在本机翻译。详见 [Windows 离线功能](windows/rust/README.md#离线功能)。
- **引用与导出**　选中文献后按 Ctrl+Shift+C 复制 LaTeX 引用命令。还可以导出 BibTeX、BibLaTeX、正文 Markdown 和带原页坐标的 JSON。
- **备份**　默认文献库位于 `%LOCALAPPDATA%\RefShelf\Library`，通过 Windows 系统卸载时保留。升级或换电脑前，请先[备份文献库](#备份与恢复)。

[CLI 和 MCP](mac/Contract.md) 使用上次打开的库。每次授权限定一个项目，最长十分钟。可在文献库菜单「结束所有本机授权」。项目建好后可以关闭阅读器。收录新 PDF 后，对新文献 ID 授予读取权限，即可直接查原文。指定页码时优先索引该页，查章节或证据时每次最多补两页。持有全文权限的 `fulltext` 请求会处理剩余待索引页。

若用 Windows v1.1.0 的 Agent 合并过条目，请对照操作记录核实主条目题名、年份等字段。升级不会批量改写历史合并。

Windows v1.3.0 在 macOS 上交叉构建，未签名。WebView2、慢速扫描页、安装器交接和系统回收站操作仍待 Windows 实机验证。

## 在 Mac 上使用

打开 PKG 安装，或解压 ZIP 后把应用拖进「应用程序」。两者包含同一份应用，构建号为 14。应用使用本地临时签名，PKG 未签名，本版未经 Apple 公证。

当前构建面向 Apple Silicon 和 macOS 26 或更高版本。如果只有源码，先按下方的[构建步骤](#开发)生成 `build/RefShelf.app`。新用户的默认文献库位于 `~/Library/Application Support/RefShelf/我的文献库`。用过 Paper Reader 的用户可继续使用原位置的文献库和旧的原文链接。

- 拖入 PDF 或文件夹，或按 ⌘O。切到项目后导入，会将文献加入该项目。收件箱显示尚未加入任何项目的文献。
- 单击一行改书目，双击或按 Enter 阅读。⌘F 在书库里查题名、作者、标签、引用键、批注和正文。识别完成后，搜索结果会显示页码，点开即可定位。
- 在 PDF 内按 ⌘F 搜索当前论文，⌘G 和 ⇧⌘G 切换命中。点「适宽」「整页」或在倍率菜单选 100%。PageUp / PageDown 每次滚动约九成屏。点目录或文内引用跳转后，点「返回上一处」回到原文。
- 在项目中点笔记图标，或在「批注与笔记」里筛选项目。点摘录回到原页，点链条图标复制原文链接。勾选多段后可复制带出处的 Markdown、复制引用键、按 ⇧⌘C 合引或导出书目。同一篇论文只计一次。
- 选中文字可复制、高亮、写笔记或按 ⌘↩ 划译。缺少英中语言包时，系统会请求下载。选区只交给本机翻译。扫描页可用框选工具或「OCR 校对」。
- 右键点文献可打开操作菜单。用勾选框批量整理。项目右上角的「…」可导出当前筛选结果或所选条目的 BibTeX、BibLaTeX。右键菜单可复制 `\cite{}`，或导出 Markdown 和定位 JSON。

![项目笔记中选中两篇论文的三段摘录，译文为手填示例](assets/project-notes.png)

## 两个平台通用的阅读与整理操作

将指针停在图表细节上，按住 `Ctrl`（Windows）或 `⌘`（Mac）滚动鼠标滚轮。较窄的页面保持居中，放大到可以横向滚动时，阅读器会尽量让原来的细节对准指针。

### 整理题录与版本

导入后点「查看本次导入」，包括本次关联的已有文献。点列名排序，拖动分隔线调宽，双击复位。在列菜单中可恢复「最近添加」或显示 DOI、引用键、添加时间。漏斗按缺项或待处理建议筛选。

- **进度环**表示本机识别或查询中。**感叹号**打开待核对内容，**重试箭头**只重查这一篇。**对勾**表示已确认。作者之间用分号，保留全名和原顺序。
- **地球放大镜**只查当前行。批量放大镜旁的数字是可查篇数。点击后按编号访问 arXiv、Crossref（DOI）或 PubMed（PMID），仅提交标识符。导入 PDF、重新识别和打开详情都不会发起题录查询。
- 在右侧核对当前值、建议和来源，勾选后点「应用」或「应用整批」。手改、清空和已确认的字段需明确勾选。「撤销本次补全」保留此后的改动。Word 中点「刷新全部」。
- 纯题录点「选择本地 PDF」保留原键。已有附件时点「添加新版本」，两版可互跳，分别引用，批注留在各自原件。BibTeX 和 BibLaTeX 保留 arXiv 版本后缀。

## 先收题录，稍后补 PDF

点右上角 PDF 按钮旁的向下箭头，选「BibTeX / RIS」，或粘贴 DOI、arXiv ID 和 PMID。三种标识符可混用，每行一条。文件在本机解析。点「开始查询」后，应用分别向 Crossref、arXiv 和 PubMed 查询对应标识符。关闭弹窗会在当前请求结束后暂停。重开文献库后仍可从「待核对」逐条更正、重试或移除。

核对项目和勾选项后，点「确认收录」。重复项默认不勾选，勾选后可把已有文献加入项目，保留人工修订。新来源和原网址都会列在书目详情中。引用键冲突时，核对原键与建议键，勾选「采用新键」才会收录。新条目尚未改动时，可在详情中点「撤销本次收录」将它移入回收站。

### 在 Chrome 或 Edge 中收录

1. 打开一次 RefShelf。把 `RefShelf-Connector-0.4.0.zip` 解压到固定位置。源码用户可直接使用 [extension](extension/) 文件夹。
2. 进入 `chrome://extensions` 或 `edge://extensions`，开启「开发者模式」，点「加载已解压的扩展程序」，选择含 `manifest.json` 的 `extension` 文件夹。
3. 在 arXiv 摘要页、带标准书目数据的期刊页点扩展图标。在 Google Scholar 上先选中一条结果。点「在 RefShelf 中预览」，允许浏览器打开应用，核对来源和项目后确认。取消会丢弃网页预览。

点无附件条目的题名打开详情。网页提供 PDF 链接时，下载按钮会显示目标网站。点击后才会下载。遇到登录限制或下载失败，题录和来源仍保留，可以重试，或点「选择本地 PDF」补入原条目。引用键不变。

## 项目书目与 Overleaf

打开项目，点项目笔记旁的**书本图标**，选择 BibTeX 或 BibLaTeX。两种格式共用引用键，文件采用 UTF-8。多位作者之间用分号分隔。题名中的英文大小写和中文姓名会保留。

- **单次导出**保存整个项目，忽略搜索条件。只需要部分文献时，勾选条目，用右上角「…」里的导出命令。
- **自动更新**下点「开启」，在文献库外选择一个新文件。每个项目的两种格式可以各绑定一个文件。更正题录、加入或移出项目、移入回收站时都会更新。移走最后一篇后，自动书目会清空。
- **绿点**表示已关联，**橙点**表示需要处理。外部编辑过的文件会暂停自动更新，点「换新文件」选择新文件，旧文件保持原样。点「停用」只解除关联。恢复到新库后需要重新选择目标。
- 若合并会使旧引用键消失，自动更新会暂停并保留原文件。按面板中的「旧键 → 主键」修改稿件，再点「换新文件」。首次导出仍按合并结果去重。
- 桌面应用在打开和重新获得焦点时也会检查。关闭应用期间的改动会在下次检查时处理。

按论文模板选择一种格式，将 `References.bib` [上传至 Overleaf 项目](https://docs.overleaf.com/citing-and-references/working-with-.bib-files)。面板可复制对应的文件引用命令。改过文件名时需同步修改命令，注意大小写。

| 模板 | 放置位置 | 命令 |
| --- | --- | --- |
| BibTeX | 文末 | 沿用模板样式或指定 `\bibliographystyle{plain}`，再写 `\bibliography{References}` |
| BibLaTeX | 导言区 | 已加载 `biblatex` 后写 `\addbibresource{References.bib}` |
| BibLaTeX | 文末 | `\printbibliography` |

正文使用 `\cite{引用键}`。本地更新后需重新上传文件。[英文指南](README.md#use-the-file-in-overleaf)提供可复制的示例。

## 在 Word 中引用文献

先用桌面版 Word 打开文稿，将光标放在正文中，再点 RefShelf 工具栏的 **W** 图标。Mac 首次连接会请求控制 Word 的权限。两端都在本机操作，无须安装加载项、启用宏或联网。

1. 按题名、作者、年份、期刊、DOI 或引用键搜索。勾选多篇即可合引，也可以从文献库或项目笔记带入已选条目。用上下箭头排序，逐篇填写页码和前后缀。核对预览后点「插入」。
2. 点已有引文组，调整后点「应用」。面板打开时若切换文稿或移动光标，点文稿名旁的回转箭头重新读取。
3. 点「插入书目」在文末生成参考文献。在 Word 中移动或删除引文、在库中更正题录后，点「刷新全部」重排编号和去重。切换「顺序编码」或「作者-年份」后也用这个按钮应用到全文，页码和前后缀会保留。两种内置 CSL 模板提供通用格式，未按 APA 或国标逐项校准。
4. 在 Word 中保存本地 `.docx`，点「投稿副本」并选择新文件名。副本里的 RefShelf 引文和书目会转为静态文字，原稿保留动态关联。投稿前请另行检查批注、修订和文档属性。

动态域只保存引文标识、必要题录和定位信息，不含笔记、批注或 PDF 路径。找不到原条目时会保留文字，点「重新关联」选择替代文献即可。编辑前请关闭 Word 的修订模式。当前支持正文，暂不处理页眉、脚注、其他引文管理器的域或网页版 Word。

Mac 版已用 Word 16.85.2 实测中英合引、重开更新和静态副本。Windows 版已包含此功能，尚未在 Windows 桌面 Word 中实测。

## 备份与恢复

首次使用可确认默认位置、另选位置新建或打开已有库。以后从侧栏「设置」或库名旁的 **… → 存储管理** 查看路径，点「打开文件夹」定位。Mac 也可按 ⌘,。磁盘断开时，接回后点「重试」，或用「重新定位」找到原库。

- **新建空库** 只创建空白库，原库和论文留在原处。
- **迁移当前库** 会复制题录、托管 PDF、项目、批注、笔记和索引。Mac 输入新目录名，Windows 选择空目录。校验后自动切到新库。「打开原目录」可核对旧副本。它仍占用磁盘空间，之后两份库各自保存改动。
- **旧版换盘** 先按下面的步骤备份到库外，再恢复到另一空目录。工作库请放在本机磁盘，当前不支持 NAS 同步。

1. **创建独立备份**　选「备份文献库」，把快照保存在库外，最好另存到其他磁盘。Mac 输入一个新目录名，Windows 选择一个空目录。「定位最近备份」会显示这台电脑上最近一次保存的备份。
2. **恢复副本**　选「从备份恢复副本」。上次的库打不开时，启动页也有这个按钮。先选含 `library.sqlite` 和 `files` 的完整备份目录。再在原库和备份以外选择目标，Mac 输入新目录名，Windows 另选一个空目录。
3. **核对与切换**　数据库和 PDF 校验通过后，RefShelf 自动打开副本。核对左下角库名，打开一篇文献查看批注。若要切回原库，点「打开已有库」并选择原工作目录。校验失败时，保留备份并改选另一份完整快照。

请保留整个备份目录。数据库包含题录、项目、标签、笔记、批注和引用键，`files` 保存托管 PDF。升级产生的 `library.sqlite-before-import-…` 或 `library.sqlite-before-metadata-…` 只包含数据库。原始 PDF 仍在原位置，直接替换托管附件会导致校验失败。

迁移和恢复都不会移动导入来源、Word 文稿或外部 `.bib`。请另行备份这些文件，在新库重新绑定项目书目自动更新。偏好与缓存留在本机用户目录。

## 开发

默认保留 CLI、MCP、原授权和撤权流程。纯桌面版在 Mac 运行 `REFSHELF_AGENT=0 npm run build`。Windows 在 PowerShell 中先执行 `$env:REFSHELF_AGENT="0"`，再执行 `npm run release:windows`。对应检查为 `npm run check:windows:desktop`。直接构建 Rust 时加 `--no-default-features --bin RefShelf`。纯桌面版不包含授权菜单或 Agent，文献库、引用和阅读可独立使用。

评审修订版首次打开旧库时会在后台重建正文索引，期间检索结果可能不完整。若一页只有部分文字可读，点阅读器中的「部分未识别」可重试。人工校正和原始 PDF 保留。

[Windows WebView2 开发预览](windows/rust/README.md)使用 `npm run preview:windows -- --library-copy <备份目录>` 打开临时副本，与正式安装包分开。

`npm run check:bib` 使用独立临时目录验证自动书目更新、外部改动保护、目标丢失和更换文件。

`npm run check:word` 检查引文与样式，无须 Office。在 Mac 上打开桌面版 Word 后，`npm run check -- word` 会新建临时样稿，验证保存重开、刷新、光标位置和投稿副本，最后输出样稿目录。

原生包可在 Windows x64 上使用 MSVC、Node.js 24、7-Zip、Bash 和 NSIS 构建，也可在 macOS 上用 LLVM-MinGW 交叉构建。`npm run check:windows` 检查 Rust、前端桥、滚轮定位和划译流程，`npm run release:windows` 调用 `scripts/windows-release.mjs`，输出到 `build/release/v1.3.0-windows-native/`。旧包和已有目录保留，脚本不会发布到 GitHub，也不代表完成 Windows 真机验证。

需要 Node 24、npm 和装有 macOS 26 SDK 的 Xcode。在项目根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run build
open "build/RefShelf.app"
```

`npm run release` 在 `build/release/v1.3.0/` 生成本地安装包、应用 ZIP、扩展 ZIP、离线指南 `INSTALL.txt` 和校验文件。已有同版本目录时会停止，不会上传到 GitHub。

`npm run check -- maintenance` 用临时库验证 Mac 版的版本判断、安装包校验和卸载保护。

`npm run check -- import` 检查题录、补件、键冲突撤销和待查恢复。`npm run check -- layout` 检查混排、分栏、搜索定位及纠错保留。`npm run check` 验证收录、版本保护、引用、独立恢复和损坏附件拦截。`npm run check -- agent` 使用临时库验证一次授权任务和一次越界拒绝。`npm run dev` 只预览界面，文件和数据操作依赖原生宿主。

[Glisse](https://github.com/0kzh/glisse) 和 React 在 WKWebView 中运行，PDF.js 按需加载。Swift 复用系统 SQLite、PDFKit、Vision 和 Translation。运行时不连接开发服务器。随包许可见 `Contents/Resources/Licenses`。

## 本地工具

兼容构建的 Mac 应用和 Windows `refshelf-agent.exe` 均提供 `--cli` 和 `--mcp`。Windows MCP 配置使用该可执行文件的绝对路径和参数 `["--mcp"]`。客户端经本机确认后，可在指定项目里按章节、页和段落查证，生成引文，也可申请补年份、批量收录或合并。

只有 DOI 相同且格式有效的文献才能合并。点书目详情中的「附件」可打开另一份 PDF 和原批注，搜索旧引用键仍能单独导出。后续有编辑时，撤销会保留人工改动。请求示例和权限表见[本地接口](mac/Contract.md)。

默认不会配置外部客户端。NAS 同步后置。
