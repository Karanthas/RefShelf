import Foundation

extension Agent {
    func operation(_ id: String) throws -> JSON? {
        try library.run("SELECT * FROM agent_operations WHERE operation_id=?", [id]).first
    }

    // Recheck the directed pairs or file paths on every use, including historical receipts.
    private func checkedItems(_ items: [JSON], kind: String, grant: AgentGrant) throws {
        guard !items.isEmpty, items.count <= 100 else { throw Problem("变更清单需包含 1 至 100 项") }
        var used = Set<String>()
        for item in items {
            guard let source = item["source"] as? String, used.insert(source).inserted
            else { throw Problem("来源为空或重复") }
            if kind == "import" {
                guard grant.sources.contains(source), Set(item.keys).isSubset(of: ["source", "hash"]),
                      item["hash"] == nil || (item["hash"] as? String)?.range(of: #"^[0-9a-fA-F]{64}$"#, options: .regularExpression) != nil
                else { throw Problem("收录来源未授权或摘要无效") }
            } else {
                guard let target = item["target"] as? String, used.insert(target).inserted,
                      grant.merges.contains(MergePair(target: target, source: source)),
                      item.count == 4, let tv = item["targetVersion"] as? Int, tv > 0,
                      let sv = item["sourceVersion"] as? Int, sv > 0
                else { throw Problem("合并方向未授权、文献重复或预期版本无效") }
            }
        }
    }

    private func receipt(_ row: JSON, kind: String, grant: AgentGrant) throws -> JSON {
        guard row["kind"] as? String == kind, let raw = row["response"] as? String,
              let record = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON,
              record["project"] as? String == grant.project,
              let request = record["request"] as? [JSON], let items = record["items"] as? [JSON],
              record["client"] is String, items.count == request.count
        else { throw Problem("操作编号不可用") }
        try checkedItems(request, kind: kind, grant: grant)
        for (input, result) in zip(request, items) {
            guard result["source"] as? String == input["source"] as? String,
                  result["target"] as? String == input["target"] as? String
            else { throw Problem("审计记录损坏") }
            if kind == "import", let paperID = result["id"] as? String {
                guard importedIDs.contains(paperID) || grant.ids.contains(paperID)
                else { throw Problem("查看历史收录需授权已收录的文献") }
            }
        }
        return record
    }

    func batch(_ args: JSON, apply: Bool) throws -> JSON {
        guard let kind = args["kind"] as? String, ["import", "merge"].contains(kind),
              let items = args["items"] as? [JSON] else { throw Problem("缺少变更类型或清单") }
        let id = try operationID(args)
        let grant = try active(kind)
        try checkedItems(items, kind: kind, grant: grant)
        let digest = library.digest(Data(try encode(["kind": kind, "project": grant.project, "items": items]).utf8))
        if apply { try prepareAudit() }
        var created: [String] = []
        try library.run(apply ? "BEGIN IMMEDIATE" : "BEGIN")
        do {
            _ = try active(kind)
            var response: JSON = ["operationID": id, "kind": kind, "project": grant.project]
            if apply, let prior = try operation(id) {
                guard prior["digest"] as? String == digest else { throw Problem("操作编号已用于不同内容") }
                response["items"] = try receipt(prior, kind: kind, grant: grant)["items"]
                try library.run("COMMIT")
                return response
            }
            let results: [JSON]
            if kind == "import" {
                results = try collect(items, grant: grant, apply: apply, created: &created)
            } else {
                results = try items.map { try merge($0, grant: grant, operationID: id, apply: apply) }
            }
            response["items"] = results
            if apply {
                var record = response
                record["client"] = grant.client
                record["request"] = items
                try library.run("INSERT INTO agent_operations(operation_id,kind,digest,response,created) VALUES(?,?,?,?,?)",
                                [id, kind, digest, try encode(record), Date().timeIntervalSince1970])
            }
            _ = try active(kind)
            try library.run("COMMIT")
            importedIDs.formUnion(created)
            return response
        } catch {
            _ = try? library.run("ROLLBACK")
            created.forEach(library.discardUncommittedPDF)
            throw error
        }
    }

    private func collect(_ items: [JSON], grant: AgentGrant, apply: Bool, created: inout [String]) throws -> [JSON] {
        var hashes = Set<String>(), keys = Set<String>()
        return try items.map { item -> JSON in
            guard grant.expires > Date() else { throw Problem("Agent 授权已过期") }
            let path = item["source"] as! String
            let url = URL(fileURLWithPath: path, isDirectory: false)
            var entry: JSON = ["source": path, "status": "unavailable"]
            guard let approved = approvedHashes[path], let bytes = try? library.readImportSource(url) else { return entry }
            guard library.digest(bytes) == approved, item["hash"] == nil || (item["hash"] as? String)?.lowercased() == approved
            else { entry["status"] = "conflict"; return entry }
            entry["hash"] = approved
            // Never attach an existing record to a new project or disclose its key on a hash match.
            guard hashes.insert(approved).inserted, try library.run("SELECT 1 FROM papers WHERE hash=?", [approved]).isEmpty
            else { entry["status"] = "duplicate"; return entry }
            guard let pdf = try? library.inspectPDF(url, project: grant.project, reservedKeys: keys, bytes: bytes)
            else { return entry }
            keys.insert(pdf.key)
            entry["key"] = pdf.key
            entry["pages"] = pdf.pages
            entry["fields"] = pdf.metadata.filter { ["title","authors","year","doi","journal"].contains($0.key) }
            entry["fieldSources"] = pdf.fieldSources
            entry["status"] = "ready"
            if apply {
                let id = UUID().uuidString
                try library.insertPDF(pdf, id: id, actor: "agent:" + grant.client)
                created.append(id)
                entry["id"] = id
                entry["version"] = 1
                entry["status"] = "added"
            }
            return entry
        }
    }

    private func hasDrafts(_ ids: [String]) throws -> Bool {
        try ids.contains { try !library.run("SELECT 1 FROM drafts WHERE id=? LIMIT 1", [$0]).isEmpty }
    }

    private func merge(_ item: JSON, grant: AgentGrant, operationID: String, apply: Bool) throws -> JSON {
        let source = item["source"] as! String, target = item["target"] as! String
        let original = try paper(source)
        var primary = try paper(target)
        var result = item
        result["sourceKey"] = original["key"]
        result["targetKey"] = primary["key"]
        result["attachments"] = [primary, original].map { paper -> JSON in
            ["id": paper["id"]!, "hash": paper["hash"]!, "pages": paper["pages"]!,
             "marks": (paper["marks"] as? [JSON])?.count ?? 0]
        }
        var fields: [JSON] = []
        for field in ["title", "doi", "authors", "year", "journal"] {
            let before = primary[field] as? String ?? "", other = original[field] as? String ?? ""
            if before == other { continue }
            let fill = before.isEmpty && !other.isEmpty && ["authors","year","journal"].contains(field)
            fields.append(["field": field, "before": before, "source": other, "action": fill ? "fill" : "keep"])
            if fill { primary[field] = other }
        }
        result["fields"] = fields
        result["currentTargetVersion"] = primary["version"]
        result["currentSourceVersion"] = original["version"]
        let existing = try library.run("""
            SELECT 1 FROM paper_merges WHERE source_id IN (?,?) OR target_id=? LIMIT 1
            """, [source, target, source])
        guard primary["version"] as? Int == item["targetVersion"] as? Int,
              original["version"] as? Int == item["sourceVersion"] as? Int,
              existing.isEmpty, try !hasDrafts([source, target])
        else { result["status"] = "conflict"; return result }
        // A title match cannot establish that a preprint and a published paper are interchangeable.
        let doi = (primary["doi"] as? String ?? "").lowercased()
        guard doi.range(of: #"^10\.[0-9]{4,9}/\S+$"#, options: .regularExpression) != nil,
              doi == (original["doi"] as? String)?.lowercased()
        else { result["status"] = "candidate"; return result }
        result["status"] = "ready"
        guard apply else { return result }
        let actor = "agent:" + grant.client
        result["afterTargetVersion"] = try library.save(primary, actor: actor)["version"]
        result["afterSourceVersion"] = try library.save(original, actor: actor)["version"]
        try library.run("INSERT INTO paper_merges(source_id,target_id,source_key,target_key,operation_id) VALUES(?,?,?,?,?)",
                        [source, target, original["key"]!, primary["key"]!, operationID])
        result["status"] = "merged"
        return result
    }

    func history(_ id: String, kind: String, undo: Bool) throws -> JSON {
        try library.run(undo ? "BEGIN IMMEDIATE" : "BEGIN")
        do {
            let grant = try active(kind)
            guard let row = try operation(id) else { throw Problem("操作编号不可用") }
            var record = try receipt(row, kind: kind, grant: grant)
            let items = record["items"] as! [JSON]
            var reversed = record["reversed"] as? [String: JSON] ?? [:]
            var output: [JSON] = []
            for item in items {
                var result = item
                let key = item["source"] as! String
                if let previous = reversed[key] {
                    result["undo"] = previous
                    if undo { result["status"] = "already-undone" }
                } else if undo {
                    let change = try reverse(item, id: id, grant: grant)
                    result["status"] = change["status"]
                    if change["status"] as? String == "undone" {
                        reversed[key] = change
                        result["undo"] = change
                    }
                }
                output.append(result)
            }
            if undo {
                record["reversed"] = reversed
                try library.run("UPDATE agent_operations SET response=? WHERE operation_id=? AND kind=?",
                                [try encode(record), id, kind])
            }
            guard grant.expires > Date() else { throw Problem("Agent 授权已过期") }
            try library.run("COMMIT")
            return ["operationID": id, "kind": kind, "project": grant.project, "items": output,
                    "created": row["created"]!, "client": record["client"]!]
        } catch {
            _ = try? library.run("ROLLBACK")
            throw error
        }
    }

    private func reverse(_ item: JSON, id: String, grant: AgentGrant) throws -> JSON {
        let actor = "agent:" + grant.client
        var change: JSON = ["status": "undone", "client": grant.client, "at": Date().timeIntervalSince1970]
        switch item["status"] as? String {
        case "added":
            guard let paperID = item["id"] as? String else { throw Problem("审计记录损坏") }
            var current = try library.load(paperID)
            guard current["version"] as? Int == item["version"] as? Int,
                  current["hash"] as? String == item["hash"] as? String,
                  (current["projects"] as? [String])?.contains(grant.project) == true,
                  try !hasDrafts([paperID]) else { return ["status": "conflict"] }
            current["trashed"] = true
            change["version"] = try library.save(current, actor: actor)["version"]
        case "merged":
            guard let target = item["target"] as? String, let source = item["source"] as? String,
                  let fields = item["fields"] as? [JSON] else { throw Problem("审计记录损坏") }
            var primary = try paper(target)
            let original = try paper(source)
            guard primary["version"] as? Int == item["afterTargetVersion"] as? Int,
                  original["version"] as? Int == item["afterSourceVersion"] as? Int,
                  try !hasDrafts([source, target]),
                  try !library.run("DELETE FROM paper_merges WHERE source_id=? AND target_id=? AND operation_id=? RETURNING source_id",
                                   [source, target, id]).isEmpty
            else { return ["status": "conflict"] }
            for field in fields where field["action"] as? String == "fill" {
                guard let name = field["field"] as? String, ["authors","year","journal"].contains(name),
                      field["before"] as? String == "", primary[name] as? String == field["source"] as? String
                else { throw Problem("合并记录与书目不匹配") }
                primary[name] = ""
            }
            change["targetVersion"] = try library.save(primary, actor: actor)["version"]
            change["sourceVersion"] = try library.save(original, actor: actor)["version"]
        default: return ["status": "skipped"]
        }
        return change
    }
}
