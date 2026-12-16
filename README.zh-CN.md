<img src="web/refshelf.png" width="80" alt="" align="right">

# RefShelf 中文快速指南

[English README](README.md)

RefShelf 是一款在 Mac 上管理和阅读论文的本地应用。当前试用版支持项目收录、原页查证、批注、引用导出和部分 Agent 操作。

## 在 Mac 上使用

如果只有源码，先按下方的[构建步骤](#开发)生成 `build/RefShelf.app`。当前构建面向 Apple Silicon 和 macOS 26，采用本地临时签名，未公证。可以把应用复制到「应用程序」。新用户的默认文献库位于 `~/Library/Application Support/RefShelf/我的文献库`。用过 Paper Reader 的用户可继续使用原位置的文献库和旧的原文链接。

- 拖入 PDF 或文件夹，或按 ⌘O。切到项目后导入，会将文献加入该项目。收件箱显示尚未加入任何项目的文献。
- 点题名阅读，点 ⓘ 改书目。⌘F 在书库里查题名、作者、标签、引用键、批注和正文。识别完成后，搜索结果会显示页码，点开即可定位。
- 选中文字可复制、高亮、写笔记或按 ⌘↩ 划译。缺少英中语言包时，系统会请求下载。选区只交给本机翻译。扫描页可用框选工具或「OCR 校对」。
- 用勾选框批量整理。项目右上角的「…」可导出当前筛选结果或所选条目的 BibTeX。条目自己的「…」可复制 `\cite{}`，或导出 Markdown 和定位 JSON。

## 备份与恢复

左下角文献库的「…」可新建、打开或备份库。备份目标选库外的新目录。快照包含数据库、批注及托管 PDF。恢复时先复制快照目录，以「打开文献库」打开副本，保留原快照。阅读位置随本机偏好保存。

原始 PDF 会保留在原位置。请勿直接替换托管附件，版本校验失败时应用会拒绝打开。不要把工作库设在多台电脑同时写入的共享目录。

## 开发

需要 Node 24、npm 和装有 macOS 26 SDK 的 Xcode。在项目根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run build
open "build/RefShelf.app"
```

`npm run check` 验证收录、版本保护、引用和备份。`npm run check -- agent` 使用临时库验证一次授权任务和一次越界拒绝。`npm run dev` 只预览界面，文件和数据操作依赖原生宿主。

[Glisse](https://github.com/0kzh/glisse) 和 React 在 WKWebView 中运行，PDF.js 按需加载。Swift 复用系统 SQLite、PDFKit、Vision 和 Translation。运行时不连接开发服务器。随包许可见 `Contents/Resources/Licenses`。

## 本地工具

同一可执行文件提供 `--cli` 和 `--mcp`。使用方法与授权边界见 [本地接口](mac/Contract.md)。默认不会配置外部客户端。双端同步、Word 集成和网页收录仍在规划中。
