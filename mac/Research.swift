import Foundation

extension LibraryLocation {
    // A new token on each enable prevents an off/on cycle from reviving old handles.
    var researchGeneration: String? {
        guard defaults.synchronize() else { return nil }
        return defaults.string(forKey: "researchGeneration")
    }

    func setResearchEnabled(_ enabled: Bool) throws {
        if enabled == (researchGeneration != nil) { return }
        defaults.set(enabled ? UUID().uuidString : nil, forKey: "researchGeneration")
        guard defaults.synchronize(), (researchGeneration != nil) == enabled else { throw Problem("无法保存研究设置") }
    }
}

let researchAuthorization = Problem("authorization_required · 请重新授权项目的题录和原文。")
private let disabled = Problem("research_disabled · 请在设置中开启跨论文查证，或使用单篇查证。")
private let unavailable = Problem("research_unavailable · 研究进程不可用，请使用单篇查证。")
private let stale = Problem("stale_evidence · 原文或位置已变化，请重新检索。")
private let invalidCursor = Problem("invalid_cursor · 请用原检索词重新查询。")
private let invalidInput = Problem("invalid_request · 请核对研究操作和参数。")

// The child receives only [paper number, term bit mask] in ID/page/block order.
func runResearchWorker() throws {
    let input = try FileHandle.standardInput.readToEnd() ?? Data()
    let rows = try JSONDecoder().decode([[Int]].self, from: input)
    var best: [Int:Int] = [:]
    func score(_ i: Int) -> Int { rows[i][1].nonzeroBitCount }
    for (i, row) in rows.enumerated() {
        guard row.count == 2, (1...255).contains(row[1]) else { throw invalidInput }
        if let prior = best[row[0]], score(prior) >= score(i) { continue }
        best[row[0]] = i
    }
    let order = best.values.sorted { score($0) == score($1) ? $0 < $1 : score($0) > score($1) }
    try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(order))
}

private struct Anchor {
    let id: String, hash: String, page: Int, ordinal: Int, fingerprint: String
    let terms: [String]
}

private struct Results {
    let hits: [Anchor], limit: Int, inScope: Int
    var matched: Int, gaps: [[String:String]]
    var offset = 0

    var coverage: [String:Int] {
        var counts = ["inScope":inScope, "complete":inScope - gaps.count, "matchedPapers":matched,
                      "partial":0, "unindexed":0, "noPdf":0]
        for gap in gaps {
            if let state = gap["state"] { counts[state, default:0] += 1 }
        }
        return counts
    }
}

struct ResearchSession {
    fileprivate var generation: String?
    fileprivate var evidence: [String:Anchor] = [:]
    fileprivate var cursors: [String:Results] = [:]
}

extension Agent {
    private func researchGrant(_ expected: String? = nil) throws -> AgentGrant {
        guard let generation = storage?.researchGeneration else {
            research = ResearchSession()
            throw disabled
        }
        if generation != research.generation { research = ResearchSession(generation: generation) }
        if let expected, expected != generation { throw disabled }
        do {
            guard !researchCancellation.isCancelled else { throw researchAuthorization }
            try checkLibrary()
            let grant = try active("metadata")
            guard grant.permissions.contains("evidence"),
                  try LibraryLocation.libraryIdentity(library.root) == library.openedIdentity else { throw researchAuthorization }
            return grant
        } catch {
            research = ResearchSession()
            throw researchAuthorization
        }
    }

