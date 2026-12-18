# RefShelf · Windows 原生版

`RefShelf.exe` 通过 WebView2 加载安装目录的 Glisse 与 PDF.js 界面。文献库沿用 `%LOCALAPPDATA%\RefShelf\Preferences\host.json` 指定的位置，默认在 `%LOCALAPPDATA%\RefShelf\Library`。原件、索引与批注在本机保存。默认兼容构建的桌面和 `refshelf-agent.exe` 共用 SQLite、PDFium 和 Tesseract。

## 安装和回退

需要 Windows x64 和 [Evergreen WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/#download-section)。安装器检测运行时，缺少时可打开微软下载页。离线安装请使用该页的 x64 独立安装程序。安装器为当前用户注册 `refshelf://open` 和 `refshelf://import`。便携版需完整解压，系统关联保持原状。

1. 先用旧版「备份文献库」，另存 Preferences、已绑定的 .bib 和 Word 文稿，退出旧版与 Agent。
2. 程序默认位于 `%LOCALAPPDATA%\Programs\RefShelf Native`。新安装可另选可写空目录。升级沿用原目录，程序换盘需先卸载再安装，并更新 MCP 中的绝对路径。要迁移论文与笔记，请在「设置 → 存储管理」选择「迁移当前库…」。先试用副本时，运行下面的命令。临时库关闭项目书目回写，退出即丢弃。
3. 回退前先保存此次改动。退出原生版及 Agent，再用旧版打开保留的副本。原备份不包含后续笔记。需要恢复旧协议时重装旧版安装包。

```powershell
& "$env:LOCALAPPDATA\Programs\RefShelf Native\RefShelf.exe" --library-copy "C:\Backups\RefShelf"
```

兼容构建的 CLI 将参数换成 `--cli` 并启动同目录的 `refshelf-agent.exe`。MCP 使用绝对路径，替换示例中的用户名。旧配置里的 Node 和 JS 参数要一并移除。

```json
{
  "mcpServers": {
    "refshelf": {
      "command": "C:\\Users\\Ada\\AppData\\Local\\Programs\\RefShelf Native\\refshelf-agent.exe",
      "args": ["--mcp"]
    }
  }
}
```

## 离线功能

PDFium 提取正文和书签。Tesseract 随包提供英语与简中识别数据。

v1.2.1 选中英文后按 Ctrl+Enter。阅读器优先使用已就绪的本机 Translator 或本地译包。缺包时点击「下载离线包」并确认，首次准备约需下载 107 MB，无须预装 Python。可以取消，准备好后可断网使用。仅翻译选区，原文不外发。

便携运行时和 [Argos 英中模型](https://github.com/argosopentech/argospm-index/blob/main/index.json) 保存在 `%LOCALAPPDATA%\RefShelf\Translation\en-zh-1.9`，与文献库分开。[安装脚本](../install-translation.ps1) 固定版本和 SHA-256，逐项校验后解压，试译成功才启用。原有 `Translation\Scripts\python.exe` 虚拟环境仍可配合手动安装的 Argos 和英中模型使用。临时副本不能安装译包。

## 构建

从仓库根目录运行。Windows 使用 x64 Visual Studio Developer PowerShell、Windows SDK（含 rc.exe）、稳定版 Rust MSVC、Node.js 24、Git Bash 和 7-Zip。打包另需 NSIS 3。确保 `bash`、`7z` 和 `makensis` 在 PATH 中，或用 `SEVEN_ZIP` 指定 7-Zip 的绝对路径。

```powershell
npm ci
npm run check:windows
npm run preview:windows -- --library-copy "C:\Backups\RefShelf"
npm run release:windows
```

纯桌面构建在 PowerShell 设置 `$env:REFSHELF_AGENT="0"` 后运行 `npm run release:windows`。仅检查纯桌面时运行 `npm run check:windows:desktop`。Cargo 对应选项为 `--no-default-features`。纯桌面包不含 `refshelf-agent.exe` 和授权脚本，便携版请保留配套清单。

macOS 交叉构建使用 Rust 目标 `x86_64-pc-windows-gnu` 和 LLVM-MinGW。将 LLVM-MinGW 的 bin 加到 PATH，并设置以下变量。若该工具链未提供 libgcc.a 与 libgcc_eh.a，在独立工具链的 x86_64-w64-mingw32/lib 中分别将这两个名称链接到对应的 libclang_rt.builtins-x86_64.a 与 libunwind.a。

```sh
rustup target add x86_64-pc-windows-gnu
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-clang
export CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-clang
export AR_x86_64_pc_windows_gnu=llvm-ar
npm run release:windows
```

脚本校验 WebView2 Loader、PDFium、OCR DLL 和模型摘要，输出到 `build/release/v1.3.0-windows-native/`。旧安装包单独保留。调试测试可设置 `REFSHELF_ENGINE_DIR` 指向当前平台的 PDFium 目录，运行 `cargo test --manifest-path windows/rust/Cargo.toml --test headless -- --ignored`。授权使用测试回调，正式程序仅调用系统审批窗。v1.2.1 的原生滚轮、离线包安装及断网重启划译仍待 Windows 实机复测。
