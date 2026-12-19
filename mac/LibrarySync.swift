import Foundation

private let invalidHistory = Problem("整库同步记录无效或不连续，请核对共享目录和历史版本。")
let staleLibrary = Problem("文献库或共享历史已变化，请重新同步。")
private let wrongPaper = Problem("文献身份、引用键或 PDF 版本不一致，已停止同步。")
private let libraryPrefix = "refshelf-library-"
private let batchLimit = 64 * 1024 * 1024
private let columns: Set<String> = ["id", "key", "hash", "pages", "created", "trashed"]
private let sharedFields = Set(referenceFields + metadataFields + ["favorite","needsReview","tags","projects","marks"])
    .subtracting(["fieldRevisions"])

// JSONSerialization can choose NSDecimalNumber for long coordinates. Match the
// double produced by JSON.parse, including when bridging a preview to WebKit.
private func bridgeNumber(_ value: Any) -> Any {
    if let decimal = value as? NSDecimalNumber { return Double(decimal.stringValue) ?? decimal.doubleValue }
    if let row = value as? JSON { return row.mapValues(bridgeNumber) }
    if let list = value as? [Any] { return list.map(bridgeNumber) }
    return value
}

private struct LibraryHead: Equatable {
    var pair = "", revision = 0, digest = ""
}

struct LibrarySyncTicket {
    let token = UUID().uuidString
    let directory: URL
    let identity: String
    fileprivate let anchor: LibraryHead
    fileprivate let generation: Int
    fileprivate var head = LibraryHead()
    fileprivate(set) var local = [String: JSON]()
    fileprivate var remote = [String: JSON]()
    fileprivate var localProjects = Set<String>()
    fileprivate var remoteProjects = Set<String>()
    var pdfJobs: [String: PDFJob]?
    var completedPDFs = [String:PDFJob]()
    var libraryIdentity = ""
    var receiving = false
    var dav: WebDAV?
    var enabled = false
}

private func wantsPDFs(_ args: JSON) throws -> Bool {
    guard let value = args["pdfs"] else { return false }
    guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw staleLibrary }
    return flag.boolValue
}

private func uniqueNames(_ value: Any?, limit: Int = 1000) throws -> Set<String> {
    guard let list = value as? [String], Set(list).count == list.count,
          list.allSatisfy({ !$0.isEmpty && $0.unicodeScalars.count <= limit && $0 == $0.trimmingCharacters(in: .whitespacesAndNewlines) && !$0.contains("\0") })
    else { throw invalidHistory }
    return Set(list)
}

// Windows can already store a corrected line of up to 100,000 UTF-8 bytes.
private func validCorrection(_ text: String) -> Bool {
    !text.isEmpty && !text.contains("\0") && text.utf8.count <= 100_000
}

private func validBox(_ value: Any?) -> Bool {
    guard let box = value as? [NSNumber], box.count == 4,
          box.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() && (0...1).contains($0.doubleValue) }) else { return false }
    let b = box.map(\.doubleValue)
    return b[2] > 0 && b[3] > 0 && b[0]+b[2] <= 1.0001 && b[1]+b[3] <= 1.0001
}

private func validLink(_ text: String) -> Bool {
    guard !text.contains("\0") else { return false }
    if text.isEmpty { return true }
    guard let url = URL(string: text), let scheme = url.scheme?.lowercased() else { return false }
    return ["https","http"].contains(scheme) && url.host != nil && url.user == nil && url.password == nil
}

