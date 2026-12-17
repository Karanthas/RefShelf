import AppKit
import WebKit
import PDFKit
import UniformTypeIdentifiers

private let home = URL(string: "paper://app/index.html")!
private let location = "libraryDirectory"
private let lastBackup = "lastLibraryBackup"
private let fm = FileManager.default

final class PaperView: WKWebView {
    var dropped: [URL] = []
    private func urls(_ drag: NSDraggingInfo) -> [URL] {
        drag.draggingPasteboard.readObjects(forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard !urls(sender).isEmpty else { return [] }
        evaluateJavaScript("window.dispatchEvent(new Event('paperdrag'))")
        return .copy
    }
    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        sender.draggingPasteboard.types?.contains(.fileURL) == true ? .copy : []
    }
    override func draggingExited(_ sender: NSDraggingInfo?) {
        evaluateJavaScript("window.dispatchEvent(new Event('paperleave'))")
    }
    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool { !urls(sender).isEmpty }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        dropped = urls(sender)
        evaluateJavaScript("window.dispatchEvent(new Event('paperdrop'))")
        return !dropped.isEmpty
    }
}

@main
@MainActor
final class App: NSObject, NSApplicationDelegate, WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKURLSchemeHandler {
    private var window: NSWindow!
    private var view: PaperView!
    private var pendingHit: JSON?
    private var pendingReference: JSON?
    private var nextQuery = [String: Date]()
    private var ready = false
    private let translator = Translator()
    nonisolated(unsafe) private let projectBib = ProjectBib()
    private let queue = DispatchQueue(label: "paper.library", qos: .userInitiated)
    // Database access, imports and one page at a time of index work share this queue.
    nonisolated(unsafe) private var library: Library?
    nonisolated(unsafe) private var indexing = false
    nonisolated(unsafe) private var paused = false
    nonisolated(unsafe) private var translations = 0
    nonisolated(unsafe) private var preferred: (String, Int)?
    nonisolated(unsafe) private var indexError: String?

    static func main() {
        if let mode = CommandLine.arguments.dropFirst().first, ["--cli", "--mcp"].contains(mode) {
            runAgent(mcp: mode == "--mcp", root: UserDefaults.standard.url(forKey: location))
            return
        }
        let app = NSApplication.shared
        let delegate = App()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .aqua)
        let menu = NSMenu()
        let main = NSMenu()
        main.addItem(withTitle: "退出 RefShelf", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = main
        let edit = NSMenu(title: "编辑")
        for (title, action, key) in [("撤销","undo:","z"), ("重做","redo:","Z"), ("剪切","cut:","x"),
                                     ("复制","copy:","c"), ("粘贴","paste:","v"), ("全选","selectAll:","a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = edit
        let windows = NSMenu(title: "窗口")
        windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "关闭", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        menu.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = windows
        NSApp.mainMenu = menu

        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "paper")
        config.setURLSchemeHandler(self, forURLScheme: "paper")
        view = PaperView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.registerForDraggedTypes([.fileURL])
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1160, height: 766),
                          styleMask: [.titled, .resizable, .closable, .miniaturizable],
                          backing: .buffered, defer: false)
        window.title = "RefShelf"
        window.contentMinSize = NSSize(width: 820, height: 520)
        window.contentView = view
        window.center()
        window.setFrameAutosaveName("Library")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        view.load(URLRequest(url: home))
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func application(_ application: NSApplication, open urls: [URL]) {
        if let url = urls.first, url.scheme?.lowercased() == "refshelf", url.host == "import" {
            guard let reference = browserReference(url) else { return }
            pendingReference = reference
            deliverReference()
            return
        }
        guard let url = urls.first, let scheme = url.scheme?.lowercased(),
              ["refshelf", "paperreader"].contains(scheme), url.host == "open",
              url.pathComponents.count == 4, UUID(uuidString: url.pathComponents[1]) != nil,
              let page = Int(url.pathComponents[3]), page > 0 else { return }
        var hit: JSON = ["id":url.pathComponents[1], "hash":url.pathComponents[2], "page":page]
        if let parts = url.query?.split(separator: ",", omittingEmptySubsequences: false), parts.count == 4 {
            let box = parts.compactMap { Double($0) }
            if box.count == 4, box[0] >= 0, box[1] >= 0, box[2] > 0, box[3] > 0,
               box[0] + box[2] <= 1.0001, box[1] + box[3] <= 1.0001 {
                hit["box"] = box
            }
        }
        pendingHit = hit
        deliverHit()
    }

