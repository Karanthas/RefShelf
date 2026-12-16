import CryptoKit
import Foundation
import PDFKit
import SQLite3

typealias JSON = [String: Any]

struct Problem: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

// The app serializes access to this connection, including each page of background work.
final class Library {
    let root: URL
    private let db: OpaquePointer
    private let fm = FileManager.default
    private var files: URL { root.appendingPathComponent("files", isDirectory: true) }
    private var verified: [String: Date] = [:]
    private var failedImports: [String: (url: URL, project: String?)] = [:]

    // SQLite NOFOLLOW rejects even system aliases such as /var -> /private/var.
    private static func directory(_ url: URL) throws -> URL {
        guard let resolved = realpath(url.path, nil) else { throw Problem("找不到目录 · " + url.lastPathComponent) }
        defer { free(resolved) }
        return URL(fileURLWithFileSystemRepresentation: resolved, isDirectory: true, relativeTo: nil)
    }

    init(root: URL) throws {
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        self.root = try Self.directory(root)
        let path = self.root.appendingPathComponent("library.sqlite").path
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW
        guard sqlite3_open_v2(path, &handle, flags, nil) == SQLITE_OK, let handle else {
            sqlite3_close(handle)
            throw Problem("无法打开文献库，请检查文件和读写权限。")
        }
        db = handle
        sqlite3_busy_timeout(db, 3000)
        try run("PRAGMA trusted_schema = OFF")
        try run("PRAGMA foreign_keys = ON")
        let version = try run("PRAGMA user_version").first?["user_version"] as? Int
        guard version == 0 || version == 1 else { throw Problem("请用兼容此文献库的版本打开。") }
        if version == 0 {
            guard try run("SELECT 1 FROM sqlite_schema LIMIT 1").isEmpty else {
                throw Problem("这不是空库，请选择文献库目录。")
            }
            try run("BEGIN IMMEDIATE")
            try run("""
                CREATE TABLE papers(
                    id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, key TEXT UNIQUE NOT NULL,
                    pages INTEGER NOT NULL, created REAL NOT NULL, version INTEGER NOT NULL,
                    trashed INTEGER NOT NULL, data TEXT NOT NULL, source TEXT NOT NULL,
                    actor TEXT NOT NULL DEFAULT 'desktop'
                )
                """)
            try run("CREATE TABLE projects(name TEXT PRIMARY KEY, actor TEXT NOT NULL DEFAULT 'desktop')")
            try run("PRAGMA user_version = 1")
            try run("COMMIT")
        }
        try fm.createDirectory(at: files, withIntermediateDirectories: true)
        try checkFilesDirectory()
        try run("""
            CREATE TABLE IF NOT EXISTS drafts(
                token TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES papers(id),
                proposal TEXT NOT NULL, created REAL NOT NULL
            )
            """)
    }

    deinit { sqlite3_close(db) }

    private var databaseError: Problem {
        Problem("文献库读写失败 · " + String(cString: sqlite3_errmsg(db)))
    }