extension Library {
    private func validateItem(_ item: JSON) throws -> String {
        guard Set(item.keys).isSubset(of: columns.union(sharedFields).union(["merge","corrections"])),
              let id = item["id"] as? String, UUID(uuidString: id) != nil,
              let key = item["key"] as? String, validCitationKey(key),
              let hash = item["hash"] as? String, let pages = jsonInteger(item["pages"]), (0...100_000).contains(pages),
              pages == 0 ? hash.isEmpty : hash.utf8.count == 64 && hash.allSatisfy({ $0.isHexDigit && !$0.isUppercase }),
              let created = item["created"] as? NSNumber, CFGetTypeID(created) != CFBooleanGetTypeID(), created.doubleValue.isFinite,
              ["title","authors","year","journal","doi"].allSatisfy({ item[$0] is String }),
              !(item["title"] as! String).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              item["trashed"] != nil, item["favorite"] != nil, let marks = item["marks"] as? [JSON]
        else { throw invalidHistory }
        for f in ["favorite","trashed","needsReview","confirmed"] where item[f] != nil {
            guard let value = item[f] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { throw invalidHistory }
        }
        for f in metadataFields + ["origin","format","referenceID","originalKey","relatedID","url","pdfURL"] where item[f] != nil {
            guard let text = item[f] as? String, !text.contains("\0"),
                  ["url","pdfURL"].contains(f) ? validLink(text) : text.unicodeScalars.count <= 10_000 else { throw invalidHistory }
        }
        for f in ["otherURLs","otherPDFURLs"] where item[f] != nil {
            guard let values = item[f] as? [String], values.allSatisfy(validLink) else { throw invalidHistory }
        }
        guard try uniqueNames(item["projects"]).count <= 1000,
              try uniqueNames(item["tags"], limit: 10_000).count <= 1000 else { throw invalidHistory }
        if item["versions"] != nil {
            guard try uniqueNames(item["versions"]).allSatisfy({ $0 != id && UUID(uuidString: $0) != nil }) else { throw invalidHistory }
        }
        if item["fieldSources"] != nil {
            guard let sources = item["fieldSources"] as? [String:String],
                  sources.allSatisfy({ metadataFields.contains($0.key) && $0.value.unicodeScalars.count <= 256 && !$0.value.contains("\0") }) else { throw invalidHistory }
        }
        if item["evidence"] != nil {
            guard let evidence = item["evidence"] as? [String: JSON] else { throw invalidHistory }
            for (name, location) in evidence {
                guard metadataFields.contains(name), Set(location.keys).isSubset(of: ["page","box"]),
                      let page = jsonInteger(location["page"]), page > 0, page <= pages,
                      location["box"] == nil || validBox(location["box"]) else { throw invalidHistory }
            }
        }
        if item["merge"] != nil {
            guard let merge = item["merge"] as? [String:String], merge.count == 2,
                  let target = merge["target"], target != id, UUID(uuidString: target) != nil,
                  let operation = merge["operation"], operation.unicodeScalars.count <= 1000, !operation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !operation.contains("\0") else { throw invalidHistory }
        }
        if item["corrections"] != nil {
            guard let corrections = item["corrections"] as? [JSON], !corrections.isEmpty else { throw invalidHistory }
            var positions = Set<Data>()
            for c in corrections {
                guard c.count == 4, let page = jsonInteger(c["page"]), page > 0, page <= pages,
                      validBox(c["box"]), let raw = c["raw"] as? String, !raw.isEmpty,
                      let text = c["text"] as? String, validCorrection(text),
                      try positions.insert(JSONSerialization.data(withJSONObject: [page,c["box"]!,raw])).inserted
                else { throw invalidHistory }
            }
        }
        try validateMarks(marks, hash: hash, pages: pages, sharing: true)
        return id
    }

    private func hasTable(_ name: String) throws -> Bool {
        try !run("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", [name]).isEmpty
    }

    private func syncTrigger(_ name: String, _ event: String, _ value: String, project: Bool = false) throws {
        let table = project ? "sync_library_projects(name)" : "sync_library_dirty(id)"
        try run("""
            CREATE TRIGGER IF NOT EXISTS sync_lib_\(name) AFTER \(event) BEGIN
              INSERT INTO \(table) VALUES(\(value)) ON CONFLICT DO NOTHING;
              UPDATE sync_library_state SET generation=generation+1 WHERE singleton=1;
            END
            """)
    }

    func syncCorrectionTriggers() throws {
        guard try hasTable("sync_library_state"), try hasTable("index_corrections") else { return }
        for event in ["insert","update","delete"] {
            try syncTrigger("mac_" + event, "\(event) ON index_corrections", event == "delete" ? "OLD.id" : "NEW.id")
        }
    }

