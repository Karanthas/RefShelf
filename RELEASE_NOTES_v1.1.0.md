# RefShelf v1.1.0

RefShelf for Windows now uses Rust and WebView2. The reader loads PDFs in chunks as you browse. With the reader closed, the new `refshelf-agent.exe` can still find a passage and return a link to the page. Neither program needs Node.js.

## Upgrading from v1.0.0

Choose 备份文献库 (Back up library) from the **…** menu beside your library name. Save your Word documents and `.bib` files separately, then quit RefShelf and all running Agents.

On Windows, the installer uses `%LOCALAPPDATA%\Programs\RefShelf Native`. Both versions share your library and preferences. Back up `%LOCALAPPDATA%\RefShelf\Preferences` and open the library in only one version at a time.

If you use MCP on Windows, replace the Node.js command with the full path to `refshelf-agent.exe`. Remove `cli.mjs` and keep only `--mcp` in the arguments. For the CLI, use `--cli`.

## Reading and writing

- Select text in a PDF to highlight it, add a note or copy a link from the pop-up toolbar.
- Project search applies the result limit after filtering. Matches in other projects can no longer crowd out yours.
- If OCR fails on part of a page, the selectable text stays searchable. You can retry the scan without losing manual corrections.
- If a reference changes while you edit it, open 待核对 (Review) to compare your saved draft with the current record.
- When a merge would remove a citation key, RefShelf leaves the linked `.bib` file intact and shows the old and new keys. Automatic updates pause until you choose a new file.
- RefShelf removes exact duplicates within a Word citation group. Citations to different pages of the same paper stay separate.

Search results may be incomplete while RefShelf rebuilds older indexes after the upgrade.

## Agent permissions

An Agent needs approval for the original project to retry, audit or undo a change. On Mac, some older records of publication year corrections don't identify the project. RefShelf blocks those requests. On Windows, if the Agent detects a revoked approval before saving a batch of edits, it rolls back the whole batch.

## Downloads

The interface is in Simplified Chinese. Choose one package.

| System | Installer | ZIP |
| --- | --- | --- |
| Apple Silicon, macOS 26 or later | `RefShelf-1.1.0-macOS-arm64.pkg` | `RefShelf-1.1.0-macOS-arm64.zip` |
| Windows x64 with [WebView2 Evergreen](https://developer.microsoft.com/microsoft-edge/webview2/#download-section) | `RefShelf-1.1.0-Windows-x64.exe` | `RefShelf-1.1.0-Windows-x64.zip` |

On Windows, use the installer for browser capture and `refshelf://` links. The optional Chrome and Edge extension is `RefShelf-Connector-0.4.0.zip`. English and Simplified Chinese OCR data come with the Windows app. Offline translation needs a local model. The optional Argos setup also requires Python.

The Mac app has an ad hoc signature and hasn't been notarized. The unsigned Windows build was cross-compiled on macOS and hasn't been tested on a Windows PC.

See `INSTALL.txt` for installation and recovery instructions and `SHA256SUMS.txt` for file checksums.
