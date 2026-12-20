import Foundation

struct MergePair: Hashable {
    let target: String
    let source: String
}

struct AgentGrant {
    let sources: [String]
    let merges: [MergePair]
    let project: String
    let ids: Set<String>
    let permissions: Set<String>
    let expires: Date
    let client: String
}

final class Agent {
    let library: Library
    let storage: LibraryLocation?
    var research = ResearchSession()
    let researchCancellation = Progress(totalUnitCount: 1)
    private(set) var approvedHashes: [String: String] = [:]
    var importedIDs = Set<String>()
    private var grant: AgentGrant?
    private let allowedPermissions: Set<String> = ["metadata", "evidence", "fulltext", "bib", "year", "import", "merge"]
    private let metadataFields = ["id", "key", "title", "authors", "year", "doi", "journal", "version", "pages"]

    init(library: Library, storage: LibraryLocation? = nil) {
        self.library = library
        self.storage = storage
    }

    func checkLibrary() throws {
        do { try storage?.requireActive(library) }
        catch { revoke(); throw error }
    }

    func commit() throws {
        try checkLibrary()
        guard let grant, grant.expires > Date() else { revoke(); throw Problem("Agent 授权已结束") }
        try library.run("COMMIT")
    }

    func revoke() {
        research = ResearchSession()
        grant = nil
        approvedHashes.removeAll()
        importedIDs.removeAll()
    }

    func request(_ args: JSON, approve: (AgentGrant) -> Bool) throws -> JSON {
        guard let op = args["op"] as? String else { throw Problem("缺少 Agent 操作") }
        if op == "end" { revoke(); return ["ended": true] }
        if op == "research.search" || op == "research.inspect" { return try researchRequest(args) }
        try checkLibrary()
        if op == "authorize" { return try authorize(args, approve: approve) }

        switch op {
        case "search": return try search(args)
        case "get": return try get(args)
        case "sections", "evidence", "read": return try evidence(args)
        case "fulltext": return try fulltext(args)
        case "cite", "export": return try cite(args, export: op == "export")
        case "plan", "apply":
            if args["kind"] == nil || args["kind"] as? String == "year" {
                return try op == "plan" ? plan(args) : apply(args)
            }
            return try batch(args, apply: op == "apply")
        case "undo", "audit":
            _ = try validated(ids: [])
            try prepareAudit()
            let id = try operationID(args)
            if let kind = try operation(id)?["kind"] as? String, kind != "apply" {
                return try history(id, kind: kind, undo: op == "undo")
            }
            return try op == "undo" ? undo(args) : audit(args)
        default: throw Problem("不支持的 Agent 操作")
        }
    }