    private func prepareLibrarySync() throws {
        let existing = try run("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('sync_library_state','sync_library_base','sync_library_dirty','sync_library_projects')")
        if existing.count == 4 {
            try syncCorrectionTriggers()
            return
        }
        guard existing.isEmpty else { throw invalidHistory }
        try snapshotBeforeUpgrade("library-sync")
        try run("BEGIN IMMEDIATE")
        do {
            try run("""
                CREATE TABLE sync_library_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                    pair TEXT NOT NULL DEFAULT '',revision INTEGER NOT NULL DEFAULT 0,
                    digest TEXT NOT NULL DEFAULT '',generation INTEGER NOT NULL DEFAULT 0)
                """)
            try run("INSERT INTO sync_library_state(singleton) VALUES(1)")
            try run("CREATE TABLE sync_library_base(id TEXT PRIMARY KEY,data TEXT NOT NULL)")
            try run("CREATE TABLE sync_library_dirty(id TEXT PRIMARY KEY)")
            try run("CREATE TABLE sync_library_projects(name TEXT PRIMARY KEY)")
            try syncTrigger("paper_insert", "INSERT ON papers", "NEW.id")
            try syncTrigger("paper_update", "UPDATE ON papers", "NEW.id")
            try syncTrigger("merge_insert", "INSERT ON paper_merges", "NEW.source_id")
            try syncTrigger("merge_delete", "DELETE ON paper_merges", "OLD.source_id")
            try syncTrigger("project_insert", "INSERT ON projects", "NEW.name", project: true)
            try syncCorrectionTriggers()
            try run("COMMIT")
        } catch { _ = try? run("ROLLBACK"); throw error }
    }

    private func syncState() throws -> (LibraryHead, Int) {
        guard let state = try run("SELECT * FROM sync_library_state WHERE singleton=1").first,
              let pair = state["pair"] as? String, let revision = state["revision"] as? Int,
              let digest = state["digest"] as? String, let generation = state["generation"] as? Int,
              revision == 0 ? pair.isEmpty && digest.isEmpty : revision > 0 && UUID(uuidString: pair) != nil && digest.count == 64
        else { throw invalidHistory }
        return (LibraryHead(pair: pair, revision: revision, digest: digest), generation)
    }

    // Only a staged restore calls this. A detached record supplies local PDF data,
    // never a shared ancestor, until the first reviewed merge replaces it.
    func detachSync() throws {
        if try hasTable("sync_marks") { try run("DELETE FROM sync_marks") }
        guard try hasTable("sync_library_state") else { return }
        _ = try syncState()
        try run("""
            DELETE FROM sync_library_base WHERE id NOT IN (SELECT id FROM papers WHERE pages=0)
              AND json_extract(data,'$.corrections') IS NULL
            """)
        for row in try run("SELECT id FROM sync_library_base") {
            guard let id = row["id"] as? String, let base = try syncBase(id),
                  try localItem(id, base: base, indexed: false) != nil else { throw invalidHistory }
        }
        try run("UPDATE sync_library_state SET pair='',revision=0,digest='',generation=0 WHERE singleton=1")
        try run("DELETE FROM sync_library_dirty")
        try run("DELETE FROM sync_library_projects")
    }

    func librarySyncStatus(_ papers: inout [JSON]) throws -> JSON? {
        guard try hasTable("sync_library_state") else { return nil }
        let paired = try !run("SELECT 1 FROM sync_library_state WHERE singleton=1 AND revision>0").isEmpty
        let missing = Set(try run("""
            SELECT b.id FROM sync_library_base b JOIN papers p ON b.id=p.id
            WHERE p.pages=0 AND json_extract(b.data,'$.pages')>0
            """).compactMap { $0["id"] as? String })
        for i in papers.indices where missing.contains(papers[i]["id"] as? String ?? "") { papers[i]["pendingPDF"] = true }
        let pending = try run(paired
            ? "SELECT (SELECT count(*) FROM sync_library_dirty)+(SELECT count(*) FROM sync_library_projects) AS n"
            : "SELECT (SELECT count(*) FROM papers)+(SELECT count(*) FROM projects) AS n")
        return ["paired":paired, "missing":missing.count, "pending":pending.first!["n"]!]
    }

    func syncBase(_ id: String) throws -> JSON? {
        guard let row = try run("SELECT data FROM sync_library_base WHERE id=?", [id]).first else { return nil }
        guard let data = row["data"] as? String, let item = try JSONSerialization.jsonObject(with: Data(data.utf8)) as? JSON,
              try validateItem(item) == id else { throw invalidHistory }
        return item.mapValues(bridgeNumber)
    }

    func checkPendingHash(_ hash: String, for id: String) throws {
        guard !hash.isEmpty, try hasTable("sync_library_base") else { return }
        if try !run("""
            SELECT 1 FROM papers p JOIN sync_library_base b ON p.id=b.id
            WHERE p.pages=0 AND p.id<>? AND json_extract(b.data,'$.hash')=? LIMIT 1
            """, [id,hash]).isEmpty { throw Problem("此 PDF 属于另一条待补附件的文献，请在原条目添加。") }
    }

