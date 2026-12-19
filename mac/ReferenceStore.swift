import Foundation

let referenceFields = ["origin","url","pdfURL","otherURLs","otherPDFURLs","arxiv","pmid","originalKey","referenceID","relatedID","format",
                       "fieldSources","fieldRevisions","confirmed","evidence","versions"]
let metadataFields = ["title","authors","year","journal","doi","arxiv","pmid"]
private let bibliography = ["title","authors","year","journal","doi"]
private let fieldNames = ["题名","作者","年份","期刊","DOI"]

func validCitationKey(_ key: String) -> Bool {
    !key.isEmpty && key.utf8.count <= 200 && key.allSatisfy {
        $0.isASCII && ($0.isLetter || $0.isNumber || "-_.:+/".contains($0))
    }
}

private func value(_ row: JSON, _ field: String) -> String { row[field] as? String ?? "" }

// A button may only open a link already recorded for this paper and purpose.
func recordedLink(_ paper: JSON, url: String, pdf: Bool = false) -> URL? {
    let extra = paper[pdf ? "otherPDFURLs" : "otherURLs"] as? [String] ?? []
    guard url == value(paper,pdf ? "pdfURL" : "url") || extra.contains(url) else { return nil }
    return safeReferenceURL(url)
}

private func referenceTitle(_ row: JSON) -> String {
    let words = value(row, "title").lowercased().split { !$0.isLetter && !$0.isNumber }
    // This looser comparison can only suggest a related paper, never establish identity.
    return (words.count > 3 ? words.filter { !["the","a","an"].contains($0) } : words).joined()
}

// An arXiv version stays distinct even when its metadata includes the journal DOI.
private func identities(_ row: JSON) -> [String] {
    if let arxiv = normalizedIdentifier(value(row, "arxiv"), provider:"arxiv") { return ["arxiv:" + arxiv] }
    var ids: [String] = []
    if let doi = normalizedIdentifier(value(row,"doi"), provider:"doi") { ids.append("doi:" + doi) }
    if let pmid = normalizedIdentifier(value(row,"pmid"), provider:"pmid") { ids.append("pmid:" + pmid) }
    if ids.isEmpty, !value(row,"referenceID").isEmpty { ids.append("record:" + value(row,"referenceID")) }
    return ids
}

private struct ReferenceCatalog {
    var keys = Set<String>()
    var records = [String: [String:JSON]]()
    var titles = [String: JSON]()
    var versions = [String: JSON]()

