import CryptoKit
import Foundation

struct AgentGrant {
    let project: String
    let ids: Set<String>
    let permissions: Set<String>
    let expires: Date
    let client: String
}

final class Agent {
    private let library: Library
    private var grant: AgentGrant?
    private let allowedPermissions: Set<String> = ["metadata", "evidence", "fulltext", "bib", "year"]
    private let metadataFields = ["id", "key", "title", "authors", "year", "doi", "journal", "version", "pages"]

    init(library: Library) { self.library = library }

    func revoke() { grant = nil }

    func request(_ args: JSON, approve: (AgentGrant) -> Bool) throws -> JSON {
        guard let op = args["op"] as? String else { throw Problem("缺少 Agent 操作") }
        if op == "authorize" { return try authorize(args, approve: approve) }
        if op == "end" { revoke(); return ["ended": true] }

        switch op {
        case "search": return try search(args)
        case "get": return try get(args)
        case "evidence": return try evidence(args)
        case "read": return try read(args)
        case "fulltext": return try fulltext(args)
        case "cite", "export": return try cite(args, export: op == "export")
        case "plan": return try plan(args)
        case "apply": return try apply(args)
        case "undo": return try undo(args)
        case "audit": return try audit(args)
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
            guard let values = scope as? [String], !values.isEmpty else { throw Problem("文献范围无效") }
            let requestedIDs = Set(values)
            guard requestedIDs.count == values.count, values.allSatisfy({ UUID(uuidString: $0) != nil }),
                  requestedIDs.isSubset(of: members)
            else { throw Problem("授权文献不属于指定项目或标识无效") }
            ids = requestedIDs
        } else {
            ids = members
        }
        let proposed = AgentGrant(project: project, ids: ids, permissions: permissions,
                                  expires: Date().addingTimeInterval(600), client: client)
        guard !ids.isEmpty else { throw Problem("没有可授权的文献") }
        guard approve(proposed), proposed.expires > Date() else { throw Problem("用户未批准此 Agent 任务") }
        grant = proposed
        return ["project": project, "ids": ids.sorted(), "permissions": permissions.sorted(),
                "expires": proposed.expires.timeIntervalSince1970]
    }

    private func active(_ permission: String, ids: [String] = []) throws -> AgentGrant {
        let grant = try validated(ids: ids)
        guard grant.permissions.contains(permission) else { throw Problem("Agent 请求超出授权操作") }
        return grant
    }

    private func validated(ids: [String]) throws -> AgentGrant {
        guard let grant else { throw Problem("Agent 请求尚未授权") }
        guard grant.expires > Date() else { self.grant = nil; throw Problem("Agent 授权已过期") }
        let members = try projectMembers(grant.project)
        guard grant.ids.isSubset(of: members) else { self.grant = nil; throw Problem("授权范围已变化，请重新授权") }
        guard Set(ids).isSubset(of: grant.ids) else { throw Problem("Agent 请求超出授权文献范围") }
        return grant
    }

    private func projectMembers(_ project: String) throws -> Set<String> {
        guard try !library.run("SELECT 1 FROM projects WHERE name=?", [project]).isEmpty else {
            throw Problem("授权项目已不存在")
        }
        let rows = try library.run("SELECT id,data FROM papers WHERE trashed=0 ORDER BY id")
        return Set(try rows.compactMap { row in
            guard let id = row["id"] as? String, let raw = row["data"] as? String,
                  let data = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON
            else { throw Problem("书目数据损坏") }
            return (data["projects"] as? [String])?.contains(project) == true ? id : nil
        })
    }

    private func paper(_ id: String) throws -> JSON {
        guard let row = try library.run("SELECT id,hash,key,pages,version,trashed,data FROM papers WHERE id=?", [id]).first,
              row["trashed"] as? Int == 0, let raw = row["data"] as? String,
              var data = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON
        else { throw Problem("未找到这条文献") }
        for field in ["id", "hash", "key", "pages", "version"] { data[field] = row[field] }
        data["trashed"] = false
        return data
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
        _ = try active("metadata", ids: [id])
        return metadata(try paper(id))
    }