    func expectedAttachment(_ id: String, hash: String, pages: Int) throws -> [JSON]? {
        try checkPendingHash(hash, for: id)
        guard try hasTable("sync_library_base"), let item = try syncBase(id), item["hash"] as? String != "" else { return nil }
        guard item["hash"] as? String == hash, item["pages"] as? Int == pages else { throw wrongPaper }
        return item["marks"] as? [JSON]
    }
}

private func checkIdentity(_ previous: JSON, _ next: JSON) throws {
    guard previous["key"] as? String == next["key"] as? String,
          previous["hash"] as? String == "" || (previous["hash"] as? String == next["hash"] as? String &&
            previous["pages"] as? Int == next["pages"] as? Int)
    else { throw wrongPaper }
}

extension Library {
    private func folderRevision(_ ticket: LibrarySyncTicket) throws -> Int {
        let folder = ticket.directory
        guard try LibraryLocation.identity(folder, directory: true) == ticket.identity else { throw staleLibrary }
        let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
            .filter { $0.lowercased().hasPrefix(libraryPrefix) }
        let last = names.count
        guard last >= ticket.anchor.revision,
              names.allSatisfy({ name in
                  guard let n = Int(name.dropFirst(libraryPrefix.count).dropLast(5)) else { return false }
                  return n > 0 && n <= last && name == "\(libraryPrefix)\(n).json"
              }) else { throw invalidHistory }
        return last
    }

    // Compare the anchor with our last accepted bytes before applying new revisions.
    private func libraryHistory(_ ticket: inout LibrarySyncTicket) throws {
        let last = try ticket.dav == nil ? folderRevision(ticket) : Int.max
        ticket.head = ticket.anchor
        if last == 0 { return }
        var batches = Set<UUID>()
        for n in max(1,ticket.anchor.revision)...last {
            let name = "\(libraryPrefix)\(n).json"
            let bytes: Data
            if let dav = ticket.dav {
                guard let data = try dav.get(name, limit: batchLimit) else {
                    guard n != ticket.anchor.revision else { throw invalidHistory }
                    return
                }
                bytes = data
            } else { bytes = try syncBytes(ticket.directory.appendingPathComponent(name), limit: batchLimit) }
            let checksum = digest(bytes)
            if n == ticket.anchor.revision {
                guard checksum == ticket.anchor.digest,
                      let row = try JSONSerialization.jsonObject(with: bytes) as? JSON,
                      let batch = UUID(uuidString: row["batch"] as? String ?? "") else { throw invalidHistory }
                batches.insert(batch)
                continue
            }
            guard let text = String(data: bytes, encoding: .utf8), !bytes.contains(0),
                  try !run("SELECT 1 WHERE json_valid(?)", [text]).isEmpty,
                  let row = try JSONSerialization.jsonObject(with: bytes) as? JSON, row.count == 7,
                  jsonInteger(row["schema"]) == 1, jsonInteger(row["revision"]) == n,
                  let pair = row["pair"] as? String, UUID(uuidString: pair) != nil,
                  n == 1 || pair == ticket.head.pair, row["parent"] as? String == ticket.head.digest,
                  let batch = UUID(uuidString: row["batch"] as? String ?? ""), batches.insert(batch).inserted,
                  let items = row["items"] as? [JSON] else { throw invalidHistory }
            var ids = Set<String>()
            for item in items {
                let id = try validateItem(item)
                guard ids.insert(id).inserted else { throw invalidHistory }
                if let previous = ticket.remote[id] { try checkIdentity(previous, item) }
                ticket.remote[id] = item.mapValues(bridgeNumber)
            }
            ticket.remoteProjects.formUnion(try uniqueNames(row["projects"]))
            ticket.head = LibraryHead(pair: pair, revision: n, digest: checksum)
        }
    }

