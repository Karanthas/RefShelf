<img src="web/refshelf.png" width="80" alt="" align="right">

# RefShelf v2.0.1 中文指南

[English](README.md) · [从源码构建](#开发) · [安装 v1.x](#安装) · [收录与阅读](#收录与阅读) · [跨论文查证](#跨论文查证) · [Word](#在-word-中引用文献) · [LaTeX](#项目书目与-overleaf) · [同步](#双端同步) · [备份](#备份与恢复) · [本地工具](#本地工具)

RefShelf 是 macOS 和 Windows 上的本地文献管理器。写综述时，你可以把几篇论文的摘录放在同一个项目里，点页码回到 PDF 核对原话，再把引文插入 Word 或复制成 `\cite{…}`。

你也可以让 Codex 在指定项目里查找原句。哪些论文可以读、能读哪些内容，由你在本机确认。

> v2.0 系列暂未发布安装包。

## 跨论文查证

一家公司实际怎么分工，论文作者又建议怎么分工？在这两篇[模拟论文](scripts/research-sample.json)里搜 `accountability`，两种说法都会出现。

| 原句 | 这句话能说明什么 |
| --- | --- |
| A · The committee retained accountability while the team assumed operational responsibility. | 委员会承担最终责任，团队负责执行。这是研究者观察到的分工。 |
| B · We propose that the board hold accountability. | 作者建议由董事会承担最终责任。仅凭这句话，无法判断董事会是否采纳了建议。 |

看 A 的第 1 页。高亮下方还有一句 “The arrangement was observed in one business unit.” 研究者只观察了一个业务单元，不能据此推断整家公司都这样分工。

![Mac 阅读器打开样例 A 的第 1 页，命中句下方保留了观察范围](assets/research-passage.png)

[在 Codex 里用自己的论文试一次](#在-codex-里试一次) · [用命令行查原句](#用命令行查原句)

## 安装

在[发布页](https://github.com/Karanthas/RefShelf/releases)选择适合你电脑的 v1.x 安装包。

| 电脑 | 安装方式 |
| --- | --- |
| Apple Silicon Mac，macOS 26 或更高版本 | 打开 PKG，或解压 ZIP 后将 `RefShelf.app` 拖入「应用程序」。 |
| Windows x64，需 [WebView2 Evergreen](https://developer.microsoft.com/microsoft-edge/webview2/#download-section) | 用 EXE 安装，系统会注册浏览器收录和原文回跳链接。便携版请完整解压到新位置，保留 `RefShelf` 目录名，打开 `RefShelf.exe`。 |

升级前先[备份文献库](#备份与恢复)，另存偏好设置、外部 `.bib` 和 Word 文稿，退出 RefShelf 及正在运行的 Agent。v1.2.2 起支持检查更新，更早版本请手动升级。

<details>
<summary>下载校验、Windows 安装位置和旧版升级</summary>

如需校验下载文件，在 Mac 终端输入 `shasum -a 256`，或在 Windows PowerShell 输入 `Get-FileHash -Algorithm SHA256`，后接文件路径。将结果与 `SHA256SUMS.txt` 中同名文件的摘要比对。

Windows x64 原生版需要 WebView2 Evergreen Runtime。向导默认把程序安装在 `%LOCALAPPDATA%\Programs\RefShelf Native`，也可选择单独的可写空目录。升级沿用原目录。要换盘，先卸载程序，再选新目录安装。选择「仅卸载软件」会保留库、备份和偏好。MCP 客户端使用绝对路径时，请把 `refshelf-agent.exe` 改为新路径并保留 `--mcp`。

若用 Windows v1.1.0 的 Agent 合并过条目，请对照操作记录核实主条目题名、年份等字段。升级不会批量改写历史合并。

Mac 旧版 Paper Reader 的文献库和原文链接仍可使用。旧库在后台重建索引时可以继续阅读，搜索结果可能暂时不全。关于旧版签名和安装文件，见 [v1.4.0 发布说明](RELEASE_NOTES_v1.4.0.md)和[安装速查](INSTALL.txt)。

</details>

<details>
<summary>更新与卸载</summary>

在「设置」或选库页底部操作。启动时，RefShelf 会向 GitHub 查询本项目的最新稳定版，不发送文献库内容。

- 点「检查更新」，再选「直接更新」。RefShelf 会下载安装包，核对 SHA-256 后打开系统安装器。想继续使用便携版，请将新版 ZIP 解压到新目录。「暂不更新」仅关闭本次提醒。「跳过此版本」只关闭该版的自动提醒，仍可手动检查。
- 点「卸载…」后，默认「仅卸载软件」。如需同时移除文献库，请逐个勾选，核对路径后确认。所选库及其托管 PDF、笔记会移到系统废纸篓或回收站。独立备份、库外原件和未选库保留。
- 列表只显示能从已知位置和打开记录中核实的库，不扫描硬盘。Windows 可移动磁盘上的库不参与清理。Windows ZIP 版需保留原目录名 `RefShelf` 和完整文件，才能在应用内卸载。

</details>

## 收录与阅读

点「项目」旁的「+」新建项目。选中它，拖入 PDF 或文件夹，RefShelf 会将原件复制到文献库。同一份 PDF 加入多个项目只存一份。单击一行编辑题录，双击或按 Enter 阅读。

| 操作 | Mac | Windows |
| --- | --- | --- |
| 选择 PDF | `⌘O` | `Ctrl+O` |
| 在当前列表或已打开的论文中查找 | `⌘F` | `Ctrl+F` |
| 下一个、上一个匹配项 | `⌘G`、`⇧⌘G` | `Ctrl+G`、`Ctrl+Shift+G` |
| 将选中的英文译成简体中文 | `⌘Return` | `Ctrl+Enter` |
| 复制所选文献或摘录的 LaTeX 引用命令 | `⇧⌘C` | `Ctrl+Shift+C` |

选中文字后可以高亮或写笔记。点项目名旁的笔记图标，把几篇论文的摘录放在一起看。点页码回原文，点链条图标复制链接。多选摘录后复制引用命令，同一篇论文只计一次。

<details>
<summary>项目笔记示例、缩放、OCR 和离线划译</summary>

![项目笔记中选中两篇论文的三段摘录，译文为手填示例](assets/project-notes.png)

将指针停在图表细节上，按住 `Ctrl`（Windows）或 `⌘`（Mac）滚动鼠标滚轮。较窄的页面保持居中，放大到可以横向滚动时，阅读器会尽量让原来的细节对准指针。

点「适宽」「整页」或选择倍率。跟随目录或文内引用跳转后，点「返回上一处」回到之前的位置。扫描页可用框选工具或「OCR 校对」。Mac 使用系统 Vision，Windows 使用 Tesseract，随包提供英语和简体中文识别数据。

选区在本机翻译。Mac 缺少英中语言包时会提示下载。Windows 首次点「下载离线包」需下载约 107 MB，可取消或重试。准备好后可断网使用，无需预装 Python。详见 [Windows 离线功能](windows/rust/README.md#离线功能)。

</details>

<details>
<summary>核对导入结果与管理版本</summary>

点「查看本次导入」，可以看到新收录的论文和这次关联的已有文献。点列名排序，拖动分隔线调宽，双击复位。在列菜单中可恢复「最近添加」或显示 DOI、引用键、添加时间。漏斗按缺项或待处理建议筛选。

- 进度环表示本机识别或查询中。感叹号打开待核对内容，重试箭头只重查这一篇。对勾表示已确认。作者之间用分号，保留全名和原顺序。
- 点地球形的放大镜只查当前行。批量放大镜旁的数字是可查篇数。点击后按编号访问 arXiv、Crossref（DOI）或 PubMed（PMID），仅提交标识符。导入 PDF、重新识别和打开详情都不会发起题录查询。
- 在右侧核对当前值、建议和来源，勾选后点「应用」或「应用整批」。手改、清空和已确认的字段需明确勾选。「撤销本次补全」保留此后的改动。Word 中点「刷新全部」。
- 纯题录点「选择本地 PDF」保留原键。已有附件时点「添加新版本」，两版可互跳，分别引用，批注留在各自原件。BibTeX 和 BibLaTeX 保留 arXiv 版本后缀。

</details>

## 先收题录，稍后补 PDF

点右上角 PDF 按钮旁的向下箭头，选「BibTeX / RIS」，或粘贴 DOI、arXiv ID 和 PMID。三种标识符可混用，每行一条。文件在本机解析。点「开始查询」后，应用分别向 Crossref、arXiv 和 PubMed 查询对应标识符。关闭弹窗会在当前请求结束后暂停。重开文献库后仍可从「待核对」逐条更正、重试或移除。

核对项目和勾选项后，点「确认收录」。重复项默认不勾选，勾选后可把已有文献加入项目，保留人工修订。新来源和原网址都会列在书目详情中。引用键冲突时，核对原键与建议键，勾选「采用新键」才会收录。新条目尚未改动时，可在详情中点「撤销本次收录」将它移入回收站。

<details>
<summary>在 Chrome 或 Edge 中收录</summary>

1. 打开一次 RefShelf。把 `RefShelf-Connector-0.4.0.zip` 解压到固定位置。源码用户可直接使用 [extension](extension/) 文件夹。
2. 进入 `chrome://extensions` 或 `edge://extensions`，开启「开发者模式」，点「加载已解压的扩展程序」，选择含 `manifest.json` 的 `extension` 文件夹。
3. 在 arXiv 摘要页、带标准书目数据的期刊页点扩展图标。在 Google Scholar 上先选中一条结果。点「在 RefShelf 中预览」，允许浏览器打开应用，核对来源和项目后确认。取消会丢弃网页预览。

点无附件条目的题名打开详情。网页提供 PDF 链接时，下载按钮会显示目标网站。点击后才会下载。遇到登录限制或下载失败，题录和来源仍保留，可以重试，或点「选择本地 PDF」补入原条目。引用键不变。

</details>

## 项目书目与 Overleaf

打开项目，点项目笔记旁的书本图标，选择 BibTeX 或 BibLaTeX。两种格式共用引用键，文件采用 UTF-8。多位作者之间用分号分隔。题名中的英文大小写和中文姓名会保留。

<details>
<summary>导出范围和自动更新</summary>

- 「单次导出」保存整个项目，忽略搜索条件。只需要部分文献时，勾选条目，用右上角「…」里的导出命令。
- 在「自动更新」下点「开启」，在文献库外选择一个新文件。每个项目的两种格式可以各绑定一个文件。更正题录、加入或移出项目、移入回收站时都会更新。移走最后一篇后，自动书目会清空。
- 绿点表示已关联，橙点表示需要处理。外部编辑过的文件会暂停自动更新，点「换新文件」选择新文件，旧文件保持原样。点「停用」只解除关联。恢复到新库后需要重新选择目标。
- 若合并会使旧引用键消失，自动更新会暂停并保留原文件。按面板中的「旧键 → 主键」修改稿件，再点「换新文件」。首次导出仍按合并结果去重。
- 桌面应用在打开和重新获得焦点时也会检查。关闭应用期间的改动会在下次检查时处理。

</details>

按论文模板选择一种格式，将 `References.bib` [上传至 Overleaf 项目](https://docs.overleaf.com/citing-and-references/working-with-.bib-files)。面板可复制对应的文件引用命令。改过文件名时需同步修改命令，注意大小写。

| 模板 | 放置位置 | 命令 |
| --- | --- | --- |
| BibTeX | 文末 | 沿用模板样式或指定 `\bibliographystyle{plain}`，再写 `\bibliography{References}` |
| BibLaTeX | 导言区 | 已加载 `biblatex` 后写 `\addbibresource{References.bib}` |
| BibLaTeX | 文末 | `\printbibliography` |

正文使用 `\cite{引用键}`。本地更新后需重新上传文件。[英文指南](README.md#use-the-file-in-overleaf)提供可复制的示例。

## 在 Word 中引用文献

先用桌面版 Word 打开文稿，将光标放在正文中，再点 RefShelf 工具栏的 「W」 图标。Mac 首次连接会请求控制 Word 的权限。两端都在本机操作，无须安装加载项、启用宏或联网。

1. 按题名、作者、年份、期刊、DOI 或引用键搜索。勾选多篇即可合引，也可以从文献库或项目笔记带入已选条目。用上下箭头排序，逐篇填写页码和前后缀。核对预览后点「插入」。
2. 点已有引文组，调整后点「应用」。面板打开时若切换文稿或移动光标，点文稿名旁的回转箭头重新读取。
3. 点「插入书目」在文末生成参考文献。在 Word 中移动或删除引文、在库中更正题录后，点「刷新全部」重排编号和去重。切换「顺序编码」或「作者-年份」后也用这个按钮应用到全文，页码和前后缀会保留。两种内置 CSL 模板提供通用格式，未按 APA 或国标逐项校准。
4. 在 Word 中保存本地 `.docx`，点「投稿副本」并选择新文件名。副本里的 RefShelf 引文和书目会转为静态文字，原稿保留动态关联。投稿前请另行检查批注、修订和文档属性。

<details>
<summary>Word 支持范围与引文丢失后的处理</summary>

动态域只保存引文标识、必要题录和定位信息，不含笔记、批注或 PDF 路径。找不到原条目时会保留文字，点「重新关联」选择替代文献即可。编辑前请关闭 Word 的修订模式。当前支持正文，暂不处理页眉、脚注、其他引文管理器的域或网页版 Word。

Mac 版已用 Word 16.85.2 实测中英合引、重开更新和静态副本。Windows 版已包含此功能，尚未在 Windows 桌面 Word 中实测。

</details>

## 双端同步

同步默认关闭。两台电脑各用一份本地文献库。先[备份](#备份与恢复)，再从已有文献的一端开始。另一端使用空库接收，或从同一份备份恢复副本。两台电脑各自导入相同的 PDF 会生成不同条目。

| 想同步的内容 | 操作 |
| --- | --- |
| 单篇高亮、笔记和已保存译文 | 两端打开同一条目和原件，点「高亮与笔记 → 同步」，选择同一专用文件夹。 |
| 整库题录、项目、标签、版本、批注和人工校对 | 点「设置 → 文件夹同步」，选择库外的专用目录，核对数量后点「确认配对」。每次需要传原件时，先勾选「含 PDF」。 |
| 通过 NAS 自动同步整库 | 两端分别打开「设置 → WebDAV」，填写 HTTPS 专用目录、账号和密码。需要原件时勾选「自动同步 PDF」。点「测试连接」，核对目标和范围后点「启用自动同步」。 |

WebDAV 使用系统信任的证书和 Basic 认证。请填写无跳转的最终目录地址。服务器须支持独占创建文件（`If-None-Match: *`）。测试使用临时文件，启用后凭据保存在本机钥匙串或 Windows 凭据管理器中。**同步目录以明文保存文献数据、历史修订和所选 PDF**，请只允许自己的设备读写，并另存独立备份。

<details>
<summary>离线编辑、冲突和 PDF 续传</summary>

- 离线时，改动留在本机。启用 WebDAV 后，重开文献库或恢复联网会自动重试。「立即同步」可手动重试，「暂停」在本次打开期间生效。「停用并移除凭据」会停止本库的自动同步，保留两端文件。
- 有冲突时，点「同步待核对 → WebDAV → 核对修改」，对照本机和共享目录的内容。冲突批注可选「保留两份」。
- PDF 按块传输，每块 4 MiB，单份上限 192 MiB。中断后从已校验的分块继续。若服务器缺块，在原件端停用 WebDAV，勾选「自动同步 PDF」并重新测试、启用同一目录，再在接收端重试。

</details>

## 备份与恢复

首次使用可确认默认位置、另选位置新建或打开已有库。要查看路径，打开侧栏「设置」，或点库名旁的「…」再选「存储管理」。点「打开文件夹」即可定位。Mac 也可按 `⌘,` 打开设置。磁盘断开时，接回后点「重试」，或用「重新定位」找到原库。

Mac 默认库在 `~/Library/Application Support/RefShelf/我的文献库`，Windows 默认库在 `%LOCALAPPDATA%\RefShelf\Library`。请把工作库放在本机磁盘。

1. 选「备份文献库」，把快照保存在库外，最好另存到其他磁盘。Mac 输入一个新目录名，Windows 选择一个空目录。「定位最近备份」会显示这台电脑上最近一次保存的备份。
2. 选「从备份恢复副本」。上次的库打不开时，启动页也有这个按钮。先选含 `library.sqlite` 和 `files` 的完整备份目录。再在原库和备份以外选择目标，Mac 输入新目录名，Windows 另选一个空目录。
3. 数据库、PDF 摘要和页数校验通过后，RefShelf 自动打开副本。核对左下角库名，打开一篇文献查看批注。若要切回原库，点「打开已有库」并选择原工作目录。校验失败时，保留备份并改选另一份完整快照。

恢复副本保留引用键、批注和校对，须重新配对。备份时尚未收到的 PDF 仍需补齐。「迁移当前库」保留同步进度，新位置需要重新授权 WebDAV。

<details>
<summary>换盘时要迁移哪些文件</summary>

- 「新建空库」只创建空白库，原库和论文留在原处。
- 「迁移当前库」会复制题录、托管 PDF、项目、批注、笔记和索引。Mac 输入新目录名，Windows 选择空目录。校验后自动切到新库。「打开原目录」可核对旧副本。它仍占用磁盘空间，之后两份库各自保存改动。
- 旧版换盘时，先备份到库外，再恢复到另一空目录。工作库请放在本机磁盘，NAS 只存放同步文件。

请保留整个备份目录。数据库包含题录、项目、标签、笔记、批注和引用键，`files` 保存托管 PDF。升级产生的 `library.sqlite-before-import-…` 或 `library.sqlite-before-metadata-…` 只包含数据库。原始 PDF 仍在原位置，直接替换托管附件会导致校验失败。

迁移和恢复都不会移动导入来源、Word 文稿或外部 `.bib`。请另行备份这些文件，在新库重新绑定项目书目自动更新。偏好与缓存留在本机用户目录。

</details>

## 本地工具

在 MCP 客户端中添加一个本机 stdio 服务。命令填可执行文件的绝对路径，参数单独填 `--mcp`。工具名为 `paper`。

| 平台 | 可执行文件路径示例 |
| --- | --- |
| Mac | `/Applications/RefShelf.app/Contents/MacOS/RefShelf` |
| Windows | `C:\Users\Ada\AppData\Local\Programs\RefShelf Native\refshelf-agent.exe` |

Mac 从源码构建后，使用项目下 `build/RefShelf.app/Contents/MacOS/RefShelf` 的绝对路径。Windows 请把 `Ada` 换成实际用户目录名，或填写解压目录中 `refshelf-agent.exe` 的完整路径。

客户端使用上次打开的库。授权时可以用 `ids` 限定文献，之后新加的论文需要重新授权。Mac 可从菜单栏的书本图标撤权，Windows 在文献库菜单点「结束所有本机授权」。关闭「跨论文查证」会让旧证据编号和游标失效，已有的单篇查证权限仍然有效。

### 在 Codex 里试一次

RefShelf 只查本机已有的正文索引，无需配置模型密钥。外部客户端可能会把原文片段发送给模型。授权前请核对弹窗里的项目、文献清单和权限。每次授权最长十分钟。即使主窗口已关闭，本机仍会弹出授权请求。

1. [建一个项目，导入几篇 PDF](#收录与阅读)。左下角可查看索引进度。
2. 在「设置」打开「跨论文查证」。开关默认关闭，纯桌面版和预览窗口里没有这个选项。
3. 确认 Codex 已连接 `paper` 工具。把下面的项目名和检索词换成自己的，再发给 Codex。

```text
只用 RefShelf 的 paper 工具，在同一会话里对项目“AI governance”申请 metadata 和 evidence 权限。
用 research.search 查 accountability 和 responsibility，有下一页就继续取。
用 research.inspect 核对上下文。哪些论文记录了实际分工，哪些只提出建议？
逐篇给出英文原句、引用键、PDF 页序和原文链接。列出没能查完整的材料，最后调用 end。
```

<details>
<summary>没有找到原句，或结果里少了一篇论文</summary>

检索按字面匹配，忽略大小写。中文提问查英文论文时，给出英文词或短语。一个短语如果被拆到两个文本块里，可能查不到。跨论文查证不会临时为整个项目补做 OCR。

假设获准的三篇论文中，两篇命中，第三篇只有题录。取完最后一页时，`truncated` 为假，`incomplete` 仍为真。可在 `gaps` 查看缺了哪篇。

| 状态 | 如何处理 |
| --- | --- |
| `noPdf` | 没有可用的 PDF。在书目详情中点「选择本地 PDF」。 |
| `partial` | 部分页还没处理完或识别不全。已有文字仍可命中，请核对缺页。 |
| `unindexed` | 附件没有可用索引。先看索引进度。若原因是 `attachment_changed`，请恢复原件，或用「添加新版本」收录改过的 PDF。 |

附件被替换时，其余可核对的论文仍会返回。校对改动了命中原句，或附件已改变，旧编号展开时会返回 `stale_evidence`，需要重新检索。Windows 无法判断同一页里某句话属于哪一节时，会留空章节名，保留原句和链接。低置信度且未经校对的文字只定位到页。

</details>

### 用命令行查原句

<details>
<summary>启动命令与请求示例</summary>

Mac 在项目根目录运行以下命令。

```sh
"./build/RefShelf.app/Contents/MacOS/RefShelf" --cli
```

Windows 在 PowerShell 中运行以下命令。若程序位于其他目录，请修改 `$root`。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'Programs\RefShelf Native'
& "$root\refshelf-agent.exe" --cli
```

先在「设置」开启「跨论文查证」。在同一进程中逐行输入 JSON，把 `AI governance` 换成你的项目名。第一行发出后，在本机确认授权，再输入第二行。

```jsonl
{"op":"authorize","project":"AI governance","permissions":["metadata","evidence"]}
{"op":"research.search","terms":["accountability","responsibility"],"limit":1}
```

有结果时，复制 `items[0].evidenceId` 的值，替换下面的 `EVIDENCE_ID`。如果响应里有 `nextCursor`，把它的值填入 `CURSOR` 处，继续取下一页。否则跳过第二行。最后发送 `end`。

```jsonl
{"op":"research.inspect","evidenceId":"EVIDENCE_ID"}
{"op":"research.search","cursor":"CURSOR"}
{"op":"end"}
```

`research.search` 每篇取一处。同一篇有多处命中时，优先选匹配不同检索词最多的文本块。`research.inspect` 给出完整命中块和同页前后各一块。用 `key` 引用，点 `url` 打开原页。PDF 页序从 1 开始，含封面。

</details>

查题录用 `search`，查一篇论文里的其他位置用 `evidence`。按页读原文、生成引文及申请收录或合并权限，见[本地接口](mac/Contract.md)。

<details>
<summary>合并与撤销</summary>

只有 DOI 相同且格式有效的文献才能合并。点书目详情中的「附件」可打开另一份 PDF 和原批注，搜索旧引用键仍能单独导出。后续有编辑时，撤销会保留人工改动。

</details>

## 开发

Mac 需要 Node.js 24、npm 和装有 macOS 26 SDK 的 Xcode。在项目根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run build
open "build/RefShelf.app"
```

Windows x64 原生版需要 Rust MSVC 工具链、Windows SDK、Node.js 24、Git Bash 和 7-Zip。打包还需要 NSIS 3。具体步骤和交叉编译说明见 [Windows 构建指南](windows/rust/README.md)。

默认构建包含 CLI 和 MCP。`npm run dev` 只预览界面。

<details>
<summary>纯桌面版和本地打包</summary>

纯桌面版在 Mac 运行 `REFSHELF_AGENT=0 npm run build`。Windows 在 PowerShell 中先执行 `$env:REFSHELF_AGENT="0"`，再执行 `npm run release:windows`。对应检查为 `npm run check:windows:desktop`。直接构建 Rust 时加 `--no-default-features --bin RefShelf`。纯桌面版不包含授权菜单或 Agent，文献库、引用和阅读可独立使用。

Mac 用 `npm run release`，Windows 用 `npm run release:windows`。产物在 `build/release/` 下按构建版本分目录保存，已有同名目录时会停止。脚本不会上传到 GitHub。

[Windows WebView2 开发预览](windows/rust/README.md)使用 `npm run preview:windows -- --library-copy <备份目录>` 打开临时副本，与正式安装包分开。

</details>

<details>
<summary>按需运行检查</summary>

跨论文查证使用同一组[临时样例](scripts/research-sample.json)。Mac 运行 `npm run check -- research`。Windows 宿主运行 `cargo test --locked --manifest-path windows/rust/Cargo.toml --test agent research`。

`npm run check:bib` 使用独立临时目录验证自动书目更新、外部改动保护、目标丢失和更换文件。

`npm run check:word` 检查引文与样式，无须 Office。在 Mac 上打开桌面版 Word 后，`npm run check -- word` 会新建临时样稿，验证保存重开、刷新、光标位置和投稿副本，最后输出样稿目录。

`node scripts/webdav-check.mjs --bridge` 用模拟桌面桥检查重连和取消。`npm run check -- webdav-sync` 在 Mac 上用临时 HTTPS 服务验证 Swift 与 Rust 的双向同步、断点续传和独立恢复。需要已缓存的 Cargo 依赖、OpenSSL 和 `REFSHELF_ENGINE_DIR` 指定的宿主 PDFium。

`npm run check -- maintenance` 用临时库验证 Mac 版的版本判断、安装包校验和卸载保护。

`npm run check -- import` 检查题录、补件、键冲突撤销和待查恢复。`npm run check -- layout` 检查混排、分栏、搜索定位及纠错保留。`npm run check` 验证收录、版本保护、引用、独立恢复和损坏附件拦截。`npm run check -- agent` 使用临时库验证一次授权任务和一次越界拒绝。

`npm run check:windows` 检查 Rust、前端桥、滚轮定位和划译。

</details>

[Glisse](https://github.com/0kzh/glisse) 和 React 在 WKWebView 中运行，PDF.js 按需加载。Swift 复用系统 SQLite、PDFKit、Vision 和 Translation。运行时不连接开发服务器。随包许可见 `Contents/Resources/Licenses`。
