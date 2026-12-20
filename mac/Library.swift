import CryptoKit
import Darwin
import Foundation
import PDFKit
import SQLite3

typealias JSON = [String: Any]

struct LibraryLocation {
    let defaults: UserDefaults
    let support: URL

    init(defaults: UserDefaults = .standard,
         support: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]) {
        self.defaults = defaults
        self.support = support
    }

    var defaultRoot: URL { support.appendingPathComponent("RefShelf/我的文献库") }
    var selected: URL? {
        if let saved = defaults.url(forKey: "libraryDirectory") { return saved }
        let legacy = support.appendingPathComponent("Paper Reader/我的文献库")
        return [defaultRoot, legacy].first { FileManager.default.fileExists(atPath: $0.appendingPathComponent("library.sqlite").path) }
    }

    func info(error: String? = nil) -> JSON {
        var result: JSON = ["defaultPath": defaultRoot.path, "status": "first"]
        result["backupPath"] = defaults.url(forKey: "lastLibraryBackup")?.path
        result["previousPath"] = defaults.url(forKey: "previousLibraryDirectory")?.path
        guard let root = selected else { return result }
        result["path"] = root.path
        result["name"] = root.lastPathComponent
        let database = root.appendingPathComponent("library.sqlite")
        let available = FileManager.default.isReadableFile(atPath: database.path)
            && FileManager.default.isWritableFile(atPath: database.path)
            && FileManager.default.isWritableFile(atPath: root.path)
        result["status"] = available && error == nil ? "ready" : "unavailable"
        if !available || error != nil { result["error"] = error ?? "找不到文献库或无法读写，请检查磁盘连接和权限。" }
        return result
    }

    // Shared for the duration of one desktop/Agent operation, exclusive through selection and publication.
    func withAccess<T>(exclusive: Bool = false, _ work: () throws -> T) throws -> T {
        let directory = support.appendingPathComponent("RefShelf")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let fd = open(directory.appendingPathComponent(".library-access").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Problem("无法锁定本机文献库设置，请检查权限。") }
        defer { close(fd) }
        guard flock(fd, (exclusive ? LOCK_EX : LOCK_SH) | LOCK_NB) == 0 else {
            throw Problem("文献库正忙，请结束其他窗口或 Agent 任务后重试。")
        }
        guard defaults.synchronize() else { throw Problem("无法核对当前文献库，请检查本机偏好设置。") }
        return try work()
    }

    var generation: String { defaults.string(forKey: "libraryGeneration") ?? "" }

    // Paths alone would authorize a different library after a directory or database replacement.
    static func identity(_ url: URL, directory: Bool) throws -> String {
        var item = stat()
        guard lstat(url.path, &item) == 0, item.st_mode & S_IFMT == (directory ? S_IFDIR : S_IFREG),
              directory || item.st_nlink == 1 else { throw Problem("目录或文件已变化，请重新核对。") }
        return "\(item.st_dev):\(item.st_ino):\(item.st_birthtimespec.tv_sec):\(item.st_birthtimespec.tv_nsec)"
    }

    static func libraryIdentity(_ root: URL) throws -> String {
        try identity(root, directory: true) + "/" + identity(root.appendingPathComponent("library.sqlite"), directory: false)
    }

    func requireActive(_ library: Library) throws {
        guard generation == library.generation, let selected,
              try Library.directory(selected).path == library.root.path else {
            throw Problem("文献库已切换，请重新打开并授权。")
        }
    }

    func activate(_ root: URL, create: Bool = false, switching: Bool = true, previous: URL? = nil) throws -> (Library, JSON) {
        if create {
            if root == defaultRoot {
                try FileManager.default.createDirectory(at: root.deletingLastPathComponent(), withIntermediateDirectories: true)
            }
            let target = try Library.newDirectory(root, outside: selected.flatMap { try? Library.directory($0) })
            try FileManager.default.createDirectory(at: target, withIntermediateDirectories: false)
        }
        let next = try Library(root: root, create: create)
        let snapshot = try next.snapshot()
        let saved = defaults.url(forKey: "libraryDirectory")
        let oldGeneration = generation
        let oldSource = defaults.url(forKey: "previousLibraryDirectory")
        let oldHistory = defaults.dictionary(forKey: "libraryHistory") as? [String:String] ?? [:]
        var history = oldHistory
        if let oldSource, history[oldSource.path] == nil {
            history[oldSource.path] = try? Self.libraryIdentity(oldSource)
        }
        history[next.root.path] = try? Self.libraryIdentity(next.root)
        defaults.set(history, forKey: "libraryHistory")
        if switching {
            defaults.set(UUID().uuidString, forKey: "libraryGeneration")
            if previous != nil || saved?.path != next.root.path {
                defaults.set(previous, forKey: "previousLibraryDirectory")
            }
        }
        defaults.set(next.root, forKey: "libraryDirectory")
        guard defaults.synchronize(), defaults.url(forKey: "libraryDirectory")?.path == next.root.path else {
            defaults.set(saved, forKey: "libraryDirectory")
            defaults.set(oldGeneration, forKey: "libraryGeneration")
            defaults.set(oldSource, forKey: "previousLibraryDirectory")
            defaults.set(oldHistory, forKey: "libraryHistory")
            defaults.synchronize()
            throw Problem("无法保存文献库位置，请检查本机偏好设置。")
        }
        next.generation = generation
        return (next, snapshot)
    }

    func migrate(_ source: Library, to destination: URL, progress: (String) -> Void) throws -> (Library, JSON) {
        try requireActive(source)
        let target = try Library.newDirectory(destination, outside: source.root)
        progress("检查可用空间")
        let volume = try target.deletingLastPathComponent().resourceValues(forKeys: [.volumeAvailableCapacityKey])
        guard let free = volume.volumeAvailableCapacity, try Int64(free) >= Self.size(source.root)
        else { throw Problem("目标磁盘可用空间不足，请选择其他位置。") }
        // Also refuse a writer which does not participate in the host's access lock.
        var lock: OpaquePointer?
        defer { sqlite3_close(lock) }
        guard sqlite3_open_v2(source.root.appendingPathComponent("library.sqlite").path, &lock,
                              SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK,
              sqlite3_exec(lock, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK else {
            throw Problem("文献库有其他写入，请结束相关任务后重试。")
        }
        try source.backup(to: target, progress: progress)
        progress("打开新库")
        return try activate(target, previous: source.root)
    }

    static func size(_ root: URL) throws -> Int64 {
        let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey]
        var failure: Error?
        guard let entries = FileManager.default.enumerator(at: root, includingPropertiesForKeys: keys,
            errorHandler: { _, error in failure = error; return false }) else { throw Problem("无法读取文献库大小") }
        var total: Int64 = 0
        for case let url as URL in entries {
            let values = try url.resourceValues(forKeys: Set(keys))
            if values.isRegularFile == true { total += Int64(values.fileSize ?? 0) }
        }
        if let failure { throw failure }
        return total
    }
}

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
    let openedIdentity: String?
    let libraryID = UUID().uuidString
    var generation = ""
    private let db: OpaquePointer
    private let fm = FileManager.default
    var webPreviews = [String: JSON]()
    var files: URL { root.appendingPathComponent("files", isDirectory: true) }
    private var verified: [String: (stamp: String, digest: String)] = [:]
    private var failedImports: [String: (url: URL, project: String?, versionOf: String?)] = [:]
    private var newPDFs = Set<String>()
    private var pendingSync: SyncTicket?
    var pendingLibrarySync: LibrarySyncTicket?
    var knownDAVPDFs = Set<String>()

    // SQLite NOFOLLOW rejects even system aliases such as /var -> /private/var.
    static func directory(_ url: URL) throws -> URL {
        guard let resolved = realpath(url.path, nil) else { throw Problem("找不到目录 · " + url.lastPathComponent) }
        defer { free(resolved) }
        return URL(fileURLWithFileSystemRepresentation: resolved, isDirectory: true, relativeTo: nil)
    }

    static func newDirectory(_ url: URL, outside current: URL? = nil) throws -> URL {
        let fm = FileManager.default
        let parent = try directory(url.deletingLastPathComponent())
        let target = parent.appendingPathComponent(url.lastPathComponent, isDirectory: true)
        guard !fm.fileExists(atPath: target.path) else { throw Problem("请选择新目录，已有内容不会被覆盖。") }
        guard try parent.resourceValues(forKeys: [.volumeIsLocalKey]).volumeIsLocal == true,
              fm.isWritableFile(atPath: parent.path) else { throw Problem("请选择可写的本机目录") }
        var excluded = [current].compactMap { $0 }.filter { fm.fileExists(atPath: $0.path) }
        if Bundle.main.bundleURL.pathExtension == "app" { excluded.append(Bundle.main.bundleURL) }
        for folder in excluded {
            var relationship = FileManager.URLRelationship.other
            try fm.getRelationship(&relationship, ofDirectoryAt: directory(folder), toItemAt: parent)
            guard relationship == .other else { throw Problem("请选择文献库和程序以外的新目录") }
        }
        return target
    }

    init(root: URL, create: Bool = true, validatingBackup: Bool = false, inspecting: Bool = false) throws {
        if create && !validatingBackup { try fm.createDirectory(at: root, withIntermediateDirectories: true) }
        self.root = try Self.directory(root)
        if !create {
            guard try self.root.resourceValues(forKeys: [.volumeIsLocalKey]).volumeIsLocal == true else {
                throw Problem("请选择本机文献库")
            }
        }
        let path = self.root.appendingPathComponent("library.sqlite").path
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW | (create && !validatingBackup ? SQLITE_OPEN_CREATE : 0)
        guard sqlite3_open_v2(path, &handle, flags, nil) == SQLITE_OK, let handle else {
            sqlite3_close(handle)
            throw Problem("无法打开文献库，请检查文件和读写权限。")
        }
        db = handle
        openedIdentity = try? LibraryLocation.libraryIdentity(self.root)
        sqlite3_busy_timeout(db, inspecting ? 0 : 3000)
        try run("PRAGMA trusted_schema = OFF")
        try run("PRAGMA foreign_keys = ON")
        let version = try run("PRAGMA user_version").first?["user_version"] as? Int
        if !create {
            guard version == 1, sqlite3_db_readonly(db, "main") == 0,
                  try run("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('papers','projects')").count == 2
            else { throw Problem("此目录不是可读写的 RefShelf 文献库") }
            try checkFilesDirectory()
            if inspecting { return } // Never upgrade or create files during uninstall review.
        }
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
        if try run("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('reference_queue','metadata_batches')").count != 2 {
            if version == 1, try !run("SELECT 1 FROM papers LIMIT 1").isEmpty {
                try snapshotBeforeUpgrade("import")
            }
            try run("BEGIN IMMEDIATE")
            do {
                try run("CREATE TABLE IF NOT EXISTS reference_queue(token TEXT PRIMARY KEY, payload TEXT NOT NULL)")
                try run("""
                    CREATE TABLE IF NOT EXISTS metadata_batches(
                        batch TEXT PRIMARY KEY, actor TEXT NOT NULL, created REAL NOT NULL,
                        changes TEXT NOT NULL, undone REAL)
                    """)
                try run("""
                    CREATE TABLE IF NOT EXISTS reference_keys(
                        id TEXT PRIMARY KEY REFERENCES papers(id), original TEXT NOT NULL, proposed TEXT NOT NULL,
                        actor TEXT NOT NULL, created REAL NOT NULL, version INTEGER NOT NULL, undo_version INTEGER, undone REAL)
                    """)
                try run("COMMIT")
            } catch { _ = try? run("ROLLBACK"); throw error }
        }
        if create { try fm.createDirectory(at: files, withIntermediateDirectories: true) }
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

    func snapshotBeforeUpgrade(_ feature: String) throws {
        let backup = root.appendingPathComponent("library.sqlite-before-\(feature)-" + UUID().uuidString)
        try run("VACUUM INTO ?", [backup.path])
    }

    // sqlite3_interrupt is safe from the Agent cancellation queue.
    func interruptRead() { sqlite3_interrupt(db) }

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
        var papers = try run("""
            SELECT id,hash,key,pages,created,version,trashed,json_remove(data,'$.evidence','$.fieldRevisions') AS data
            FROM papers ORDER BY created DESC, id
            """).map(paper)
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
                    let versions = papers[i]["versions"] as? [String] ?? []
                    let others = group.compactMap { papers[$0]["id"] as? String }.filter {
                        (merged[$0] ?? $0) != (merged[id] ?? id) && !versions.contains($0)
                    }
                    if !others.isEmpty { papers[i]["related"] = Array(others.prefix(10)) }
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
        var result: JSON = ["name": root.lastPathComponent, "papers": papers, "pending": try pendingReferences(),
                            "libraryID": libraryID, "projects": projects.compactMap { $0["name"] as? String }]
        if let status = try librarySyncStatus(&papers) {
            result["librarySync"] = status
            result["papers"] = papers
        }
        #if DESKTOP_ONLY
        result["agentEnabled"] = false
        #else
        result["agentEnabled"] = true
        #endif
        result["undoBatch"] = try run("SELECT batch FROM metadata_batches WHERE actor='desktop:metadata' AND undone IS NULL ORDER BY rowid DESC LIMIT 1").first?["batch"]
        return result
    }

    func addProject(_ name: String) throws {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !name.contains("\0") else { throw Problem("请填写项目名称") }
        guard name.unicodeScalars.count <= 1000 else { throw Problem("项目名称不能超过 1000 个字符。") }
        try run("INSERT OR IGNORE INTO projects(name) VALUES (?)", [name])
    }

    func encode(_ metadata: JSON) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: metadata), as: UTF8.self)
    }

    // JSONSerialization bridges true and false to NSNumber as well.
    func jsonInteger(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        return number as? Int
    }

    func validateMarks(_ marks: [JSON], hash: String, pages: Int, sharing: Bool = false) throws {
        func validSegment(_ segment: JSON) -> Bool {
            guard let page = jsonInteger(segment["page"]), page > 0, page <= pages,
                  segment["text"] is String, let boxes = segment["boxes"] as? [[NSNumber]] else { return false }
            return boxes.allSatisfy { values in
                guard values.count == 4, values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() }) else { return false }
                let box = values.map(\.doubleValue)
                return box.allSatisfy(\.isFinite) && box[0] >= 0 && box[1] >= 0 &&
                    box[2] > 0 && box[3] > 0 && box[0] + box[2] <= 1.0001 && box[1] + box[3] <= 1.0001
            }
        }
        var markIDs = Set<String>()
        for mark in marks {
            guard let markID = mark["id"] as? String, !markID.isEmpty, markIDs.insert(markID).inserted,
                  mark["hash"] as? String == hash, mark["note"] is String, mark["translation"] is String,
                  validSegment(mark), mark["segments"] == nil || (mark["segments"] as? [JSON])?.allSatisfy(validSegment) == true
            else { throw Problem("批注与附件或页码不匹配") }
            if sharing {
                guard Set(mark.keys).isSubset(of: ["id","hash","text","page","boxes","note","translation","segments"]),
                      (mark["segments"] as? [JSON] ?? []).allSatisfy({ $0.count == 3 })
                else { throw Problem("批注含有无法共享的字段") }
            }
        }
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
        let metadataWrite = actor == "desktop:metadata" || actor == "desktop:undoMetadata"
        let source = actor == "desktop:import" || metadataWrite ? input : current
        var data = source.filter { referenceFields.contains($0.key) }
        data["favorite"] = favorite
        data["marks"] = marks
        for field in ["title", "authors", "year", "doi", "journal"] {
            guard let value = input[field] as? String else { throw Problem("书目字段不完整") }
            data[field] = value.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard data["title"] as? String != "" else { throw Problem("请填写题名") }
        data["needsReview"] = source["needsReview"] as? Bool ?? false
        // Compatibility saves and conflict resolution must also invalidate an older undo.
        if !metadataWrite {
            for field in metadataFields where data[field] as? String != current[field] as? String {
                var sources = data["fieldSources"] as? [String:String] ?? [:]
                var revisions = data["fieldRevisions"] as? [String:Int] ?? [:]
                var evidence = data["evidence"] as? JSON ?? [:]
                sources[field] = actor == "desktop" ? (data[field] as? String == "" ? "cleared" : "manual") : actor
                revisions[field] = version + 1
                revisions["confirmed"] = version + 1
                evidence[field] = nil
                data["confirmed"] = false
                data["fieldSources"] = sources
                data["fieldRevisions"] = revisions
                data["evidence"] = evidence
            }
        }
        data["tags"] = Array(Set(tags.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })).sorted()
        for name in Set(projects) {
            guard try !run("SELECT 1 FROM projects WHERE name = ?", [name]).isEmpty else {
                throw Problem("未找到项目 · " + name)
            }
        }
        data["projects"] = Array(Set(projects)).sorted()
        try validateMarks(marks, hash: hash, pages: pages)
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

    func metadataDetail(_ args: JSON) throws -> JSON {
        guard args["libraryID"] as? String == libraryID, let id = args["id"] as? String else { throw Problem("文献库已切换") }
        var result = try load(id)
        guard result["trashed"] as? Bool == false else { throw Problem("文献已移入废纸篓") }
        result["fieldRevisions"] = nil
        return result
    }

    // Keep the audit independent of annotations, project membership and PDF contents.
    private func metadataState(_ paper: JSON, fields: [String]) -> JSON {
        var state: JSON = ["confirmed": paper["confirmed"] as? Bool ?? false, "needsReview": paper["needsReview"] as? Bool ?? false]
        for key in fields { state[key] = paper[key] as? String ?? "" }
        for key in ["fieldSources", "evidence", "fieldRevisions"] {
            state[key] = (paper[key] as? JSON ?? [:]).filter { fields.contains($0.key) || $0.key == "confirmed" }
        }
        return state
    }

    func saveMetadata(_ args: JSON) throws -> JSON {
        guard let mode = args["mode"] as? String, ["edit","confirm","auto","apply"].contains(mode),
              let items = args["items"] as? [JSON], !items.isEmpty else { throw Problem("无效的题录操作") }
        var results = [JSON](), changes = [JSON]()
        try run("BEGIN IMMEDIATE")
        do {
            for item in items {
                let id = item["id"] as? String ?? ""
                do {
                    guard args["libraryID"] as? String == libraryID, let version = item["version"] as? Int,
                          let hash = item["hash"] as? String, let original = try? load(id),
                          original["trashed"] as? Bool == false, original["version"] as? Int == version,
                          original["hash"] as? String == hash else {
                        results.append(["id":id, "status":"conflict", "message":"文献库、条目或附件已变化，请重新核对。"])
                        continue
                    }
                    let supplied = item["fields"] as? JSON
                    let fields = supplied ?? [:]
                    guard supplied != nil || (mode == "confirm" && item["fields"] == nil),
                          mode != "confirm" || fields.isEmpty, fields.keys.allSatisfy({
                        metadataFields.contains($0) || (mode == "edit" && ["tags","projects"].contains($0))
                    }) else { throw Problem("此字段不可修改") }
                    let confirmed = original["confirmed"] as? Bool == true
                    var paper = original, changed = [String]()
                    var sources = original["fieldSources"] as? [String:String] ?? [:]
                    var evidence = original["evidence"] as? JSON ?? [:]
                    var revisions = original["fieldRevisions"] as? [String:Int] ?? [:]
                    var dirty = false
                    for (key, input) in fields {
                        if key == "tags" || key == "projects" {
                            guard let list = input as? [String] else { throw Problem("标签或项目无效") }
                            if Set(list) != Set(original[key] as? [String] ?? []) { paper[key] = list; dirty = true }
                            continue
                        }
                        guard let raw = input as? String, !raw.contains("\0"), raw.count <= (key == "title" ? 10000 : 4000)
                        else { throw Problem("题录字段无效") }
                        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                        let old = original[key] as? String ?? ""
                        if mode == "auto" {
                            guard newPDFs.contains(id), !confirmed, !value.isEmpty,
                                  sources[key] != "manual", sources[key] != "cleared",
                                  old.isEmpty || (key == "title" && sources[key] == "filename") else { continue }
                        }
                        if !value.isEmpty && ["doi","arxiv","pmid"].contains(key) {
                            guard let normalized = normalizedIdentifier(value, provider:key) else { throw Problem("标识符格式不正确") }
                            value = normalized
                        }
                        guard old != value else { continue }
                        let source = value.isEmpty ? "cleared" : mode == "edit" ? "manual" :
                            (item["fieldSources"] as? [String:String])?[key] ?? ""
                        guard !source.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty, source.utf8.count <= 256,
                              !source.contains("\0") else { throw Problem("题录来源无效") }
                        if mode == "auto", !(source.hasPrefix("pdf.") || source.hasPrefix("xmp.") || source == "ocr") {
                            throw Problem("自动填写只允许使用本机识别结果")
                        }
                        sources[key] = source
                        evidence[key] = nil
                        if mode != "edit", !value.isEmpty, let raw = (item["evidence"] as? JSON)?[key] {
                            guard let location = raw as? JSON, location.keys.allSatisfy({ ["page","box"].contains($0) }),
                                  let page = location["page"] as? Int, page > 0, page <= (original["pages"] as? Int ?? 0)
                            else { throw Problem("证据页码无效") }
                            var checked: JSON = ["page":page]
                            if let rawBox = location["box"] {
                                guard let box = rawBox as? [Double], box.count == 4, box.allSatisfy({ (0...1).contains($0) }),
                                      box[2] > 0, box[3] > 0, box[0]+box[2] <= 1.0001, box[1]+box[3] <= 1.0001
                                else { throw Problem("证据位置无效") }
                                checked["box"] = box
                            }
                            evidence[key] = checked
                        }
                        revisions[key] = version + 1
                        paper[key] = value
                        changed.append(key)
                    }
                    if mode == "confirm" && (!confirmed || original["needsReview"] as? Bool == true) {
                        paper["confirmed"] = true
                        paper["needsReview"] = false
                        revisions["confirmed"] = version + 1
                        dirty = true
                    } else if !changed.isEmpty {
                        paper["confirmed"] = false
                        revisions["confirmed"] = version + 1
                        dirty = true
                    }
                    guard dirty else { results.append(["id":id,"status":"unchanged"]); continue }
                    paper["fieldSources"] = sources
                    paper["fieldRevisions"] = revisions
                    paper["evidence"] = evidence
                    let saved = try save(paper, actor:"desktop:metadata")
                    if mode == "apply" {
                        changes.append(["id":id, "hash":hash, "before":metadataState(original, fields:changed),
                                        "after":metadataState(saved, fields:changed)])
                    }
                    results.append(["id":id, "status":"saved"])
                } catch { results.append(["id":id, "status":"failed", "message":error.localizedDescription]) }
            }
            var report: JSON = ["results":results]
            if !changes.isEmpty {
                let batch = UUID().uuidString
                let payload = String(decoding: try JSONSerialization.data(withJSONObject: changes), as: UTF8.self)
                try run("INSERT INTO metadata_batches(batch,actor,created,changes) VALUES(?,'desktop:metadata',?,?)",
                        [batch, Date().timeIntervalSince1970, payload])
                report["batch"] = batch
            }
            try run("COMMIT")
            return report
        } catch { _ = try? run("ROLLBACK"); throw error }
    }

    func undoMetadata(_ args: JSON) throws -> JSON {
        guard args["libraryID"] as? String == libraryID, let batch = args["batch"] as? String else { throw Problem("文献库已切换") }
        try run("BEGIN IMMEDIATE")
        do {
            guard let raw = try run("SELECT changes FROM metadata_batches WHERE batch=? AND actor='desktop:metadata' AND undone IS NULL", [batch]).first?["changes"] as? String,
                  let changes = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [JSON] else { throw Problem("找不到可撤销的批次") }
            var results = [JSON]()
            for entry in changes {
                guard let id = entry["id"] as? String, let before = entry["before"] as? JSON, let after = entry["after"] as? JSON
                else { throw Problem("撤销记录损坏") }
                guard var paper = try? load(id), paper["trashed"] as? Bool == false,
                      paper["hash"] as? String == entry["hash"] as? String, let version = paper["version"] as? Int else {
                    results.append(["id":id, "status":"conflict", "message":"条目或附件已变化"])
                    continue
                }
                var sources = paper["fieldSources"] as? [String:String] ?? [:]
                var evidence = paper["evidence"] as? JSON ?? [:]
                var revisions = paper["fieldRevisions"] as? [String:Int] ?? [:]
                let applied = after["fieldRevisions"] as? [String:Int] ?? [:]
                let fields = metadataFields.filter { after[$0] != nil }
                var skipped = [String]()
                for key in fields {
                    guard revisions[key] != nil, revisions[key] == applied[key],
                          paper[key] as? String == after[key] as? String,
                          sources[key] == (after["fieldSources"] as? [String:String])?[key],
                          (evidence[key] as? NSDictionary) == ((after["evidence"] as? JSON)?[key] as? NSDictionary) else {
                        skipped.append(key)
                        continue
                    }
                    paper[key] = before[key]
                    sources[key] = (before["fieldSources"] as? [String:String])?[key]
                    evidence[key] = (before["evidence"] as? JSON)?[key]
                    revisions[key] = version + 1
                }
                let changed = skipped.count < fields.count
                if changed {
                    if skipped.isEmpty && revisions["confirmed"] == applied["confirmed"] &&
                        paper["confirmed"] as? Bool == after["confirmed"] as? Bool &&
                        paper["needsReview"] as? Bool == after["needsReview"] as? Bool {
                        paper["confirmed"] = before["confirmed"]
                        paper["needsReview"] = before["needsReview"]
                        revisions["confirmed"] = version + 1
                    }
                    paper["fieldSources"] = sources
                    paper["fieldRevisions"] = revisions
                    paper["evidence"] = evidence
                    _ = try save(paper, actor:"desktop:undoMetadata")
                }
                var status: JSON = ["id":id, "status":changed ? "saved" : "conflict"]
                if !skipped.isEmpty { status["message"] = "已保留后续修改 · " + skipped.joined(separator:"、") }
                results.append(status)
            }
            try run("UPDATE metadata_batches SET undone=? WHERE batch=?", [Date().timeIntervalSince1970,batch])
            try run("COMMIT")
            return ["results":results]
        } catch { _ = try? run("ROLLBACK"); throw error }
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

    // A ticket belongs to this connection only. SQLite stores just the shared ancestor.
    private struct SyncRevision: Equatable {
        let number: Int
        let digest: String
        static let empty = Self(number: 0, digest: "")
    }

    private struct SyncTicket {
        let token = UUID().uuidString
        let id, key, hash: String
        let version, pages: Int
        let directory: URL
        let identity: String
        let anchor: SyncRevision
        var head = SyncRevision.empty
        var prefix: String { "refshelf-marks-\(id.lowercased())-" }
        static let limit = 8 * 1024 * 1024
    }

    private func syncAnchor(_ id: String) throws -> SyncRevision {
        guard let row = try run("SELECT revision,digest FROM sync_marks WHERE id=?", [id]).first else { return .empty }
        guard let number = row["revision"] as? Int, number > 0, let digest = row["digest"] as? String
        else { throw Problem("本机同步记录损坏") }
        return SyncRevision(number: number, digest: digest)
    }

    func syncBytes(_ url: URL, limit: Int, range: Range<Int>? = nil) throws -> Data {
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK)
        guard fd >= 0 else { throw Problem("无法读取共享文件，请检查权限或文件链接。") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat(), current = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
              info.st_size > 0, info.st_size <= limit else { throw Problem("文件大小或类型无效，请检查原件和共享目录。") }
        if let range { try file.seek(toOffset: UInt64(range.lowerBound)) }
        guard let bytes = try file.read(upToCount: range?.count ?? (limit + 1)),
              bytes.count == (range?.count ?? Int(info.st_size)),
              lstat(url.path, &current) == 0, info.st_dev == current.st_dev, info.st_ino == current.st_ino,
              info.st_size == current.st_size, info.st_mtimespec.tv_sec == current.st_mtimespec.tv_sec,
              info.st_mtimespec.tv_nsec == current.st_mtimespec.tv_nsec
        else { throw Problem("共享记录必须是 \(limit / 1024 / 1024) MiB 以内的普通文件") }
        return bytes
    }

    private func syncHistory(_ ticket: SyncTicket) throws -> (base: [JSON], remote: [JSON], head: SyncRevision) {
        let folder = ticket.directory
        let invalid = Problem("共享记录不完整或与本篇不符，请核对目录和历史版本。")
        guard try LibraryLocation.identity(folder, directory: true) == ticket.identity else { throw invalid }
        var revisions = [Int]()
        for name in try fm.contentsOfDirectory(atPath: folder.path) where name.lowercased().hasPrefix(ticket.prefix) {
            guard let n = Int(name.dropFirst(ticket.prefix.count).dropLast(5)), n > 0, n < Int.max,
                  name == "\(ticket.prefix)\(n).json" else { throw invalid }
            if n >= ticket.anchor.number { revisions.append(n) }
        }
        var base = [JSON](), remote = [JSON]()
        var head = SyncRevision.empty
        for n in revisions.sorted() {
            let anchored = n == ticket.anchor.number
            guard n == head.number + 1 || anchored else { throw invalid }
            let bytes = try syncBytes(folder.appendingPathComponent("\(ticket.prefix)\(n).json"), limit: SyncTicket.limit)
            let revision = SyncRevision(number: n, digest: digest(bytes))
            guard let text = String(data: bytes, encoding: .utf8), !bytes.contains(0),
                  try !run("SELECT 1 WHERE json_valid(?)", [text]).isEmpty,
                  let record = try JSONSerialization.jsonObject(with: bytes) as? JSON, record.count == 7,
                  jsonInteger(record["schema"]) == 1, jsonInteger(record["revision"]) == n,
                  record["id"] as? String == ticket.id, record["hash"] as? String == ticket.hash,
                  record["key"] as? String == ticket.key, let parent = record["parent"] as? String,
                  anchored ? revision == ticket.anchor : parent == head.digest,
                  let marks = record["marks"] as? [JSON] else { throw invalid }
            try validateMarks(marks, hash: ticket.hash, pages: ticket.pages, sharing: true)
            if anchored { base = marks }
            remote = marks
            head = revision
        }
        guard head.number >= ticket.anchor.number else { throw invalid }
        return (base, remote, head)
    }

    func cancelSync() { pendingSync = nil; pendingLibrarySync = nil }

    func verifySyncPDF(_ id: String) throws {
        // A replacement can preserve the modification time used by the reader cache.
        verified[id] = nil
        _ = try file(id)
    }

    func syncOpen(_ args: JSON, directory: URL) throws -> JSON {
        cancelSync()
        guard Set(args.keys).isSubset(of: ["op","libraryID","id","hash","version"]),
              let id = args["id"] as? String, UUID(uuidString: id) != nil else { throw Problem("同步参数无效") }
        let paper = try metadataDetail(args)
        guard let version = paper["version"] as? Int, jsonInteger(args["version"]) == version,
              let hash = paper["hash"] as? String, args["hash"] as? String == hash,
              let key = paper["key"] as? String, let pages = paper["pages"] as? Int, pages > 0,
              let marks = paper["marks"] as? [JSON] else { throw Problem("文献已变化，请重新打开。") }
        try validateMarks(marks, hash: hash, pages: pages, sharing: true)
        try verifySyncPDF(id)
        let identity = try LibraryLocation.identity(directory, directory: true)
        let folder = try Self.directory(directory)
        var relationship = FileManager.URLRelationship.other
        try fm.getRelationship(&relationship, ofDirectoryAt: root, toItemAt: folder)
        guard relationship == .other else { throw Problem("请选择文献库以外的共享目录") }
        if try run("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_marks'").isEmpty {
            try snapshotBeforeUpgrade("sync")
            try run("CREATE TABLE IF NOT EXISTS sync_marks(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,digest TEXT NOT NULL)")
        }
        var ticket = SyncTicket(id: id, key: key, hash: hash, version: version, pages: pages,
                                directory: folder, identity: identity, anchor: try syncAnchor(id))
        let history = try syncHistory(ticket)
        ticket.head = history.head
        pendingSync = ticket
        return ["ticket": ticket.token, "base": history.base, "remote": history.remote]
    }

    private func checkSyncTicket(_ ticket: SyncTicket) throws {
        guard try syncAnchor(ticket.id) == ticket.anchor,
              try !run("SELECT 1 FROM papers WHERE id=? AND key=? AND hash=? AND version=? AND trashed=0",
                       [ticket.id, ticket.key, ticket.hash, ticket.version]).isEmpty
        else { throw Problem("本机文献已变化，请重新同步。") }
    }

    private func publishMarks(_ marks: [JSON], _ ticket: SyncTicket) throws -> SyncRevision {
        let n = ticket.head.number + 1
        let record: JSON = ["schema": 1, "id": ticket.id, "key": ticket.key, "hash": ticket.hash,
                            "revision": n, "parent": ticket.head.digest, "marks": marks]
        let bytes = try JSONSerialization.data(withJSONObject: record)
        guard bytes.count <= SyncTicket.limit else { throw Problem("本篇批注超过 8 MiB，无法共享。") }
        try publishSync(bytes, directory: ticket.directory, identity: ticket.identity, name: "\(ticket.prefix)\(n).json") {
            try checkSyncTicket(ticket)
        }
        return SyncRevision(number: n, digest: digest(bytes))
    }

    func publishSync(_ bytes: Data, directory: URL, identity: String, name: String,
                     replacingBadPart: String? = nil, check: () throws -> Void) throws {
        let folder = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY)
        guard folder >= 0 else { throw Problem("共享目录不可用") }
        defer { close(folder) }
        guard try LibraryLocation.identity(directory, directory: true) == identity
        else { throw Problem("共享目录已变化，请重新选择。") }
        let temporary = ".refshelf-" + UUID().uuidString + ".tmp"
        let fd = openat(folder, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw Problem("无法写入共享目录") }
        defer { unlinkat(folder, temporary, 0) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try file.write(contentsOf: bytes)
        try file.synchronize()
        try file.close()
        try check()
        if let replacingBadPart {
            guard name.hasSuffix(".part"), try LibraryLocation.identity(directory, directory: true) == identity,
                  try LibraryLocation.identity(directory.appendingPathComponent(name), directory: false) == replacingBadPart,
                  unlinkat(folder, name, 0) == 0 else { throw staleLibrary }
        }
        guard try LibraryLocation.identity(directory, directory: true) == identity,
              renameatx_np(folder, temporary, folder, name, UInt32(RENAME_EXCL)) == 0
        else { throw Problem("无法独占写入共享记录，请检查目录或重新同步。") }
    }

    func syncCommit(_ args: JSON) throws -> JSON {
        let stale = Problem("文献或共享目录已变化，请重新同步。")
        let request = pendingSync
        cancelSync()
        guard let ticket = request, args["ticket"] as? String == ticket.token, args["libraryID"] as? String == libraryID,
              Set(args.keys).isSubset(of: ["op","libraryID","ticket","marks"]), let marks = args["marks"] as? [JSON]
        else { throw stale }
        try validateMarks(marks, hash: ticket.hash, pages: ticket.pages, sharing: true)
        try checkSyncTicket(ticket)
        try verifySyncPDF(ticket.id)
        let history = try syncHistory(ticket)
        guard history.head == ticket.head, let local = try load(ticket.id)["marks"] as? [JSON] else { throw stale }
        let changed = !(marks as NSArray).isEqual(to: local)
        let published = !(marks as NSArray).isEqual(to: history.remote)
        let head = try published ? publishMarks(marks, ticket) : ticket.head
        try run("BEGIN IMMEDIATE")
        do {
            try checkSyncTicket(ticket)
            if changed {
                let data = String(decoding: try JSONSerialization.data(withJSONObject: marks), as: UTF8.self)
                try run("""
                    UPDATE papers SET data=json_set(data,'$.marks',json(?)),version=version+1,actor='desktop:sync'
                    WHERE id=?
                    """, [data, ticket.id])
            }
            if head != ticket.anchor {
                try run("INSERT OR REPLACE INTO sync_marks(id,revision,digest) VALUES(?,?,?)", [ticket.id, head.number, head.digest])
            }
            try run("COMMIT")
        } catch { _ = try? run("ROLLBACK"); throw error }
        return ["changed": changed, "published": published]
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

    func attachmentDigest(_ id: String, verify: Bool = false) throws -> String {
        guard UUID(uuidString: id) != nil else { throw Problem("未找到这篇文献") }
        try checkFilesDirectory()
        let file = files.appendingPathComponent(id + ".pdf")
        var info = stat()
        guard lstat(file.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              fm.isReadableFile(atPath:file.path) else {
            throw Problem("原件不可用，书目和笔记已保留。请检查访问权限或从备份恢复附件。")
        }
        // A replacement can retain mtime. Cache the observed digest, never a verdict about the database.
        let stamp = "\(info.st_dev):\(info.st_ino):\(info.st_size):" +
            "\(info.st_mtimespec.tv_sec):\(info.st_mtimespec.tv_nsec):\(info.st_ctimespec.tv_sec):\(info.st_ctimespec.tv_nsec)"
        if !verify, let cached = verified[id], cached.stamp == stamp { return cached.digest }
        let hash = try digest(Data(contentsOf:file, options:.mappedIfSafe))
        verified[id] = (stamp, hash)
        return hash
    }

    func file(_ id: String, verify: Bool = false) throws -> URL {
        guard let hash = try run("SELECT hash FROM papers WHERE id = ? AND pages>0", [id]).first?["hash"] as? String
        else { throw Problem("未找到这篇文献") }
        guard try attachmentDigest(id, verify:verify) == hash else {
            throw Problem("附件已被替换，无法核对原页。请恢复原件。")
        }
        return files.appendingPathComponent(id + ".pdf")
    }

    func importPDFs(_ urls: [URL], project: String?, versionOf: String? = nil) throws -> JSON {
        if let versionOf {
            guard urls.count == 1, urls[0].pathExtension.lowercased() == "pdf",
                  try urls[0].resourceValues(forKeys:[.isRegularFileKey]).isRegularFile == true,
                  try load(versionOf)["trashed"] as? Bool == false else { throw Problem("请选择一份新版 PDF") }
        }
        failedImports.removeAll()
        return try collect(urls, project: project, versionOf: versionOf)
    }

    func retryImport(_ token: String) throws -> JSON {
        guard let item = failedImports[token] else { throw Problem("请重新选择文件") }
        let report = try collect([item.url], project: item.project, versionOf: item.versionOf)
        failedImports[token] = nil
        return report
    }

    private func collect(_ urls: [URL], project: String?, versionOf: String?) throws -> JSON {
        if let project, try run("SELECT 1 FROM projects WHERE name = ?", [project]).isEmpty {
            throw Problem("未找到项目 · " + project)
        }
        var ids = [String](), newIDs = [String](), duplicates = 0, errors: [JSON] = []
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
                    let (id, added) = try ingest(url, project: project, versionOf: versionOf)
                    if added { newIDs.append(id); newPDFs.insert(id) } else { duplicates += 1 }
                    if !ids.contains(id) { ids.append(id) }
                }
            } catch {
                let token = UUID().uuidString
                failedImports[token] = (url, project, versionOf)
                errors.append(["message": url.lastPathComponent + " · " + error.localizedDescription, "token": token])
            }
        }
        for url in urls { autoreleasepool { visit(url) } }
        if ids.isEmpty && errors.isEmpty { errors.append(["message": "没有找到可收录的 PDF"]) }
        return ["added": newIDs.count, "duplicates": duplicates, "errors": errors, "ids": ids, "newIDs": newIDs]
    }

    private func ingest(_ url: URL, project: String?, versionOf: String?) throws -> (String, Bool) {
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
            return (id, false)
        }
        let pdf = try inspectPDF(url, project: project, bytes: bytes, registrationOnly: true)
        let id = UUID().uuidString
        if let versionOf {
            try run("BEGIN IMMEDIATE")
            var written = false
            do {
                try insertPDF(pdf, id: id, actor: "desktop", versionOf: versionOf)
                written = true
                try linkVersion(id, to: versionOf)
                try run("COMMIT")
            } catch {
                _ = try? run("ROLLBACK")
                if written { discardUncommittedPDF(id) }
                throw error
            }
        } else {
            try insertPDF(pdf, id: id, actor: "desktop")
        }
        return (id, true)
    }

    func linkVersion(_ id: String, to parent: String) throws {
        var paper = try load(parent)
        guard paper["trashed"] as? Bool == false, id != parent else { throw Problem("原条目已变化") }
        var links = paper["versions"] as? [String] ?? []
        if !links.contains(id) {
            links.append(id)
            paper["versions"] = links
            _ = try save(paper, actor: "desktop:import")
        }
    }

    func inspectPDF(_ url: URL, project: String?, reservedKeys: Set<String> = [], bytes supplied: Data? = nil,
                    registrationOnly: Bool = false) throws -> ImportPDF {
        if let project, try run("SELECT 1 FROM projects WHERE name = ?", [project]).isEmpty {
            throw Problem("未找到项目 · " + project)
        }
        let bytes = try supplied ?? Data(contentsOf: url)
        let hash = digest(bytes)
        guard let pdf = PDFDocument(data: bytes) else { throw Problem("无法解析 PDF，请检查文件。") }
        guard !pdf.isLocked else { throw Problem("请先解除 PDF 密码保护，再重新导入。") }
        guard pdf.pageCount > 0 else { throw Problem("未找到可读页面") }
        let attributes = pdf.documentAttributes
        let stemName = url.deletingPathExtension().lastPathComponent.trimmingCharacters(in:.whitespacesAndNewlines)
        let filename = stemName.isEmpty ? url.lastPathComponent : stemName
        func attribute(_ key: PDFDocumentAttribute) -> String {
            let text = (attributes?[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let noise = #"(?i)^(?:untitled\b|unknown$|anonymous$|none$|default$|admin(?:istrator)?$|user$|无标题|未命名|document\d*$|microsoft®? (?:word|office|powerpoint)|adobe (?:acrobat|pdf|distiller)|acrobat\b|pdfcreator|pdftex|pdflatex|latex\b|libreoffice|openoffice|ghostscript|quartz\b|scanner\b|file:|https?:|[a-z]:[\\/]|[/\\]|~/)|\\|\.(?:pdf|docx?|tex|pptx?)$"#
            return text.range(of: noise, options:.regularExpression) == nil ? text : ""
        }
        var title = attribute(.titleAttribute)
        if title.trimmingCharacters(in: CharacterSet(charactersIn: "*∗†")).caseInsensitiveCompare(filename) == .orderedSame {
            title = ""
        }
        let authors = attribute(.authorAttribute)
        // Desktop uses attributes for the stable key only. PDF.js compares them with XMP and page evidence after registration.
        let subject = registrationOnly ? "" : attributes?[PDFDocumentAttribute.subjectAttribute] as? String ?? ""
        var candidates = Set<String>()
        let explicit = registrationOnly ? nil : normalizedIdentifier(attributes?["doi"] as? String ?? "", provider: "doi")
        if let explicit { candidates.insert(explicit) }
        if let first = subject.range(of: #"(?i)^\s*(?:doi:\s*|https?://doi\.org/)?10\.\d{4,9}/\S+"#, options:.regularExpression),
           let id = normalizedIdentifier(String(subject[first]), provider:"doi") { candidates.insert(id) }
        let doi = candidates.count == 1 && subject.components(separatedBy: "10.").count <= 2 ? candidates.first ?? "" : ""
        var year = ""
        var journal = ""
        // Some publishers put the journal, volume, issue and publication date in Subject.
        let citation = #"(?i)^doi:\s*\S+\s+([^,\n]+),\s*\d+,\s*[^,\n]+,\s*(?:\d{1,2}[-/]\d{1,2}[-/])?((?:19|20)\d{2})\b"#
        if let match = try NSRegularExpression(pattern: citation).firstMatch(in: subject, range: NSRange(subject.startIndex..., in: subject)),
           let name = Range(match.range(at: 1), in: subject), let date = Range(match.range(at: 2), in: subject) {
            journal = String(subject[name])
            year = String(subject[date])
        }
        var fieldSources = ["title": registrationOnly || title.isEmpty ? "filename" : "pdf.title"]
        if !registrationOnly && !authors.isEmpty { fieldSources["authors"] = "pdf.author" }
        if !doi.isEmpty { fieldSources["doi"] = explicit != nil ? "pdf.doi" : "pdf.subject" }
        if !year.isEmpty { fieldSources["year"] = "pdf.subject" }
        if !journal.isEmpty { fieldSources["journal"] = "pdf.subject" }
        let metadata: JSON = [
            "title": registrationOnly || title.isEmpty ? filename : title, "authors": registrationOnly ? "" : authors, "year": year,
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

    func insertPDF(_ pdf: ImportPDF, id: String, actor: String, versionOf: String? = nil) throws {
        guard UUID(uuidString: id) != nil, pdf.pages > 0, digest(pdf.bytes) == pdf.hash,
              !actor.isEmpty, !actor.contains("\0") else { throw Problem("PDF 导入数据无效") }
        try checkPendingHash(pdf.hash, for: id)
        guard try run("SELECT 1 FROM papers WHERE hash = ? OR id = ?", [pdf.hash, id]).isEmpty else {
            throw Problem("这篇文献已在文献库中")
        }
        guard try run("SELECT 1 FROM papers WHERE key = ?", [pdf.key]).isEmpty else {
            throw Problem("引用键已被使用")
        }
        var metadata = pdf.metadata
        metadata["fieldSources"] = pdf.fieldSources
        if let versionOf { metadata["versions"] = [versionOf] }
        let encoded = try encode(metadata)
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

    func backup(to url: URL, progress: (String) -> Void = { _ in }) throws {
        let parent = try Self.directory(url.deletingLastPathComponent())
        var relationship = FileManager.URLRelationship.other
        try fm.getRelationship(&relationship, ofDirectoryAt: root, toItemAt: parent)
        guard relationship == .other, !fm.fileExists(atPath: url.path) else {
            throw Problem("请选择文献库以外的新目录，已有备份不会被覆盖。")
        }
        let staging = parent.appendingPathComponent("." + UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: staging, withIntermediateDirectories: false)
        do {
            progress("复制文献库")
            try run("VACUUM INTO ?", [staging.appendingPathComponent("library.sqlite").path])
            progress("校验数据库")
            let backup = try Library(root: staging, validatingBackup: true)
            let count = "SELECT count(*) AS n FROM papers"
            guard try run(count).first?["n"] as? Int == backup.run(count).first?["n"] as? Int
            else { throw Problem("副本条目数量不一致") }
            let rows = try backup.run("SELECT id FROM papers WHERE pages != 0 OR hash != ('ref:' || id)")
            for (index, row) in rows.enumerated() {
                if index % 20 == 0 { progress("复制并校验附件 \(index + 1)/\(rows.count)") }
                guard let id = row["id"] as? String else { throw Problem("条目标识损坏") }
                let source = try file(id)
                try fm.copyItem(at: source, to: backup.files.appendingPathComponent(source.lastPathComponent))
                _ = try backup.file(id)
            }
            guard renamex_np(staging.path, url.path, UInt32(RENAME_EXCL)) == 0 else {
                throw Problem("无法保存副本，请检查目标是否已存在或空间不足。")
            }
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }

    static func restore(from source: URL, to destination: URL) throws {
        let fm = FileManager.default
        _ = try LibraryLocation.identity(source, directory: true)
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
                guard fstat(descriptor, &opened) == 0, opened.st_mode & S_IFMT == S_IFREG, opened.st_nlink == 1,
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
            let rows = try restored.run("SELECT id,hash,pages FROM papers WHERE pages != 0 OR hash != ('ref:' || id)")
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
                guard let pages = row["pages"] as? Int, pages > 0, let file = try? restored.file(id),
                      let pdf = PDFDocument(url: file), !pdf.isLocked, pdf.pageCount == pages
                else { throw Problem("备份附件校验失败") }
                return name
            })
            let actual = try Set(fm.contentsOfDirectory(atPath: sourceFiles.path).filter { $0 != ".DS_Store" })
            guard actual == expected else { throw Problem("备份包含未知附件") }
            try restored.detachSync()
            guard renamex_np(staging.path, target.path, UInt32(RENAME_EXCL)) == 0 else {
                throw Problem("无法保存恢复副本，请检查目标位置。")
            }
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }
}
