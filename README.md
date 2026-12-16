<img src="web/refshelf.png" width="80" alt="" align="right">

# RefShelf

[中文快速指南](README.zh-CN.md)

RefShelf is a personal PDF library for macOS. Click a search result to open the PDF at the matching passage. Notes keep a link to that page, and LaTeX citation keys stay the same even if you later correct the author or publication year.

Version 0.1.0 runs on Apple Silicon Macs with macOS 26. The interface is in Simplified Chinese.

[Build](#build-and-open-the-app) · [Reading](#find-and-annotate-a-passage) · [Citations](#cite-a-paper-or-export-text) · [Backups](#back-up-and-restore-a-library) · [CLI and MCP](#use-the-cli-or-an-mcp-client) · [Development](#development)

## Build and open the app

Use Node.js 24, npm, and Xcode with the macOS 26 SDK. Run these commands in the project root.

```sh
npm ci --ignore-scripts
npm run build
open "build/RefShelf.app"
```

The build creates `build/RefShelf.app` with an ad hoc signature. Apple hasn't notarized this build. You can copy the app to Applications and run it without Node.js or a development server.

## Create a project and import PDFs

1. Click the **+** beside 项目 (Projects) and give the project a name. Select it in the sidebar.
2. Drop PDFs or a folder into the window, or press `⌘O`. RefShelf looks through subfolders and copies PDFs into the library. The source files stay where they are.
3. Click the information icon beside a title to check the metadata. Enter multiple authors in publication order, separated by semicolons. Save your changes before you export a bibliography.
4. Click the title to read the paper. You can start reading while other pages are still being indexed.

RefShelf compares files by SHA-256 hash. Importing the same PDF into a second project adds it to that project without storing another copy. If the paper is in the trash, restore it there first. Two different PDFs can share a DOI, so the app keeps both and flags them for review.

For a password-protected PDF, save an unlocked copy and use 重新选择 (Choose again) to select it. If you fixed the file in place, click the retry button beside its name.

### Organize the library

| Sidebar item | What you'll find |
| --- | --- |
| 全部文献 (All papers) | Every paper outside the trash. Start here to search across projects. |
| 收件箱 (Inbox) | Papers that don't belong to a project yet. |
| 收藏 (Favorites) | Papers you've starred. |
| 批注与笔记 (Annotations) | Papers with saved highlights or notes. |
| 待核对 (Review) | Incomplete metadata, possible duplicates, and edits that conflict with a newer version. |
| 回收站 (Trash) | Removed papers. Click 恢复 (Restore) to bring one back. |

Use the checkboxes to tag several papers at once or add them to a project. Removing a paper from a project leaves it in the library. Moving it to the trash hides it from every project.

If another process edits a record while you're working on it, RefShelf keeps your draft under 待核对. Open 冲突草稿 (Conflicting draft) and choose which value to keep for each field.

## Find and annotate a passage

Press `⌘F` in the library to search the current view. The search covers bibliographic fields, citation keys, tags, notes, and indexed text. Click a result with a page number to jump to the passage. Page numbers count from the first page of the PDF, including any cover sheet.

In the reader, use the left and right arrows to turn pages, or type a page number and press Return. Click the zoom percentage to reset it to 100%.

Select text and choose 高亮 (Highlight) or 笔记 (Note). If the passage continues onto the next page, click 续选 (Continue selection) before selecting the rest. To revisit a passage, open 笔记 in the toolbar and click the saved excerpt.

### Scanned pages

RefShelf uses Apple Vision for optical character recognition (OCR). The library sidebar shows indexing progress. You can pause indexing there or retry failed pages. Search results only cover the pages processed so far.

Choose 框选识别 (Recognize region) and drag a rectangle to read part of a page. On pages with OCR text, open OCR 校对 (Review OCR) to correct a transcription. Orange underlines mark text worth checking. Corrections update the search index and leave the PDF untouched.

### English to Simplified Chinese

Select an English passage and press `⌘Return` or click 翻译 (Translate). Turn on 选中即译 to translate new selections automatically. Only the selection goes to Apple's Translation framework. macOS may ask to download the language pack before first use.

You can edit the translation, copy it, or save it with the original passage. Closing the selection without saving leaves the translation out of your notes. Offline translation still needs verification on a Mac with the language pack installed.

## Cite a paper or export text

Open the **…** menu on a paper and choose 复制引用命令 (Copy citation command). In the sample library, *Generative AI at Work* has the citation key `Brynjolfsson2025`. Its LaTeX citation looks like this.

```tex
\cite{Brynjolfsson2025}
```

To export a whole project, select it in the sidebar, clear the search field, and uncheck all rows. Choose 导出 BibTeX in the top-right **…** menu.

If you check any rows, the export includes only those papers. With no rows checked, it includes all results in the current view. Save the `.bib` file outside the library and export it again after editing metadata.

The menu on each paper also exports the indexed text as Markdown or JSON. The JSON includes page numbers, text blocks, and their positions on the page. Check the `missing` array for pages that haven't been processed. For a quotation from a scan or a page with several columns, check the wording and reading order against the PDF.

## Back up and restore a library

On a new installation, RefShelf creates an empty library in `~/Library/Application Support/RefShelf/我的文献库`. If you used Paper Reader, RefShelf opens your existing library in place. Links starting with `paperreader://` still work.

The **…** menu beside the library name at the bottom of the sidebar lets you create a library, open another one, or make a backup.

The database in `library.sqlite` holds metadata, annotations, and the search index. The `files/` folder holds the PDF copies. Leave the managed files in place. If you replace a PDF and its hash changes, the app refuses to open it because saved annotations refer to the original version.

1. Choose 备份文献库 (Back up library) and give the backup a new folder name outside the working library. The snapshot includes the database and PDFs.
2. To restore, copy the entire snapshot to a new location. Keep the snapshot intact in case you need it again.
3. Choose 打开文献库 (Open library) and select the copied folder that contains `library.sqlite`. Open a paper and check its notes before continuing work.

Backups exclude your reading position and zoom level, which macOS stores in your preferences. Keep the working library on one Mac. This version has no cross-device sync.

## Use the CLI or an MCP client

Open a library in the desktop app and add at least one paper to a project. The command-line process uses the last library you opened. You can close the main window, but you need a logged-in Mac desktop to approve the request.

```sh
"./build/RefShelf.app/Contents/MacOS/RefShelf" --cli
```

Send one JSON object per line in the same process. Replace `Review` with your project name. After the first line, review the Mac dialog and choose 允许本次任务 (Allow this task) before sending the search request.

```jsonl
{"op":"authorize","project":"Review","permissions":["metadata","evidence"]}
{"op":"search","limit":5}
```

Copy an `id` from the returned `items` and replace both occurrences of `PAPER_ID` below. Change the search phrase to one you expect to find in that paper.

```jsonl
{"op":"evidence","id":"PAPER_ID","query":"fixed effects"}
{"op":"read","id":"PAPER_ID","page":1}
{"op":"end"}
```

Each `evidence` request can index up to two additional pages. If `incomplete` is true, some pages remain unchecked even when `hits` is empty. A hit with coordinates includes a `refshelf://` link to the passage. The `end` request revokes access. Press `Ctrl-D` to exit the CLI.

For the Model Context Protocol (MCP), configure a local stdio server with the absolute path to `RefShelf.app/Contents/MacOS/RefShelf` as its command and `["--mcp"]` as its arguments. Call the `paper` tool with the same JSON objects. The app doesn't configure clients for you.

### What an approval allows

The approval dialog lists the client, project, papers, and requested permissions. Access lasts up to ten minutes. To limit it to specific papers, include an `ids` array in `authorize`. Adding papers later doesn't give the client access to them. To revoke access early, use the book icon in the macOS menu bar or send `end`.

| Permission | Operations |
| --- | --- |
| `metadata` | Search records with `search`, fetch one with `get`, or request citation keys with `cite`. |
| `evidence` | Search within one paper with `evidence` or read a page with `read`. |
| `fulltext` | Retrieve the paper's indexed Markdown and page data with `fulltext`. |
| `bib` | Return BibTeX with `export` or `cite`. |
| `year` | Fill blank publication years with `plan` and `apply`. Inspect or reverse changes with `audit` and `undo`. |

An external client can send any text it receives to a model. The approval dialog controls this interface only. It cannot restrict a client's separate access to files on your Mac.

The only write operation available to clients fills in missing years. Each update requires a source and the record's current version. Retrying the same write with the same `operationID` returns the recorded result. If someone has since edited the record, undo reports a conflict. The [local protocol reference](mac/Contract.md) describes the request fields in Chinese.

## Development

The Swift host loads the bundled React interface in a WKWebView. The library uses [Glisse](https://github.com/0kzh/glisse) controls and loads PDF.js when you open a paper. Run `npm run dev` for a browser preview of the interface. File dialogs and library operations require the Mac app.

| Files | Responsibility |
| --- | --- |
| [mac/App.swift](mac/App.swift) and [web/native.ts](web/native.ts) | Window, file dialogs, and messages between Swift and the web view |
| [mac/Library.swift](mac/Library.swift) | SQLite records, PDF storage, citation keys, and backups |
| [mac/Index.swift](mac/Index.swift) and [mac/Translate.swift](mac/Translate.swift) | PDFKit text extraction, Vision OCR, FTS5 search, and translation |
| [web/App.tsx](web/App.tsx) and [web/Reader.tsx](web/Reader.tsx) | Library views, PDF rendering, and annotations |
| [mac/Agent.swift](mac/Agent.swift) and [mac/Transport.swift](mac/Transport.swift) | Permissions, record changes, CLI, and MCP |

Both checks generate their own PDFs in temporary libraries.

```sh
npm run check
npm run check -- agent
```

The first check covers duplicate imports, conflicting edits, stable citation keys, and reopening a backup. The second uses a test approval to look up evidence and fill in a missing year. It retries the write, undoes it, and verifies that a request for a paper in another project fails. It doesn't exercise the native approval dialog or a third-party client.

`npm run build` runs the TypeScript checker and Vite before the [build script](scripts/build.sh) compiles Swift. The script copies third-party licenses into `RefShelf.app/Contents/Resources/Licenses`.