    private func authorize(_ args: JSON, approve: (AgentGrant) -> Bool) throws -> JSON {
        guard let project = clean(args["project"]), let client = clean(args["client"]),
              let requested = args["permissions"] as? [String]
        else { throw Problem("授权必须指定客户端、项目和权限") }
        guard client.utf8.count <= 200 else { throw Problem("客户端标识过长") }
        let permissions = Set(requested)
        guard !permissions.isEmpty, permissions.isSubset(of: allowedPermissions) else {
            throw Problem("请求包含未知或空的权限")
        }
        let members = try projectMembers(project)
        let ids: Set<String>
        if let scope = args["ids"] {
            guard let values = scope as? [String], !values.isEmpty || permissions.contains("import") else { throw Problem("文献范围无效") }
            let requestedIDs = Set(values)
            guard requestedIDs.count == values.count, values.allSatisfy({ UUID(uuidString: $0) != nil }),
                  requestedIDs.isSubset(of: members)
            else { throw Problem("授权文献不属于指定项目或标识无效") }
            ids = requestedIDs
        } else {
            ids = members
        }
        guard let sources = (args["sources"] ?? [String]()) as? [String],
              sources.isEmpty == !permissions.contains("import"), sources.count <= 100,
              Set(sources).count == sources.count, sources.allSatisfy(validSource),
              let pairs = (args["merges"] ?? [JSON]()) as? [JSON],
              pairs.isEmpty == !permissions.contains("merge"), pairs.count <= 100
        else { throw Problem("请明确指定收录文件和合并范围") }
        let merges = try pairs.map { pair -> MergePair in
            guard let target = pair["target"] as? String, let source = pair["source"] as? String,
                  target != source, ids.contains(target), ids.contains(source)
            else { throw Problem("合并必须指定授权范围内的两条不同文献") }
            return MergePair(target: target, source: source)
        }
        guard Set(merges).count == merges.count else { throw Problem("合并范围重复") }
        let proposed = AgentGrant(sources: sources, merges: merges, project: project, ids: ids, permissions: permissions,
                                  expires: Date().addingTimeInterval(600), client: client)
        guard !ids.isEmpty || !sources.isEmpty else { throw Problem("没有可授权的文献") }
        guard approve(proposed) else { throw Problem("用户未批准此 Agent 任务") }
        // Open only explicitly approved paths. Missing or changed files cannot become eligible later.
        var hashes: [String: String] = [:]
        for path in sources {
            guard proposed.expires > Date() else { throw Problem("Agent 授权已过期") }
            if let bytes = try? library.readImportSource(URL(fileURLWithPath: path, isDirectory: false)) {
                hashes[path] = library.digest(bytes)
            }
        }
        guard proposed.expires > Date(), try ids.isSubset(of: projectMembers(project))
        else { throw Problem("授权范围已变化，请重新授权") }
        try checkLibrary()
        research = ResearchSession()
        grant = proposed
        approvedHashes = hashes
        importedIDs.removeAll()
        return ["project": project, "ids": ids.sorted(), "permissions": permissions.sorted(),
                "expires": proposed.expires.timeIntervalSince1970]
    }

    private func validSource(_ path: String) -> Bool {
        guard path.hasPrefix("/"), path.utf8.count <= 4096, path.lowercased().hasSuffix(".pdf"),
              path.rangeOfCharacter(from: .controlCharacters) == nil else { return false }
        return path.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
            .allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
    }

    func active(_ permission: String, ids: [String] = []) throws -> AgentGrant {
        let grant = try validated(ids: ids)
        guard grant.permissions.contains(permission) else { throw Problem("Agent 请求超出授权操作") }
        return grant
    }

    private func validated(ids: [String]) throws -> AgentGrant {
        guard let grant else { throw Problem("Agent 请求尚未授权") }
        guard grant.expires > Date() else { revoke(); throw Problem("Agent 授权已过期") }
        let members = try projectMembers(grant.project)
        guard grant.ids.isSubset(of: members) else { revoke(); throw Problem("授权范围已变化，请重新授权") }
        guard Set(ids).isSubset(of: grant.ids) else { throw Problem("Agent 请求超出授权文献范围") }
        return grant
    }

    private func projectMembers(_ project: String) throws -> Set<String> {
        guard try !library.run("SELECT 1 FROM projects WHERE name=?", [project]).isEmpty else {
            throw Problem("授权项目已不存在")
        }
        let rows = try library.run("""
            SELECT id FROM papers WHERE trashed=0 AND EXISTS (
                SELECT 1 FROM json_each(data,'$.projects') WHERE value=?
            )
            """, [project])
        return Set(rows.compactMap { $0["id"] as? String })
    }

    func paper(_ id: String) throws -> JSON {
        let item = try library.load(id)
        guard item["trashed"] as? Bool == false else { throw Problem("未找到这条文献") }
        return item
    }

    private func metadata(_ paper: JSON) -> JSON {
        var result: JSON = [:]
        for field in metadataFields { if let value = paper[field] { result[field] = value } }
        return result
    }

