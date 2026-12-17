import AppKit

// Opt-in integration check. Uses only a new, uniquely named document in a temporary folder.
@main
struct WordCheck {
    static func apple(_ source: String) throws {
        var error: NSDictionary?
        _ = NSAppleScript(source:"tell application \"Microsoft Word\"\n" + source + "\nend tell")!.executeAndReturnError(&error)
        if let error { throw Problem("Test Word command: \(error)") }
    }

    static func main() {
        setbuf(stdout, nil)
        do { try check() }
        catch { print("Word check failed: \(error.localizedDescription)"); exit(1) }
    }

    static func check() throws {
        let root = URL(fileURLWithPath:FileManager.default.currentDirectoryPath)
        let bridge = try WordBridge(resource:root.appendingPathComponent("mac/Word.applescript"))
        let fixture = try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:CommandLine.arguments[1]))) as! JSON
        let folder = URL(fileURLWithPath:"/private/tmp").appendingPathComponent("RefShelf-" + UUID().uuidString)
        try FileManager.default.createDirectory(at:folder, withIntermediateDirectories:false)
        let original = folder.appendingPathComponent("Draft-\(UUID().uuidString.prefix(8)).docx")
        let copy = folder.appendingPathComponent("Static-\(UUID().uuidString.prefix(8)).docx")
        let name = original.lastPathComponent
        print("Word sample: \(folder.path)")
        let close = """
        if exists document "\(name)" then
            if posix full name of document "\(name)" is "\(original.path)" then close document "\(name)" saving no
        end if
        """
        defer { try? apple(close) }
        let text = NSAttributedString(string: "A short manuscript.")
        try text.data(from:NSRange(location:0, length:text.length), documentAttributes:[.documentType:NSAttributedString.DocumentType.officeOpenXML]).write(to:original,options:.withoutOverwriting)
        try apple("""
        open file name "\(original.path)" add to recent files false
        set d to document "\(name)"
        if posix full name of d is not "\(original.path)" then error "Test document mismatch"
        set r to create range d start 1 end 1
        create new field text range r field type field quote field text "Other" preserve formatting false
        save d
        set selection start of selection to 0
        set selection end of selection to 0
        """)
        func read() throws -> JSON {
            let doc = try bridge.handle("wordRead",[:]) as! JSON
            guard doc["name"] as? String == name else { throw Problem("Test document inactive") }
            return doc
        }
        func require(_ result: Bool, _ message: String) throws {
            if !result { throw Problem(message) }
        }
        let fresh = try read()
        try require((fresh["fields"] as! [JSON]).isEmpty, "Foreign field admitted")
        var first = fixture["first"] as! JSON
        first["token"] = fresh["token"]
        print("Initial Word state",fresh)
        _ = try bridge.handle("wordApply",first)
        let positioned = try read()
        let added = (positioned["fields"] as! [JSON])[0]
        try require(positioned["cursor"] as? Int == added["end"] as? Int && positioned["cursor"] as? Int == positioned["selectionEnd"] as? Int, "Caret still in field")
        func reopen() throws -> JSON {
            try apple("""
            save document "\(name)"
            \(close)
            open file name "\(original.path)" add to recent files false
            """)
            return try read()
        }
        let inserted = try reopen()
        let fields = inserted["fields"] as! [JSON]
        print("Reopened",fields.map { [$0["index"]!, $0["start"]!, $0["end"]!, $0["text"]!] })
        try require(fields.count == 2 && fields[0]["text"] as? String == (first["insert"] as! JSON)["text"] as? String &&
                    fields[1]["text"] as? String == (first["bibliography"] as! JSON)["text"] as? String,"Reopened text differs")
        do { _ = try bridge.handle("wordApply",first); throw Problem("Accepted stale document") }
        catch let error as Problem where error.message.contains("已变化") {}
        var second = fixture["second"] as! JSON
        var updates = second["updates"] as! [JSON]
        for i in fields.indices { updates[i]["index"] = fields[i]["index"] }
        second["updates"] = updates
        second["token"] = inserted["token"]
        _ = try bridge.handle("wordApply",second)
        let updated = try reopen()
        let changed = updated["fields"] as! [JSON]
        try require(changed.count == updates.count,"Edited field count differs")
        for i in updates.indices {
            try require(changed[i]["text"] as? String == updates[i]["text"] as? String &&
                        changed[i]["code"] as? String == updates[i]["code"] as? String,"Edited field data differs")
        }
        let before = try Data(contentsOf:original)
        _ = try bridge.handle("wordCopy",updated) { _ in copy }
        let after = try Data(contentsOf:original)
        try require(before == after && FileManager.default.fileExists(atPath:copy.path),"Copy affected original")
        print("Word roundtrip passed. Original unchanged. Compare .docx XML in \(folder.path)")
    }
}