    private func localItem(_ id: String, base: JSON?, indexed: Bool) throws -> JSON? {
        guard try !run("SELECT 1 FROM papers WHERE id=?", [id]).isEmpty else { return nil }
        var item = try load(id).filter { columns.contains($0.key) || sharedFields.contains($0.key) }
        if let merge = try run("SELECT target_id AS target, operation_id AS operation FROM paper_merges WHERE source_id=?", [id]).first {
            item["merge"] = merge
        }
        if item["pages"] as? Int == 0 {
            for field in ["hash","pages","marks"] where base != nil { item[field] = base?[field] }
        } else {
            try verifySyncPDF(id)
        }
        // Preserve corrections for pages this device has not indexed or segmented identically.
        var corrections = base?["corrections"] as? [JSON] ?? []
        if indexed {
            let rows = try run("""
                SELECT c.page,c.text,b.raw_text AS raw,b.x,b.y,b.w,b.h FROM index_corrections c
                JOIN index_blocks b USING(id,page,ordinal) JOIN index_pages p USING(id,page)
                WHERE c.id=? AND p.hash=? ORDER BY c.page,c.ordinal
                """, [id,item["hash"]!])
            for row in rows {
                let c: JSON = ["page":row["page"]!, "text":row["text"]!, "raw":row["raw"]!,
                               "box":["x","y","w","h"].map { row[$0]! }]
                if let index = corrections.firstIndex(where: { samePosition($0,c) }) { corrections[index] = c }
                else { corrections.append(c) }
            }
        }
        if !corrections.isEmpty { item["corrections"] = corrections }
        _ = try validateItem(item)
        if let base { try checkIdentity(base,item) }
        return item.mapValues(bridgeNumber)
    }

    func checkState(_ ticket: LibrarySyncTicket) throws {
        guard try syncState() == (ticket.anchor, ticket.generation) else { throw staleLibrary }
    }

    func checkTransfer(_ ticket: LibrarySyncTicket) throws {
        try requireDAV(ticket)
        guard try LibraryLocation.libraryIdentity(root) == ticket.libraryIdentity else { throw staleLibrary }
        if ticket.receiving {
            guard try syncState().0 == ticket.head else { throw staleLibrary }
        } else { try checkState(ticket) }
        try checkHead(ticket)
    }

    private func checkHead(_ ticket: LibrarySyncTicket) throws {
        var checked = LibrarySyncTicket(directory: ticket.directory, identity: ticket.identity,
                                        anchor: ticket.anchor, generation: ticket.generation)
        checked.dav = ticket.dav
        try libraryHistory(&checked)
        guard checked.head == ticket.head else { throw staleLibrary }
    }

    func syncLibraryOpen(_ args: JSON, directory: URL) throws -> JSON {
        cancelSync()
        guard Set(args.keys).isSubset(of: ["op","libraryID","pdfs"]), args["libraryID"] as? String == libraryID else { throw staleLibrary }
        let pdfs = try wantsPDFs(args)
        let identity = try LibraryLocation.identity(directory, directory: true)
        let folder = try Self.directory(directory)
        var relationship = FileManager.URLRelationship.other
        try FileManager.default.getRelationship(&relationship, ofDirectoryAt: root, toItemAt: folder)
        guard relationship == .other, directory.path == folder.path else { throw Problem("请选择库外的共享目录，不能使用链接。") }
        return try openSession(directory: folder, identity: identity, pdfs: pdfs)
    }

    func openSession(directory: URL, identity: String, pdfs: Bool, dav: WebDAV? = nil, enabled: Bool = false) throws -> JSON {
        try prepareLibrarySync()
        let (anchor,generation) = try syncState()
        var ticket = LibrarySyncTicket(directory: directory, identity: identity, anchor: anchor, generation: generation)
        ticket.dav = dav
        ticket.enabled = enabled
        try libraryHistory(&ticket)
        let first = anchor.revision == 0
        let indexed = try hasTable("index_corrections")
        let dirty = try run(first ? "SELECT id FROM papers" : "SELECT id FROM sync_library_dirty")
        let ids = Set(dirty.compactMap { $0["id"] as? String }).union(ticket.remote.keys).sorted()
        var bases = [JSON](), common = false
        for id in ids {
            let base = try syncBase(id)
            let item = try localItem(id, base: base, indexed: indexed)
            if let base, !first {
                guard item != nil else { throw invalidHistory }
                bases.append(base)
                if let incoming = ticket.remote[id] { try checkIdentity(base,incoming) }
                else { ticket.remote[id] = base }
            }
            if let item, let incoming = ticket.remote[id] {
                if item["hash"] as? String == "" { try checkIdentity(item,incoming) }
                else { try checkIdentity(incoming,item) }
                if item["hash"] as? String == incoming["hash"] as? String { common = true }
            }
            ticket.local[id] = item
        }
        guard !first || ticket.local.isEmpty || ticket.remote.isEmpty || common else {
            throw Problem("没有共同文献，请选择同源库或空库。")
        }
        ticket.localProjects = Set(try run(first ? "SELECT name FROM projects" : "SELECT name FROM sync_library_projects")
            .compactMap { $0["name"] as? String })
        var response: JSON = ["ticket":ticket.token, "first":first, "creating":ticket.head.revision == 0,
                "local":ids.compactMap { ticket.local[$0] }, "base":bases, "remote":ids.compactMap { ticket.remote[$0] },
                "localProjects":ticket.localProjects.sorted(), "remoteProjects":ticket.remoteProjects.sorted()]
        if pdfs {
            ticket.libraryIdentity = try LibraryLocation.libraryIdentity(root)
            let remote = ticket.remote
            response["pdfs"] = try preparePDFJobs(&ticket, remote: remote)
        }
        try checkState(ticket)
        pendingLibrarySync = ticket
        return response
    }
}

