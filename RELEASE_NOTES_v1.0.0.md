RefShelf v1.0.0 is a local reference manager and PDF reader for macOS and Windows. If all you have is a DOI, you can add the paper and cite it right away. Attaching the PDF later won’t change the citation key in your manuscript.

**Upgrading?** Click **…** beside the library name, choose 备份文献库 (Back up library), and save the backup outside your working folder. Quit RefShelf before installing.

## Which file to download

The interface is in **Simplified Chinese** on both platforms. Choose one file under **Assets**.

| System | Installer | ZIP |
| --- | --- | --- |
| Apple Silicon, macOS 26 or later | `RefShelf-1.0.0-macOS-arm64.pkg` | `RefShelf-1.0.0-macOS-arm64.zip` |
| Windows x64 with Microsoft Edge | `RefShelf-1.0.0-Windows-x64.exe` | `RefShelf-1.0.0-Windows-x64.zip` |

On Windows, the installer registers `refshelf://` links for browser capture and links back to PDF pages. If you use the ZIP, extract the whole folder before opening `RefShelf.exe`. The optional Chrome and Edge extension is `RefShelf-Connector-0.4.0.zip` on both platforms.

## What’s in 1.0.0

- Drop in a folder of PDFs, import a BibTeX or RIS file, or look up papers by DOI, arXiv ID or PMID.
- Search a project for a phrase and jump to the matching PDF page. You can correct OCR errors on scans and save a Simplified Chinese translation alongside an English passage.
- Select passages from several papers in your project notes. Copy them as Markdown with links to the original pages, or copy a LaTeX citation that lists each paper once.
- Insert citations from RefShelf into desktop Word. If you move paragraphs, refresh the citations and bibliography together. Save a submission copy with plain text citations while keeping the editable fields in your original.
- Link a local BibTeX or BibLaTeX file to a project. RefShelf updates it when you edit a record and pauses if you change the file by hand. To use the latest copy in Overleaf, upload it manually.
- Give a CLI or MCP client access to a project for up to ten minutes. It can look up passages and return links to the source pages even when the reader is closed.

## Recovering a library

If your library won’t open, choose 从备份恢复副本 (Restore a copy) on the startup screen. Select the backup folder. Give the copy a new folder name on Mac or choose a separate empty folder on Windows. RefShelf checks the database and PDF hashes before opening the copy. Your backup stays intact.

Keep your working library on a local disk. This release has no NAS sync.

## Platform notes

The Mac app has an ad hoc signature and hasn’t been notarized by Apple. Word citations were tested with Word 16.85.2 for Mac. Offline translation on Mac still needs a test with the language pack installed.

The Windows installer is unsigned. The Windows library and command-line tools were tested on macOS. Installation, native PDF rendering, system dialogs, link handling, OCR, translation and Word integration still need testing on Windows.

<details>
<summary>SHA-256 checksums for the desktop downloads</summary>

```text
c18d31ee0f1c1d2bad3282b3ae53523ea72ca87b6478f74d7c54485ebc81e2ed  RefShelf-1.0.0-macOS-arm64.pkg
914d6e203ede6a5d65d1385a140e45f6543c7eaae41bb3a5c685e0c7a9e71901  RefShelf-1.0.0-macOS-arm64.zip
2b522bfd11ec0a42c4564c3bc0827333e5d15afe74d0adfe72af6f5d105ef7e4  RefShelf-1.0.0-Windows-x64.exe
c005850c5912eb171def4825f30b7e0ff2c10efbb1451756746a69279514286a  RefShelf-1.0.0-Windows-x64.zip
```

</details>