    func researchRequest(_ args: JSON) throws -> JSON {
        let grant = try researchGrant()
        let generation = research.generation
        let monitor = DispatchSource.makeTimerSource()
        let deadline = min(grant.expires, Date().addingTimeInterval(60))
        monitor.schedule(deadline:.now() + 0.15, repeating:0.15)
        monitor.setEventHandler { [storage, library, researchCancellation] in
            if researchCancellation.isCancelled || Date() > deadline || storage?.researchGeneration != generation {
                library.interruptRead()
            }
        }
        monitor.resume()
        defer { monitor.cancel() }
        let keys = Set(args.keys)
        let response: JSON
        do {
            if args["op"] as? String == "research.inspect" {
                guard keys == ["op","evidenceId"], let token = args["evidenceId"] as? String else { throw invalidInput }
                guard let hit = research.evidence[token] else { throw stale }
                response = try describe(hit, token: token, inspect: true)
            } else {
                var result: Results
                if let cursor = args["cursor"] {
                    guard keys == ["op","cursor"], let key = cursor as? String,
                          let page = research.cursors.removeValue(forKey: key) else { throw invalidCursor }
                    result = page
                } else {
                    guard keys.isSubset(of: ["op","terms","ids","limit"]),
                          let raw = args["terms"] as? [String], (1...8).contains(raw.count),
                          let limit = library.jsonInteger(args["limit"] ?? 5), (1...20).contains(limit) else { throw invalidInput }
                    var needles: [String] = [], terms: [String] = []
                    for value in raw {
                        let term = value.trimmingCharacters(in: .whitespacesAndNewlines)
                        let needle = searchable(term)
                        guard !needle.isEmpty, !term.contains("\0"), value.utf8.count <= 512 else { throw invalidInput }
                        if !needles.contains(needle) { needles.append(needle); terms.append(term) }
                    }
                    var ids = grant.ids
                    if let scope = args["ids"] {
                        guard let list = scope as? [String], !list.isEmpty, Set(list).count == list.count, Set(list).isSubset(of: ids) else { throw researchAuthorization }
                        ids = Set(list)
                    }
                    guard !ids.isEmpty else { throw researchAuthorization }
                    result = try candidates(ids.sorted(), terms: terms, needles: needles, limit: limit)
                }
                var items = [JSON]()
                while result.offset < result.hits.count, items.count < result.limit {
                    let hit = result.hits[result.offset]
                    result.offset += 1
                    // A file can change after ranking, especially between pages.
                    if var gap = attachmentGap(hit.id, hash:hit.hash) {
                        gap["key"] = try library.run("SELECT key FROM papers WHERE id=?", [hit.id]).first?["key"] as? String
                        result.gaps.removeAll { $0["id"] == hit.id }
                        result.gaps.append(gap)
                        result.matched -= 1
                        continue
                    }
                    let token = "ev_" + UUID().uuidString
                    items.append(try describe(hit, token: token, inspect: false))
                    research.evidence[token] = hit
                }
                var page: JSON = ["items": items, "coverage": result.coverage, "gaps": result.gaps,
                                  "incomplete": !result.gaps.isEmpty, "truncated": result.offset < result.hits.count]
                if result.offset < result.hits.count {
                    let key = "cursor_" + UUID().uuidString
                    research.cursors[key] = result
                    page["nextCursor"] = key
                }
                response = page
            }
        } catch {
            _ = try researchGrant(generation)
            if let problem = error as? Problem, [invalidInput, invalidCursor, stale, researchAuthorization, disabled]
                .contains(where: { $0.message == problem.message }) { throw problem }
            throw unavailable
        }
        _ = try researchGrant(generation)
        guard Date() <= deadline else { throw unavailable }
        return response
    }

    private func attachmentGap(_ id: String, hash: String) -> [String:String]? {
        guard !hash.isEmpty, let actual = try? library.attachmentDigest(id) else {
            return ["id":id, "state":"noPdf"]
        }
        return actual == hash ? nil : ["id":id, "state":"unindexed", "reason":"attachment_changed"]
    }