    @discardableResult
    func run(_ sql: String, _ args: [Any] = []) throws -> [JSON] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            throw databaseError
        }
        defer { sqlite3_finalize(statement) }
        guard sqlite3_bind_parameter_count(statement) == args.count else { throw Problem("参数数量错误") }
        for (offset, value) in args.enumerated() {
            let index = Int32(offset + 1)
            let status: Int32
            switch value {
            case let s as String:
                let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
                status = sqlite3_bind_text(statement, index, s, Int32(s.utf8.count), transient)
            case let n as Int:
                status = sqlite3_bind_int64(statement, index, Int64(n))
            case let d as Double:
                status = sqlite3_bind_double(statement, index, d)
            case is NSNull:
                status = sqlite3_bind_null(statement, index)
            default:
                throw Problem("不支持的参数类型")
            }
            guard status == SQLITE_OK else { throw databaseError }
        }
        var rows: [JSON] = []
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_DONE: return rows
            case SQLITE_ROW:
                var row: JSON = [:]
                for column in 0..<sqlite3_column_count(statement) {
                    let name = String(cString: sqlite3_column_name(statement, column))
                    switch sqlite3_column_type(statement, column) {
                    case SQLITE_INTEGER: row[name] = Int(sqlite3_column_int64(statement, column))
                    case SQLITE_FLOAT: row[name] = sqlite3_column_double(statement, column)
                    case SQLITE_TEXT: row[name] = String(cString: sqlite3_column_text(statement, column))
                    default: row[name] = NSNull()
                    }
                }
                rows.append(row)
            default: throw databaseError
            }
        }
    }

    private func paper(_ row: JSON) throws -> JSON {
        guard let raw = row["data"] as? String,
              var result = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON
        else { throw Problem("书目数据损坏") }
        for field in ["id", "hash", "key", "pages", "created", "version"] { result[field] = row[field] }
        result["trashed"] = row["trashed"] as? Int == 1
        return result
    }

    private func load(_ id: String) throws -> JSON {
        guard let row = try run("SELECT * FROM papers WHERE id = ?", [id]).first else {
            throw Problem("未找到这条文献")
        }
        return try paper(row)
    }

    func snapshot() throws -> JSON {
        var papers = try run("SELECT * FROM papers ORDER BY created DESC, id").map(paper)
        let drafts = try run("SELECT id,token,proposal FROM drafts ORDER BY created")
        let byID = Dictionary(grouping: drafts) { $0["id"] as? String ?? "" }
        for i in papers.indices {
            guard let id = papers[i]["id"] as? String, let copies = byID[id] else { continue }
            papers[i]["drafts"] = try copies.map { row -> JSON in
                guard let value = row["proposal"] as? String else { throw Problem("待核记录不可读") }
                return ["token": row["token"]!, "paper": try JSONSerialization.jsonObject(with: Data(value.utf8))]
            }
        }
        // Match punctuation and case variants without merging distinct versions.
        for field in ["doi", "title"] {
            var groups: [String: [Int]] = [:]
            for i in papers.indices where papers[i]["trashed"] as? Bool == false {
                var value = (papers[i][field] as? String ?? "").lowercased()
                if field == "title" { value = value.filter { $0.isLetter || $0.isNumber } }
                if !value.isEmpty { groups[value, default: []].append(i) }
            }
            for group in groups.values where group.count > 1 {
                for i in group where papers[i]["related"] == nil {
                    papers[i]["related"] = group.lazy.filter { $0 != i }.prefix(10).compactMap { papers[$0]["id"] as? String }
                }
            }
        }
        let projects = try run("SELECT name FROM projects ORDER BY name COLLATE NOCASE")
        return ["name": root.lastPathComponent, "papers": papers, "projects": projects.compactMap { $0["name"] as? String }]
    }

    func addProject(_ name: String) throws {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !name.contains("\0") else { throw Problem("请填写项目名称") }
        try run("INSERT OR IGNORE INTO projects(name) VALUES (?)", [name])
    }

    private func encode(_ metadata: JSON) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: metadata), as: UTF8.self)
    }

    func save(_ input: JSON, actor: String = "desktop") throws -> JSON {
        guard let id = input["id"] as? String, let version = input["version"] as? Int,
              let trashed = input["trashed"] as? Bool, let favorite = input["favorite"] as? Bool,
              let tags = input["tags"] as? [String], let projects = input["projects"] as? [String],
              let marks = input["marks"] as? [JSON] else { throw Problem("书目字段不完整") }
        let current = try load(id)
        guard let hash = current["hash"] as? String, let pages = current["pages"] as? Int,
              input["hash"] as? String == hash else { throw Problem("附件版本已更改，请重新打开。") }
        var data: JSON = ["favorite": favorite, "marks": marks]
        for field in ["title", "authors", "year", "doi", "journal"] {
            guard let value = input[field] as? String else { throw Problem("书目字段不完整") }
            data[field] = value.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard data["title"] as? String != "" else { throw Problem("请填写题名") }
        data["needsReview"] = input["needsReview"] as? Bool ?? current["needsReview"] as? Bool ?? false
        data["tags"] = Array(Set(tags.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })).sorted()
        for name in Set(projects) {
            guard try !run("SELECT 1 FROM projects WHERE name = ?", [name]).isEmpty else {
                throw Problem("未找到项目 · " + name)
            }
        }
        data["projects"] = Array(Set(projects)).sorted()
        func validSegment(_ segment: JSON) -> Bool {
            guard let page = segment["page"] as? Int, page > 0, page <= pages,
                  segment["text"] is String, let boxes = segment["boxes"] as? [[Double]] else { return false }
            return boxes.allSatisfy { box in
                box.count == 4 && box.allSatisfy(\.isFinite) && box[0] >= 0 && box[1] >= 0 &&
                box[2] > 0 && box[3] > 0 && box[0] + box[2] <= 1.0001 && box[1] + box[3] <= 1.0001
            }
        }
        var markIDs = Set<String>()
        for mark in marks {
            guard let markID = mark["id"] as? String, !markID.isEmpty, markIDs.insert(markID).inserted,
                  mark["hash"] as? String == hash, mark["note"] is String, mark["translation"] is String,
                  validSegment(mark), mark["segments"] == nil || (mark["segments"] as? [JSON])?.allSatisfy(validSegment) == true
            else { throw Problem("批注与附件或页码不匹配") }
        }
        let rows = try run("""
            UPDATE papers SET data = ?, trashed = ?, actor = ?, version = version + 1
            WHERE id = ? AND version = ? AND hash = ? RETURNING *
            """, [try encode(data), trashed ? 1 : 0, actor, id, version, hash])
        guard let row = rows.first else {
            if actor == "desktop" {
                data["trashed"] = trashed
                data["version"] = version
                try run("INSERT INTO drafts VALUES(?,?,?,?)",
                        [UUID().uuidString, id, try encode(data), Date().timeIntervalSince1970])
                throw Problem("文献已被修改，草稿已存入待核对。")
            }
            throw Problem("文献已被修改，请重新载入后核对。")
        }
        return try paper(row)
    }

    func resolveDraft(_ input: JSON, token: String) throws {
        guard let id = input["id"] as? String else { throw Problem("未找到文献") }
        try run("BEGIN IMMEDIATE")
        do {
            guard try !run("DELETE FROM drafts WHERE token=? AND id=? RETURNING token", [token,id]).isEmpty
            else { throw Problem("草稿已处理") }
            _ = try save(input)
            try run("COMMIT")
        } catch { _ = try? run("ROLLBACK"); throw error }
    }

    private func checkFilesDirectory() throws {
        guard try Self.directory(files).path == files.path else {
            throw Problem("附件目录不能是符号链接")
        }
    }

    private func digest(_ bytes: Data) -> String {
        SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }

    func file(_ id: String) throws -> URL {
        guard UUID(uuidString: id) != nil,
              let hash = try run("SELECT hash FROM papers WHERE id = ?", [id]).first?["hash"] as? String
        else { throw Problem("未找到这篇文献") }
        try checkFilesDirectory()
        let file = files.appendingPathComponent(id + ".pdf")
        let attributes = try fm.attributesOfItem(atPath: file.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              let modified = attributes[.modificationDate] as? Date else { throw Problem("附件不可用") }
        if verified[id] != modified {
            guard try digest(Data(contentsOf: file, options: .mappedIfSafe)) == hash else {
                throw Problem("附件已被替换，无法核对原页。请恢复原件。")
            }
            verified[id] = modified
        }
        return file
    }

    func importPDFs(_ urls: [URL], project: String?) throws -> JSON {
        failedImports.removeAll()
        return try collect(urls, project: project)
    }

    func retryImport(_ token: String) throws -> JSON {
        guard let item = failedImports[token] else { throw Problem("请重新选择文件") }
        let report = try collect([item.url], project: item.project)
        failedImports[token] = nil
        return report
    }

    private func collect(_ urls: [URL], project: String?) throws -> JSON {
        if let project, try run("SELECT 1 FROM projects WHERE name = ?", [project]).isEmpty {
            throw Problem("未找到项目 · " + project)
        }
        var added = 0, duplicates = 0, errors: [JSON] = []
        func visit(_ url: URL) {
            do {
                let info = try url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey, .isRegularFileKey])
                guard info.isSymbolicLink != true else { return }
                if info.isDirectory == true {
                    guard try Self.directory(url).path != root.path else { return }
                    for item in try fm.contentsOfDirectory(at: url, includingPropertiesForKeys: [.isDirectoryKey],
                                                            options: [.skipsHiddenFiles]) {
                        autoreleasepool { visit(item) }
                    }
                } else if info.isRegularFile == true, url.pathExtension.lowercased() == "pdf" {
                    if try ingest(url, project: project) { added += 1 } else { duplicates += 1 }
                }
            } catch {
                let token = UUID().uuidString
                failedImports[token] = (url, project)
                errors.append(["message": url.lastPathComponent + " · " + error.localizedDescription, "token": token])
            }
        }
        for url in urls { autoreleasepool { visit(url) } }
        if added + duplicates == 0 && errors.isEmpty { errors.append(["message": "没有找到可收录的 PDF"]) }
        return ["added": added, "duplicates": duplicates, "errors": errors]
    }

    private func ingest(_ url: URL, project: String?) throws -> Bool {
        let bytes = try Data(contentsOf: url)
        let hash = digest(bytes)
        if let id = try run("SELECT id FROM papers WHERE hash = ?", [hash]).first?["id"] as? String {
            _ = try file(id)
            if let project {
                var existing = try load(id)
                if let memberships = existing["projects"] as? [String], !memberships.contains(project),
                   existing["trashed"] as? Bool != true {
                    existing["projects"] = memberships + [project]
                    _ = try save(existing)
                }
            }
            return false
        }
        guard let pdf = PDFDocument(data: bytes) else { throw Problem("无法解析 PDF，请检查文件。") }
        guard !pdf.isLocked else { throw Problem("请先解除 PDF 密码保护，再重新导入。") }
        guard pdf.pageCount > 0, let first = pdf.page(at: 0) else { throw Problem("未找到可读页面") }
        let attributes = pdf.documentAttributes
        var title = (attributes?[PDFDocumentAttribute.titleAttribute] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var authors = attributes?[PDFDocumentAttribute.authorAttribute] as? String ?? ""
        let filename = url.deletingPathExtension().lastPathComponent
        let text = first.string ?? ""
        if title.trimmingCharacters(in: CharacterSet(charactersIn: "*∗†")).caseInsensitiveCompare(filename) == .orderedSame {
            title = filename
        }
        // Split comma-delimited names only when each is corroborated by a byline.
        let names = authors.split(separator: ",").map { $0.split(whereSeparator: \.isWhitespace).map(String.init) }
        if names.count > 1 && names.allSatisfy({ $0.count >= 2 }) {
            let lines = text.split(whereSeparator: \.isNewline).prefix(24).map {
                $0.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
            }
            let ordered = names.compactMap { name -> String? in
                let words = name.map { $0.lowercased() }
                if lines.contains(words) { return name.joined(separator: " ") }
                if lines.contains(Array(words.reversed())) { return name.reversed().joined(separator: " ") }
                return nil
            }
            if ordered.count == names.count { authors = ordered.joined(separator: "; ") }
        }
        let subject = attributes?[PDFDocumentAttribute.subjectAttribute] as? String ?? ""
        let identifiers = [attributes?["doi"] as? String ?? "", subject, text].joined(separator: "\n")
        let doi = identifiers.range(of: #"(?i)\b10\.\d{4,9}/[-._;()/:a-z0-9]+"#, options: .regularExpression)
            .map { String(identifiers[$0]).trimmingCharacters(in: CharacterSet(charactersIn: ".;")) } ?? ""
        var year = filename.range(of: #"(?<!\d)(19|20)[0-9]{2}(?!\d)"#, options: .regularExpression)
            .map { String(filename[$0]) } ?? ""
        var journal = ""
        // Some publishers put the journal, volume, issue and publication date in Subject.
        let citation = #"(?i)^doi:\s*\S+\s+([^,\n]+),\s*\d+,\s*[^,\n]+,\s*(?:\d{1,2}[-/]\d{1,2}[-/])?((?:19|20)\d{2})\b"#
        if let match = try NSRegularExpression(pattern: citation).firstMatch(in: subject, range: NSRange(subject.startIndex..., in: subject)),
           let name = Range(match.range(at: 1), in: subject), let date = Range(match.range(at: 2), in: subject) {
            journal = String(subject[name])
            year = String(subject[date])
        }
        let metadata: JSON = [
            "title": title.isEmpty ? filename : title, "authors": authors, "year": year,
            "journal": journal, "doi": doi, "needsReview": title.isEmpty || authors.isEmpty || year.isEmpty, "favorite": false,
            "tags": [], "projects": project.map { [$0] } ?? [], "marks": []
        ]
        let lead = authors.split(separator: ";").first?.split(separator: ",").first?.split(whereSeparator: \.isWhitespace).last
        let stem = (lead.map(String.init) ?? (title.isEmpty ? filename : title))
            .filter { $0.isASCII && $0.isLetter }.prefix(20)
        var key = (stem.isEmpty ? "ref" + hash.prefix(8) : String(stem)) + year
        if try !run("SELECT 1 FROM papers WHERE key = ?", [key]).isEmpty { key += "-" + hash.prefix(12) }
        let id = UUID().uuidString
        try checkFilesDirectory()
        let target = files.appendingPathComponent(id + ".pdf")
        try bytes.write(to: target, options: .withoutOverwriting)
        do {
            try run("""
                INSERT INTO papers(id, hash, key, pages, created, version, trashed, data, source)
                VALUES(?, ?, ?, ?, ?, 1, 0, ?, ?)
                """, [id, hash, key, pdf.pageCount, Date().timeIntervalSince1970, try encode(metadata), url.lastPathComponent])
        } catch {
            try? fm.removeItem(at: target)
            throw error
        }
        return true
    }

    func bib(_ ids: [String]) throws -> String {
        func escape(_ value: String) -> String {
            value.reduce(into: "") { result, character in
                switch character {
                case "\\": result += "\\textbackslash{}"
                case "~": result += "\\textasciitilde{}"
                case "^": result += "\\textasciicircum{}"
                case "#", "$", "%", "&", "_", "{", "}": result += "\\" + String(character)
                default: result += character.isWhitespace ? " " : String(character)
                }
            }
        }
        var seen = Set<String>(), entries: [String] = []
        for id in ids where seen.insert(id).inserted {
            let paper = try load(id)
            guard paper["trashed"] as? Bool == false, let key = paper["key"] as? String,
                  key.range(of: #"^[A-Za-z0-9-]+$"#, options: .regularExpression) != nil
            else { throw Problem("所选文献不可导出，请刷新列表。") }
            let type = paper["journal"] as? String == "" ? "misc" : "article"
            var fields: [String] = []
            for name in ["title", "author", "journal", "year", "doi"] {
                guard var text = paper[name == "author" ? "authors" : name] as? String, !text.isEmpty else { continue }
                if name == "author" {
                    text = text.components(separatedBy: CharacterSet(charactersIn: ";；\n"))
                        .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: " and ")
                }
                fields.append("  \(name) = {\(escape(text))}")
            }
            entries.append("@\(type){\(key),\n" + fields.joined(separator: ",\n") + "\n}\n")
        }
        guard !entries.isEmpty else { throw Problem("请先选择文献") }
        return entries.joined(separator: "\n")
    }

    func backup(to url: URL) throws {
        let parent = try Self.directory(url.deletingLastPathComponent())
        var relationship = FileManager.URLRelationship.other
        try fm.getRelationship(&relationship, ofDirectoryAt: root, toItemAt: parent)
        guard relationship == .other, !fm.fileExists(atPath: url.path) else {
            throw Problem("请选择文献库以外的新目录，已有备份不会被覆盖。")
        }
        let staging = parent.appendingPathComponent("." + UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: staging, withIntermediateDirectories: false)
        do {
            try run("VACUUM INTO ?", [staging.appendingPathComponent("library.sqlite").path])
            let backup = try Library(root: staging)
            for row in try backup.run("SELECT id FROM papers") {
                guard let id = row["id"] as? String else { throw Problem("条目标识损坏") }
                let source = try file(id)
                try fm.copyItem(at: source, to: backup.files.appendingPathComponent(source.lastPathComponent))
                _ = try backup.file(id)
            }
            try fm.moveItem(at: staging, to: url)
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }
}