    private func deliverReference() {
        guard ready, let reference = pendingReference else { return }
        pendingReference = nil
        queue.async {
            guard let library = self.library,
                  let rows = try? library.stageReferences([reference],project:nil) else { return }
            DispatchQueue.main.async {
                self.window.makeKeyAndOrderFront(nil)
                self.view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('paperimport', {detail: rows}))",
                                             arguments:["rows":rows], in:nil, in:.page, completionHandler:nil)
            }
        }
    }

    private func deliverHit() {
        guard ready, let hit = pendingHit else { return }
        pendingHit = nil
        window.makeKeyAndOrderFront(nil)
        view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('paperhit', {detail: hit}))",
                                 arguments:["hit":hit], in:nil, in:.page, completionHandler:nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
           action.sourceFrame.request.url == home, let url = action.request.url,
           let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme), url.host != nil {
            decisionHandler(.cancel)
            NSWorkspace.shared.open(url)
            return
        }
        decisionHandler(action.request.url == home && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        do {
            guard let url = task.request.url, url.host == "app",
                  let root = Bundle.main.resourceURL?.appendingPathComponent("web").standardizedFileURL
            else { throw URLError(.badURL) }
            let file = root.appendingPathComponent(url.path).standardizedFileURL
            guard file.path.hasPrefix(root.path + "/") else { throw URLError(.badURL) }
            let data = try Data(contentsOf: file, options: .mappedIfSafe)
            let type = ["html":"text/html", "js":"text/javascript", "mjs":"text/javascript",
                        "css":"text/css", "wasm":"application/wasm", "svg":"image/svg+xml",
                        "png":"image/png"][file.pathExtension]
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                  headerFields: ["Content-Type": type ?? "application/octet-stream",
                                 "Access-Control-Allow-Origin": "*"])!
            task.didReceive(response)
            task.didReceive(data)
            task.didFinish()
        } catch { task.didFailWithError(error) }
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    private func pick(_ op: String) -> [URL] {
        if op == "restore" {
            let source = NSOpenPanel()
            source.canChooseFiles = false
            source.canChooseDirectories = true
            source.canCreateDirectories = false
            source.title = "选择 RefShelf 备份"
            source.prompt = "选择备份"
            source.directoryURL = UserDefaults.standard.url(forKey: lastBackup)?.deletingLastPathComponent()
            guard source.runModal() == .OK, let backup = source.url else { return [] }
            let target = NSSavePanel()
            target.title = "将副本恢复到新目录"
            target.nameFieldStringValue = "恢复的文献库"
            target.prompt = "恢复副本"
            target.directoryURL = fm.urls(for: .documentDirectory, in: .userDomainMask).first
            guard target.runModal() == .OK, let destination = target.url else { return [] }
            return [backup, destination]
        }
        if op == "importReferences" || op == "attachReference" {
            let panel = NSOpenPanel()
            let books = op == "importReferences"
            panel.canChooseDirectories = false
            panel.allowsMultipleSelection = books
            panel.allowedContentTypes = books ? ["bib","bibtex","ris"].compactMap { UTType(filenameExtension:$0) } : [.pdf]
            panel.prompt = books ? "预览书目" : "添加 PDF"
            return panel.runModal() == .OK ? panel.urls : []
        }
        if op == "import" || op == "openLibrary" {
            let panel = NSOpenPanel()
            panel.canChooseFiles = op == "import"
            panel.allowsMultipleSelection = op == "import"
            panel.canChooseDirectories = true
            if op == "import" { panel.allowedContentTypes = [.pdf, .folder] }
            panel.prompt = op == "import" ? "导入" : "打开文献库"
            return panel.runModal() == .OK ? panel.urls : []
        }
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        switch op {
        case "export", "markdown", "json", "bibBind":
            let bibliography = op == "export" || op == "bibBind"
            let ext = bibliography ? "bib" : op == "json" ? "json" : "md"
            panel.nameFieldStringValue = bibliography ? "References.bib" : "Paper." + ext
            panel.title = op == "bibBind" ? "创建自动更新的项目书目" : "导出"
            panel.allowedContentTypes = [UTType(filenameExtension: ext) ?? .data]
        case "newLibrary": panel.nameFieldStringValue = "我的文献库"
        default: panel.nameFieldStringValue = "文献库备份 " + Date().formatted(.iso8601.year().month().day())
        }
        guard panel.runModal() == .OK, let url = panel.url else { return [] }
        return [url]
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == home,
              let args = message.body as? JSON, let op = args["op"] as? String else {
            return reply(nil, "此操作不可用")
        }
        let text = args["text"] as? String ?? ""
        let id = args["id"] as? String ?? ""
        var urls = [URL]()
        switch op {
        case "hasBackup":
            let database = UserDefaults.standard.url(forKey: lastBackup)?.appendingPathComponent("library.sqlite")
            return reply(database.map { fm.fileExists(atPath: $0.path) } ?? false, nil)
        case "ready":
            ready = true
            deliverHit()
            deliverReference()
            return reply(NSNull(), nil)
        case "copy":
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            return reply(NSNull(), nil)
        case "cancelTranslation":
            translator.cancel()
            return reply(NSNull(), nil)
        case "translate":
            queue.async { self.translations += 1 }
            return translator.translate(text, in: window) { result, error in
                self.queue.async { self.translations -= 1; self.scheduleIndex() }
                reply(result, error)
            }
        case "wordRead", "wordApply", "wordCopy":
            do { return reply(try WordBridge().handle(op, args), nil) }
            catch { return reply(nil, error.localizedDescription) }
        case "position":
            guard UUID(uuidString: id) != nil else { return reply(nil, "文献无效") }
            let key = "position-" + id
            if let value = args["value"] as? String, value.utf8.count < 8192 { UserDefaults.standard.set(value, forKey: key) }
            return reply(UserDefaults.standard.string(forKey: key) ?? "", nil)
        case "importReferences" where args["text"] == nil:
            urls = pick(op)
            if urls.isEmpty { return reply([], nil) }
        case "attachReference":
            urls = pick(op)
            if urls.isEmpty { return reply(false, nil) }
        case "lookupReference", "downloadReference":
            networkImport(op, args, reply)
            return
        case "drop":
            urls = view.dropped
            view.dropped = []
            if urls.isEmpty { return reply(NSNull(), nil) }
        case "import", "export", "bibBind", "markdown", "json", "backup", "restore", "newLibrary", "openLibrary":
            urls = pick(op)
            if urls.isEmpty { return reply(NSNull(), nil) }
        default: break
        }
        let selected = urls
        queue.async {
            do {
                let result = try self.execute(op, args, id, text, selected)
                DispatchQueue.main.async {
                    if let url = result as? URL {
                        if ["reveal", "showLibrary", "showBackup"].contains(op) {
                            NSWorkspace.shared.activateFileViewerSelecting([url])
                        }
                        else if !NSWorkspace.shared.open(url) { return reply(nil, op == "openSource" ? "无法打开来源网址" : "无法打开 PDF") }
                        return reply(NSNull(), nil)
                    }
                    reply(result, nil)
                }
            } catch {
                DispatchQueue.main.async { reply(nil, error.localizedDescription) }
            }
        }
    }

    // Network work never blocks the SQLite queue. Recheck both library identity and row revision on return.
    private func networkImport(_ op: String, _ args: JSON, _ reply: @escaping (Any?,String?) -> Void) {
        let id = args["id"] as? String ?? ""
        let version = args["version"] as? Int ?? -1
        let token = args["token"] as? String ?? ""
        Task {
            do {
                let (db, row): (Library,JSON) = try await inLibrary { lib in
                    (lib, try op == "lookupReference" ? lib.queuedReference(token) : lib.load(id))
                }
                if op == "lookupReference" {
                    guard let provider = row["provider"] as? String, let identifier = row["identifier"] as? String
                    else { throw Problem("请先更正标识符") }
                    let start = max(Date(), nextQuery[provider] ?? .distantPast)
                    nextQuery[provider] = start.addingTimeInterval(provider == "arxiv" ? 3.1 : 0.4)
                    if start.timeIntervalSinceNow > 0 { try await Task.sleep(for:.seconds(start.timeIntervalSinceNow)) }
                    try await inLibrary { lib in
                        guard db === lib, try lib.queuedReference(token)["revision"] as? String == row["revision"] as? String
                        else { throw Problem("待查条目已变化") }
                    }
                    let result: Result<JSON,Error>
                    do { result = .success(try await lookupReference(provider:provider, identifier:identifier)) }
                    catch { result = .failure(error) }
                    let updated = try await inLibrary { lib in
                        guard db === lib else { throw Problem("文献库已切换") }
                        return try lib.finishLookup(row,result:result)
                    }
                    reply(updated,nil)
                } else {
                    guard row["pages"] as? Int == 0, row["trashed"] as? Bool == false,
                          row["version"] as? Int == version, let raw = args["url"] as? String,
                          let url = recordedLink(row,url:raw,pdf:true) else { throw Problem("附件链接或条目已变化") }
                    let bytes = try await downloadReferencePDF(url)
                    try await inLibrary { lib in
                        guard db === lib else { throw Problem("文献库已切换") }
                        try lib.attachReference(id,version:version,url:url,bytes:bytes)
                        self.scheduleIndex()
                    }
                    reply(true,nil)
                }
            } catch { reply(nil,error.localizedDescription) }
        }
    }

    private func inLibrary<T>(_ work: @escaping (Library) throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result {
                    guard let db = self.library else { throw Problem("请打开文献库") }
                    return try work(db)
                })
            }
        }
    }

    nonisolated private func execute(_ op: String, _ args: JSON, _ id: String, _ text: String, _ urls: [URL]) throws -> Any {
        if op == "showBackup" {
            guard let backup = UserDefaults.standard.url(forKey: lastBackup),
                  fm.fileExists(atPath: backup.appendingPathComponent("library.sqlite").path)
            else { throw Problem("找不到最近的备份，请检查保存位置") }
            return backup
        }
        let switching = ["openLibrary", "newLibrary", "restore"].contains(op)
        if switching || library == nil {
            let root: URL
            if op == "restore" {
                guard urls.count == 2 else { throw Problem("请选择备份和恢复位置") }
                root = urls[1]
                if let current = library?.root {
                    var relation = FileManager.URLRelationship.other
                    try fm.getRelationship(&relation, ofDirectoryAt: current,
                                           toItemAt: root.deletingLastPathComponent().resolvingSymlinksInPath())
                    guard relation == .other else { throw Problem("请恢复到当前文献库以外的新目录") }
                }
                try Library.restore(from: urls[0], to: root)
            } else if let url = urls.first, switching {
                root = url
                if op == "newLibrary" && fm.fileExists(atPath: url.path) { throw Problem("请选择新目录") }
            } else if let saved = UserDefaults.standard.url(forKey: location) {
                root = saved
            } else {
                let support = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                         appropriateFor: nil, create: true)
                let current = support.appendingPathComponent("RefShelf/我的文献库")
                let legacy = support.appendingPathComponent("Paper Reader/我的文献库")
                // Reuse the original library in place if the saved preference is missing.
                let useLegacy = !fm.fileExists(atPath: current.appendingPathComponent("library.sqlite").path)
                    && fm.fileExists(atPath: legacy.appendingPathComponent("library.sqlite").path)
                root = useLegacy ? legacy : current
            }
            if op == "openLibrary" || op == "restore" || (!switching && UserDefaults.standard.url(forKey: location) != nil) {
                guard fm.fileExists(atPath: root.appendingPathComponent("library.sqlite").path) else {
                    throw Problem("找不到文献库，请重新打开")
                }
            }
            let next = try Library(root: root)
            let snapshot = try next.snapshot()
            library = next
            preferred = nil
            indexError = nil
            UserDefaults.standard.set(root, forKey: location)
            scheduleIndex()
            if switching || op == "snapshot" { return snapshot }
        }
        guard let lib = library else { throw Problem("打开文献库失败") }
        let page = args["page"] as? Int ?? 0
        switch op {
        case "showLibrary": return lib.root
        case "snapshot": return try lib.snapshot()
        case "bibSync":
            let links = try projectBib.list(library: lib.root)
            if links.isEmpty { return links }
            return try projectBib.sync(library: lib.root, snapshot: lib.snapshot()) { ids, format in
                try lib.bib(ids, format: format)
            }
        case "bibUnbind":
            return try projectBib.unbind(library: lib.root, project: args["project"] as? String ?? "",
                                         format: args["format"] as? String ?? "")
        case "bibBind":
            let snapshot = try lib.snapshot()
            guard let target = urls.first, let project = args["project"] as? String,
                  let format = args["format"] as? String,
                  (snapshot["projects"] as? [String])?.contains(project) == true else {
                throw Problem("项目书目参数无效")
            }
            let output = try projectBib.output(project: project, format: format, snapshot: snapshot) { ids, format in
                try lib.bib(ids, format: format)
            }
            return try projectBib.bind(library: lib.root, project: project, format: format,
                                       target: target, content: output)
        case "importReferences":
            let rows = try urls.isEmpty ? parseReferences(text,format:"auto") : urls.flatMap(referenceFile)
            return try lib.stageReferences(rows, project:args["project"] as? String)
        case "retryReference": return try lib.retryReference(args["token"] as? String ?? "", text:text)
        case "commitReferences":
            return try lib.commitReferences(args["items"] as? [JSON] ?? [], project:args["project"] as? String)
        case "discardReferences": try lib.discardReferences(args["tokens"] as? [String] ?? [])
        case "undoReference":
            try lib.undoReference(id,version:args["version"] as? Int ?? -1)
            return true
        case "attachReference":
            guard let url = urls.first else { return false }
            try lib.attachReference(id, version:args["version"] as? Int ?? -1, url:url)
            scheduleIndex()
            return true
        case "openSource":
            guard let link = args["url"] as? String, let url = recordedLink(try lib.load(id),url:link)
            else { throw Problem("来源网址不可用") }
            return url
        case "project": try lib.addProject(args["name"] as? String ?? "")
        case "save":
            guard let paper = args["paper"] as? JSON else { throw Problem("无效条目") }
            let saved = try lib.save(paper, partial: args["partial"] as? Bool == true)
            scheduleIndex()
            return saved
        case "resolve":
            guard let paper = args["paper"] as? JSON, let token = args["token"] as? String
            else { throw Problem("无效草稿") }
            try lib.resolveDraft(paper, token: token)
            scheduleIndex()
        case "import", "drop", "retryImport":
            let report = try op == "retryImport"
                ? lib.retryImport(args["token"] as? String ?? "")
                : lib.importPDFs(urls, project: args["project"] as? String)
            scheduleIndex()
            return report
        case "original", "reveal": return try lib.file(id)
        case "pdf": return try Data(contentsOf: lib.file(id), options: .mappedIfSafe).base64EncodedString()
        case "thumbnail":
            guard let doc = PDFDocument(url: try lib.file(id)), let page = doc.page(at: 0),
                  let bytes = page.thumbnail(of: NSSize(width: 330, height: 420), for: .cropBox).tiffRepresentation,
                  let image = NSBitmapImageRep(data: bytes),
                  let jpeg = image.representation(using: .jpeg, properties: [.compressionFactor: 0.75])
            else { throw Problem("无法生成封面") }
            return jpeg.base64EncodedString()
        case "backup":
            try lib.backup(to: urls[0])
            UserDefaults.standard.set(urls[0], forKey: lastBackup)
            return true
        case "export", "markdown", "json":
            let target = urls[0]
            let ext = op == "export" ? "bib" : op == "json" ? "json" : "md"
            guard target.pathExtension.lowercased() == ext,
                  !target.resolvingSymlinksInPath().path.hasPrefix(lib.root.resolvingSymlinksInPath().path + "/") else {
                throw Problem("请选择文献库以外的 .\(ext) 文件")
            }
            let output: Data
            if op == "export" {
                if try projectBib.manages(library: lib.root, target: target) {
                    throw Problem("该文件由项目自动更新，请选择其他文件名")
                }
                output = try Data(lib.bib(args["ids"] as? [String] ?? [],
                                          format: args["format"] as? String ?? "bibtex").utf8)
            } else {
                let document = try structuredText(lib, id: id)
                if op == "json" {
                    output = try JSONSerialization.data(withJSONObject: document, options: [.prettyPrinted, .sortedKeys])
                } else {
                    guard let markdown = document["markdown"] as? String else { throw Problem("正文不可用") }
                    output = Data(markdown.utf8)
                }
            }
            try output.write(to: target, options: .atomic)
            return true
        case "search":
            let project = args["project"] as? String
            let details = args["details"] as? Bool == true
            let maximum = id.isEmpty ? 100 : 500
            let first = args["firstPage"] as? Int, last = args["lastPage"] as? Int
            let range = first.flatMap { start in last.flatMap { end in start > 0 && end >= start ? start...end : nil } }
            var hits = try searchIndex(lib, query: args["query"] as? String ?? "", id: id.isEmpty ? nil : id,
                                       project: project, pages: range, limit: details ? maximum + 1 : nil)
            guard details else { return hits }
            let truncated = hits.count > maximum
            if truncated { hits.removeLast(hits.count - maximum) }
            return ["items": hits, "truncated": truncated]
        case "page":
            let data = try indexedPage(lib, id: id, page: page)
            if data["pending"] as? Bool == true { preferred = (id, page); scheduleIndex() }
            return data
        case "correct": try correctIndex(lib, id: id, page: page, index: args["index"] as? Int ?? -1, text: text)
        case "region": return try regionOCR(lib, id: id, page: page, box: args["box"] as? [Double] ?? [])
        case "progress":
            var data = try indexProgress(lib)
            data["paused"] = paused
            data["error"] = indexError
            return data
        case "pause":
            paused = args["paused"] as? Bool == true
            if !paused { scheduleIndex() }
        case "retry": try retryIndex(lib); scheduleIndex()
        default: throw Problem("操作不可用")
        }
        return NSNull()
    }

    nonisolated private func scheduleIndex() {
        guard !indexing, !paused, translations == 0 else { return }
        indexing = true
        queue.asyncAfter(deadline: .now() + 0.12) {
            self.indexing = false
            guard !self.paused, self.translations == 0, let lib = self.library else { return }
            let target = self.preferred
            self.preferred = nil
            do {
                self.indexError = nil
                if try autoreleasepool(invoking: {
                    try indexNext(lib, preferredID: target?.0, preferredPage: target?.1)
                }) { self.scheduleIndex() }
            } catch { self.indexError = error.localizedDescription }
        }
    }
}