    private func candidates(_ ids: [String], terms: [String], needles: [String], limit: Int) throws -> Results {
        let generation = research.generation
        let hasIndex = try library.run("""
            SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('index_pages','index_blocks','index_corrections')
            """).count == 3
        var gaps: [[String:String]] = [], hits: [Anchor] = [], ranks: [[Int]] = []
        let mask = needles.indices.map { "(instr(b.search,?)>0)*\(1 << $0)" }.joined(separator: "+")
        for start in stride(from: 0, to: ids.count, by: 32) {
            _ = try researchGrant(generation)
            let batch = Array(ids[start..<min(ids.count, start+32)])
            let marks = batch.map { _ in "?" }.joined(separator: ",")
            let papers = try library.run("SELECT id,key,hash,pages FROM papers WHERE trashed=0 AND id IN (\(marks)) ORDER BY id", batch)
            guard papers.count == batch.count else { throw researchAuthorization }
            var readable: [String:Int] = [:]
            for (i, paper) in papers.enumerated() {
                guard let id = paper["id"] as? String, let hash = paper["hash"] as? String,
                      let count = paper["pages"] as? Int else { throw unavailable }
                let key = paper["key"] as? String ?? ""
                if var gap = attachmentGap(id, hash:count > 0 ? hash : "") {
                    gap["key"] = key
                    gaps.append(gap)
                    continue
                }
                if hasIndex, let stats = try library.run("""
                    SELECT count(*) FILTER(WHERE status='done') AS done,
                      max(EXISTS(SELECT 1 FROM index_blocks b WHERE b.id=p.id AND b.page=p.page AND trim(b.text)<>'')) AS usable
                    FROM index_pages p WHERE p.id=? AND hash=? AND version=? AND page BETWEEN 1 AND ?
                      AND status IN ('done','partial')
                    """, [id,hash,indexVersion,count]).first, stats["usable"] as? Int == 1 {
                    readable[id] = start + i
                    if stats["done"] as? Int == count { continue }
                }
                gaps.append(["id":id, "key":key, "state":readable[id] == nil ? "unindexed" : "partial"])
            }
            if readable.isEmpty { continue }
            let scope = readable.keys.sorted()
            // Only the earliest block with each term combination can win. Keep text out of the sort.
            let rows = try library.run("""
                WITH candidates AS (
                    SELECT b.id,p.hash,b.page,b.ordinal,\(mask) AS matched
                    FROM index_blocks b JOIN index_pages p USING(id,page)
                    JOIN papers a ON a.id=p.id AND a.hash=p.hash AND a.trashed=0
                    WHERE b.id IN (\(scope.map { _ in "?" }.joined(separator: ","))) AND p.version=\(indexVersion)
                      AND p.status IN ('done','partial') AND b.page BETWEEN 1 AND a.pages
                ), ranked AS (
                    SELECT *, row_number() OVER (PARTITION BY id,matched ORDER BY page,ordinal) AS n
                    FROM candidates WHERE matched>0
                )
                SELECT r.id,r.hash,r.page,r.ordinal,r.matched,b.text,b.x,b.y,b.w,b.h,b.ocr,b.confidence,c.ordinal AS corrected
                FROM ranked r JOIN index_blocks b USING(id,page,ordinal)
                LEFT JOIN index_corrections c USING(id,page,ordinal)
                WHERE r.n=1 ORDER BY r.id,r.page,r.ordinal
                """, needles + scope)
            for row in rows {
                guard let id = row["id"] as? String, let slot = readable[id], let hash = row["hash"] as? String,
                      let page = row["page"] as? Int, let ordinal = row["ordinal"] as? Int, let bits = row["matched"] as? Int
                else { throw unavailable }
                let matched = terms.indices.filter { bits & (1 << $0) != 0 }.map { terms[$0] }
                hits.append(Anchor(id:id, hash:hash, page:page, ordinal:ordinal, fingerprint:try fingerprint(row), terms:matched))
                ranks.append([slot,bits])
            }
        }
        let grant = try researchGrant(generation)
        let order = try rank(ranks, expires:grant.expires)
        guard order.count == Set(hits.map(\.id)).count, order.allSatisfy(hits.indices.contains),
              Set(order.map { hits[$0].id }).count == order.count else { throw unavailable }
        return Results(hits:order.map { hits[$0] }, limit:limit, inScope:ids.count, matched:order.count, gaps:gaps)
    }