    private func evidence(_ args: JSON) throws -> JSON {
        let id = try requiredID(args)
        _ = try active("evidence", ids: [id])
        guard let query = clean(args["query"]) else { throw Problem("证据检索词不能为空") }
        let item = try paper(id)
        // Keep a request bounded if the desktop closed with scans still in the queue.
        for _ in 0..<2 {
            if try !indexNext(library, preferredID: nil, preferredPage: nil, onlyID: id) { break }
        }
        _ = try active("evidence", ids:[id])
        let indexed = try library.run("SELECT COUNT(*) AS n FROM index_pages WHERE id=? AND status='done'", [id])
            .first?["n"] as? Int ?? 0
        let hits = try searchIndex(library, query: query, id: id).prefix(20)
        return ["paper": metadata(item),
                "attachment": ["id": id, "hash": item["hash"] as? String ?? "", "key": item["key"] as? String ?? ""],
                "query": query, "hits": Array(hits), "indexedPages": indexed,
                "incomplete": indexed < (item["pages"] as? Int ?? 0)]
    }

    private func read(_ args: JSON) throws -> JSON {
        let id = try requiredID(args)
        _ = try active("evidence", ids: [id])
        guard let page = args["page"] as? Int else { throw Problem("缺少页码") }
        let item = try paper(id)
        var result = try indexedPage(library, id: id, page: page)
        if result["pending"] as? Bool == true && result["error"] == nil {
            _ = try indexNext(library, preferredID: id, preferredPage: page, onlyID:id)
            _ = try active("evidence", ids:[id])
            result = try indexedPage(library, id: id, page:page)
        }
        if result["error"] != nil { result["error"] = "原页暂不可用" }
        result["id"] = id; result["page"] = page; result["version"] = item["version"]
        result["hash"] = item["hash"]; result["key"] = item["key"]
        return result
    }

    private func fulltext(_ args: JSON) throws -> JSON {
        let id = try requiredID(args)
        _ = try active("fulltext", ids: [id])
        var result = try structuredText(library, id: id)
        result["paper"] = metadata(try paper(id))
        return result
    }

    private func cite(_ args: JSON, export: Bool) throws -> JSON {
        guard let ids = args["ids"] as? [String], !ids.isEmpty else { throw Problem("请先选择文献") }
        let grant = try validated(ids: ids)
        if export || grant.permissions.contains("bib") {
            guard grant.permissions.contains("bib") else { throw Problem("Agent 请求超出授权操作") }
            return ["bib": try library.bib(ids)]
        }
        guard grant.permissions.contains("metadata") else { throw Problem("Agent 请求超出授权操作") }
        return ["items": try ids.map { id in
            let item = try paper(id)
            return ["id": id, "key": item["key"] as? String ?? ""]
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
        let digest = try requestDigest(items)
        try prepareAudit()
        if let prior = try library.run("SELECT digest,response FROM agent_operations WHERE operation_id=? AND kind='apply'", [operationID]).first {
            guard prior["digest"] as? String == digest, let raw = prior["response"] as? String,
                  let response = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON
            else { throw Problem("操作编号已用于不同内容") }
            return response
        }
        try library.run("BEGIN IMMEDIATE")
        do {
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
            let response: JSON = ["operationID": operationID, "items": results]
            try library.run("INSERT INTO agent_operations(operation_id,kind,digest,response,created) VALUES(?,?,?,?,?)",
                            [operationID, "apply", digest, try encode(response), Date().timeIntervalSince1970])
            try library.run("COMMIT")
            return response
        } catch {
            _ = try? library.run("ROLLBACK")
            throw error
        }
    }

    private func undo(_ args: JSON) throws -> JSON {
        let operationID = try operationID(args)
        try prepareAudit()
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
            try library.run("COMMIT")
            return ["operationID": operationID, "items": results]
        } catch {
            _ = try? library.run("ROLLBACK")
            throw error
        }
    }

    private func audit(_ args: JSON) throws -> JSON {
        let operationID = try operationID(args)
        try prepareAudit()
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

    private func prepareAudit() throws {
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

    private func requestDigest(_ items: [YearItem]) throws -> String {
        let value: [[String: Any]] = items.map { ["id": $0.id, "version": $0.version, "year": $0.year, "source": $0.source] }
        let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func encode(_ value: JSON) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), as: UTF8.self)
    }

    private func requiredID(_ args: JSON) throws -> String {
        guard let id = clean(args["id"]) else { throw Problem("缺少文献 ID") }; return id
    }

    private func operationID(_ args: JSON) throws -> String {
        guard let id = clean(args["operationID"]), id.utf8.count <= 200 else { throw Problem("缺少操作编号") }; return id
    }

    private func clean(_ value: Any?) -> String? {
        guard let text = value as? String else { return nil }
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty || clean.contains("\0") ? nil : clean
    }
}
