<img src="web/refshelf.png" width="80" alt="" align="right">

# RefShelf v2.0.1

[简体中文](README.zh-CN.md) · [Build from source](#development) · [Install v1.x](#install-refshelf) · [Import PDFs](#create-a-project-and-import-pdfs) · [Search across papers](#search-across-papers) · [CLI and MCP](#use-the-cli-or-an-mcp-client) · [Word](#cite-in-microsoft-word) · [LaTeX](#keep-a-project-bibliography-up-to-date) · [Sync](#sync-two-computers) · [Backups](#back-up-and-restore-a-library)

RefShelf is a local reference manager and PDF reader for macOS and Windows. Keep excerpts from several papers together in a project, click a page number to check the wording, then insert a citation in Word or copy a `\cite{…}` command for LaTeX.

You can also ask Codex to find passages across papers in a project. You choose which papers it can read and approve the request on your computer. The interface is in Simplified Chinese.

> No release packages are available for the v2.0 series yet.

## Search across papers

Which papers describe what an organization did, and which propose a policy? A search for `accountability` in these two [fictional papers](scripts/research-sample.json) finds both.

| Passage | What you can cite it for |
| --- | --- |
| A · The committee retained accountability while the team assumed operational responsibility. | The researchers observed that the committee was accountable and the team did the work. |
| B · We propose that the board hold accountability. | The authors want the board to be accountable. They don’t say here whether the board adopted their proposal. |

On page 1 of paper A, the sentence below the highlight sets a limit on the finding. “The arrangement was observed in one business unit.” A claim about the whole company would go beyond the evidence.

![RefShelf on Mac showing the highlighted sentence in sample A and the following sentence about one business unit](assets/research-passage.png)

[Try this with your own papers in Codex](#try-it-in-codex) · [Use the command line](#search-from-the-cli)

## Install RefShelf

Choose a [v1.x release](https://github.com/Karanthas/RefShelf/releases) for your computer.

| Computer | Installation |
| --- | --- |
| Apple Silicon Mac running macOS 26 or later | Open the PKG or extract the ZIP and drag `RefShelf.app` to Applications. |
| Windows x64 with [WebView2 Evergreen](https://developer.microsoft.com/microsoft-edge/webview2/#download-section) | Use the EXE installer to register browser capture and PDF links. For portable use, extract the ZIP to a new location, keep the entire `RefShelf` folder and open `RefShelf.exe`. |

Before upgrading, [back up your library](#back-up-and-restore-a-library), save Word documents and external `.bib` files separately, then quit RefShelf and any running Agents. Versions before 1.2.2 require a manual upgrade.

<details>
<summary>Verify a download or upgrade an older library</summary>

To check a download, compare its SHA-256 digest with the line for that filename in `SHA256SUMS.txt`. Use `shasum -a 256` on Mac or `Get-FileHash -Algorithm SHA256` in PowerShell followed by the file path.

If you're opening an older library, RefShelf rebuilds its text index in the background. You can read during indexing, though search results may be incomplete.

See the [v1.4.0 release notes](RELEASE_NOTES_v1.4.0.md) for package names and signatures for that release. The [installation and recovery guide](INSTALL.txt) is in Chinese.

</details>

<details>
<summary>Upgrading RefShelf on Windows</summary>

The installer defaults to `%LOCALAPPDATA%\Programs\RefShelf Native` and reuses the previous app folder during an upgrade. To move the app, uninstall it first, then choose a new writable empty folder. Choose 仅卸载软件 to keep all libraries, backups and preferences. Open the library in only one version at a time.

To try the reader on a temporary copy, quit RefShelf and run this in PowerShell with your backup path. Changes to the temporary copy disappear when you close the app. Temporary copies disable sync, app updates, uninstall, automatic bibliography updates and offline pack installation.

```powershell
& "$env:LOCALAPPDATA\Programs\RefShelf Native\RefShelf.exe" --library-copy "C:\Backups\RefShelf"
```

For [MCP](#connect-an-mcp-client), use the full path to `refshelf-agent.exe` and the single argument `--mcp`. Update that path if you change the app folder. Remove any old Node.js command and `cli.mjs` argument.

If you used the Windows v1.1.0 Agent to merge records, check the retained titles and years against the operation history. This upgrade leaves previous merges untouched.

</details>

<details>
<summary>Updates and removal</summary>

Open 设置 (Settings) or use the library selection screen. RefShelf checks this repository's latest stable GitHub release at startup. It sends no library contents. 检查更新 checks again, including versions you skipped.

- 直接更新 downloads the installer for your platform, checks its SHA-256 digest and opens the system installer. To keep using a portable copy, extract the new ZIP into a fresh folder. 暂不更新 dismisses the prompt for this launch. 跳过此版本 suppresses future automatic prompts for just that version.
- 卸载… starts with every library unchecked. Choose 仅卸载软件 to keep all data, or select individual libraries and confirm the paths. Selected libraries, including managed PDFs and notes, go to the system Trash or Recycle Bin. Independent backups and original files outside the library stay in place.
- RefShelf lists accessible libraries it can verify from known locations and its opening history. It does not scan your disks. On Windows, libraries on removable drives are excluded. Keep the Windows ZIP folder named `RefShelf` and its contents intact for in-app removal.

</details>

## Create a project and import PDFs

1. Click **+** beside 项目 (Projects). Name the project and select it in the sidebar.
2. Drag a PDF or folder into the window. RefShelf searches subfolders and copies PDFs into the library. Your originals stay where they are.
3. Click a row to edit its details on the right. List authors in publication order, separated by semicolons. Correcting an author or year later leaves the citation key unchanged.
4. Double-click the row or press Enter to open the PDF. Select a sentence and choose 高亮 (Highlight) or the note icon. Click the note icon beside the project name to see that passage alongside others you've saved.

RefShelf compares file contents by SHA-256. Add the same PDF to a second project and both projects share one copy. If different PDFs have the same DOI, RefShelf keeps both and flags the possible duplicate for review.

<details>
<summary>Review an import and manage paper versions</summary>

Choose 查看本次导入 to see new and linked records. Click a column heading to sort, drag its divider to resize or double-click to reset. The column menu restores newest-first order and adds DOI, citation key and date. Filter by missing field or pending suggestions.

- A spinner means work is in progress. An exclamation mark opens a review. The circular arrow retries one failed request. A check mark means you confirmed the record.
- Click the magnifying glass over the globe to look up one paper. The selection toolbar shows how many records qualify. Only the identifier goes to arXiv, Crossref (DOI) or PubMed (PMID) when you request a lookup. Importing a PDF, reopening the library and running 重新识别 (local recognition) make no metadata requests.
- Review the proposed values and their sources. Select fields and choose 应用 (Apply) or 应用整批 (Apply batch). Manual edits, intentional blanks and confirmed records need an explicit selection. 撤销本次补全 undoes that batch while keeping later edits. In Word, use 刷新全部 (Refresh all).
- Attach a PDF to a record without one to keep its citation key. Choose 添加新版本 for a different PDF of the same paper. Each linked version has its own key, file and annotations. BibTeX and BibLaTeX retain arXiv version suffixes.

</details>

### Add papers without a PDF

Open the arrow beside **PDF**. Choose **BibTeX / RIS** to import a `.bib`, `.bibtex` or `.ris` file locally. For identifiers, choose **DOI / arXiv / PMID** and paste one per line. You can mix all three.

Click 开始查询 (Look up) to send DOIs to Crossref, arXiv IDs to arXiv and PMIDs to PubMed. Closing the panel pauses the queue after the current request. Pending lookups stay in 待核对 (Review), where you can edit and retry individual entries.

Check the destination project, select the records you want and click 确认收录 (Add to library). You can cite a paper right away. When you get the PDF, choose 选择本地 PDF (Choose local PDF) in the record's details. Your existing citations still use the same key.

<details>
<summary>Duplicates, key conflicts and failed imports</summary>

- An existing match starts unchecked. Select it to add that paper to the project and keep your edits. RefShelf adds new source links alongside the old ones. You can keep a preprint and a published paper as separate records.
- If an incoming citation key is invalid or taken, compare the old and proposed keys in the preview. Choose 采用新键 (Use new key) to accept the replacement.
- To undo an import before editing the new record, choose 撤销本次收录 (Undo import) in its details. Restore a paper from 回收站 (Trash) before adding it to another project.
- For a locked PDF, save an unlocked copy and choose 重新选择 (Choose again). If you fixed the original in place, retry the file.

</details>

<details>
<summary>Save a page from Chrome or Edge</summary>

1. Open RefShelf once. Extract `RefShelf-Connector-0.4.0.zip` somewhere permanent, or use the [extension](extension/) folder in this repository.
2. Open `chrome://extensions` or `edge://extensions`, enable Developer mode and choose **Load unpacked**. Select the `extension` folder containing `manifest.json`.
3. Click the extension on an arXiv abstract or a journal page with article metadata. On Google Scholar, pick one result. Choose 在 RefShelf 中预览 (Preview in RefShelf) and allow the browser to open the app.
4. Check the source and destination project before you confirm.

If the page includes a PDF link, the download button in the record's details shows the host. RefShelf requests the file when you click. If the site requires a login or the download fails, you still have the record and source link.

</details>

## Find and annotate a passage

Choose 全部文献 (All papers) to search the whole library, or select a project to search just its papers. The search covers reference details, citation keys, tags, notes and indexed text. Click a result with a page number to read it in context. Page 1 is the first PDF page, including any cover sheet.

Open a paper and press `⌘F` or `Ctrl+F` to search within it. The reader shows up to 500 matches. If a phrase is missing, check indexing progress at the bottom of the sidebar. You can pause indexing there or retry failed pages.

If a quotation runs onto the next page, click 续选 (Continue selection) before selecting the rest. In 批注与笔记 (Annotations and notes), filter by project or search your comments, translations and original text. The chain icon copies a `refshelf://` link to the matching PDF in the current library. When you copy a quotation as Markdown, each page gets its own link.

<details>
<summary>Project notes and citation keys</summary>

![Three selected excerpts from two sample papers in RefShelf, with page links, translations and notes](assets/project-notes.png)

"The effect did not exceed 15 percent." The note flags 15 percent as an upper bound. Click 第 1 页 to check the wording in the PDF.

In this example, 复制摘录 (Copy excerpts) copies three passages with their sources. Click `\cite` to copy `\cite{Lin2025,Chen2024}` because two passages come from the same paper. The sample translations were entered by hand.

</details>

<details>
<summary>Organizing papers and resolving conflicting edits</summary>

收件箱 (Inbox) holds papers without a project. 收藏 (Favorites) shows starred papers. Right-click a paper for its menu. To shorten the rows, choose 紧凑列表 (Compact list) in the top-right **…** menu.

Check several papers to tag them or add them to a project. Removing a paper from one project leaves it in the library. Moving it to 回收站 (Trash) hides it from all projects until you choose 恢复 (Restore).

Open 待核对 (Review) for incomplete details, possible duplicates and conflicting edits. If a record changes while you're editing it, open 冲突草稿 (Conflicting draft) and choose the value to keep for each field.

</details>

<details>
<summary>Reader controls and keyboard shortcuts</summary>

To inspect a figure, point at a detail and scroll while holding `Ctrl` on Windows or `⌘` on Mac. A narrow page stays centered. Once it fills the window, the reader brings the original detail back under the pointer where scrolling allows.

Scroll continuously or use the left and right arrows to move by page. Page Up and Page Down move about 90 percent of the viewport. Type a page number and press Enter, choose a zoom percentage, or click 适宽 (Fit width) or 整页 (Fit page). After following an outline entry or an internal link, click 返回上一处 (Go back). The list icon opens the PDF outline when the publisher supplied one.

| Action | Mac | Windows |
| --- | --- | --- |
| Choose PDFs | `⌘O` | `Ctrl+O` |
| Search the current view or open paper | `⌘F` | `Ctrl+F` |
| Next match in the reader | `⌘G` | `Ctrl+G` |
| Previous match | `⇧⌘G` | `Ctrl+Shift+G` |
| Translate a selection | `⌘Return` | `Ctrl+Enter` |
| Copy a LaTeX citation for selected papers or excerpts | `⇧⌘C` | `Ctrl+Shift+C` |

</details>

<details>
<summary>Scanned pages and OCR corrections</summary>

RefShelf uses Apple Vision on Mac and Tesseract on Windows. The Windows packages include English and Simplified Chinese OCR data. If OCR fails on part of a page, you can still search its selectable text and retry the scan.

Choose 框选识别 (Recognize region) and draw a box around the text. Open OCR 校对 (Review OCR) to fix a transcription. Orange underlines mark words to check. RefShelf keeps corrections when it rebuilds the index and leaves the PDF untouched. On a page with multiple columns, check the reading order against the original before quoting it.

</details>

<details>
<summary>Translate English to Simplified Chinese</summary>

Select an English passage and press `⌘Return` or `Ctrl+Enter`. Turn on 选中即译 to translate each selection automatically. You can edit or copy the result. Save it to keep the translation beside the original in your notes.

RefShelf uses Apple's Translation framework on Mac. On Windows, it first checks for a working local translator. If you see 下载离线包 (Download offline pack), click it and confirm the one-time download of about 107 MB. You can cancel and retry from the selection. The [offline pack](windows/rust/README.md#离线功能) includes its own Python runtime. Once installed, it works offline. Selected text stays on your device.

</details>

## Cite in Microsoft Word

Open the manuscript in desktop Word, turn off Track Changes and place the cursor in the document body. Click **W** in RefShelf. On Mac, allow RefShelf to control Word when prompted. You don't need macros or a ribbon add-in.

1. Search by title, author, year, journal, DOI or citation key. Select the papers, put them in order with the arrows and enter a locator such as `p. 7` under 页码 (Page). Use 前后缀 for a prefix or suffix.
2. Check the preview and choose 插入 (Insert). To change a citation group, select it in the panel and choose 应用 (Apply) after editing. If you move the cursor or switch documents, click the circular arrow beside the document name.
3. Choose 插入书目 (Insert bibliography) to append the references. Use 刷新全部 (Refresh all) after moving or deleting citations, correcting a record or switching styles.
4. Save your original as a local `.docx`. Choose 投稿副本 (Submission copy) and give the copy a new name. The copy contains plain text citations and a static bibliography. Your original keeps the editable fields. Check comments, revisions and document properties separately before submission.

<details>
<summary>Citation styles, missing records and Word support</summary>

顺序编码 numbers papers in order of first appearance. Switching to 作者-年份 (Author and year) keeps locators, prefixes and suffixes. Both built-in CSL templates use general formats. Check the output against your publisher's requirements for APA or GB/T.

RefShelf stores group IDs, reference details and locators in Word fields. Those fields don't include annotations, notes or PDF paths. If a paper goes missing, its citation stays visible. Choose 重新关联 (Relink) and select a replacement before refreshing.

The integration uses Apple Events on Mac and COM on Windows. It handles RefShelf fields in the main document body. Word for the web, headers, footnotes and fields from other citation managers are outside its scope. Testing covered a bilingual manuscript in Word 16.85.2 on Mac. Windows Word integration remains untested.

</details>

## Keep a project bibliography up to date

Select a project and click the book icon beside its name. Choose BibTeX or BibLaTeX. 单次导出 (One-time export) writes the entire project, even during a search. For automatic updates, click 开启 (Enable) under 自动更新 and choose a new `.bib` file outside the library.

<details>
<summary>Automatic updates, manual edits and citation keys after a merge</summary>

Each project can have one linked file per format. Both use the same citation keys and preserve Chinese author names and title capitalization in UTF-8. Enter a group author such as Research and Development Team as one name.

A green dot marks an active link. An amber dot means the file needs attention. If you edit the file by hand or a merge would remove a key, RefShelf pauses updates and leaves the file intact. After a merge, check the old and new keys in the panel, update your manuscript and choose 换新文件 (Choose a new file). A fresh export lists each merged paper once.

RefShelf checks the file when the app opens or regains focus. Edits to records and changes in project membership update the file. Removing the last paper empties it. Choose 停用 (Disable) to stop updates and keep the file.

</details>

### Use the file in Overleaf

[Upload the bibliography to Overleaf](https://docs.overleaf.com/citing-and-references/working-with-.bib-files). The examples use `References.bib`. Match the spelling and case of your filename. When your local file changes, upload the new copy to Overleaf.

<details>
<summary>LaTeX examples for BibTeX and BibLaTeX</summary>

For BibTeX, place these commands before `\end{document}`. Keep the style specified by your template if it has one.

```tex
\bibliographystyle{plain}
\bibliography{References}
```

For BibLaTeX, add these lines to the preamble, then put `\printbibliography` where you want the references to appear.

```tex
\usepackage[backend=biber]{biblatex}
\addbibresource{References.bib}
```

In either case, use the paper's key in your text. For the sample record *Generative AI at Work*, RefShelf copies this command.

```tex
\cite{Brynjolfsson2025}
```

</details>

<details>
<summary>Cite a paper or export text</summary>

Open **…** on a paper and choose 复制引用命令 (Copy citation command). In project notes, select excerpts and choose 引用键 (Citation keys) or `\cite`. Each paper appears once in the command.

Use 导出 BibTeX or 导出 BibLaTeX in the top-right **…** menu to export checked papers. With none checked, you get the current results. A paper's own menu also exports its indexed text as Markdown or JSON. JSON includes page numbers, text blocks and positions. Check `missing` for pending pages and `unavailable` for pages with extraction errors.

</details>

## Sync two computers

Sync is off by default. Keep a separate working library on each computer and [make a backup](#back-up-and-restore-a-library) before pairing. Start on the computer with your papers. On the second computer, use an empty library or restore a copy of the same library. Importing the same PDF independently on each computer creates unrelated records.

| What you want to share | Where to start |
| --- | --- |
| Highlights, notes and saved translations for one paper | In the reader, choose **高亮与笔记 → 同步**. Select the same private folder on both computers. Both copies need the same record and PDF. |
| Changes to records, projects, tags, versions, annotations and OCR corrections | In **设置 → 文件夹同步**, choose a private folder outside the library. Review the counts and choose **确认配对**. Check **含 PDF** before each transfer that needs originals. |
| Automatic library sync through a NAS | On each computer, open **设置 → WebDAV**. Enter the dedicated HTTPS folder, username and password. Select **自动同步 PDF** if needed. Choose **测试连接**, review the destination and scope, then choose **启用自动同步**. |

Use a server with a trusted certificate, Basic authentication and support for conditional file creation (`If-None-Match: *`). Enter the final folder URL without redirects. RefShelf tests it with a temporary file. Credentials are stored for this local library in macOS Keychain or Windows Credential Manager. **The sync folder holds readable records, revision history and any shared PDFs.** Limit access to your own devices and keep a separate backup.

<details>
<summary>Offline changes, conflicts and interrupted transfers</summary>

- Offline changes stay in the local library. With WebDAV enabled, RefShelf checks again when you reopen the library or reconnect. Use 立即同步 to retry now, 暂停 to pause for this session or 停用并移除凭据 to stop and remove the saved credentials. Local and remote files remain in place.
- Competing edits appear under 同步待核对 → WebDAV → 核对修改. Compare both versions and choose which to keep. For conflicting annotations, 保留两份 keeps both.
- PDFs transfer in 4 MiB blocks, up to 192 MiB per file. Interrupted transfers resume from verified blocks. If a block goes missing on the server, disable WebDAV on the computer with the original, test the same folder again with 自动同步 PDF selected, enable sync and retry on the receiving computer.

</details>

## Back up and restore a library

At first launch, choose the default folder, create a library elsewhere or open an existing library. In 设置, choose 迁移当前库… to copy and verify the current library. RefShelf opens the new copy and keeps the original on disk. Each copy keeps its own edits. Reconnect automatic bibliography updates in the new library. To switch back, choose 打开已有库 and select the original folder.

| Platform | Default library | Open an existing library |
| --- | --- | --- |
| Mac | `~/Library/Application Support/RefShelf/我的文献库` | 打开已有库 |
| Windows | `%LOCALAPPDATA%\RefShelf\Library` | 打开已有库 |

1. Choose 备份文献库 (Back up library). Save outside the working library, preferably on another disk. Give the folder a new name on Mac or select an empty folder on Windows. 定位最近备份 locates the latest backup on this computer.
2. Choose 从备份恢复副本 (Restore a copy), also available if the library won't open. Select the backup containing `library.sqlite` and `files`. Choose a new location outside both the library and the backup. Name a new folder on Mac or select another empty folder on Windows.
3. RefShelf checks the database, PDF hashes and page counts before opening the copy. Check the library name and open a paper to verify its notes. If verification fails, keep the backup intact and try another complete snapshot. To switch back, open the original folder using the command in the table.

A restored copy keeps citation keys, annotations and corrections. Pair it again to sync. PDFs still pending at backup time need to be retrieved separately. Moving a library with **迁移当前库…** keeps its sync history. Authorize WebDAV again at the new location.

<details>
<summary>Backup contents, original files and older libraries</summary>

Keep the whole backup together. The database contains your references, projects, tags, notes and citation keys. The `files` folder holds the PDFs your annotations point to. Replacing a PDF breaks the hash check. Upgrade snapshots named `library.sqlite-before-import-…` or `library.sqlite-before-metadata-…` contain only the database.

Save Word documents and exported bibliographies separately. Set up automatic bibliography updates again for the restored library. On Mac, reading positions and zoom levels live in preferences. The Mac app can also reopen a Paper Reader library and handle `paperreader://` links. The Windows system uninstaller keeps your libraries.

In v1.1.0 and earlier, click **…** beside the library name and choose 定位当前文献库. To move that library, back it up outside the library and restore to a different empty folder. Keep every working library on a local disk. See [Installation and recovery](INSTALL.txt) for changing the Windows app folder and MCP path.

</details>

## Use the CLI or an MCP client

The default build includes a command-line interface (CLI) and a Model Context Protocol (MCP) server. Both use the last library you opened in RefShelf. Authorize one project at a time. The client needs `metadata` and `evidence` to search across papers.

### Connect an MCP client

Configure a local stdio server in your client. Pass `--mcp` as a separate argument. Call the `paper` tool with the same JSON objects as the CLI.

| System | Command | Arguments, in order |
| --- | --- | --- |
| Mac | `/Applications/RefShelf.app/Contents/MacOS/RefShelf` | `--mcp` |
| Windows | `C:\Users\Ada\AppData\Local\Programs\RefShelf Native\refshelf-agent.exe` | `--mcp` |

On Mac, if you built from source, use the absolute path to `build/RefShelf.app/Contents/MacOS/RefShelf` in your project. On Windows, replace `Ada` with your account folder or use the full path to `refshelf-agent.exe` in the extracted ZIP.

### Try it in Codex

RefShelf searches the local text index without a model API key. Your MCP client may send passages to a model. Check the project, papers and permissions before approving the request. Access lasts up to ten minutes. The approval dialog can appear even when the main window is closed.

1. [Import a few PDFs into a project](#create-a-project-and-import-pdfs). Check indexing progress at the bottom of the sidebar.
2. In 设置 (Settings), turn on 跨论文查证 (Search across papers). This option is off by default. Desktop-only builds and preview windows don't show it.
3. Once the `paper` tool is connected, replace the project name and search terms in this prompt with your own.

```text
Use only RefShelf's paper tool. In one session, request metadata and evidence
for the project "AI governance". Use research.search to find accountability
and responsibility. Follow any nextCursor values and use research.inspect
to check the surrounding text. Which papers report what people did, and
which recommend a policy? For each paper, give the exact wording, citation
key, PDF page and source link. List any gaps in coverage. Finish with end.
```

<details>
<summary>Why a paper or phrase might be missing</summary>

The search matches literal text within a single indexed block and ignores case. Use English phrases for English papers, even if you ask the question in another language. A phrase split across blocks can escape the search. This operation doesn't run OCR on demand.

Suppose you approve three papers. Two match and the third has no PDF. On the last page, `truncated` is false because there are no more results. `incomplete` is still true. Look in `gaps` to see which paper you couldn't check.

| State | What to do |
| --- | --- |
| `noPdf` | Choose 选择本地 PDF (Choose local PDF) in the record's details to attach a copy. |
| `partial` | Check the pages still waiting for indexing or OCR. Searchable parts of the paper can still match. |
| `unindexed` | Check indexing progress. If the reason is `attachment_changed`, restore the original PDF or use 添加新版本 (Add version) to import the replacement. |

If a PDF changes, you still get matches from the other papers. An old evidence ID returns `stale_evidence` if the file or the matched text has changed. Run the search again. On Windows, if two sections share a page and RefShelf can't locate the heading, it leaves the section name blank and keeps the passage and link. For uncorrected low-confidence text, the link opens the page without a highlight.

</details>

### Mac CLI

Run the binary inside the installed app.

```sh
"/Applications/RefShelf.app/Contents/MacOS/RefShelf" --cli
```

If you built RefShelf from source, use the path relative to the project root.

```sh
"./build/RefShelf.app/Contents/MacOS/RefShelf" --cli
```

### Windows CLI and MCP

For a default native Windows installation, use PowerShell. If you extracted the ZIP, set `$root` to the folder containing `RefShelf.exe`.

```powershell
$root = Join-Path $env:LOCALAPPDATA 'Programs\RefShelf Native'
& "$root\refshelf-agent.exe" --cli
```

### Search from the CLI

Turn on 跨论文查证 in 设置. Keep the same process open and send one JSON object per line. Replace `AI governance` with your project name. After the first line, check the scope and choose 允许本次任务 (Allow this task) before sending the second line.

```jsonl
{"op":"authorize","project":"AI governance","permissions":["metadata","evidence"]}
{"op":"research.search","terms":["accountability","responsibility"],"limit":1}
```

If you get a match, replace `EVIDENCE_ID` with the value of `items[0].evidenceId`. Send the cursor line only if the response contains `nextCursor`, using its value in place of `CURSOR`. Send `end` when you're done.

```jsonl
{"op":"research.inspect","evidenceId":"EVIDENCE_ID"}
{"op":"research.search","cursor":"CURSOR"}
{"op":"end"}
```

`research.search` selects one passage per paper, favoring blocks that match more distinct terms. `research.inspect` returns the full block plus the preceding and following blocks on the same page, where available. Use `key` for citations and `url` to open the source. The [protocol reference](mac/Contract.md#跨论文查证) covers limits and errors.

<details>
<summary>Search records, then read or cite a single paper</summary>

Keep the same process open and send one JSON object per line. Replace `Review` with your project name. After the first line, choose 允许本次任务 (Allow this task) in the desktop dialog before sending the search.

```jsonl
{"op":"authorize","project":"Review","permissions":["metadata","evidence"]}
{"op":"search","limit":5}
```

Copy an `id` from the returned `items` and replace each occurrence of `PAPER_ID` below. Change the search phrase to one you expect to find in that paper.

```jsonl
{"op":"sections","id":"PAPER_ID"}
{"op":"evidence","id":"PAPER_ID","query":"fixed effects"}
{"op":"read","id":"PAPER_ID","page":1}
{"op":"cite","ids":["PAPER_ID"],"style":"reference"}
{"op":"end"}
```

</details>

<details>
<summary>Read a section or check for missing pages</summary>

To read a section, replace `"page":1` with a heading from `sections`, such as `"section":"3. Results"`. RefShelf uses the PDF outline when available and looks for headings in indexed text otherwise. Add `"paragraph":1` for a single paragraph. A section response covers up to two pages. Pass the value of `continuation` as `cursor` to get the next pages.

An empty search result can mean the text hasn't been indexed yet. Each `evidence` request can index up to two more pages. When `incomplete` is true, check `missing` for pending pages and `unavailable` for errors or partial OCR results. A page in `unavailable` can still have searchable text. If you know the page number, request it directly to index that page first. On Windows, a client with `fulltext` permission can request all remaining pages in one call.

Each hit includes a `refshelf://` link. For uncertain OCR matches, the link opens the page without marking a specific line. On Mac, press `Ctrl-D` to exit the CLI.

</details>

### What an approval allows

Include `ids` in `authorize` to limit access to specific papers. Papers added later need a new approval, including PDFs the client just imported. Sending `end` or exiting the process ends the task. RefShelf permissions don't restrict a client's separate access to files on your computer.

To revoke access on Mac, click the book icon in the menu bar. On Windows, choose 结束所有本机授权 (End all local grants) in the library menu to revoke all active sessions.

Turning off 跨论文查证 invalidates research cursors and evidence IDs. To end other permissions granted for the same task, send `end` or revoke the grant.

<details>
<summary>Permissions and operations</summary>

| Permission | Operations |
| --- | --- |
| `metadata` | Search records with `search`, fetch one with `get`, or call `cite` with `key`, `author-year`, `reference`, or `latex` as the style. |
| `evidence` | List sections, search a paper or section, and read pages or paragraphs with source links. |
| `metadata` + `evidence` | Search indexed text across approved papers with `research.search` and expand a passage with `research.inspect`. |
| `fulltext` | Retrieve the paper's indexed Markdown and page data with `fulltext`. |
| `bib` | Return BibTeX with `export` or `cite`. Pass `"style":"biblatex"` for BibLaTeX. Both return text in `bib`. Only the desktop app can link a project to a file. |
| `year` | Fill a blank publication year. Supply the record version and a source. |
| `import` | Copy the PDFs listed in the approval dialog into the specified project. |
| `merge` | Compare and combine the approved pairs of papers in the direction shown. |

</details>

<details>
<summary>Examples of importing, merging and undoing changes</summary>

Replace `Review` with your project name. Use the same absolute file path in `authorize`, `plan` and `apply`. An empty `ids` array lets you import into a project without granting access to its other papers. Read the preview before sending the third line.

```jsonl
{"op":"authorize","project":"Review","ids":[],"permissions":["import"],"sources":["/Users/me/Papers/Lee.pdf"]}
{"op":"plan","kind":"import","operationID":"lee-01","items":[{"source":"/Users/me/Papers/Lee.pdf"}]}
{"op":"apply","kind":"import","operationID":"lee-01","items":[{"source":"/Users/me/Papers/Lee.pdf"}]}
{"op":"audit","operationID":"lee-01"}
```

The preview shows the proposed key and where each field came from. A duplicate leaves the existing paper and its projects untouched. To reverse this import, send `{"op":"undo","operationID":"lee-01"}`. In a later task, first request import permission for the original project, source path and imported record ID. RefShelf moves the new paper to the trash if it hasn't been edited. The original PDF stays in place.

For a merge, check which paper to keep and which one to attach in the approval dialog. RefShelf requires matching DOIs and the current version of each record. Similar titles alone leave the papers separate. A merge fills gaps in the author, year, or journal fields. Open the retained paper's details and click 附件 (Attachment) to read the other PDF with its notes. Search for the old citation key to export it again.

Within the approved project, retrying the same `apply` request with the same `operationID` returns the original result. Use a fresh ID for a new batch. If you edit a paper after a merge, `undo` leaves both records alone and reports a conflict. The [protocol reference](mac/Contract.md) includes merge examples in Chinese. Backups include audit history and source paths.

To audit or undo a change, approve the original project and the required permissions. On Mac, RefShelf refuses to replay, audit or undo older year corrections if their history doesn't identify the project.

</details>

## Development

Both apps use [Glisse](https://github.com/0kzh/glisse), React and PDF.js. On Mac, a Swift host loads the interface in a WKWebView. The Windows app runs in WebView2. Its Rust desktop host and Agent share SQLite, PDFium and Tesseract.

### Build and open the app

Use Node.js 24, npm and Xcode with the macOS 26 SDK. Run these commands from the project root on an Apple Silicon Mac.

```sh
npm ci --ignore-scripts
npm run build
open "build/RefShelf.app"
```

`npm run build` checks TypeScript, builds the interface with Vite and compiles Swift. The [build script](scripts/build.sh) copies dependency licenses to `RefShelf.app/Contents/Resources/Licenses`. For a browser preview, run `npm run dev`. File dialogs and library operations require a desktop host.

Run `npm run release` to create the Mac installer and ZIP. The [packaging script](scripts/release.sh) compares the installed payload with the app in the ZIP.

<details>
<summary>Build without the Agent</summary>

The desktop-only build omits the Agent and its menu. It uses the same local library, reader and citation tools.

- In a Mac shell, run `REFSHELF_AGENT=0 npm run build`.
- In Windows PowerShell, set `$env:REFSHELF_AGENT="0"` before `npm run release:windows`. Use `npm run check:windows:desktop` for the matching checks.
- For Cargo, add `--no-default-features --bin RefShelf` to the native build.

</details>

### Preview the Windows WebView2 window

Install WebView2 Evergreen and the Windows build tools below. Run `npm ci` and then `npm run preview:windows -- --library-copy "C:\Backups\RefShelf"` with your backup path. The [preview](windows/rust/README.md) restores a temporary library and discards changes on exit.

### Build the native Windows app

On Windows x64, use Visual Studio Developer PowerShell with the Windows SDK and the Rust MSVC toolchain. Install Node.js 24, Git Bash and 7-Zip. Packaging also requires NSIS 3. Keep the optional PDF.js dependencies installed. For cross-compilation on macOS, see the [LLVM-MinGW setup](windows/rust/README.md).

```sh
npm ci --ignore-scripts
npm run check:windows
npm run release:windows
```

The [Windows packaging script](scripts/windows-release.mjs) produces the native installer and ZIP. `npm run check:windows` runs the core Rust tests and the frontend bridge checks. Cross-builds do not launch or verify the Windows executables.

Local packages go under `build/release/`. The Mac directory uses the version from `mac/Info.plist`. Windows uses the version from `package.json` and appends `-windows-native`. Both packaging scripts stop if the output directory already exists. They create local files and leave publishing to you.

<details>
<summary>Choose a check for your change</summary>

| Command | What it checks |
| --- | --- |
| `npm run check` | Duplicate imports, conflicting edits, stable keys, bilingual bibliography exports, recovery and damaged backups |
| `npm run check -- agent` | Project access, passage lookup, citations, missing years, import retries, merge and undo with a test approval |
| `npm run check -- research` | On Mac, check project scope, source links, changed PDFs, pagination and revoked access in a temporary library |
| `cargo test --locked --manifest-path windows/rust/Cargo.toml --test agent research` | Run the Windows host checks on the same sample, including two sections on one page |
| `npm run check -- layout` | Reading order, search positions and OCR corrections on a page with native text and two scanned columns |
| `npm run check -- import` | BibTeX and RIS, mixed identifiers, key conflicts, undo, PDF attachment and retry after reopening |
| `node scripts/webdav-check.mjs --bridge` | Automatic retries, conflict handling and cancellation with a simulated desktop bridge |
| `npm run check -- webdav-sync` | Swift and Rust exchange changes and resume PDFs over loopback HTTPS, then restore independent backups. Requires a Mac, cached Cargo dependencies, OpenSSL and a host PDFium build in `REFSHELF_ENGINE_DIR`. |
| `npm run check -- maintenance` | macOS version checks, installer digests and library removal safeguards using temporary data |
| `npm run check:bib` | Project file updates, external edits, missing files and changes of destination |
| `npm run check:word` | Citation groups and styles without Office |
| `npm run check -- word` | With desktop Word running on Mac, insert and refresh citations, reopen a temporary manuscript and verify that making a submission copy leaves the original unchanged |
| `npm run check:windows` | Rust tests, the Windows bridge, zoom positioning and offline translation setup with a simulated host |

</details>

<details>
<summary>Where to find the code</summary>

| Files | Responsibility |
| --- | --- |
| [windows/rust/src/](windows/rust/src/) | Native window, library, indexing, CLI and MCP |
| [windows/bridge.js](windows/bridge.js), [windows/metadata.js](windows/metadata.js) and [windows/parse-bib.js](windows/parse-bib.js) | WebView bridge, bibliography parsing and metadata responses |
| [windows/rust/src/index.rs](windows/rust/src/index.rs) and [windows/pdf.ts](windows/pdf.ts) | PDFium indexing and PDF.js text layout helpers |
| [web/Bibliography.tsx](web/Bibliography.tsx), [mac/ProjectBib.swift](mac/ProjectBib.swift) and [windows/rust/src/bib.rs](windows/rust/src/bib.rs) | Project files, local preferences, conflict checks and replacement |
| [web/word/](web/word/), [mac/Word.swift](mac/Word.swift), [mac/Word.applescript](mac/Word.applescript) and [windows/word.ps1](windows/word.ps1) | Citation groups, built-in CSL styles and Word document operations |
| [mac/App.swift](mac/App.swift) and [web/native.ts](web/native.ts) | Window, file dialogs, and messages between Swift and the web view |
| [mac/Library.swift](mac/Library.swift) | SQLite records, PDF storage, citation keys, and backups |
| [mac/Import.swift](mac/Import.swift), [mac/ReferenceStore.swift](mac/ReferenceStore.swift), and [mac/Lookup.swift](mac/Lookup.swift) | Bibliography parsing, pending imports, duplicate checks, and online lookups |
| [extension/](extension/) | Chrome and Edge popup and single-paper handoff |
| [mac/Index.swift](mac/Index.swift) and [mac/Translate.swift](mac/Translate.swift) | PDFKit text extraction, Vision OCR, FTS5 search, and translation |
| [web/App.tsx](web/App.tsx), [web/Notes.tsx](web/Notes.tsx), and [web/Reader.tsx](web/Reader.tsx) | Library views, PDF rendering, and annotations |
| [mac/Agent.swift](mac/Agent.swift) and [mac/Transport.swift](mac/Transport.swift) | Task permissions, CLI, and MCP |
| [mac/Research.swift](mac/Research.swift) and [windows/rust/src/agent/research.rs](windows/rust/src/agent/research.rs) | Cross-paper search, coverage and evidence IDs |
| [mac/Evidence.swift](mac/Evidence.swift) and [mac/AgentChanges.swift](mac/AgentChanges.swift) | Section lookup, formatted citations, imports, merges, and undo |

</details>
