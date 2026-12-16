import AppKit
import WebKit
import PDFKit
import UniformTypeIdentifiers

private let home = URL(string: "paper://app/index.html")!
private let location = "libraryDirectory"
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
    private var ready = false
    private let translator = Translator()
    private let queue = DispatchQueue(label: "paper.library", qos: .userInitiated)
    // Database access, imports and one page at a time of index work share this queue.
    nonisolated(unsafe) private var library: Library?
    nonisolated(unsafe) private var indexing = false
    nonisolated(unsafe) private var paused = false
    nonisolated(unsafe) private var translating = false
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
        guard let url = urls.first, let scheme = url.scheme?.lowercased(),
              ["refshelf", "paperreader"].contains(scheme), url.host == "open",
              url.pathComponents.count == 4, UUID(uuidString: url.pathComponents[1]) != nil,
              let page = Int(url.pathComponents[3]), page > 0 else { return }
        var hit: JSON = ["id":url.pathComponents[1], "hash":url.pathComponents[2], "page":page]
        if let box = url.query?.split(separator: ",").compactMap({ Double($0) }),
           box.count == 4, box.allSatisfy({ (0...1).contains($0) }) {
            hit["box"] = box
        }
        pendingHit = hit
        deliverHit()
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
        case "export", "markdown", "json":
            let ext = op == "export" ? "bib" : op == "json" ? "json" : "md"
            panel.nameFieldStringValue = (op == "export" ? "References." : "Paper.") + ext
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
        case "ready":
            ready = true
            deliverHit()
            return reply(NSNull(), nil)
        case "copy":
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            return reply(NSNull(), nil)
        case "cancelTranslation":
            translator.cancel()
            return reply(NSNull(), nil)
        case "translate":
            queue.async { self.translating = true }
            return translator.translate(text, in: window) { result, error in
                self.queue.async { self.translating = false; self.scheduleIndex() }
                reply(result, error)
            }
        case "position":
            guard UUID(uuidString: id) != nil else { return reply(nil, "文献无效") }
            let key = "position-" + id
            if let value = args["value"] as? String, value.utf8.count < 8192 { UserDefaults.standard.set(value, forKey: key) }
            return reply(UserDefaults.standard.string(forKey: key) ?? "", nil)
        case "drop":
            urls = view.dropped
            view.dropped = []
            if urls.isEmpty { return reply(NSNull(), nil) }
        case "import", "export", "markdown", "json", "backup", "newLibrary", "openLibrary":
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
                        if op == "reveal" { NSWorkspace.shared.activateFileViewerSelecting([url]) }
                        else if !NSWorkspace.shared.open(url) { return reply(nil, "无法打开 PDF") }
                        return reply(NSNull(), nil)
                    }
                    reply(result, nil)
                }
            } catch {
                DispatchQueue.main.async { reply(nil, error.localizedDescription) }
            }
        }
    }

    nonisolated private func execute(_ op: String, _ args: JSON, _ id: String, _ text: String, _ urls: [URL]) throws -> Any {
        if op == "openLibrary" || op == "newLibrary" || library == nil {
            let root: URL
            if let url = urls.first, op == "openLibrary" || op == "newLibrary" {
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
            if op == "openLibrary" || (op != "newLibrary" && UserDefaults.standard.url(forKey: location) != nil) {
                guard fm.fileExists(atPath: root.appendingPathComponent("library.sqlite").path) else {
                    throw Problem("找不到文献库，请重新打开")
                }
            }
            let next = try Library(root: root)
            let snapshot = try next.snapshot()
            library = next
            preferred = nil
            UserDefaults.standard.set(root, forKey: location)
            scheduleIndex()
            if ["openLibrary", "newLibrary", "snapshot"].contains(op) { return snapshot }
        }
        guard let lib = library else { throw Problem("打开文献库失败") }
        let page = args["page"] as? Int ?? 0
        switch op {
        case "snapshot": return try lib.snapshot()
        case "project": try lib.addProject(args["name"] as? String ?? "")
        case "save":
            guard let paper = args["paper"] as? JSON else { throw Problem("无效条目") }
            let saved = try lib.save(paper)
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
                output = try Data(lib.bib(args["ids"] as? [String] ?? []).utf8)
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
        case "search": return try searchIndex(lib, query: args["query"] as? String ?? "")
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
        guard !indexing, !paused, !translating else { return }
        indexing = true
        queue.asyncAfter(deadline: .now() + 0.12) {
            self.indexing = false
            guard !self.paused, !self.translating, let lib = self.library else { return }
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
