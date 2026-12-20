import AppKit
import WebKit
import PDFKit
import UniformTypeIdentifiers

private let home = URL(string: "paper://app/index.html")!
private let storage = LibraryLocation()
private let switches: Set<String> = ["openLibrary", "newLibrary", "retryLibrary", "restore", "migrateLibrary"]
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
    private var switching = false
    private var offeredVersion: String?
    private var removalChoices = [String:String]()
    private var pendingImports = 0
    private var generation = 0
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
    nonisolated(unsafe) private var openError: String?

    static func main() {
        #if !DESKTOP_ONLY
        if CommandLine.arguments.dropFirst().first == "--research-worker" {
            do { try runResearchWorker() } catch { exit(1) }
            return
        }
        if let mode = CommandLine.arguments.dropFirst().first, ["--cli", "--mcp"].contains(mode) {
            runAgent(mcp: mode == "--mcp", storage: storage)
            return
        }
        #endif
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
        main.addItem(withTitle: "设置…", action: #selector(settings), keyEquivalent: ",").target = self
        main.addItem(.separator())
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

    @objc private func settings() {
        window.makeKeyAndOrderFront(nil)
        view.evaluateJavaScript("window.dispatchEvent(new Event('papersettings'))")
    }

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
        guard ready, !switching, let reference = pendingReference else { return }
        let token = generation
        pendingReference = nil
        queue.async {
            guard let rows = try? self.withLibrary({ try $0.stageReferences([reference],project:nil) }) else { return }
            DispatchQueue.main.async {
                guard token == self.generation, !self.switching else { return }
                self.window.makeKeyAndOrderFront(nil)
                self.view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('paperimport', {detail: rows}))",
                                             arguments:["rows":rows], in:nil, in:.page, completionHandler:nil)
            }
        }
    }

    private func deliverHit() {
        guard ready, !switching, let hit = pendingHit else { return }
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

    private func pick(_ op: String, pdfs: Bool = false) -> [URL] {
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
        if op == "import" || op == "openLibrary" || op == "syncOpen" || op == "syncLibraryOpen" {
            let panel = NSOpenPanel()
            panel.canChooseFiles = op == "import"
            panel.allowsMultipleSelection = op == "import"
            panel.canChooseDirectories = true
            if op == "import" { panel.allowedContentTypes = [.pdf, .folder] }
            panel.prompt = op == "import" ? "导入" : "打开文献库"
            if op == "syncOpen" || op == "syncLibraryOpen" {
                let scope = op == "syncOpen" ? "本篇摘录、笔记和译文" : "整库题录、项目、批注、译文和人工校对" + (pdfs ? "及 PDF 原件" : "")
                panel.title = "同步" + scope
                panel.message = scope + "会以明文保存在所选目录，有读取权限的人都能看到。请选择可信目录。"
                panel.prompt = "选择目录"
                panel.canCreateDirectories = true
            }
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
        case "newLibrary":
            panel.nameFieldStringValue = "我的文献库"
            panel.message = "创建一个空白文献库，原库和论文保留在原位置"
            panel.prompt = "新建"
        case "migrateLibrary":
            panel.nameFieldStringValue = storage.selected?.lastPathComponent ?? "我的文献库"
            panel.title = "迁移当前库"
            panel.prompt = "选择位置"
        default: panel.nameFieldStringValue = "文献库备份 " + Date().formatted(.iso8601.year().month().day())
        }
        guard panel.runModal() == .OK, let url = panel.url else { return [] }
        if op == "migrateLibrary" {
            guard let source = storage.selected else { return [] }
            let alert = NSAlert()
            alert.messageText = "迁移当前文献库？"
            alert.informativeText = "来源　\(source.path)\n目标　\(url.path)\n\n复制完成并校验后，今后的修改只写入新位置。原库会保留，仍占用原磁盘空间。\n请在新库重新绑定项目书目自动更新。"
            alert.addButton(withTitle: "迁移")
            alert.addButton(withTitle: "取消")
            guard alert.runModal() == .alertFirstButtonReturn else { return [] }
        }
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
        if op == "syncLibraryClose" {
            queue.async {
                if Set(args.keys).isSubset(of: ["op","libraryID","ticket"]), let lib = self.library,
                   args["libraryID"] as? String == lib.libraryID, let ticket = args["ticket"] as? String,
                   lib.pendingLibrarySync?.token == ticket { lib.pendingLibrarySync = nil }
            }
            return reply(NSNull(), nil)
        }
        if op == "checkUpdate" {
            Task {
                do {
                    let release = try await UpdateRelease.latest()
                    let skip = args["automatic"] as? Bool == true ? storage.defaults.string(forKey: "skippedUpdate") : nil
                    let version = try release.newer(than: UpdateRelease.installed, skipping: skip)
                    if let version {
                        _ = try release.package(for: version, installed: UpdateRelease.installed)
                        offeredVersion = version
                    }
                    reply(["version": version as Any? ?? NSNull()], nil)
                } catch { reply(nil, error.localizedDescription) }
            }
            return
        }
        guard !switching || op == "storageInfo" || op == "cancelTranslation" else { return reply(nil, "正在切换文献库") }
        var urls = [URL]()
        switch op {
        #if !DESKTOP_ONLY
        case "researchEnabled":
            do {
                if let raw = args["enabled"] {
                    guard let flag = raw as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
                        return reply(nil, "开关值无效")
                    }
                    try storage.setResearchEnabled(flag.boolValue)
                }
                return reply(storage.researchGeneration != nil, nil)
            } catch { return reply(nil, error.localizedDescription) }
        #endif
        case "skipUpdate", "installUpdate":
            guard let version = args["version"] as? String, version == offeredVersion else {
                return reply(nil, "请重新检查更新。")
            }
            if op == "skipUpdate" {
                storage.defaults.set(version, forKey: "skippedUpdate")
                return reply(true, nil)
            }
            guard pendingImports == 0 else { return reply(nil, "请等待文献下载完成。") }
            switching = true
            guard confirmMaintenance("安装 RefShelf \(version)？", details: "校验下载完成后将打开 macOS 安装器并退出 RefShelf。", action: "下载并安装")
            else { switching = false; return reply(false, nil) }
            Task {
                do {
                    let pkg = try await UpdateRelease.download(version)
                    let installer = URL(fileURLWithPath: "/System/Library/CoreServices/Installer.app")
                    do {
                        _ = try await NSWorkspace.shared.open([pkg], withApplicationAt: installer, configuration: .init())
                    } catch {
                        try? fm.removeItem(at: pkg.deletingLastPathComponent())
                        throw error
                    }
                    finishMaintenance(reply)
                } catch { switching = false; reply(nil, error.localizedDescription) }
            }
            return
        case "uninstallLibraries":
            queue.async {
                let choices = storage.removableLibraries()
                DispatchQueue.main.async {
                    self.removalChoices = choices
                    reply(choices.keys.sorted(), nil)
                }
            }
            return
        case "uninstallApp":
            guard let paths = args["libraries"] as? [String], Set(paths).count == paths.count,
                  paths.allSatisfy({ removalChoices[$0] != nil }) else { return reply(nil, "请重新选择文献库。") }
            guard pendingImports == 0 else { return reply(nil, "请等待文献下载完成。") }
            switching = true
            uninstall(paths, reply)
            return
        case "storageSize":
            guard let root = storage.selected else { return reply(nil, "请打开文献库") }
            DispatchQueue.global(qos: .utility).async {
                let bytes = try? LibraryLocation.size(root)
                DispatchQueue.main.async { reply(bytes, bytes == nil ? "无法读取文献库大小" : nil) }
            }
            return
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
        case "lookupReference", "lookupFields", "downloadReference":
            networkImport(op, args, reply)
            return
        case "drop":
            urls = view.dropped
            view.dropped = []
            if urls.isEmpty { return reply(NSNull(), nil) }
        case "newLibrary" where args["useDefault"] as? Bool == true:
            urls = [storage.defaultRoot]
        case "syncOpen", "syncLibraryOpen":
            queue.async { self.library?.cancelSync() }
            urls = pick(op, pdfs: args["pdfs"] as? Bool == true)
            if urls.isEmpty { return reply(NSNull(), nil) }
        case "import", "export", "bibBind", "markdown", "json", "backup", "restore", "newLibrary", "openLibrary", "migrateLibrary":
            urls = pick(op == "import" && args["versionOf"] is String ? "attachReference" : op)
            if urls.isEmpty { return reply(NSNull(), nil) }
        default: break
        }
        let selected = urls
        let changesLibrary = switches.contains(op)
        if changesLibrary {
            switching = true
            translator.cancel()
        }
        queue.async {
            do {
                let result: Any
                if op == "storageInfo" {
                    var error = self.openError
                    if let library = self.library {
                        do { try storage.requireActive(library) }
                        catch let failure { error = failure.localizedDescription }
                    }
                    result = storage.info(error: error)
                } else {
                    result = try storage.withAccess(exclusive: changesLibrary) {
                        if !changesLibrary, let library = self.library { try storage.requireActive(library) }
                        return try self.execute(op, args, id, text, selected)
                    }
                }
                DispatchQueue.main.async {
                    if changesLibrary {
                        self.switching = false
                        self.generation += 1
                        if self.ready {
                            self.pendingHit = nil
                            self.pendingReference = nil
                        }
                        self.ready = false
                        self.view.dropped = []
                        self.nextQuery.removeAll()
                    }
                    if let url = result as? URL {
                        if ["showLibrary", "showPrevious"].contains(op) {
                            guard NSWorkspace.shared.open(url) else { return reply(nil, "无法打开目录") }
                        }
                        else if ["reveal", "showBackup"].contains(op) {
                            NSWorkspace.shared.activateFileViewerSelecting([url])
                        }
                        else if !NSWorkspace.shared.open(url) { return reply(nil, op == "openSource" ? "无法打开来源网址" : "无法打开 PDF") }
                        return reply(NSNull(), nil)
                    }
                    reply(result, nil)
                }
            } catch {
                DispatchQueue.main.async {
                    if changesLibrary { self.switching = false }
                    if op.hasPrefix("sync") && !(error is Problem) {
                        return reply(nil, "无法读写共享目录，请检查连接和权限后重试。")
                    }
                    reply(nil, error.localizedDescription)
                }
            }
        }
    }

    private func finishMaintenance(_ reply: @escaping (Any?,String?) -> Void) {
        translator.cancel()
        queue.async {
            self.library = nil
            DispatchQueue.main.async {
                reply(true, nil)
                NSApp.terminate(nil)
            }
        }
    }

    private func uninstall(_ paths: [String], _ reply: @escaping (Any?,String?) -> Void) {
        let choices = removalChoices
        let app = Bundle.main.bundleURL
        let detail = paths.isEmpty ? "保留全部文献库。" : "同时移到废纸篓的文献库（含附件和笔记）\n" + paths.joined(separator: "\n")
        guard let identity = try? LibraryLocation.identity(app, directory: true) else {
            switching = false
            return reply(nil, "无法核对当前应用。")
        }
        guard confirmMaintenance("将 RefShelf 移到废纸篓并退出？", details: app.path + "\n\n" + detail, action: "移到废纸篓")
        else { switching = false; return reply(false, nil) }
        queue.async {
            var moved = [String]()
            do {
                let target = try verifiedApplication()
                guard try LibraryLocation.identity(target, directory: true) == identity else { throw Problem("应用已变化。") }
                if !paths.isEmpty {
                    try storage.withAccess(exclusive: true) {
                        let locks = try storage.validateRemoval(paths, shown: choices)
                        try withExtendedLifetime(locks) {
                            for db in locks {
                                let path = db.root.path
                                try storage.recheckRemoval(db, identity: choices[path])
                                let active = self.library?.root.path == path
                                if active {
                                    db.generation = self.library?.generation ?? ""
                                    self.library = nil
                                }
                                do { try fm.trashItem(at: db.root, resultingItemURL: nil) }
                                catch {
                                    if active {
                                        try db.run("ROLLBACK")
                                        self.library = db
                                    }
                                    throw error
                                }
                                moved.append(path)
                                storage.forgetRemovedLibrary(path)
                            }
                        }
                    }
                }
                guard try LibraryLocation.identity(target, directory: true) == identity else { throw Problem("应用已变化。") }
                try fm.trashItem(at: target, resultingItemURL: nil)
                DispatchQueue.main.async { self.finishMaintenance(reply) }
            } catch {
                let result = moved.isEmpty ? "未移除任何文献库。" : "已移到废纸篓\n" + moved.joined(separator: "\n")
                DispatchQueue.main.async {
                    self.switching = false
                    reply(nil, "卸载已停止。\(error.localizedDescription)\n" + result)
                }
            }
        }
    }

    // Network work never blocks the SQLite queue. Recheck both library identity and row revision on return.
    private func networkImport(_ op: String, _ args: JSON, _ reply: @escaping (Any?,String?) -> Void) {
        pendingImports += 1
        let requestGeneration = generation
        let id = args["id"] as? String ?? ""
        let version = args["version"] as? Int ?? -1
        let token = args["token"] as? String ?? ""
        Task {
            defer { pendingImports -= 1 }
            do {
                guard requestGeneration == generation, !switching else { throw Problem("文献库已切换") }
                let (db, row): (Library,JSON) = try await inLibrary { lib in
                    if op == "lookupFields" { return (lib, args) }
                    return (lib, try op == "lookupReference" ? lib.queuedReference(token) : lib.load(id))
                }
                if op != "downloadReference" {
                    guard let provider = row["provider"] as? String, let identifier = row["identifier"] as? String
                    else { throw Problem("请先更正标识符") }
                    let start = max(Date(), nextQuery[provider] ?? .distantPast)
                    nextQuery[provider] = start.addingTimeInterval(provider == "arxiv" ? 3.1 : 0.4)
                    if start.timeIntervalSinceNow > 0 { try await Task.sleep(for:.seconds(start.timeIntervalSinceNow)) }
                    try await inLibrary { lib in
                        guard db === lib else { throw Problem("文献库已切换") }
                        if op == "lookupReference", try lib.queuedReference(token)["revision"] as? String != row["revision"] as? String {
                            throw Problem("待查条目已变化")
                        }
                    }
                    let result: Result<JSON,Error>
                    do { result = .success(try await lookupReference(provider:provider, identifier:identifier)) }
                    catch { result = .failure(error) }
                    let updated = try await inLibrary { lib in
                        guard db === lib else { throw Problem("文献库已切换") }
                        if op == "lookupFields" { return try result.get() }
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
                continuation.resume(with: Result { try self.withLibrary(work) })
            }
        }
    }

    nonisolated private func withLibrary<T>(_ work: (Library) throws -> T) throws -> T {
        try storage.withAccess {
            guard let db = library else { throw Problem("请打开文献库") }
            try storage.requireActive(db)
            return try work(db)
        }
    }

    nonisolated private func progress(_ stage: String) {
        DispatchQueue.main.async {
            self.view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('storageprogress', {detail: stage}))",
                                          arguments: ["stage": stage], in: nil, in: .page, completionHandler: nil)
        }
    }

    nonisolated private func execute(_ op: String, _ args: JSON, _ id: String, _ text: String, _ urls: [URL]) throws -> Any {
        if op == "showPrevious" {
            guard let root = UserDefaults.standard.url(forKey: "previousLibraryDirectory"),
                  fm.fileExists(atPath: root.appendingPathComponent("library.sqlite").path)
            else { throw Problem("找不到原文献库，请检查磁盘连接") }
            return root
        }
        if op == "showBackup" {
            guard let backup = UserDefaults.standard.url(forKey: lastBackup),
                  fm.fileExists(atPath: backup.appendingPathComponent("library.sqlite").path)
            else { throw Problem("找不到最近的备份，请检查保存位置") }
            return backup
        }
        if switches.contains(op) || (op == "snapshot" && library == nil) {
            let root: URL
            if op == "restore" {
                guard urls.count == 2 else { throw Problem("请选择备份和恢复位置") }
                root = try Library.newDirectory(urls[1], outside: library?.root)
                try Library.restore(from: urls[0], to: root)
                storage.rememberBackup(urls[0])
            } else if let url = urls.first {
                root = url
            } else if let saved = storage.selected {
                root = saved
            } else {
                throw Problem("请先选择文献库")
            }
            do {
                let (next, snapshot): (Library, JSON)
                if op == "migrateLibrary" {
                    guard let current = library else { throw Problem("请打开文献库") }
                    (next, snapshot) = try storage.migrate(current, to: root, progress: progress)
                } else {
                    (next, snapshot) = try storage.activate(root, create: op == "newLibrary", switching: op != "snapshot")
                }
                if ["newLibrary", "migrateLibrary", "restore"].contains(op) {
                    projectBib.forgetBindings(for: next)
                }
                library = next
                openError = nil
                preferred = nil
                indexError = nil
                scheduleIndex()
                return snapshot
            } catch {
                if op == "snapshot" || op == "retryLibrary" { openError = error.localizedDescription }
                throw error
            }
        }
        guard let lib = library else { throw Problem("打开文献库失败") }
        let page = args["page"] as? Int ?? 0
        switch op {
        case "showLibrary": return lib.root
        case "snapshot": return try lib.snapshot()
        case "syncDavStatus", "syncDavTest", "syncDavEnable", "syncDavOpen", "syncDavDisable":
            return try lib.syncDAV(op, args)
        case "syncOpen", "syncLibraryOpen":
            guard let directory = urls.first else { throw Problem("请选择共享目录") }
            if op == "syncLibraryOpen" { return try lib.syncLibraryOpen(args, directory: directory) }
            return try lib.syncOpen(args, directory: directory)
        case "syncLibraryCommit": return try lib.syncLibraryCommit(args)
        case "syncPDFStep":
            let result = try lib.syncPDFStep(args)
            if lib.pendingLibrarySync?.receiving == true && result["complete"] as? Bool == true { scheduleIndex() }
            return result
        case "syncCommit": return try lib.syncCommit(args)
        case "metadataDetail": return try lib.metadataDetail(args)
        case "saveMetadata": return try lib.saveMetadata(args)
        case "undoMetadata": return try lib.undoMetadata(args)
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
                : lib.importPDFs(urls, project: args["project"] as? String, versionOf: args["versionOf"] as? String)
            scheduleIndex()
            return report
        case "original", "reveal": return try lib.file(id)
        case "pdf":
            if let expected = args["hash"] as? String,
               try lib.run("SELECT 1 FROM papers WHERE id=? AND hash=? AND trashed=0", [id, expected]).isEmpty {
                throw Problem("附件已变化")
            }
            return try Data(contentsOf: lib.file(id), options: .mappedIfSafe).base64EncodedString()
        case "thumbnail":
            guard let doc = PDFDocument(url: try lib.file(id)), let page = doc.page(at: 0),
                  let bytes = page.thumbnail(of: NSSize(width: 330, height: 420), for: .cropBox).tiffRepresentation,
                  let image = NSBitmapImageRep(data: bytes),
                  let jpeg = image.representation(using: .jpeg, properties: [.compressionFactor: 0.75])
            else { throw Problem("无法生成封面") }
            return jpeg.base64EncodedString()
        case "backup":
            try lib.backup(to: urls[0])
            storage.rememberBackup(urls[0])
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
        case "indexPage":
            guard let hash = args["hash"] as? String, !hash.isEmpty,
                  let data = try cachedPage(lib, id: id, hash: hash, page: page) else { return NSNull() }
            return data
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
            guard !self.paused, self.translations == 0, self.library != nil else { return }
            let target = self.preferred
            self.preferred = nil
            do {
                self.indexError = nil
                if try autoreleasepool(invoking: {
                    try self.withLibrary { try indexNext($0, preferredID: target?.0, preferredPage: target?.1) }
                }) { self.scheduleIndex() }
            } catch { self.indexError = error.localizedDescription }
        }
    }
}