    mutating func include(_ paper: JSON) {
        keys.insert(value(paper,"key"))
        if paper["trashed"] as? Bool == true { return }
        for id in identities(paper) { records[id, default:[:]][value(paper,"id")] = paper }
        let title = referenceTitle(paper)
        if !title.isEmpty { titles[title] = paper }
        for name in ["doi","arxiv"] {
            var id = value(paper,name).lowercased()
            if name == "arxiv" { id = id.replacingOccurrences(of: #"v\d+$"#, with:"", options:.regularExpression) }
            if !id.isEmpty { versions[id] = paper }
        }
    }

    func duplicate(_ row: JSON) -> JSON? {
        var matches = [String:JSON]()
        for identity in identities(row) {
            for (id, paper) in records[identity] ?? [:] {
                let conflicts = ["doi","pmid"].contains { field in
                    guard let incoming = normalizedIdentifier(value(row,field), provider:field),
                          let existing = normalizedIdentifier(value(paper,field), provider:field) else { return false }
                    return incoming != existing
                }
                if !conflicts { matches[id] = paper }
            }
        }
        return matches.count == 1 ? matches.values.first : nil
    }

    mutating func preview(_ input: JSON) -> JSON {
        var row = input
        guard row["error"] == nil, row["pending"] as? Bool != true else { return row }
        guard !value(row,"title").isEmpty else { row["error"] = "缺少题名"; return row }
        let original = value(row,"key")
        if !original.isEmpty { row["originalKey"] = original }
        row["missing"] = (1...3).compactMap { value(row,bibliography[$0]).isEmpty ? fieldNames[$0] : nil }
        if let paper = duplicate(row) {
            row["duplicate"] = paper["id"]
            row["expectedVersion"] = paper["version"]
            row["key"] = paper["key"]
            var differences = [String]()
            for (field,label) in zip(bibliography,fieldNames) {
                let incoming = value(row,field), old = value(paper,field)
                if !incoming.isEmpty && incoming != old {
                    differences.append("\(label) · 保留 \(old.isEmpty ? "空值" : old)")
                }
            }
            if !original.isEmpty && original != value(paper,"key") { differences.append("保留原库引用键") }
            row["differences"] = differences
            return row
        }

        let preprint = value(row,"arxiv").lowercased().replacingOccurrences(of:#"v\d+$"#, with:"", options:.regularExpression)
        let sameDOI = versions[value(row,"doi").lowercased()]
        if let related = versions[preprint] ?? sameDOI ?? titles[referenceTitle(row)] {
            row["related"] = related["title"]
            row["relatedID"] = related["id"]
            if versions[preprint] != nil || (sameDOI != nil && value(related,"arxiv").isEmpty != preprint.isEmpty) {
                row["versionOf"] = related["id"]
            }
        }
        let author = value(row,"authors").split(separator:";").first?.split(separator:",").first?.split(separator:" ").last
        let prefix = (author.map(String.init) ?? value(row,"title")).filter { $0.isASCII && $0.isLetter }.prefix(22)
        let year = value(row,"year").filter { $0.isASCII && $0.isNumber }.prefix(4)
        let generated = (prefix.isEmpty ? "ref" + value(row,"referenceID").prefix(8) : String(prefix)) + year
        let base = validCitationKey(original) ? original : String(generated)
        var key = base, count = 1
        while keys.contains(key) {
            count += 1
            key = String(base.prefix(180)) + "-" + String(count)
        }
        row["key"] = key
        row["keyConflict"] = !original.isEmpty && key != original
        var reserved = row
        reserved["id"] = row["token"]
        reserved["version"] = 1
        include(reserved)
        return row
    }
}

extension Library {
    private func catalog() throws -> ReferenceCatalog {
        var index = ReferenceCatalog()
        for paper in try run("SELECT id,key,version,trashed,data FROM papers ORDER BY created") {
            guard let raw = paper["data"] as? String,
                  var item = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON
            else { throw Problem("书目数据损坏") }
            item["marks"] = nil
            for key in ["id","key","version"] { item[key] = paper[key] }
            item["trashed"] = paper["trashed"] as? Int == 1
            index.include(item)
        }
        return index
    }

    func pendingReferences(_ token: String? = nil) throws -> [JSON] {
        let rows = try run("SELECT payload FROM reference_queue" + (token == nil ? " ORDER BY rowid" : " WHERE token=?"),
                           token.map { [$0] } ?? [])
        return try rows.map {
            guard let data = $0["payload"] as? String,
                  let row = try JSONSerialization.jsonObject(with: Data(data.utf8)) as? JSON
            else { throw Problem("待收录条目损坏") }
            return row
        }
    }

    func queuedReference(_ token: String) throws -> JSON {
        guard let row = try pendingReferences(token).first else { throw Problem("待收录条目已变化") }
        return row
    }

    private func storePreview(_ row: JSON) throws {
        let token = value(row,"token")
        if value(row,"format") == "web" { webPreviews[token] = row; return }
        try run("INSERT INTO reference_queue VALUES(?,?) ON CONFLICT(token) DO UPDATE SET payload=excluded.payload",
                [token,try encode(row)])
    }

    private func checkProject(_ project: String) throws {
        if !project.isEmpty, try run("SELECT 1 FROM projects WHERE name=?", [project]).isEmpty {
            throw Problem("目标项目已不存在")
        }
    }

    func stageReferences(_ input: [JSON], project: String?, replacing: String? = nil) throws -> [JSON] {
        guard !input.isEmpty, input.count <= 2000 else { throw Problem("请选择 1 至 2000 条书目") }
        try checkProject(project ?? "")
        var index = try catalog()
        let web = input.count == 1 && value(input[0],"format") == "web"
        var batch = UUID().uuidString
        if web { webPreviews.removeAll() }
        if !web { try run("BEGIN IMMEDIATE") }
        do {
            if let replacing {
                guard input.count == 1 else { throw Problem("每次仅重试一条记录") }
                batch = value(try queuedReference(replacing), "batch")
                // Lookups finish one at a time. Reserve earlier results just like a file batch.
                for var prior in try pendingReferences() where value(prior,"batch") == batch &&
                    value(prior,"token") != replacing && prior["key"] != nil && prior["error"] == nil && prior["duplicate"] == nil {
                    prior["id"] = prior["token"]
                    prior["version"] = 1
                    index.include(prior)
                }
            }
            var rows = [JSON]()
            for var row in input {
                row["token"] = replacing ?? UUID().uuidString
                row["project"] = project ?? ""
                row["batch"] = batch
                row["revision"] = UUID().uuidString
                if row["provider"] != nil && row["title"] == nil && row["error"] == nil { row["pending"] = true }
                for key in ["url","pdfURL"] {
                    if let url = row[key] as? String, !url.isEmpty {
                        let https = url.replacingOccurrences(of: #"^http://"#, with:"https://", options:[.regularExpression,.caseInsensitive])
                        row[key] = safeReferenceURL(https)?.absoluteString
                    }
                }
                let signature = (bibliography + ["url","key"]).map { value(row,$0) }.joined(separator:"\n")
                row["referenceID"] = digest(Data(signature.utf8))
                let preview = index.preview(row)
                try storePreview(preview)
                rows.append(preview)
            }
            if !web { try run("COMMIT") }
            return rows
        } catch {
            if !web { _ = try? run("ROLLBACK") }
            throw error
        }
    }

    func finishLookup(_ request: JSON, result: Result<JSON,Error>) throws -> JSON {
        let token = value(request,"token")
        let current = try queuedReference(token)
        guard value(current,"revision") == value(request,"revision") else { throw Problem("本条查询已更新") }
        var row: JSON = ["format":"ids"]
        for key in ["origin","identifier","provider","raw",value(request,"provider")] { row[key] = request[key] }
        switch result {
        case .success(let fields): row.merge(fields) { _, new in new }
        case .failure(let error): row["error"] = error.localizedDescription
        }
        return try stageReferences([row], project: value(request,"project"), replacing: token)[0]
    }

    func retryReference(_ token: String, text: String) throws -> JSON {
        let row = try queuedReference(token)
        let format = value(row,"format")
        var retry = parseReferences(text, format:format)
        if format != "ids", retry.count == 1 { retry[0]["origin"] = row["origin"] }
        return try stageReferences(retry, project:value(row,"project"), replacing:token)[0]
    }

    func discardReferences(_ tokens: [String]) throws {
        for token in tokens {
            if webPreviews.removeValue(forKey: token) == nil { try run("DELETE FROM reference_queue WHERE token=?", [token]) }
        }
    }

    func commitReferences(_ items: [JSON], project: String?) throws -> JSON {
        var ids = [String](), newIDs = [String](), duplicates = 0, errors = [JSON]()
        try run("BEGIN IMMEDIATE")
        do {
            var index = try catalog()
            for choice in items {
                let token = value(choice,"token")
                guard let row = try webPreviews[token] ?? pendingReferences(token).first else { continue }
                let destination = project ?? value(row,"project")
                try checkProject(destination)
                if row["error"] != nil || row["pending"] as? Bool == true {
                    errors.append(row); continue
                }
                if row["keyConflict"] as? Bool == true && choice["acceptKey"] as? Bool != true {
                    var failure = row
                    failure["error"] = "请确认建议引用键"
                    errors.append(failure); continue
                }
                let key = value(row,"key")
                let match = index.duplicate(row)
                let expected = value(row,"duplicate")
                if match?["id"] as? String != row["duplicate"] as? String ||
                   (!ids.contains(expected) && match?["version"] as? Int != row["expectedVersion"] as? Int) ||
                   (match == nil && index.keys.contains(key)) {
                    var updated = row
                    for name in ["duplicate","expectedVersion","related","relatedID","versionOf","differences","keyConflict"] { updated[name] = nil }
                    updated["key"] = row["originalKey"]
                    var recomputed = index
                    updated = recomputed.preview(updated)
                    try storePreview(updated)
                    errors.append(updated)
                    continue
                }
                if let id = match?["id"] as? String {
                    var paper = try load(id)
                    var projects = paper["projects"] as? [String] ?? []
                    var changed = false
                    if !destination.isEmpty && !projects.contains(destination) {
                        projects.append(destination)
                        paper["projects"] = projects
                        changed = true
                    }
                    if (row["differences"] as? [String])?.isEmpty == false && paper["needsReview"] as? Bool != true {
                        paper["needsReview"] = true
                        changed = true
                    }
                    for (field,others) in [("url","otherURLs"),("pdfURL","otherPDFURLs")] {
                        let incoming = value(row,field), current = value(paper,field)
                        var links = paper[others] as? [String] ?? []
                        if incoming.isEmpty || incoming == current || links.contains(incoming) { continue }
                        if current.isEmpty { paper[field] = incoming }
                        else { links.append(incoming); paper[others] = links }
                        changed = true
                    }
                    if value(paper,"origin").isEmpty && !value(row,"origin").isEmpty {
                        paper["origin"] = row["origin"]
                        changed = true
                    }
                    if changed { index.include(try save(paper,actor:"desktop:import")) }
                    if !ids.contains(id) { ids.append(id) }
                    duplicates += 1
                } else {
                    guard validCitationKey(key), UUID(uuidString: token) != nil else { throw Problem("无效引用键") }
                    var data = row.filter { referenceFields.contains($0.key) }
                    for name in bibliography { data[name] = value(row,name) }
                    let source = value(row,"origin")
                    data["fieldSources"] = Dictionary(uniqueKeysWithValues: metadataFields.compactMap {
                        value(row,$0).isEmpty ? nil : ($0, source)
                    })
                    let parent = value(row,"versionOf")
                    if !parent.isEmpty, try !run("SELECT 1 FROM papers WHERE id=? AND trashed=0", [parent]).isEmpty {
                        data["versions"] = [parent]
                        data["relatedID"] = nil
                    }
                    data["favorite"] = false
                    data["needsReview"] = (row["missing"] as? [String])?.isEmpty == false || row["related"] != nil
                    data["projects"] = destination.isEmpty ? [] : [destination]
                    data["marks"] = [JSON]()
                    data["tags"] = [String]()
                    let now = Date().timeIntervalSince1970
                    try run("""
                        INSERT INTO papers(id,hash,key,pages,created,version,trashed,data,source,actor)
                        VALUES(?,?,?,0,?,1,0,?,?,'desktop:import')
                        """,[token,"ref:" + token,key,now,try encode(data),value(row,"origin")])
                    if row["keyConflict"] as? Bool == true {
                        try run("INSERT INTO reference_keys(id,original,proposed,actor,created,version) VALUES(?,?,?,'desktop:import',?,1)",
                                [token,value(row,"originalKey"),key,now])
                    }
                    if data["versions"] != nil {
                        try linkVersion(token, to: parent)
                        index.include(try load(parent))
                    }
                    index.include(try load(token))
                    ids.append(token)
                    newIDs.append(token)
                }
                try run("DELETE FROM reference_queue WHERE token=?", [token])
            }
            try run("COMMIT")
            for item in items where !errors.contains(where: { value($0,"token") == value(item,"token") }) {
                webPreviews[value(item,"token")] = nil
            }
            return ["added":newIDs.count,"duplicates":duplicates,"errors":errors,"ids":ids,"newIDs":newIDs]
        } catch { _ = try? run("ROLLBACK"); throw error }
    }

    func undoReference(_ id: String, version: Int) throws {
        try run("BEGIN IMMEDIATE")
        do {
            guard try !run("SELECT 1 FROM reference_keys WHERE id=? AND version=? AND undone IS NULL", [id,version]).isEmpty,
                  try run("SELECT 1 FROM drafts WHERE id=?", [id]).isEmpty else { throw Problem("条目有新修订，已保留") }
            var paper = try load(id)
            guard paper["version"] as? Int == version else { throw Problem("文献版本已变化") }
            paper["trashed"] = true
            _ = try save(paper, actor:"desktop:undoImport")
            try run("UPDATE reference_keys SET undone=?,undo_version=? WHERE id=?", [Date().timeIntervalSince1970,version+1,id])
            try run("COMMIT")
        } catch { _ = try? run("ROLLBACK"); throw error }
    }

    func attachReference(_ id: String, version: Int, url: URL, bytes: Data? = nil, synced: Bool = false) throws {
        guard UUID(uuidString:id) != nil else { throw Problem("未找到文献") }
        let data = try bytes ?? readImportSource(url)
        let pdf = try inspectPDF(url, project:nil, bytes:data)
        let file = files.appendingPathComponent(id + ".pdf")
        try run("BEGIN IMMEDIATE")
        var written = false
        do {
            guard try run("SELECT 1 FROM papers WHERE hash=?", [pdf.hash]).isEmpty else {
                throw Problem("相同 PDF 已在库中，保留现有条目")
            }
            let expected = try expectedAttachment(id, hash: pdf.hash, pages: pdf.pages)
            guard !synced || expected != nil else { throw staleLibrary }
            let clean = try synced && cleanBeforeIndexing(id)
            let marks = expected ?? []
            let encoded = String(decoding: try JSONSerialization.data(withJSONObject: marks), as: UTF8.self)
            guard try !run("""
                UPDATE papers SET hash=?,pages=?,source=?,data=json_set(data,'$.marks',json(?)),actor='desktop:attach',version=version+1
                WHERE id=? AND version=? AND pages=0 AND hash=? AND trashed=0 RETURNING id
                """,[pdf.hash,pdf.pages,url.lastPathComponent,encoded,id,version,"ref:" + id]).isEmpty
            else { throw Problem("文献已变更，请重新打开") }
            try checkFilesDirectory()
            if clean { try run("DELETE FROM sync_library_dirty WHERE id=?", [id]) }
            if synced {
                // A crash may have published this exact file before SQLite committed.
                var info = stat()
                if lstat(file.path, &info) == 0 {
                    let existing = try syncBytes(file, limit: data.count)
                    guard existing.count == data.count, digest(existing) == pdf.hash else {
                        throw Problem("已有附件与待收原件不符，已保留现有文件。")
                    }
                } else {
                    guard errno == ENOENT else { throw Problem("无法核对现有附件，请检查权限。") }
                    try publishSync(data, directory: files, identity: LibraryLocation.identity(files, directory: true),
                                    name: file.lastPathComponent) {}
                }
            } else {
                try data.write(to: file, options: .withoutOverwriting)
                written = true
            }
            try run("COMMIT")
        } catch {
            _ = try? run("ROLLBACK")
            if written { try? FileManager.default.removeItem(at:file) }
            throw error
        }
    }
}

func referenceFile(_ url: URL) throws -> [JSON] {
    let ext = url.pathExtension.lowercased()
    let format = ext == "ris" ? "ris" : "bib"
    let source = url.lastPathComponent
    let failure: JSON = ["format":format, "origin":source, "raw":"", "error":"无法解析书目文件"]
    guard ["bib","bibtex","ris"].contains(ext),
          let info = try? url.resourceValues(forKeys:[.isRegularFileKey,.fileSizeKey]),
          info.isRegularFile == true, let size = info.fileSize, size <= 16 * 1024 * 1024,
          let bytes = try? Data(contentsOf:url),
          let text = String(data:bytes,encoding:.utf8) ?? String(data:bytes,encoding:.windowsCP1252)
    else { return [failure] }
    var rows = parseReferences(text.replacingOccurrences(of:"\u{feff}",with:""),format:format)
    if rows.isEmpty { return [failure.merging(["raw":String(text.prefix(32768))]) { _,new in new }] }
    for i in rows.indices { rows[i]["origin"] = value(rows[i],"origin") + " · " + source }
    return rows
}

// A URL can offer a single draft only. Project, filename, keys and actions are never accepted from the browser.
func browserReference(_ url: URL) -> JSON? {
    guard url.absoluteString.utf8.count <= 24576, url.scheme == "refshelf", url.host == "import",
          url.user == nil, url.password == nil, url.port == nil, url.fragment == nil,
          url.path.isEmpty || url.path == "/",
          let query = URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems else { return nil }
    let limits = ["title":1600,"authors":3000,"year":4,"journal":600,"doi":400,"pmid":16,"arxiv":128,"url":4096,"pdfURL":4096]
    var row: JSON = ["format":"web","raw":""]
    for item in query {
        guard let limit = limits[item.name], row[item.name] == nil, let raw = item.value,
              !raw.isEmpty, raw.utf8.count <= limit, raw.rangeOfCharacter(from:.controlCharacters) == nil else { return nil }
        switch item.name {
        case "url","pdfURL":
            guard let link = safeReferenceURL(raw) else { return nil }
            row[item.name] = link.absoluteString
        case "doi","arxiv","pmid":
            guard let id = normalizedIdentifier(raw,provider:item.name) else { return nil }
            row[item.name] = id
        case "year":
            guard raw.count == 4 && raw.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
            row[item.name] = raw
        default: row[item.name] = raw.trimmingCharacters(in:.whitespacesAndNewlines)
        }
    }
    guard !value(row,"title").isEmpty, let origin = URL(string:value(row,"url"))?.host else { return nil }
    row["origin"] = origin
    return row
}