    private func rank(_ rows: [[Int]], expires: Date) throws -> [Int] {
        guard let executable = Bundle.main.executableURL, let storage else { throw unavailable }
        let child = Process(), input = Pipe(), output = Pipe()
        child.executableURL = executable
        child.arguments = ["--research-worker"]
        child.standardInput = input
        child.standardOutput = output
        child.standardError = FileHandle.nullDevice
        child.environment = [:]
        let data = try JSONEncoder().encode(rows)
        try child.run()
        let timer = DispatchSource.makeTimerSource()
        let deadline = min(expires, Date().addingTimeInterval(15))
        let generation = research.generation, cancel = researchCancellation
        timer.schedule(deadline:.now() + 0.1, repeating:0.1)
        timer.setEventHandler {
            if (Date() >= deadline || cancel.isCancelled || storage.researchGeneration != generation) && child.isRunning {
                kill(child.processIdentifier, SIGKILL)
            }
        }
        timer.resume()
        defer {
            timer.cancel()
            if child.isRunning { child.terminate() }
        }
        let writer = input.fileHandleForWriting
        _ = fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1)
        try writer.write(contentsOf:data)
        try writer.close()
        let reply = try output.fileHandleForReading.readToEnd() ?? Data()
        child.waitUntilExit()
        guard child.terminationStatus == 0 else { throw unavailable }
        return try JSONDecoder().decode([Int].self, from:reply)
    }

    private func fingerprint(_ row: JSON) throws -> String {
        let values = ["text","x","y","w","h","ocr","confidence","corrected"].compactMap { row[$0] }
        guard values.count == 8 else { throw stale }
        return library.digest(try JSONSerialization.data(withJSONObject:values))
    }

    private func describe(_ hit: Anchor, token: String, inspect: Bool) throws -> JSON {
        guard let paper = try library.run("""
            SELECT key,pages,json_extract(data,'$.title') AS title FROM papers WHERE id=? AND hash=? AND trashed=0
            """, [hit.id,hit.hash]).first, let pages = paper["pages"] as? Int, hit.page <= pages,
              !inspect || (try? library.file(hit.id,verify:true)) != nil else { throw stale }
        let rows = try library.run("""
            SELECT b.ordinal,b.text,b.x,b.y,b.w,b.h,b.ocr,b.confidence,c.ordinal AS corrected
            FROM index_blocks b JOIN index_pages p USING(id,page) LEFT JOIN index_corrections c USING(id,page,ordinal)
            WHERE b.id=? AND p.hash=? AND b.page=? AND p.version=? AND p.status IN ('done','partial')
              AND b.ordinal BETWEEN ? AND ? ORDER BY b.ordinal
            """, [hit.id,hit.hash,hit.page,indexVersion,hit.ordinal-1,hit.ordinal+1])
        guard let row = rows.first(where: { $0["ordinal"] as? Int == hit.ordinal }),
              let text = row["text"] as? String, try fingerprint(row) == hit.fingerprint else { throw stale }
        let box = ["x","y","w","h"].compactMap { row[$0] as? Double }
        guard box.count == 4 else { throw stale }
        let corrected = row["corrected"] is Int
        let target = corrected || (row["confidence"] as? Double ?? 0) >= 0.8 ? box : nil
        var item: JSON = ["evidenceId":token, "id":hit.id, "hash":hit.hash, "page":hit.page,
                          "title":paper["title"] as? String ?? "", "key":paper["key"] ?? "",
                          "section":try researchSection(library,id:hit.id,hash:hit.hash,pages:pages,page:hit.page,y:box[1]),
                          "ocr":row["ocr"] as? Int == 1, "corrected":corrected,
                          "url":openLink(id:hit.id,hash:hit.hash,page:hit.page,box:target)]
        item["box"] = target
        if inspect {
            func adjacent(_ ordinal: Int) -> [String] {
                rows.filter { $0["ordinal"] as? Int == ordinal }.compactMap { $0["text"] as? String }
            }
            item["before"] = adjacent(hit.ordinal-1)
            item["text"] = text
            item["after"] = adjacent(hit.ordinal+1)
            item["contextUnit"] = "block"
        } else {
            var start = text.startIndex
            if text.count > 500, let match = text.range(of:hit.terms[0], options:[.caseInsensitive,.diacriticInsensitive,.widthInsensitive]) {
                start = text.index(match.lowerBound, offsetBy:-min(120,max(0,500-hit.terms[0].count)), limitedBy:text.startIndex) ?? start
            }
            let excerpt = String(text[start...].prefix(500))
            item["text"] = excerpt
            item["excerptTruncated"] = excerpt != text
            item["matchedTerms"] = hit.terms
        }
        return item
    }
}