func searchable(_ text: String) -> String {
    text.precomposedStringWithCompatibilityMapping
        .folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: .current)
        .lowercased()
}

private func samePosition(_ a: JSON, _ b: JSON) -> Bool {
    a["page"] as? Int == b["page"] as? Int && a["raw"] as? String == b["raw"] as? String &&
        a["box"] as? [Double] == b["box"] as? [Double]
}

extension Library {
    func writeCorrection(_ id: String, page: Int, ordinal: Int, text: String) throws {
        try run("""
            INSERT INTO index_corrections(id,page,ordinal,text,updated) VALUES(?,?,?,?,?)
            ON CONFLICT(id,page,ordinal) DO UPDATE SET text=excluded.text,updated=excluded.updated
            """, [id,page,ordinal,text,Date().timeIntervalSince1970])
        try run("UPDATE index_blocks SET text=?,search=?,words='[]' WHERE id=? AND page=? AND ordinal=?",
                [text,searchable(text),id,page,ordinal])
        let body = try run("SELECT search FROM index_blocks WHERE id=? AND page=? ORDER BY ordinal", [id,page])
            .compactMap { $0["search"] as? String }.joined(separator: " ")
        try run("DELETE FROM index_fts WHERE id=? AND page=?", [id,page])
        try run("INSERT INTO index_fts(id,page,body) VALUES(?,?,?)", [id,page,body])
    }

    private func applyCorrections(_ id: String, _ corrections: [JSON], restoring: Bool = false) throws {
        for c in corrections {
            guard let page = jsonInteger(c["page"]), page > 0, validBox(c["box"]), let box = c["box"] as? [NSNumber],
                  let raw = c["raw"] as? String, let text = c["text"] as? String, validCorrection(text)
            else { throw invalidHistory }
            let match = try run("""
                SELECT b.ordinal,c.text FROM index_blocks b JOIN index_pages p USING(id,page)
                JOIN papers a ON a.id=p.id AND a.hash=p.hash
                LEFT JOIN index_corrections c ON c.id=b.id AND c.page=b.page AND c.ordinal=b.ordinal
                WHERE b.id=? AND b.page=? AND b.raw_text=? AND abs(b.x-?)<1e-10 AND abs(b.y-?)<1e-10
                  AND abs(b.w-?)<1e-10 AND abs(b.h-?)<1e-10
                """, [id,page,raw] + box.map(\.doubleValue))
            guard match.count == 1, let ordinal = match[0]["ordinal"] as? Int,
                  match[0]["text"] as? String != text, !(restoring && match[0]["text"] is String) else { continue }
            try writeCorrection(id, page: page, ordinal: ordinal, text: text)
        }
    }

    func cleanBeforeIndexing(_ id: String) throws -> Bool {
        try hasTable("sync_library_dirty") && run("SELECT 1 FROM sync_library_dirty WHERE id=?", [id]).isEmpty
    }

    func restoreSyncedCorrections(_ id: String, page: Int, wasClean: Bool) throws {
        guard try hasTable("sync_library_base") else { return }
        if let raw = try run("""
            SELECT json_extract(b.data,'$.corrections') AS edits FROM sync_library_base b
            JOIN papers p ON b.id=p.id AND json_extract(b.data,'$.hash')=p.hash WHERE b.id=?
            """, [id]).first?["edits"] as? String,
           let corrections = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [JSON] {
            try applyCorrections(id, corrections.filter { $0["page"] as? Int == page }, restoring: true)
        }
        // The index replacement holds BEGIN IMMEDIATE. Only undo dirtiness it created.
        if wasClean { try run("DELETE FROM sync_library_dirty WHERE id=?", [id]) }
    }

