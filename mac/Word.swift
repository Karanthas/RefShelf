import AppKit
import Carbon
import CryptoKit
import UniformTypeIdentifiers

/// One explicit request from the local Word panel. Only owned fields cross the web bridge.
struct WordBridge {
    private typealias Descriptor = NSAppleEventDescriptor
    private let script: NSAppleScript
    private let files = FileManager.default

    init(resource: URL? = Bundle.main.url(forResource: "Word", withExtension: "applescript")) throws {
        guard !NSRunningApplication.runningApplications(withBundleIdentifier: "com.microsoft.Word").isEmpty else {
            throw Problem("请先在 Microsoft Word 中打开文稿")
        }
        guard let resource, let script = NSAppleScript(source: try String(contentsOf: resource, encoding: .utf8))
        else { throw Problem("无法载入 Word 集成") }
        self.script = script
    }

    private func run(_ handler: String, _ arguments: [Any] = []) throws -> Descriptor {
        func descriptor(_ value: Any) throws -> Descriptor {
            if let text = value as? String { return Descriptor(string: text) }
            if let n = value as? Int, let i = Int32(exactly: n) { return Descriptor(int32: i) }
            guard let list = value as? [Any] else { throw Problem("Word 参数无效") }
            let result = Descriptor.list()
            for value in list { result.insert(try descriptor(value), at: 0) }
            return result
        }
        let event = Descriptor(eventClass: UInt32(kASAppleScriptSuite), eventID: UInt32(kASSubroutineEvent),
                               targetDescriptor: nil, returnID: -1, transactionID: 0)
        event.setParam(Descriptor(string: handler), forKeyword: UInt32(keyASSubroutineName))
        event.setParam(try descriptor(arguments), forKeyword: keyDirectObject)
        var error: NSDictionary?
        let result = script.executeAppleEvent(event, error: &error)
        if let error {
            if error[NSAppleScript.errorNumber] as? Int == -1743 {
                throw Problem("请在「系统设置 → 隐私与安全性 → 自动化」允许 RefShelf 控制 Word")
            }
            throw Problem(error[NSAppleScript.errorMessage] as? String ?? "无法连接 Word，请重新读取文稿")
        }
        return result
    }

    private struct Field {
        let index: Int, start: Int, end: Int, code: String, text: String
        var json: JSON { ["index":index, "start":start, "end":end, "code":code, "text":text] }
    }
    private struct State {
        let name: String, path: String, token: String, cursor: Int, selectionEnd: Int, size: Int
        let saved: Bool, fields: [Field]
        var owned: [Field] { fields.filter { !$0.code.isEmpty } }
        var json: JSON {
            ["name":name, "token":token, "cursor":cursor, "selectionEnd":selectionEnd,
             "saved":saved, "fields":owned.map(\.json)]
        }
    }

