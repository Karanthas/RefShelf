<img src="web/refshelf.png" width="80" alt="" align="right">

# RefShelf

RefShelf is a local reference manager and PDF reader for macOS and Windows. Search your papers for a phrase, open the page where it appears, and save a note beside the passage. When you write, you can cite the same paper in Word or LaTeX.

[Download RefShelf](https://github.com/Karanthas/RefShelf/releases/latest) · [v1.1.0 release notes](RELEASE_NOTES_v1.1.0.md) · [Offline installation guide](INSTALL.txt) · [中文快速指南](README.zh-CN.md)

**The interface is in Simplified Chinese.** Look for the Chinese labels shown next to the English instructions below.

![RefShelf project notes with three passages selected from two sample papers](assets/project-notes.png)

The first passage says “The effect did not exceed 15 percent.” Click the page number to check the wording in the PDF. With all three passages selected, 复制摘录 (Copy excerpts) gives you three quotes with source links. The `\cite` button gives you `\cite{Lin2025,Chen2024}`. The translations in this example were entered by hand.

[Install](#install-refshelf) · [Import](#create-a-project-and-import-pdfs) · [Read and annotate](#find-and-annotate-a-passage) · [Word](#cite-in-microsoft-word) · [LaTeX and Overleaf](#keep-a-project-bibliography-up-to-date) · [Backups](#back-up-and-restore-a-library) · [CLI and MCP](#use-the-cli-or-an-mcp-client) · [Development](#development)

## Install RefShelf

If you’re upgrading, [back up the library](#back-up-and-restore-a-library) and quit RefShelf first. Choose one desktop package. The v1.1.0 packages are local builds and have not been published to GitHub.

| System | Installer | ZIP |
| --- | --- | --- |
| Apple Silicon, macOS 26 or later | Open `RefShelf-1.1.0-macOS-arm64.pkg`. | Extract `RefShelf-1.1.0-macOS-arm64.zip` and drag `RefShelf.app` to Applications. |
| Windows x64 | Run `RefShelf-1.1.0-Windows-x64.exe` for your account. | Extract all of `RefShelf-1.1.0-Windows-x64.zip`, then open `RefShelf.exe`. |

Both Mac downloads install the same app. It has an ad hoc signature and hasn’t been notarized by Apple. You’ll only need Xcode and Node.js if you [build the Mac app from source](#build-and-open-the-app).

### Windows

The native Windows build uses Rust x64 and the Evergreen WebView2 Runtime. The installer uses `%LOCALAPPDATA%\Programs\RefShelf Native`, so the previous Windows app can remain installed separately. It reuses the library and preferences under `%LOCALAPPDATA%\RefShelf`.

Before installing, back up the library, preferences, managed project bibliographies and Word manuscripts, then quit both the previous app and every RefShelf Agent process. PDFium renders PDFs. Tesseract ships with English and Simplified Chinese recognition data. Translation uses the local WebView2 Translator when available, with an optional Argos adapter described in [the Windows native notes](windows/rust/README.md).

The native Windows artifacts have not been published online or verified on Windows hardware. The unsigned installer, native rendering, system dialogs, link handling, OCR, translation and Word integration still require Windows testing.

## Create a project and import PDFs

1. Click **+** beside 项目 (Projects). Name the project and select it in the sidebar.
2. Drop PDFs or a folder into the window. RefShelf searches subfolders and copies the PDFs into the library. Your originals stay where they are.
3. Click **ⓘ** beside a title to check the paper’s details. Enter authors in publication order, separated by semicolons. You can correct a name or year later without changing the citation key.
4. Click the title to read the paper. You can read while RefShelf indexes the rest of the PDF.

Drop the same PDF into a second project and both projects share one copy. RefShelf compares file contents by SHA-256. If two different PDFs have the same DOI, it keeps both and flags them for review. Restore a paper from the trash before adding it to another project.

For a password-protected PDF, save an unlocked copy and click 重新选择 (Choose again). If you fixed the original file in place, click the retry button next to its name.

| Action | Mac | Windows |
| --- | --- | --- |
| Choose PDFs | `⌘O` | `Ctrl+O` |
| Search the current view or open PDF | `⌘F` | `Ctrl+F` |
| Next match in the reader | `⌘G` | `Ctrl+G` |
| Previous match | `⇧⌘G` | `Ctrl+Shift+G` |
| Translate a selection | `⌘Return` | `Ctrl+Enter` |
| Copy a LaTeX citation for the selected papers or excerpts | `⇧⌘C` | `Ctrl+Shift+C` |

## Add papers without a PDF

Open the arrow menu beside **PDF**. Choose **BibTeX / RIS** for a `.bib`, `.bibtex` or `.ris` file. To paste identifiers, choose **DOI / arXiv / PMID**. You can mix all three types in one batch, one per line.

RefShelf reads bibliography files locally. When you click 开始查询 (Look up), it sends DOIs to Crossref, arXiv IDs to arXiv and PMIDs to PubMed. Close the panel to pause after the current request. Pending items stay under 待核对 (Review) when you quit. You can edit and retry one failed lookup at a time.

Check the destination project and select the papers you want. Click 确认收录 (Add to library). You can cite a record immediately. When you have the PDF, open the record’s details and choose 选择本地 PDF (Choose local PDF). Your citation key stays the same.

If RefShelf finds a match, it leaves that record unchecked. Select it to add the existing paper to the project and keep your edits. New source links appear alongside the original ones. Related preprints and published papers can have separate entries.

If a citation key is invalid or already in use, the preview shows the original and proposed keys. Tick 采用新键 (Use new key) to accept the replacement for the incoming record. To undo the import before editing that record, select 撤销本次收录 (Undo import) in its details. You’ll find it in the trash.

### Save a page from Chrome or Edge

1. Open RefShelf once. Extract `RefShelf-Connector-0.4.0.zip` to a permanent location, or use the [extension](extension/) folder in a source checkout.
2. Open `chrome://extensions` or `edge://extensions`, enable Developer mode and choose **Load unpacked**. Select the `extension` folder containing `manifest.json`.
3. Open an arXiv abstract or a journal page with article metadata and click the RefShelf extension. On Google Scholar, pick one result. Choose 在 RefShelf 中预览 (Preview in RefShelf) and allow the browser to open the app.
4. Check the source and project, then confirm or cancel.

If the page includes a PDF link, the download button in the record’s details shows the host. RefShelf requests the file when you click the button. If the site requires a login or the download fails, the reference and source link remain in your library.

## Organize the library

| Sidebar item | What you’ll find |
| --- | --- |
| 全部文献 (All papers) | Every paper outside the trash. Start here to search across projects. |
| 收件箱 (Inbox) | Papers you haven’t assigned to a project. |
| 收藏 (Favorites) | Papers you’ve starred. |
| 批注与笔记 (Annotations) | Saved passages, translations, and comments grouped by paper. Filter by project here. |
| 待核对 (Review) | Incomplete metadata, possible duplicates, and edits that conflict with a newer version. |
| 回收站 (Trash) | Removed papers. Click 恢复 (Restore) to bring one back. |

Right-click a row for the paper menu. For shorter rows, choose 紧凑列表 in the top-right **…** menu. Use the checkboxes to tag several papers at once or add them to a project. Removing a paper from a project leaves it in the library. Moving it to the trash hides it from every project.

If another process edits a record while you’re working on it, RefShelf keeps your draft under 待核对. Open 冲突草稿 (Conflicting draft) and choose which value to keep for each field.

## Find and annotate a passage

Search from 全部文献 (All papers) to cover the whole library, or select a project first to narrow the search. RefShelf looks in paper details, citation keys, tags, notes and indexed text. Click a result with a page number to open the passage. Page 1 is the first page in the PDF, including any cover sheet.

In the reader, `⌘F` on Mac or `Ctrl+F` on Windows searches the open paper. You’ll see up to 500 matching lines from the pages indexed so far. Scroll, use the left and right arrow keys, or type a page number and press Enter. Click the zoom percentage to fit the page to the window. The list icon opens the PDF outline when the publisher included one.

Select text and choose 高亮 (Highlight) or 笔记 (Note). If the quotation runs onto the next page, click 续选 (Continue selection) before selecting the rest. Open the notes panel in the reader to jump back to a saved passage.

### Collect passages from several papers

In a project, click the note icon beside the project name. You can also open 批注与笔记 in the sidebar and filter by project. Search the original text, your translation or your comments.

Click a passage or page number to see the source. The chain icon copies a `refshelf://` link that opens the matching PDF version in the current library. When you copy excerpts as Markdown, each part of a quotation that spans two pages gets its own link.

To cite the selected passages, choose 引用键 (Citation keys) or `\cite`. You can also export their references as BibTeX or BibLaTeX.

### Scanned pages

RefShelf uses Apple Vision on Mac and bundled Tesseract English and Simplified Chinese data on Windows. The sidebar shows how many pages are ready. You can pause indexing there or retry failed pages.

Choose 框选识别 (Recognize region) and drag a rectangle around the text. On scanned pages, open OCR 校对 (Review OCR) to correct a transcription. Orange underlines flag words worth checking. Corrections survive reindexing and leave the PDF untouched. Check the reading order against the original before quoting a page with multiple columns.

### English to Simplified Chinese

Select an English passage and click 翻译 (Translate). Turn on 选中即译 to translate each new selection automatically. RefShelf uses Apple’s Translation framework on Mac. On Windows it uses the local WebView2 Translator when available, with an optional local Argos adapter. If no local model is available, the selection stays on your device.

Edit, copy or save the translation. Only saved translations appear beside the original text in your notes. Offline translation on Mac still needs verification with the language pack installed.

## Cite a paper or export text

Open **…** on a paper and choose 复制引用命令 (Copy citation command). For the sample paper *Generative AI at Work*, RefShelf copies this LaTeX command.

```tex
\cite{Brynjolfsson2025}
```

For a one-time export, choose 导出 BibTeX or 导出 BibLaTeX from the top-right **…** menu. Checked papers take priority. With nothing checked, the menu exports the current results. For a single paper, its own menu offers both bibliography formats and can also export the indexed text as Markdown or JSON. The JSON includes page numbers, text blocks and their positions. Check `missing` for pages that haven’t been processed.

## Keep a project bibliography up to date

Select a project and click the **book icon** beside the project notes button. Choose BibTeX or BibLaTeX. Both formats use the same citation keys and preserve Chinese author names and capitalization in titles. RefShelf writes UTF-8. Enter a group name such as Research and Development Team as a single author.

| Task | Control in the project panel |
| --- | --- |
| Save the entire project once, even during a search | 单次导出 (One-time export) |
| Keep a local file current | 自动更新 (Automatic updates), then 开启 (Enable). Pick a new `.bib` file outside the library. |
| Keep a file you edited by hand and resume updates elsewhere | 换新文件 (Choose a new file). |
| Stop updates and keep the file | 停用 (Disable) |

You can link one file per format to each project. A green dot marks an active link. An amber dot means the file needs attention. If you edit the file outside RefShelf, automatic writes pause.

If a merge would remove a citation key from a linked file, RefShelf pauses updates and keeps the last file intact. Use the old-to-new key mapping in the panel to update your manuscript, then choose 换新文件. New exports include one entry per merged paper.

Correcting a record, changing project membership or moving a paper to the trash updates the file. Removing the last paper empties the generated bibliography. RefShelf checks the file again when the app opens or regains focus, so changes made while it was closed appear on the next check.

### Use the file in Overleaf

Export the format your template expects and [upload the file to Overleaf](https://docs.overleaf.com/citing-and-references/working-with-.bib-files). The copy button in the project panel uses `References.bib`. If you rename the file, match its spelling and case in your manuscript. Upload the file again after each local update you want to use in Overleaf.

For **BibTeX**, place the bibliography before `\end{document}`. Keep your template’s style if it already specifies one.

```tex
\bibliographystyle{plain}
\bibliography{References}
```

For **BibLaTeX**, load the package once and declare the file in the preamble.

```tex
\usepackage[backend=biber]{biblatex}
\addbibresource{References.bib}
```

Use `\cite{Brynjolfsson2025}` with your own key in the text. With BibLaTeX, add `\printbibliography` where the references should appear.

## Cite in Microsoft Word

Open your manuscript in desktop Word, turn off Track Changes and place the cursor in the document body. Click **W** in RefShelf’s toolbar. On Mac, allow RefShelf to control Word when prompted. The app uses Apple Events on Mac and COM on Windows. You don’t need a ribbon add-in or macros.

1. Search by title, author, year, journal, DOI or citation key. Select one or more papers and use the arrows to reorder them. Enter a locator such as `p. 7` under 页码 (Page). Open 前后缀 to add text before or after a reference.
2. Check the preview and choose 插入 (Insert). To edit an existing group, select it in the panel, make your changes and choose 应用 (Apply). If you move the cursor in Word, click the circular arrow beside the document name to pick up the new position.
3. Choose 插入书目 (Insert bibliography) to append the references. After moving or deleting citations, correcting a record or changing styles, choose 刷新全部 (Refresh all). The bibliography lists each paper once.
4. Save the original as a local `.docx`. Choose 投稿副本 (Submission copy) and give the copy a new filename. Your original keeps the editable fields. The copy contains plain text citations and a static bibliography. Check comments, revisions and document properties separately before submission.

The numeric style (顺序编码) numbers papers in order of first appearance. You can switch to author-year (作者-年份) without losing page numbers, prefixes or suffixes. If your publisher requires APA or GB/T, check the output against its instructions. The built-in CSL templates use general formats.

Word fields store group IDs, bibliographic details and locators. Notes, annotations and PDF paths stay out of those fields. If a library entry is missing, RefShelf preserves the visible citation. Choose 重新关联 (Relink) and select a replacement before refreshing.

This integration covers RefShelf citations in the main document body. It excludes Word for the web, headers, footnotes and fields from other citation managers. The Mac integration was tested with a bilingual manuscript in Word 16.85.2. Desktop Word on Windows still needs a test.

## Back up and restore a library

Click **…** beside the library name at the bottom left and choose **定位当前文献库** to locate your working folder. Keep the working library on a local disk. Each copy has its own edits. This version has no NAS sync.

| Platform | Default library on a new installation | Switch back to an existing library |
| --- | --- | --- |
| Mac | `~/Library/Application Support/RefShelf/我的文献库` | 打开文献库 |
| Windows | `%LOCALAPPDATA%\RefShelf\Library` | 打开本机文献库 |

On Mac, RefShelf can reuse an existing Paper Reader library and open legacy `paperreader://` links. Uninstalling RefShelf on Windows leaves the default library in place.

1. To make a backup, choose **备份文献库**. Pick a location outside the working library, preferably on another disk. On Mac, enter a new folder name. On Windows, select an empty folder. **定位最近备份** locates the latest backup saved on this computer.
2. To restore a copy, choose **从备份恢复副本**. This button also appears if the library fails to open. Select the backup folder that contains `library.sqlite` and `files`. Pick a location outside both the working library and the backup. Enter a new folder name on Mac or select a different empty folder on Windows.
3. RefShelf checks the database and PDF hashes before opening the restored library. Check the name in the sidebar, then open a paper and read its notes. If a check fails, keep the backup intact and try another complete snapshot. To switch back, use the command in the table and select the original working folder.

Keep the entire backup folder together. The database holds paper details, projects, tags, notes, annotations and citation keys. The `files` folder holds the managed PDFs. The older `library.sqlite-before-import-…` upgrade copy contains only the database. Replacing a managed PDF breaks the hash check that connects your annotations to the original pages.

Back up Word manuscripts and exported `.bib` files separately. Set up automatic bibliography updates again for the restored library. On Mac, reading positions and zoom levels stay in local preferences.

## Use the CLI or an MCP client

Open a library in RefShelf, create a project and add a paper. The command-line interface (CLI) and Model Context Protocol (MCP) server use the last library you opened. They can index PDFs with the reader closed. You’ll need a logged-in desktop session to approve each task.

On Mac, run the binary inside the installed app.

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

### Read a paper from the CLI

Send one JSON object per line in the same process. Replace `Review` with your project name. After the first line, check the project and permissions in the desktop dialog. Choose 允许本次任务 (Allow this task) before sending the search request.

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

To read a section, replace `"page":1` with a heading from `sections`, such as `"section":"3. Results"`. RefShelf uses the PDF outline when available and looks for headings in indexed text otherwise. Add `"paragraph":1` for a single paragraph. A section response covers up to two pages. Pass the value of `continuation` as `cursor` to get the next pages.

An empty search result can mean the text hasn’t been indexed yet. Each `evidence` request can index up to two more pages. When `incomplete` is true, check `missing` for pending pages and `unavailable` for pages RefShelf couldn’t read. If you know the page number, request it directly to index that page first. On Windows, a client with `fulltext` permission can request all remaining pages in one call.

Each hit includes a `refshelf://` link. For uncertain OCR matches, the link opens the page without marking a specific line. Send `end` to revoke access. On Mac, press `Ctrl-D` to exit the CLI.

### Connect an MCP client

Configure a local stdio server in your client. Use absolute paths and pass each argument separately. Call the `paper` tool with the same JSON objects as the CLI.

| System | Command | Arguments, in order |
| --- | --- | --- |
| Mac | `/Applications/RefShelf.app/Contents/MacOS/RefShelf` | `--mcp` |
| Windows | Absolute path to `refshelf-agent.exe` | `--mcp` |

### What an approval allows

Each approval covers one project for up to ten minutes. It ends when the client sends `end` or the process exits. Review the client, permissions and papers in the dialog. Include `ids` in `authorize` to limit access to specific papers. Papers added later need a new approval, including PDFs the client just imported.

To revoke access on Mac, click the book icon in the menu bar. On Windows, choose 结束所有本机授权 (End all local grants) in the library menu to revoke all active sessions.

| Permission | Operations |
| --- | --- |
| `metadata` | Search records with `search`, fetch one with `get`, or call `cite` with `key`, `author-year`, `reference`, or `latex` as the style. |
| `evidence` | List sections, search a paper or section, and read pages or paragraphs with source links. |
| `fulltext` | Retrieve the paper’s indexed Markdown and page data with `fulltext`. |
| `bib` | Return BibTeX with `export` or `cite`. Pass `"style":"biblatex"` for BibLaTeX. Both return text in `bib`. Only the desktop app can link a project to a file. |
| `year` | Fill a blank publication year. Supply the record version and a source. |
| `import` | Copy the PDFs listed in the approval dialog into the specified project. |
| `merge` | Compare and combine the approved pairs of papers in the direction shown. |

An external client can forward the text it receives to a model. These permissions govern the RefShelf interface. They don’t restrict a client’s separate access to files on your computer.

<details>
<summary>Examples of importing, merging and undoing changes</summary>

Replace `Review` with your project name. Use the same absolute file path in `authorize`, `plan` and `apply`. An empty `ids` array lets you import into a project without granting access to its other papers. Read the preview before sending the third line.

```jsonl
{"op":"authorize","project":"Review","ids":[],"permissions":["import"],"sources":["/Users/me/Papers/Lee.pdf"]}
{"op":"plan","kind":"import","operationID":"lee-01","items":[{"source":"/Users/me/Papers/Lee.pdf"}]}
{"op":"apply","kind":"import","operationID":"lee-01","items":[{"source":"/Users/me/Papers/Lee.pdf"}]}
{"op":"audit","operationID":"lee-01"}
```

The preview shows the proposed key and where each field came from. A duplicate leaves the existing paper and its projects untouched. To reverse this import, send `{"op":"undo","operationID":"lee-01"}` before ending the task. RefShelf moves the new paper to the trash if it hasn’t been edited. The original PDF stays in place.

For a merge, the Mac dialog shows which paper to keep and which one to attach. RefShelf requires matching DOIs and the current version of each record. Similar titles alone leave the papers separate. A merge fills gaps in the author, year, or journal fields. Open the retained paper’s details and click 附件 (Attachment) to read the other PDF with its notes. Search for the old citation key to export it again.

Retrying the same `apply` request with the same `operationID` returns the original result. Use a fresh ID for a new batch. If you edit a paper after a merge, `undo` leaves both records alone and reports a conflict. The [local protocol reference](mac/Contract.md) includes merge examples in Chinese. The library backup includes the audit history and source paths.

</details>

## Development

Both apps use [Glisse](https://github.com/0kzh/glisse), React and PDF.js. On Mac, a Swift host loads the interface in a WKWebView. The native Windows host is a Rust x64 executable using the Evergreen WebView2 Runtime, PDFium and Tesseract.

### Build and open the app

Use Node.js 24, npm and Xcode with the macOS 26 SDK. Run these commands from the project root on an Apple Silicon Mac.

```sh
npm ci --ignore-scripts
npm run build
open "build/RefShelf.app"
```

`npm run build` checks TypeScript, builds the interface with Vite and compiles Swift. The [build script](scripts/build.sh) copies dependency licenses to `RefShelf.app/Contents/Resources/Licenses`. For a browser preview, run `npm run dev`. File dialogs and library operations require a desktop host.

Run `npm run release` to create the Mac installer and ZIP. The [packaging script](scripts/release.sh) compares the installed payload with the app in the ZIP.

The revised app rebuilds older text indexes in the background on first use. Search results may be incomplete until indexing finishes. If OCR fails on a page that also has selectable text, the reader keeps the text and offers a retry.

### Preview the Windows WebView2 window

On Windows with the Rust x64 toolchain and Evergreen WebView2 Runtime installed, run `npm ci` and then `npm run preview:windows -- --library-copy "C:\Backups\RefShelf"`. The [preview](windows/rust/README.md) restores a backup into a temporary library and discards local changes on exit.

### Build the native Windows app

Use Windows x64 with the MSVC toolchain, Node.js 24, 7-Zip, Bash and NSIS, or cross-compile on macOS with LLVM-MinGW. Keep the optional PDF.js dependencies installed.

```sh
npm ci --ignore-scripts
npm run check:windows
npm run release:windows
```

The [Windows packaging script](scripts/windows-release.mjs) produces the native installer and ZIP. `npm run check:windows` runs the core Rust tests and the frontend bridge checks. Cross-builds do not launch or verify the Windows executables.

| Target | Output directory for v1.1.0 |
| --- | --- |
| macOS | `build/release/v1.1.0/` |
| Windows native | `build/release/v1.1.0-windows-native/` |

The previous Windows package is retained separately. The native directory contains the v1.1.0 installer, app ZIP, connector ZIP, `INSTALL.txt` and `SHA256SUMS.txt`. Existing output is preserved, and the script does not publish to GitHub.

<details>
<summary>Choose a check for your change</summary>

| Command | What it checks |
| --- | --- |
| `npm run check` | Duplicate imports, conflicting edits, stable keys, bilingual bibliography exports, recovery and damaged backups |
| `npm run check -- agent` | Project access, passage lookup, citations, missing years, import retries, merge and undo with a test approval |
| `npm run check -- layout` | Reading order, search positions and OCR corrections on a page with native text and two scanned columns |
| `npm run check -- import` | BibTeX and RIS, mixed identifiers, key conflicts, undo, PDF attachment and retry after reopening |
| `npm run check:bib` | Project file updates, external edits, missing files and changes of destination |
| `npm run check:word` | Citation groups and styles without Office |
| `npm run check -- word` | With desktop Word running on Mac, insert and refresh citations, reopen a temporary manuscript and verify that making a submission copy leaves the original unchanged |
| `npm run check:windows` | Core native Rust tests and the frontend bridge |

</details>

<details>
<summary>Where to find the code</summary>

| Files | Responsibility |
| --- | --- |
| [windows/rust/src/](windows/rust/src/) | Native window, library, indexing, CLI and MCP |
| [windows/bridge.js](windows/bridge.js), [windows/metadata.js](windows/metadata.js) and [windows/parse-bib.js](windows/parse-bib.js) | WebView bridge, bibliography parsing and metadata responses |
| [windows/pdf.ts](windows/pdf.ts) | PDFium-facing page extraction helpers |
| [web/Bibliography.tsx](web/Bibliography.tsx), [mac/ProjectBib.swift](mac/ProjectBib.swift) and [windows/project-bib.mjs](windows/project-bib.mjs) | Project files, local preferences, conflict checks and replacement |
| [web/word/](web/word/), [mac/Word.swift](mac/Word.swift), [mac/Word.applescript](mac/Word.applescript) and [windows/word.ps1](windows/word.ps1) | Citation groups, built-in CSL styles and Word document operations |
| [mac/App.swift](mac/App.swift) and [web/native.ts](web/native.ts) | Window, file dialogs, and messages between Swift and the web view |
| [mac/Library.swift](mac/Library.swift) | SQLite records, PDF storage, citation keys, and backups |
| [mac/Import.swift](mac/Import.swift), [mac/ReferenceStore.swift](mac/ReferenceStore.swift), and [mac/Lookup.swift](mac/Lookup.swift) | Bibliography parsing, pending imports, duplicate checks, and online lookups |
| [extension/](extension/) | Chrome and Edge popup and single-paper handoff |
| [mac/Index.swift](mac/Index.swift) and [mac/Translate.swift](mac/Translate.swift) | PDFKit text extraction, Vision OCR, FTS5 search, and translation |
| [web/App.tsx](web/App.tsx), [web/Notes.tsx](web/Notes.tsx), and [web/Reader.tsx](web/Reader.tsx) | Library views, PDF rendering, and annotations |
| [mac/Agent.swift](mac/Agent.swift) and [mac/Transport.swift](mac/Transport.swift) | Task permissions, CLI, and MCP |
| [mac/Evidence.swift](mac/Evidence.swift) and [mac/AgentChanges.swift](mac/AgentChanges.swift) | Section lookup, formatted citations, imports, merges, and undo |

</details>