    private func checkLibraryCommit(_ args: JSON, _ ticket: LibrarySyncTicket) throws -> ([String:JSON], Set<String>, Set<String>) {
        guard ticket.localProjects.allSatisfy({ $0.unicodeScalars.count <= 1000 }) else {
            throw Problem("同步项目名称不能超过 1000 个字符。")
        }
        let projects = try uniqueNames(args["projects"])
        let pushProjects = try uniqueNames(args["pushProjects"])
        let push = try uniqueNames(args["push"])
        guard projects == ticket.localProjects.union(ticket.remoteProjects),
              pushProjects == ticket.localProjects.subtracting(ticket.remoteProjects),
              let items = args["items"] as? [JSON] else { throw staleLibrary }
        var result = [String:JSON](), keys = Set<String>(), hashes = Set<String>(), changed = Set<String>()
        for raw in items {
            let item = raw.mapValues(bridgeNumber)
            let id = try validateItem(item)
            let hash = item["hash"] as! String, key = item["key"] as! String
            let local = ticket.local[id], remote = ticket.remote[id]
            guard result[id] == nil, keys.insert(key).inserted, hash.isEmpty || hashes.insert(hash).inserted,
                  let original = remote ?? local, item["created"] as? Double == original["created"] as? Double,
                  hash == local?["hash"] as? String || hash == remote?["hash"] as? String,
                  try run("SELECT 1 FROM papers WHERE id<>? AND (key=? OR hash=?)", [id,key,hash]).isEmpty
            else { throw wrongPaper }
            if let local { try checkIdentity(local,item) }
            if let remote { try checkIdentity(remote,item) }
            if ticket.anchor.revision > 0 && (local == nil || remote == nil || local?["hash"] as? String != hash) {
                try checkPendingHash(hash, for: id)
            }
            if remote == nil || !(item as NSDictionary).isEqual(to: remote!) { changed.insert(id) }
            for project in item["projects"] as! [String] where !projects.contains(project) {
                guard try !run("SELECT 1 FROM projects WHERE name=?", [project]).isEmpty else { throw invalidHistory }
            }
            result[id] = item
        }
        guard Set(result.keys) == Set(ticket.local.keys).union(ticket.remote.keys), push == changed else { throw staleLibrary }
        for (id,item) in result {
            var links = item["versions"] as? [String] ?? []
            if let target = (item["merge"] as? JSON)?["target"] as? String {
                if let targetItem = result[target] {
                    guard targetItem["merge"] == nil else { throw wrongPaper }
                } else if try !run("SELECT 1 FROM paper_merges WHERE source_id=?", [target]).isEmpty { throw wrongPaper }
                for row in try run("SELECT source_id FROM paper_merges WHERE target_id=?", [id]) {
                    guard let source = row["source_id"] as? String, result[source] != nil else { throw wrongPaper }
                }
                links.append(target)
            }
            for link in links where result[link] == nil {
                guard try !run("SELECT 1 FROM papers WHERE id=?", [link]).isEmpty else { throw wrongPaper }
            }
        }
        return (result,push,pushProjects)
    }

    private func writeLibraryItem(_ id: String, _ item: JSON, local: JSON?) throws {
        var data = item.filter { sharedFields.contains($0.key) }
        let trash = item["trashed"] as? Bool == true ? 1 : 0
        if let local {
            let original = try load(id)
            let next = (original["version"] as! Int) + 1
            var revisions = original["fieldRevisions"] as? [String:Int] ?? [:]
            for f in metadataFields where item[f] as? String != local[f] as? String ||
                (item["fieldSources"] as? JSON)?[f] as? String != (local["fieldSources"] as? JSON)?[f] as? String ||
                (item["evidence"] as? JSON)?[f] as? NSDictionary != (local["evidence"] as? JSON)?[f] as? NSDictionary {
                revisions[f] = next
                revisions["confirmed"] = next
            }
            if item["confirmed"] as? Bool != local["confirmed"] as? Bool ||
               item["needsReview"] as? Bool != local["needsReview"] as? Bool { revisions["confirmed"] = next }
            data["fieldRevisions"] = revisions
            if original["pages"] as? Int == 0 { data["marks"] = [JSON]() }
            try run("UPDATE papers SET data=?,trashed=?,version=version+1,actor='desktop:sync' WHERE id=?",
                    [try encode(data),trash,id])
        } else {
            data["marks"] = [JSON]()
            try run("""
                INSERT INTO papers(id,hash,key,pages,created,version,trashed,data,source,actor)
                VALUES(?,?,?,0,?,1,?,?,'','desktop:sync')
                """, [id,"ref:" + id,item["key"]!,item["created"]!,trash,try encode(data)])
        }
    }