    private func validCode(_ code: String) -> Bool {
        code.utf8.count <= 24_000 && code.range(of: #"\ARS1_[A-Za-z0-9_-]+\z"#, options: .regularExpression) != nil
    }

    private func snapshot() throws -> State {
        let raw = try run("snapshotword")
        let invalid = Problem("无法读取 Word 引文，请检查文稿")
        guard raw.numberOfItems == 7, let name = raw.atIndex(1)?.stringValue,
              let list = raw.atIndex(7) else { throw invalid }
        let path = raw.atIndex(2)?.stringValue ?? ""
        let cursor = Int(raw.atIndex(3)!.int32Value), end = Int(raw.atIndex(4)!.int32Value)
        let size = Int(raw.atIndex(5)!.int32Value)
        let saved = raw.atIndex(6)!.booleanValue && path.hasPrefix("/") && path.lowercased().hasSuffix(".docx")
        var fields: [Field] = []
        for i in 0..<list.numberOfItems {
            guard let f = list.atIndex(i+1), f.numberOfItems == 5, let code = f.atIndex(2)?.stringValue,
                  code.isEmpty || validCode(code) else { throw invalid }
            fields.append(Field(index:i+1, start:Int(f.atIndex(4)!.int32Value), end:Int(f.atIndex(5)!.int32Value),
                                code:code, text:f.atIndex(3)?.stringValue ?? ""))
        }
        let identity: [Any] = [name, path, cursor, end, size, fields.map(\.json)]
        let digest = SHA256.hash(data: try JSONSerialization.data(withJSONObject: identity, options: .sortedKeys))
        return State(name:name, path:path, token:Data(digest).base64EncodedString(), cursor:cursor,
                     selectionEnd:end, size:size, saved:saved, fields:fields)
    }

    private func apply(_ args: JSON, to doc: State) throws {
        let invalid = Problem("Word 引文内容或位置无效，请重新读取")
        var actions: [[Any]] = []
        func prepare(_ value: Any?, _ kind: String, _ index: Int, _ at: Int, _ old: String = "") throws {
            guard let data = value as? JSON, let code = data["code"] as? String, validCode(code),
                  let text = data["text"] as? String, !text.isEmpty, text.utf16.count <= 8_388_608,
                  !text.unicodeScalars.contains(where: { $0.value < 32 && $0.value != 13 }) else { throw invalid }
            actions.append([kind, index, at, old, code, text])
        }
        guard let updates = args["updates"] as? [JSON] else { throw invalid }
        var seen = Set<Int>()
        for item in updates {
            guard let index = item["index"] as? Int, index > 0, doc.fields.indices.contains(index-1),
                  seen.insert(index).inserted else { throw invalid }
            let field = doc.fields[index-1]
            guard !field.code.isEmpty else { throw invalid }
            try prepare(item, "edit", index, field.start, field.code)
        }
        if let insert = args["insert"] {
            guard doc.cursor == doc.selectionEnd, doc.cursor >= 0, doc.cursor < doc.size,
                  !doc.fields.contains(where: { doc.cursor > $0.start && doc.cursor < $0.end })
            else { throw Problem("请将 Word 光标放在正文的域外，再重新读取文稿") }
            try prepare(insert, "insert", 1 + doc.fields.filter { $0.end <= doc.cursor }.count, doc.cursor)
        }
        if let bib = args["bibliography"] {
            try prepare(bib, "bib", doc.fields.count + 1, doc.size - 1)
        }
        // Descending offsets preserve all pending positions and field indices.
        let priority = ["bib":2, "edit":1, "insert":0]
        actions.sort {
            let a = $0[2] as! Int, b = $1[2] as! Int
            return a != b ? a > b : priority[$0[0] as! String]! > priority[$1[0] as! String]!
        }
        _ = try run("changeword", [doc.name, doc.path, doc.cursor, doc.selectionEnd, doc.size, actions])
    }

    private static func destination(_ source: URL) -> URL? {
        let panel = NSSavePanel()
        panel.title = "保存 Word 投稿副本"
        panel.nameFieldStringValue = source.deletingPathExtension().lastPathComponent + " - 投稿.docx"
        if let type = UTType(filenameExtension: "docx") { panel.allowedContentTypes = [type] }
        return panel.runModal() == .OK ? panel.url : nil
    }

    func handle(_ op: String, _ args: JSON, choose: (URL) -> URL? = WordBridge.destination) throws -> Any {
        let doc = try snapshot()
        if op == "wordRead" { return doc.json }
        let stale = Problem("文稿或光标已变化，请重新读取 Word")
        guard args["token"] as? String == doc.token else { throw stale }
        if op == "wordApply" {
            try apply(args, to:doc)
            return NSNull()
        }
        guard op == "wordCopy", doc.saved, !doc.owned.isEmpty else { throw Problem("请先保存含引文的 .docx 原稿") }
        let source = URL(fileURLWithPath:doc.path)
        guard let target = choose(source)?.standardizedFileURL else { return NSNull() }
        guard target.isFileURL, target.pathExtension.lowercased() == "docx", !files.fileExists(atPath: target.path)
        else { throw Problem("请选择新的 .docx 文件名，已有文件不会被覆盖") }
        let latest = try snapshot()
        guard latest.token == doc.token, latest.saved else { throw stale }
        try files.copyItem(at:source, to:target)
        do {
            _ = try run("staticword", [target.path, target.lastPathComponent, doc.owned.map(\.code)])
        } catch {
            try? files.removeItem(at:target)
            throw error
        }
        return target.lastPathComponent
    }
}