    private func search(_ args: JSON) throws -> JSON {
        let grant = try active("metadata")
        let query = clean(args["query"])?.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current) ?? ""
        guard query.utf8.count <= 512 else { throw Problem("检索词过长") }
        let author = clean(args["author"])?.lowercased()
        let year = clean(args["year"])
        let tag = clean(args["tag"])
        let limit = min(100, max(1, args["limit"] as? Int ?? 20))
        let cursor: Int
        if let raw = args["cursor"] as? String {
            guard let parsed = Int(raw), parsed >= 0 else { throw Problem("检索游标无效") }
            cursor = parsed
        } else if let parsed = args["cursor"] as? Int {
            guard parsed >= 0 else { throw Problem("检索游标无效") }
            cursor = parsed
        } else { cursor = 0 }
        var papers: [JSON] = try grant.ids.map { try paper($0) }.filter { item in
            if let author, !((item["authors"] as? String ?? "").lowercased().contains(author)) { return false }
            if let year, item["year"] as? String != year { return false }
            if let tag, !((item["tags"] as? [String])?.contains(tag) ?? false) { return false }
            if !query.isEmpty {
                let haystack = ["title", "authors", "year", "doi", "journal", "key"]
                    .compactMap { item[$0] as? String }.joined(separator: " ")
                    .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
                if !haystack.contains(query) { return false }
            }
            return true
        }
        let matches = Set(papers.compactMap { $0["id"] as? String })
        let links = try library.activeMerges()
        papers.removeAll { item in
            guard let source = item["id"] as? String, let target = links[source] else { return false }
            return matches.contains(target) && (item["key"] as? String)?.lowercased() != query
        }
        papers.sort {
            let left = ($0["title"] as? String ?? "").localizedCaseInsensitiveCompare($1["title"] as? String ?? "")
            return left == .orderedSame ? ($0["id"] as? String ?? "") < ($1["id"] as? String ?? "") : left == .orderedAscending
        }
        let addition = cursor.addingReportingOverflow(limit)
        guard !addition.overflow else { throw Problem("检索游标无效") }
        let end = min(papers.count, addition.partialValue)
        let page = cursor < papers.count ? Array(papers[cursor..<end]).map(metadata) : []
        var result: JSON = ["items": page]
        if end < papers.count { result["cursor"] = String(end) }
        return result
    }

    private func get(_ args: JSON) throws -> JSON {
        let id = try requiredID(args)
        let grant = try active("metadata", ids: [id])
        var result = metadata(try paper(id))
        let links = try library.activeMerges()
        if let target = links[id], grant.ids.contains(target) { result["mergedInto"] = target }
        let aliases = links.keys.filter { links[$0] == id && grant.ids.contains($0) }
        if !aliases.isEmpty { result["aliases"] = aliases.sorted() }
        return result
    }

    private func evidence(_ args: JSON) throws -> JSON {
        let id = try requiredID(args)
        _ = try active("evidence", ids: [id])
        let item = try paper(id)
        var projected = metadata(item)
        projected["hash"] = item["hash"]
        let response = try agentEvidence(library, paper: projected, args: args)
        _ = try active("evidence", ids: [id])
        return response
    }

    private func fulltext(_ args: JSON) throws -> JSON {
        let id = try requiredID(args)
        _ = try active("fulltext", ids: [id])
        var result = try structuredText(library, id: id)
        _ = try active("fulltext", ids: [id])
        result["paper"] = metadata(try paper(id))
        return result
    }

    private func cite(_ args: JSON, export: Bool) throws -> JSON {
        guard let ids = args["ids"] as? [String], !ids.isEmpty else { throw Problem("请先选择文献") }
        let grant = try validated(ids: ids)
        guard let style = (args["style"] ?? (grant.permissions.contains("bib") ? "bibtex" : "key")) as? String
        else { throw Problem("引用格式无效") }
        if export || style == "bibtex" || style == "biblatex" {
            guard grant.permissions.contains("bib") else { throw Problem("Agent 请求超出授权操作") }
            return ["bib": try library.bib(ids, format: style)]
        }
        guard grant.permissions.contains("metadata") else { throw Problem("Agent 请求超出授权操作") }
        return ["items": try ids.map { id -> JSON in
            let item = try paper(id)
            var citation: JSON = ["id": id, "key": item["key"] as? String ?? ""]
            if style != "key" { citation["text"] = try formattedCitation(item, style: style) }
            return citation
        }]
    }

    private func plan(_ args: JSON) throws -> JSON {
        let items = try yearItems(args)
        _ = try active("year", ids: items.map(\.id))
        return ["operationID": try operationID(args), "items": try items.map(yearPreview)]
    }

    private func apply(_ args: JSON) throws -> JSON {
        let operationID = try operationID(args)
        let items = try yearItems(args)
        let grant = try active("year", ids: items.map(\.id))
        let digest = try requestDigest(items, project: grant.project)
        try prepareAudit()
        try library.run("BEGIN IMMEDIATE")
        do {
            if let prior = try operation(operationID) {
                let record = try yearReceipt(prior)
                guard prior["digest"] as? String == digest, let results = record["items"] as? [JSON]
                else { throw Problem("操作编号已用于不同内容") }
                try commit()
                return ["operationID":operationID, "items":results]
            }
            var results: [JSON] = []
            for item in items {
                _ = try active("year", ids: [item.id])
                var current = try paper(item.id)
                guard current["version"] as? Int == item.version else {
                    results.append(["id": item.id, "status": "conflict", "expectedVersion": item.version,
                                    "currentVersion": current["version"] as? Int ?? 0]); continue
                }
                guard (current["year"] as? String ?? "").isEmpty else {
                    results.append(["id": item.id, "status": "protected", "version": item.version]); continue
                }
                current["year"] = item.year
                let saved = try library.save(current, actor: "agent:" + grant.client)
                let newVersion = saved["version"] as? Int ?? item.version + 1
                try library.run("""
                    INSERT INTO agent_changes(operation_id,id,before_year,after_year,before_version,after_version,source,client,undone,created)
                    VALUES(?,?,?,?,?,?,?,?,0,?)
                    """, [operationID, item.id, "", item.year, item.version, newVersion, item.source,
                           grant.client, Date().timeIntervalSince1970])
                results.append(["id": item.id, "status": "applied", "version": newVersion,
                                "year": item.year, "source": item.source])
            }
            let response: JSON = ["operationID": operationID, "project": grant.project,
                                  "client": grant.client, "items": results]
            try library.run("INSERT INTO agent_operations(operation_id,kind,digest,response,created) VALUES(?,?,?,?,?)",
                            [operationID, "apply", digest, try encode(response), Date().timeIntervalSince1970])
            _ = try active("year", ids: items.map(\.id))
            try commit()
            return ["operationID":operationID, "items":results]
        } catch {
            _ = try? library.run("ROLLBACK")
            throw error
        }
    }

    private func undo(_ args: JSON) throws -> JSON {
        let operationID = try operationID(args)
        _ = try yearReceipt(operation(operationID))
        let changes = try library.run("SELECT * FROM agent_changes WHERE operation_id=? ORDER BY id", [operationID])
        guard !changes.isEmpty else { throw Problem("未找到可撤销的操作") }
        let ids = try changes.map { row -> String in
            guard let id = row["id"] as? String else { throw Problem("审计记录损坏") }; return id
        }
        let grant = try active("year", ids: ids)
        try library.run("BEGIN IMMEDIATE")
        do {
            var results: [JSON] = []
            for change in changes {
                guard let id = change["id"] as? String, let before = change["before_year"] as? String,
                      let after = change["after_year"] as? String, let version = change["after_version"] as? Int
                else { throw Problem("审计记录损坏") }
                if change["undone"] as? Int == 1 { results.append(["id": id, "status": "already-undone"]); continue }
                _ = try active("year", ids: [id])
                var current = try paper(id)
                guard current["version"] as? Int == version, current["year"] as? String == after else {
                    results.append(["id": id, "status": "conflict", "currentVersion": current["version"] as? Int ?? 0]); continue
                }
                current["year"] = before
                let saved = try library.save(current, actor: "agent:" + grant.client)
                try library.run("UPDATE agent_changes SET undone=1,undo_version=? WHERE operation_id=? AND id=?",
                                [saved["version"] as? Int ?? version + 1, operationID, id])
                results.append(["id": id, "status": "undone", "version": saved["version"] as? Int ?? version + 1])
            }
            _ = try active("year", ids: ids)
            try commit()
            return ["operationID": operationID, "items": results]
        } catch {
            _ = try? library.run("ROLLBACK")
            throw error
        }
    }

    private func audit(_ args: JSON) throws -> JSON {
        let operationID = try operationID(args)
        _ = try yearReceipt(operation(operationID))
        let rows = try library.run("SELECT id,before_year,after_year,before_version,after_version,source,undone,undo_version,created FROM agent_changes WHERE operation_id=? ORDER BY id", [operationID])
        let ids = rows.compactMap { $0["id"] as? String }
        _ = try active("year", ids: ids)
        return ["operationID": operationID, "items": rows]
    }

    private struct YearItem { let id: String; let version: Int; let year: String; let source: String }

    private func yearItems(_ args: JSON) throws -> [YearItem] {
        guard let raw = args["items"] as? [JSON], !raw.isEmpty, raw.count <= 500 else { throw Problem("年份变更清单无效") }
        var seen = Set<String>()
        return try raw.map { item in
            guard let id = clean(item["id"]), seen.insert(id).inserted,
                  let version = item["version"] as? Int, version > 0,
                  let year = clean(item["year"]), year.range(of: #"^(19|20)[0-9]{2}$"#, options: .regularExpression) != nil,
                  let source = clean(item["source"]), source.utf8.count <= 2_048
            else { throw Problem("年份变更必须包含唯一 ID、预期版本、年份和来源") }
            return YearItem(id: id, version: version, year: year, source: source)
        }
    }

    private func yearPreview(_ item: YearItem) throws -> JSON {
        let current = try paper(item.id)
        let currentVersion = current["version"] as? Int ?? 0
        let old = current["year"] as? String ?? ""
        let status = currentVersion != item.version ? "conflict" : (old.isEmpty ? "ready" : "protected")
        return ["id": item.id, "status": status, "before": old, "after": item.year,
                "expectedVersion": item.version, "currentVersion": currentVersion, "source": item.source]
    }

    func prepareAudit() throws {
        try library.run("""
            CREATE TABLE IF NOT EXISTS agent_operations(
              operation_id TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL,
              response TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY(operation_id,kind))
            """)
        try library.run("""
            CREATE TABLE IF NOT EXISTS agent_changes(
              operation_id TEXT NOT NULL, id TEXT NOT NULL, before_year TEXT NOT NULL,
              after_year TEXT NOT NULL, before_version INTEGER NOT NULL, after_version INTEGER NOT NULL,
              source TEXT NOT NULL, client TEXT NOT NULL, undone INTEGER NOT NULL,
              undo_version INTEGER, created REAL NOT NULL, PRIMARY KEY(operation_id,id))
            """)
    }

    private func requestDigest(_ items: [YearItem], project: String) throws -> String {
        let value: JSON = ["project": project, "items": items.map(yearRequest)]
        return library.digest(try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]))
    }

    private func yearRequest(_ item: YearItem) -> JSON {
        ["id": item.id, "version": item.version, "year": item.year, "source": item.source]
    }

    private func yearReceipt(_ row: JSON?) throws -> JSON {
        let grant = try active("year")
        guard let row, row["kind"] as? String == "apply", let raw = row["response"] as? String,
              let record = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON
        else { throw Problem("操作编号不可用") }
        guard let project = record["project"] as? String else {
            throw Problem("旧操作记录缺少项目，请在本机核对")
        }
        guard project == grant.project else { throw Problem("操作编号不可用") }
        return record
    }

    func encode(_ value: JSON) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), as: UTF8.self)
    }

    private func requiredID(_ args: JSON) throws -> String {
        guard let id = clean(args["id"]) else { throw Problem("缺少文献 ID") }; return id
    }

    func operationID(_ args: JSON) throws -> String {
        guard let id = clean(args["operationID"]), id.utf8.count <= 200 else { throw Problem("缺少操作编号") }; return id
    }

    private func clean(_ value: Any?) -> String? {
        guard let text = value as? String else { return nil }
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty || clean.contains("\0") ? nil : clean
    }
}
