import CryptoKit
import Darwin
import Foundation
import PDFKit
import SQLite3

typealias JSON = [String: Any]

struct Problem: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct ImportPDF {
    let source: URL
    let bytes: Data
    let hash: String
    let pages: Int
    let metadata: JSON
    let fieldSources: [String: String]
    let key: String
}

// The app serializes access to this connection, including each page of background work.
final class Library {
    let root: URL
    private let db: OpaquePointer
    private let fm = FileManager.default
    var webPreviews = [String: JSON]()
    var files: URL { root.appendingPathComponent("files", isDirectory: true) }
    private var verified: [String: Date] = [:]
    private var failedImports: [String: (url: URL, project: String?)] = [:]

    // SQLite NOFOLLOW rejects even system aliases such as /var -> /private/var.
    private static func directory(_ url: URL) throws -> URL {
        guard let resolved = realpath(url.path, nil) else { throw Problem("找不到目录 · " + url.lastPathComponent) }
        defer { free(resolved) }
        return URL(fileURLWithFileSystemRepresentation: resolved, isDirectory: true, relativeTo: nil)
    }

    init(root: URL, validatingBackup: Bool = false) throws {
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
        if validatingBackup {
            guard version == 1,
                  try run("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('papers','projects')").count == 2,
                  try run("PRAGMA integrity_check").first?["integrity_check"] as? String == "ok",
                  try run("PRAGMA foreign_key_check").isEmpty else {
                throw Problem("备份数据库校验失败")
            }
        }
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
        if try run("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reference_queue'").isEmpty {
            if version == 1, try !run("SELECT 1 FROM papers LIMIT 1").isEmpty {
                // Immutable PDFs are unchanged. Keep a standalone pre-upgrade SQLite snapshot beside the database.
                let backup = self.root.appendingPathComponent("library.sqlite-before-import-" + UUID().uuidString)
                try run("VACUUM INTO ?", [backup.path])
            }
            try run("BEGIN IMMEDIATE")
            do {
                try run("CREATE TABLE IF NOT EXISTS reference_queue(token TEXT PRIMARY KEY, payload TEXT NOT NULL)")
                try run("""
                    CREATE TABLE IF NOT EXISTS reference_keys(
                        id TEXT PRIMARY KEY REFERENCES papers(id), original TEXT NOT NULL, proposed TEXT NOT NULL,
                        actor TEXT NOT NULL, created REAL NOT NULL, version INTEGER NOT NULL, undo_version INTEGER, undone REAL)
                    """)
                try run("COMMIT")
            } catch { _ = try? run("ROLLBACK"); throw error }
        }
        try fm.createDirectory(at: files, withIntermediateDirectories: true)
        try checkFilesDirectory()
        try run("""
            CREATE TABLE IF NOT EXISTS drafts(
                token TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES papers(id),
                proposal TEXT NOT NULL, created REAL NOT NULL
            )
            """)
        try run("""
            CREATE TABLE IF NOT EXISTS paper_merges(
                source_id TEXT PRIMARY KEY REFERENCES papers(id), target_id TEXT NOT NULL REFERENCES papers(id),
                source_key TEXT NOT NULL, target_key TEXT NOT NULL, operation_id TEXT NOT NULL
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
        if result["pages"] as? Int == 0 { result["hash"] = "" }
        result["trashed"] = row["trashed"] as? Int == 1
        return result
    }

    func load(_ id: String) throws -> JSON {
        guard let row = try run("SELECT * FROM papers WHERE id = ?", [id]).first else {
            throw Problem("未找到这条文献")
        }
        return try paper(row)
    }

    func activeMerges() throws -> [String: String] {
        let rows = try run("""
            SELECT m.source_id, m.target_id FROM paper_merges m
            JOIN papers s ON s.id=m.source_id JOIN papers t ON t.id=m.target_id
            WHERE s.trashed=0 AND t.trashed=0
            """)
        var result: [String: String] = [:]
        for row in rows {
            if let source = row["source_id"] as? String { result[source] = row["target_id"] as? String }
        }
        return result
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
        let reversible = Set(try run("""
            SELECT k.id FROM reference_keys k JOIN papers p ON k.id=p.id AND p.version=k.version
            WHERE k.undone IS NULL AND p.trashed=0
            """).compactMap { $0["id"] as? String })
        let merged = try activeMerges()
        let aliases = Dictionary(grouping: merged.keys.sorted()) { merged[$0]! }
        for i in papers.indices {
            guard let id = papers[i]["id"] as? String else { continue }
            if reversible.contains(id) { papers[i]["canUndoImport"] = true }
            papers[i]["mergedInto"] = merged[id]
            papers[i]["aliases"] = aliases[id]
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
                    let id = papers[i]["id"] as? String ?? ""
                    let others = group.compactMap { papers[$0]["id"] as? String }.filter { (merged[$0] ?? $0) != (merged[id] ?? id) }
                    papers[i]["related"] = Array(others.prefix(10))
                }
            }
        }
        let active = Dictionary(uniqueKeysWithValues: papers.indices.compactMap { index -> (String,Int)? in
            guard papers[index]["trashed"] as? Bool == false, let id = papers[index]["id"] as? String else { return nil }
            return (id,index)
        })
        for (id,index) in active {
            guard let related = papers[index]["relatedID"] as? String, let other = active[related],
                  (merged[id] ?? id) != (merged[related] ?? related) else { continue }
            for (i, peer) in [(index,related),(other,id)] {
                var links = papers[i]["related"] as? [String] ?? []
                if !links.contains(peer) { links.append(peer); papers[i]["related"] = links }
            }
        }
        let projects = try run("SELECT name FROM projects ORDER BY name COLLATE NOCASE")
        return ["name": root.lastPathComponent, "papers": papers, "pending": try pendingReferences(), "projects": projects.compactMap { $0["name"] as? String }]
    }

    func addProject(_ name: String) throws {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !name.contains("\0") else { throw Problem("请填写项目名称") }
        try run("INSERT OR IGNORE INTO projects(name) VALUES (?)", [name])
    }

    func encode(_ metadata: JSON) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: metadata), as: UTF8.self)
    }

    func save(_ proposal: JSON, actor: String = "desktop", partial: Bool = false) throws -> JSON {
        guard let id = proposal["id"] as? String, let version = proposal["version"] as? Int
        else { throw Problem("书目字段不完整") }
        let current = try load(id)
        let input = partial ? current.merging(proposal) { _, edit in edit } : proposal
        guard let trashed = input["trashed"] as? Bool, let favorite = input["favorite"] as? Bool,
              let tags = input["tags"] as? [String], let projects = input["projects"] as? [String],
              let marks = input["marks"] as? [JSON] else { throw Problem("书目字段不完整") }
        guard let hash = current["hash"] as? String, let pages = current["pages"] as? Int,
              proposal["hash"] as? String == hash else { throw Problem("附件版本已更改，请重新打开。") }
        let source = actor == "desktop:import" ? input : current
        var data = source.filter { referenceFields.contains($0.key) }
        data["favorite"] = favorite
        data["marks"] = marks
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
            """, [try encode(data), trashed ? 1 : 0, actor, id, version, pages == 0 ? "ref:" + id : hash])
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

    func checkFilesDirectory() throws {
        guard try Self.directory(files).path == files.path else {
            throw Problem("附件目录不能是符号链接")
        }
    }

    func digest(_ bytes: Data) -> String {
        SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }

    func readImportSource(_ url: URL) throws -> Data {
        guard url.isFileURL, url.path.hasPrefix("/"), url.pathExtension.lowercased() == "pdf" else {
            throw Problem("请选择本机 PDF 文件")
        }
        // Foundation abbreviates /private/var and /private/tmp, while realpath expands them.
        let path = url.path
        let canonical = path.hasPrefix("/var/") || path.hasPrefix("/tmp/") ? "/private" + path : path
        guard let pointer = realpath(path, nil) else {
            throw Problem("文件路径无效")
        }
        defer { free(pointer) }
        let resolved = URL(fileURLWithFileSystemRepresentation: pointer, isDirectory: false, relativeTo: nil)
        guard resolved.path == canonical,
              resolved.path != root.path, !resolved.path.hasPrefix(root.path + "/") else {
            throw Problem("只能读取文献库以外的原始 PDF")
        }
        let descriptor = open(resolved.path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK)
        guard descriptor >= 0 else { throw Problem("无法读取所选 PDF") }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        var opened = stat(), current = stat()
        guard fstat(descriptor, &opened) == 0, opened.st_mode & S_IFMT == S_IFREG,
              lstat(resolved.path, &current) == 0,
              current.st_dev == opened.st_dev, current.st_ino == opened.st_ino else {
            throw Problem("所选 PDF 已发生变化，请重新选择")
        }
        let bytes = try handle.readToEnd() ?? Data()
        guard lstat(resolved.path, &current) == 0,
              current.st_dev == opened.st_dev, current.st_ino == opened.st_ino,
              current.st_size == opened.st_size,
              current.st_mtimespec.tv_sec == opened.st_mtimespec.tv_sec,
              current.st_mtimespec.tv_nsec == opened.st_mtimespec.tv_nsec else {
            throw Problem("所选 PDF 已发生变化，请重新选择")
        }
        return bytes
    }

    func file(_ id: String) throws -> URL {
        guard UUID(uuidString: id) != nil,
              let hash = try run("SELECT hash FROM papers WHERE id = ? AND pages>0", [id]).first?["hash"] as? String
        else { throw Problem("未找到这篇文献") }
        try checkFilesDirectory()
        let file = files.appendingPathComponent(id + ".pdf")
        guard let attributes = try? fm.attributesOfItem(atPath: file.path),
              attributes[.type] as? FileAttributeType == .typeRegular,
              let modified = attributes[.modificationDate] as? Date else {
            throw Problem("原件不可用，书目和笔记已保留。请检查访问权限或从备份恢复附件。")
        }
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
        let pdf = try inspectPDF(url, project: project, bytes: bytes)
        try insertPDF(pdf, id: UUID().uuidString, actor: "desktop")
        return true
    }

    func inspectPDF(_ url: URL, project: String?, reservedKeys: Set<String> = [], bytes supplied: Data? = nil) throws -> ImportPDF {
        if let project, try run("SELECT 1 FROM projects WHERE name = ?", [project]).isEmpty {
            throw Problem("未找到项目 · " + project)
        }
        let bytes = try supplied ?? Data(contentsOf: url)
        let hash = digest(bytes)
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
        var fieldSources = ["title": title.isEmpty ? "filename" : "pdf.title"]
        if !authors.isEmpty { fieldSources["authors"] = "pdf.author" }
        if !doi.isEmpty {
            if (attributes?["doi"] as? String)?.contains(doi) == true { fieldSources["doi"] = "pdf.doi" }
            else { fieldSources["doi"] = subject.contains(doi) ? "pdf.subject" : "pdf.page1" }
        }
        if !year.isEmpty { fieldSources["year"] = journal.isEmpty ? "filename" : "pdf.subject" }
        if !journal.isEmpty { fieldSources["journal"] = "pdf.subject" }
        let metadata: JSON = [
            "title": title.isEmpty ? filename : title, "authors": authors, "year": year,
            "journal": journal, "doi": doi, "needsReview": title.isEmpty || authors.isEmpty || year.isEmpty, "favorite": false,
            "tags": [], "projects": project.map { [$0] } ?? [], "marks": []
        ]
        let lead = authors.split(separator: ";").first?.split(separator: ",").first?.split(whereSeparator: \.isWhitespace).last
        let stem = (lead.map(String.init) ?? (title.isEmpty ? filename : title))
            .filter { $0.isASCII && $0.isLetter }.prefix(20)
        var key = (stem.isEmpty ? "ref" + hash.prefix(8) : String(stem)) + year
        var usedKeys = reservedKeys
        for row in try run("SELECT key FROM papers") {
            if let existing = row["key"] as? String { usedKeys.insert(existing) }
        }
        if usedKeys.contains(key) {
            for length in 12...hash.count {
                let candidate = key + "-" + hash.prefix(length)
                if !usedKeys.contains(candidate) { key = candidate; break }
            }
        }
        guard !usedKeys.contains(key) else { throw Problem("无法生成唯一引用键") }
        return ImportPDF(source: url, bytes: bytes, hash: hash, pages: pdf.pageCount, metadata: metadata, fieldSources: fieldSources, key: key)
    }

    func insertPDF(_ pdf: ImportPDF, id: String, actor: String) throws {
        guard UUID(uuidString: id) != nil, pdf.pages > 0, digest(pdf.bytes) == pdf.hash,
              !actor.isEmpty, !actor.contains("\0") else { throw Problem("PDF 导入数据无效") }
        guard try run("SELECT 1 FROM papers WHERE hash = ? OR id = ?", [pdf.hash, id]).isEmpty else {
            throw Problem("这篇文献已在文献库中")
        }
        guard try run("SELECT 1 FROM papers WHERE key = ?", [pdf.key]).isEmpty else {
            throw Problem("引用键已被使用")
        }
        let encoded = try encode(pdf.metadata)
        try checkFilesDirectory()
        let target = files.appendingPathComponent(id + ".pdf")
        try pdf.bytes.write(to: target, options: .withoutOverwriting)
        do {
            try run("""
                INSERT INTO papers(id, hash, key, pages, created, version, trashed, data, source, actor)
                VALUES(?, ?, ?, ?, ?, 1, 0, ?, ?, ?)
                """, [id, pdf.hash, pdf.key, pdf.pages, Date().timeIntervalSince1970, encoded,
                      pdf.source.lastPathComponent, actor])
        } catch {
            try? fm.removeItem(at: target)
            throw error
        }
    }

    func discardUncommittedPDF(_ id: String) {
        guard UUID(uuidString: id) != nil,
              (try? run("SELECT 1 FROM papers WHERE id = ?", [id]).isEmpty) == true,
              (try? checkFilesDirectory()) != nil else { return }
        let target = files.appendingPathComponent(id + ".pdf")
        guard target.deletingLastPathComponent().standardizedFileURL == files.standardizedFileURL else { return }
        try? fm.removeItem(at: target)
    }

    func bib(_ ids: [String], format: String = "bibtex") throws -> String {
        guard format == "bibtex" || format == "biblatex" else { throw Problem("不支持的书目格式") }
        let modern = format == "biblatex"
        func escape(_ value: String) -> String {
            value.unicodeScalars.reduce(into: "") { result, c in
                switch c {
                case "\\": result += "\\textbackslash{}"
                case "~": result += "\\textasciitilde{}"
                case "^": result += "\\textasciicircum{}"
                // BibTeX counts even backslash-escaped braces when finding the end of a field.
                case "{": result += "\\textbraceleft{}"
                case "}": result += "\\textbraceright{}"
                case "#", "$", "%", "&", "_": result += "\\" + String(c)
                default: result.unicodeScalars.append(c)
                }
            }
        }
        func author(_ name: String) -> String {
            let text = escape(name)
            if name.range(of: #"(?i)\s+and\s+|[\p{Han}]"#, options: .regularExpression) != nil {
                return "{" + text + "}"
            }
            return text
        }
        // URI fields are verbatim in Biber. TeX escapes here would change the link.
        func identifier(_ text: String) -> String {
            text.replacingOccurrences(of: "\\", with: "%5C").replacingOccurrences(of: "{", with: "%7B")
                .replacingOccurrences(of: "}", with: "%7D").replacingOccurrences(of: " ", with: "%20")
        }
        var seen = Set<String>(), entries: [String] = []
        for id in ids where seen.insert(id).inserted {
            let paper = try load(id)
            guard paper["trashed"] as? Bool == false, let key = paper["key"] as? String,
                  validCitationKey(key) else { throw Problem("所选文献不可导出，请刷新列表。") }
            func value(_ field: String) -> String {
                (paper[field] as? String ?? "").replacingOccurrences(of: #"[\s\p{Cc}]+"#, with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
            }
            let title = value("title"), journal = value("journal"), year = value("year"), url = value("url")
            guard !title.isEmpty else { throw Problem("书目缺少题名") }
            let type = !journal.isEmpty ? "article" : modern && !url.isEmpty ? "online" : "misc"
            var fields = ["  title = {{\(escape(title))}}"]
            func add(_ name: String, _ text: String) {
                if !text.isEmpty { fields.append("  \(name) = {\(text)}") }
            }
            let names = (paper["authors"] as? String ?? "").components(separatedBy: CharacterSet(charactersIn: ";；\r\n"))
                .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            add("author", names.map(author).joined(separator: " and "))
            add(modern ? "journaltitle" : "journal", escape(journal))
            add(modern && year.range(of: #"^[0-9]{4}$"#, options: .regularExpression) != nil ? "date" : "year", escape(year))
            let doi = value("doi").replacingOccurrences(of: #"(?i)^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)"#, with: "", options: .regularExpression)
            add("doi", identifier(doi))
            add("url", identifier(url))
            let arxiv = value("arxiv"), pmid = value("pmid")
            if !arxiv.isEmpty {
                add(modern ? "eprinttype" : "archivePrefix", "arXiv")
                add("eprint", identifier(arxiv))
            } else if modern && !pmid.isEmpty {
                add("eprinttype", "pubmed")
                add("eprint", identifier(pmid))
            }
            if !modern || !arxiv.isEmpty { add("pmid", escape(pmid)) }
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
            let backup = try Library(root: staging, validatingBackup: true)
            for row in try backup.run("SELECT id FROM papers WHERE pages != 0 OR hash != ('ref:' || id)") {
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

    static func restore(from source: URL, to destination: URL) throws {
        let fm = FileManager.default
        let backup = try directory(source)
        let parent = try directory(destination.deletingLastPathComponent())
        guard !fm.fileExists(atPath: destination.path) else { throw Problem("请选择新目录恢复文献库") }
        let target = parent.appendingPathComponent(destination.lastPathComponent, isDirectory: true)
        var relation = FileManager.URLRelationship.other
        try fm.getRelationship(&relation, ofDirectoryAt: backup, toItemAt: parent)
        guard relation == .other else {
            throw Problem("恢复目录不能位于备份内")
        }
        let staging = parent.appendingPathComponent("." + UUID().uuidString + ".refshelf-restore", isDirectory: true)
        try fm.createDirectory(at: staging, withIntermediateDirectories: false)
        do {
            func copyRegular(_ input: URL, _ output: URL) throws {
                let descriptor = open(input.path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK)
                guard descriptor >= 0 else { throw Problem("备份包含无效文件") }
                let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
                defer { try? handle.close() }
                var opened = stat(), current = stat()
                guard fstat(descriptor, &opened) == 0, opened.st_mode & S_IFMT == S_IFREG,
                      lstat(input.path, &current) == 0,
                      current.st_dev == opened.st_dev, current.st_ino == opened.st_ino else {
                    throw Problem("备份包含无效文件")
                }
                let fd = open(output.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW_ANY, 0o600)
                guard fd >= 0 else { throw Problem("无法创建恢复文件") }
                let target = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
                defer { try? target.close() }
                while let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty {
                    try target.write(contentsOf: chunk)
                }
                guard lstat(input.path, &current) == 0,
                      current.st_dev == opened.st_dev, current.st_ino == opened.st_ino,
                      current.st_size == opened.st_size,
                      current.st_mtimespec.tv_sec == opened.st_mtimespec.tv_sec,
                      current.st_mtimespec.tv_nsec == opened.st_mtimespec.tv_nsec,
                      fstat(fd, &current) == 0, current.st_size == opened.st_size else {
                    throw Problem("备份在恢复期间发生变化")
                }
            }

            let database = staging.appendingPathComponent("library.sqlite")
            try copyRegular(backup.appendingPathComponent("library.sqlite"), database)
            let restored = try Library(root: staging, validatingBackup: true)
            _ = try restored.snapshot()
            let rows = try restored.run("SELECT id,hash FROM papers WHERE pages != 0 OR hash != ('ref:' || id)")
            let sourceFiles = backup.appendingPathComponent("files", isDirectory: true)
            var directoryStat = stat()
            guard lstat(sourceFiles.path, &directoryStat) == 0,
                  directoryStat.st_mode & S_IFMT == S_IFDIR else { throw Problem("备份附件目录无效") }
            let expected = try Set(rows.map { row -> String in
                guard let id = row["id"] as? String, UUID(uuidString: id) != nil,
                      let hash = row["hash"] as? String,
                      hash.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
                    throw Problem("备份书目数据损坏")
                }
                let name = id + ".pdf"
                try copyRegular(sourceFiles.appendingPathComponent(name),
                                restored.files.appendingPathComponent(name))
                do { _ = try restored.file(id) }
                catch { throw Problem("备份附件校验失败") }
                return name
            })
            let actual = try Set(fm.contentsOfDirectory(atPath: sourceFiles.path).filter { $0 != ".DS_Store" })
            guard actual == expected else { throw Problem("备份包含未知附件") }
            try fm.moveItem(at: staging, to: target)
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }
}
