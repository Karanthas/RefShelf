# RefShelf v1.1.0

Windows now uses a Rust desktop app with WebView2 and a separate command-line Agent. The reader loads PDFs in sections. The Agent can find a passage and link to its page while the reader is closed. PDFium and English and Simplified Chinese OCR data are included. No Node.js installation is required.

On both platforms, the updated reader keeps selection actions together. Search respects the current project, preserves manual OCR corrections and flags missing pages. If another edit conflicts with yours, you can review your draft. Project bibliographies retain earlier citation keys after a merge.

## Install

Back up the library, Word manuscripts and project bibliographies. Quit RefShelf and all RefShelf Agents. Choose one file for your computer.

| System | Installer | Portable copy |
| --- | --- | --- |
| Apple Silicon, macOS 26+ | `RefShelf-1.1.0-macOS-arm64.pkg` | `RefShelf-1.1.0-macOS-arm64.zip` |
| Windows x64 with WebView2 Evergreen | `RefShelf-1.1.0-Windows-x64.exe` | `RefShelf-1.1.0-Windows-x64.zip` |

On Windows, use the installer for browser capture and links back to a page. For a portable copy, extract the entire folder and run `RefShelf.exe`. Point existing MCP clients to the full path of `refshelf-agent.exe` with the argument `--mcp`. The optional browser connector stays at 0.4.0.

These are local builds. The Mac app is ad hoc signed and has not been notarized. The Windows build is unsigned and has not been tested on Windows hardware. Offline translation depends on a local translator. The optional Windows Argos setup needs Python and a separately installed English-to-Chinese model.

See `INSTALL.txt` for backup and recovery. Use `SHA256SUMS.txt` to verify the files.