    func syncLibraryCommit(_ args: JSON) throws -> JSON {
        let request = pendingLibrarySync
        cancelSync()
        guard let ticket = request, args["libraryID"] as? String == libraryID, args["ticket"] as? String == ticket.token,
              !ticket.receiving, try wantsPDFs(args) == (ticket.pdfJobs != nil),
              Set(args.keys).isSubset(of: ["op","ticket","libraryID","items","projects","push","pushProjects","pdfs"]) else { throw staleLibrary }
        try requireDAV(ticket)
        try checkState(ticket)
        let (items,push,pushProjects) = try checkLibraryCommit(args,ticket)
        for id in ticket.local.keys where ticket.pdfJobs?[id]?.direction != "upload" {
            if try load(id)["pages"] as? Int != 0 { try verifySyncPDF(id) }
        }
        if ticket.pdfJobs != nil { try verifyUploads(ticket, push: push) }
        try checkHead(ticket)
        var head = ticket.head
        let published = head.revision == 0 || !push.isEmpty || !pushProjects.isEmpty
        if published {
            if head.revision == 0 { head.pair = UUID().uuidString }
            head.revision += 1
            let record: JSON = ["schema":1, "pair":head.pair, "revision":head.revision, "batch":UUID().uuidString,
                                "parent":head.digest, "items":push.sorted().map { items[$0]! }, "projects":pushProjects.sorted()]
            let bytes = try JSONSerialization.data(withJSONObject: record)
            guard bytes.count <= batchLimit else { throw Problem("本批数据超过 64 MiB，无法共享。") }
            let name = "\(libraryPrefix)\(head.revision).json"
            if let dav = ticket.dav {
                try checkState(ticket)
                try requireDAV(ticket)
                try dav.publish(bytes, name: name)
            } else {
                try publishSync(bytes, directory: ticket.directory, identity: ticket.identity, name: name) { try checkState(ticket) }
            }
            head.digest = digest(bytes)
        }

        var changed = 0, downloads = [String: PDFJob]()
        try run("BEGIN IMMEDIATE")
        do {
            try checkState(ticket)
            let indexed = try hasTable("index_corrections")
            for project in ticket.remoteProjects {
                changed += try run("INSERT OR IGNORE INTO projects(name,actor) VALUES(?,'desktop:sync') RETURNING name", [project]).count
            }
            for (id,item) in items {
                let local = ticket.local[id]
                if local == nil || !(item as NSDictionary).isEqual(to: local!) {
                    try writeLibraryItem(id, item, local: local)
                    changed += 1
                }
                try run("INSERT OR REPLACE INTO sync_library_base(id,data) VALUES(?,?)", [id,try encode(item)])
            }
            // Both endpoints must exist before alias keys can be reconstructed.
            for (id,item) in items {
                if indexed, let edits = item["corrections"] as? [JSON] { try applyCorrections(id, edits) }
                let merge = item["merge"] as? [String:String]
                if merge != ticket.local[id]?["merge"] as? [String:String] {
                    try run("DELETE FROM paper_merges WHERE source_id=?", [id])
                    if let merge {
                        try run("""
                            INSERT INTO paper_merges(source_id,target_id,source_key,target_key,operation_id)
                            SELECT ?,id,?,key,? FROM papers WHERE id=?
                            """, [id,item["key"]!,merge["operation"]!,merge["target"]!])
                    }
                }
                try run("DELETE FROM sync_library_dirty WHERE id=?", [id])
            }
            for name in ticket.localProjects.union(ticket.remoteProjects) {
                try run("DELETE FROM sync_library_projects WHERE name=?", [name])
            }
            try run("UPDATE sync_library_state SET pair=?,revision=?,digest=? WHERE singleton=1",
                    [head.pair,head.revision,head.digest])
            for (id, var job) in ticket.pdfJobs ?? [:] where job.direction == "download" {
                if let version = try downloadVersion(job) {
                    job.version = version
                    downloads[id] = job
                }
            }
            try run("COMMIT")
        } catch { _ = try? run("ROLLBACK"); throw error }
        var result: JSON = ["changed":changed, "published":published]
        if !downloads.isEmpty {
            var next = LibrarySyncTicket(directory: ticket.directory, identity: ticket.identity,
                                          anchor: head, generation: ticket.generation)
            next.head = head
            next.receiving = true
            next.dav = ticket.dav
            next.enabled = ticket.enabled
            next.libraryIdentity = ticket.libraryIdentity
            next.pdfJobs = downloads
            pendingLibrarySync = next
            result["pdfTicket"] = next.token
        }
        return result
    }
}
