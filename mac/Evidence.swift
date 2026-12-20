import Foundation
import PDFKit

private struct EvidenceSection {
    let title: String
    let path: [String]
    let page: Int
    var endPage: Int
    let source: String
    let startY: Double?
    var endY: Double?

    var json: JSON {
        ["title": title, "path": path, "page": page, "endPage": endPage, "source": source]
    }
}

private func evidencePaper(_ paper: JSON, id: String) throws -> JSON {
    guard paper["id"] as? String == id,
          let key = paper["key"] as? String,
          let hash = paper["hash"] as? String,
          let version = paper["version"] as? Int,
          let pages = paper["pages"] as? Int, pages > 0 else {
        throw Problem("文献标识或版本不完整")
    }
    var result: JSON = ["id": id, "key": key, "hash": hash, "version": version, "pages": pages]
    for field in ["title", "authors", "doi", "year", "journal"] {
        if let value = paper[field] as? String { result[field] = value }
    }
    return result
}

func openLink(id: String, hash: String, page: Int, box: [Double]? = nil) -> String {
    let base = "refshelf://open/\(id)/\(hash)/\(page)"
    if let box, box.count == 4, box.allSatisfy(\.isFinite) {
        return base + "?" + box.map { String($0) }.joined(separator: ",")
    }
    return base
}

private func destinationY(_ destination: PDFDestination) -> Double? {
    guard let page = destination.page else { return nil }
    let crop = page.bounds(for: .cropBox), shown = crop.applying(page.transform(for: .cropBox)).standardized
    guard shown.height > 0 else { return nil }
    let point = destination.point.applying(page.transform(for: .cropBox))
    let value = Double((shown.maxY - point.y) / shown.height)
    return value.isFinite && value >= 0 && value <= 1 ? value : nil
}

private func nativeSections(_ library: Library, id: String, pages: Int) throws -> [EvidenceSection] {
    guard let file = try? library.file(id), let document = PDFDocument(url: file),
          let root = document.outlineRoot else { return [] }
    var sections: [EvidenceSection] = []
    func visit(_ outline: PDFOutline, path: [String]) {
        for index in 0..<outline.numberOfChildren {
            guard let child = outline.child(at: index) else { continue }
            let label = child.label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let childPath = label.isEmpty ? path : path + [label]
            if !label.isEmpty, let destination = child.destination, let pdfPage = destination.page {
                let page = document.index(for: pdfPage) + 1
                if page > 0, page <= pages {
                    sections.append(EvidenceSection(title: label, path: childPath, page: page,
                                                    endPage: pages, source: "outline",
                                                    startY: destinationY(destination)))
                }
            }
            visit(child, path: childPath)
        }
    }
    visit(root, path: [])
    return sections.sorted { $0.page < $1.page }
}

private func evidenceSections(_ library: Library, id: String, hash: String, pages: Int,
                              allowIndexing: Bool) throws -> [EvidenceSection] {
    var sections = try nativeSections(library, id: id, pages: pages)
    if sections.isEmpty {
        if allowIndexing {
            for _ in 0..<2 {
                if try !indexNext(library, preferredID: nil, preferredPage: nil, onlyID: id) { break }
            }
        }
        // Use the corrected lines in reading order. Avoid decoding every word box on every page.
        let rows = try library.run("""
            SELECT b.page,b.text,b.y FROM index_blocks b
            JOIN index_pages p ON p.id=b.id AND p.page=b.page
            WHERE p.id=? AND p.hash=? AND p.version=? AND p.status='done'
            ORDER BY b.page,b.ordinal
            """, [id, hash, indexVersion])
        for row in rows {
            guard let title = row["text"] as? String, let page = row["page"] as? Int,
                  blockKind(title) == "section" else { continue }
            sections.append(EvidenceSection(title: title, path: [title], page: page, endPage: pages,
                                            source: "heading", startY: row["y"] as? Double))
        }
    }
    for index in sections.indices.dropLast() {
        let next = sections[index + 1]
        let splitPage = (next.startY ?? 0) > 0
        sections[index].endPage = max(sections[index].page, next.page - (splitPage ? 0 : 1))
        if splitPage { sections[index].endY = next.startY }
    }
    return sections
}

private func matchedSection(_ name: String, in sections: [EvidenceSection]) -> EvidenceSection? {
    let needle = name.trimmingCharacters(in: .whitespacesAndNewlines)
        .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
    guard !needle.isEmpty else { return nil }
    return sections.first { section in
        [section.title, section.path.joined(separator: " > ")].contains {
            $0.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current) == needle
        }
    }
}

private func sectionPath(for page: Int, y: Double? = nil, sections: [EvidenceSection]) -> [String] {
    sections.last { section in
        guard section.page <= page, page <= section.endPage else { return false }
        guard let y else { return true }
        return (page != section.page || y >= (section.startY ?? 0)) &&
               (page != section.endPage || y < (section.endY ?? 1))
    }?.path ?? []
}

func researchSection(_ library: Library, id: String, hash: String, pages: Int, page: Int, y: Double) throws -> [String] {
    let sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: false)
    return sectionPath(for: page, y: y, sections: sections)
}

private func coverage(_ library: Library, id: String, hash: String, pages: Int,
                      range: ClosedRange<Int>? = nil) throws -> (indexed: Int, missing: [Int], unavailable: [Int]) {
    guard pages > 0 else { return (0, [], []) }
    let rows = try library.run("""
        SELECT page,status FROM index_pages WHERE id=? AND hash=? AND version=? ORDER BY page
        """, [id, hash, indexVersion])
    let statuses = Dictionary(uniqueKeysWithValues: rows.compactMap { row -> (Int, String)? in
        guard let page = row["page"] as? Int, let status = row["status"] as? String else { return nil }
        return (page, status)
    })
    let expected = range ?? 1...pages
    return (expected.filter { statuses[$0] == "done" }.count,
            expected.filter { statuses[$0] == nil || statuses[$0] == "pending" },
            expected.filter { ["partial", "error"].contains(statuses[$0] ?? "") })
}

private func baseEvidence(_ metadata: JSON) -> JSON {
    ["paper": metadata,
     "attachment": ["id": metadata["id"]!, "key": metadata["key"]!, "hash": metadata["hash"]!],
     "id": metadata["id"]!, "key": metadata["key"]!, "hash": metadata["hash"]!,
     "version": metadata["version"]!]
}

@discardableResult
private func progressIndex(_ library: Library, id: String, pages: ClosedRange<Int>, limit: Int = 2) throws -> Int {
    let done = try library.run("""
        SELECT page FROM index_pages i JOIN papers p ON p.id=i.id AND p.hash=i.hash
        WHERE i.id=? AND i.version=? AND i.status IN ('done','partial','error') AND i.page BETWEEN ? AND ?
        """, [id, indexVersion, pages.lowerBound, pages.upperBound])
    let known = Set(done.compactMap { $0["page"] as? Int })
    let missing = pages.lazy.filter { !known.contains($0) }.prefix(limit)
    for page in missing {
        _ = try indexNext(library, preferredID: id, preferredPage: page, onlyID: id)
    }
    return missing.count
}

private func reliable(_ boxes: [[Double]], in blocks: [JSON]) -> Bool {
    boxes.allSatisfy { box in
        blocks.contains { block in
            (block["box"] as? [Double]) == box &&
                ((block["confidence"] as? Double ?? 0) >= 0.8 || block["corrected"] as? Bool == true)
        }
    }
}

private func paragraphs(_ blocks: [JSON], page: Int, path: [String], metadata: JSON,
                        section: EvidenceSection? = nil, sections: [EvidenceSection] = []) -> [JSON] {
    let elements = structuredElements(blocks)
    let start: Int
    if let section, page == section.page {
        let folded = section.title.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
        if let heading = elements.firstIndex(where: {
            ($0["text"] as? String)?.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current) == folded
        }) {
            start = heading + 1
        } else if let y = section.startY, let boundary = elements.firstIndex(where: {
            (($0["boxes"] as? [[Double]])?.first?[1] ?? -1) >= y
        }) {
            start = elements[boundary]["kind"] as? String == "section" ? boundary + 1 : boundary
        } else { return [] }
    } else { start = 0 }
    var result: [JSON] = []
    for element in elements.dropFirst(start) {
        guard let kind = element["kind"] as? String else { continue }
        if let section, page == section.endPage, let end = section.endY,
           let y = (element["boxes"] as? [[Double]])?.first?[1], y >= end { break }
        if section != nil, kind == "section" { break }
        guard kind == "paragraph", let text = element["text"] as? String,
              let boxes = element["boxes"] as? [[Double]] else { continue }
        let safe = reliable(boxes, in: blocks)
        let location = sections.isEmpty ? path : sectionPath(for: page, y: boxes.first?[1], sections: sections)
        var item: JSON = ["text": text, "page": page, "section": location,
                          "id": metadata["id"]!, "key": metadata["key"]!,
                          "hash": metadata["hash"]!, "version": metadata["version"]!]
        if safe { item["boxes"] = boxes }
        item["url"] = openLink(id: metadata["id"] as! String, hash: metadata["hash"] as! String,
                               page: page, box: safe ? boxes.first : nil)
        result.append(item)
    }
    return result
}

private func readEvidence(_ library: Library, metadata: JSON, args: JSON) throws -> JSON {
    let id = metadata["id"] as! String, hash = metadata["hash"] as! String
    let pages = metadata["pages"] as! Int
    let requestedSection = args["section"] as? String
    if let requestedSection {
        var sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: false)
        var section = matchedSection(requestedSection, in: sections)
        var budget = 2
        if section == nil, pages > 0 {
            budget -= try progressIndex(library, id: id, pages: 1...pages)
            sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: false)
            section = matchedSection(requestedSection, in: sections)
        }
        guard let section else {
            let status = try coverage(library, id: id, hash: hash, pages: pages)
            var result = baseEvidence(metadata)
            result["state"] = !status.missing.isEmpty ? "unrecognized" :
                (!status.unavailable.isEmpty ? "unavailable" : "missing")
            result["section"] = []; result["paragraphs"] = []; result["blocks"] = []
            result["missing"] = status.missing; result["unavailable"] = status.unavailable
            result["incomplete"] = !status.missing.isEmpty || !status.unavailable.isEmpty
            return result
        }
        let rawCursor: Int?
        if let value = args["cursor"] as? Int { rawCursor = value }
        else if let value = args["cursor"] as? String { rawCursor = Int(value) }
        else { rawCursor = section.page }
        guard let cursor = rawCursor, cursor >= section.page, cursor <= section.endPage else {
            throw Problem("章节游标无效")
        }
        let last = min(section.endPage, cursor + 1), window = cursor...last
        if budget > 0 { _ = try progressIndex(library, id: id, pages: window, limit: budget) }
        var projected: [JSON] = []
        for page in window {
            let indexed = try indexedPage(library, id: id, page: page)
            guard indexed["pending"] as? Bool != true, let blocks = indexed["blocks"] as? [JSON] else { continue }
            projected += paragraphs(blocks, page: page, path: section.path, metadata: metadata, section: section)
        }
        for index in projected.indices { projected[index]["number"] = index + 1 }
        if let requested = args["paragraph"] as? Int {
            guard requested > 0 else { throw Problem("段落编号无效") }
            projected = projected.filter { $0["number"] as? Int == requested }
        }
        let status = try coverage(library, id: id, hash: hash, pages: pages,
                                  range: section.page...section.endPage)
        var result = baseEvidence(metadata)
        result["page"] = cursor; result["section"] = section.path; result["blocks"] = []
        result["paragraphs"] = projected; result["url"] = openLink(id: id, hash: hash, page: cursor)
        result["indexedPages"] = status.indexed; result["missing"] = status.missing
        result["unavailable"] = status.unavailable
        result["incomplete"] = !status.missing.isEmpty || !status.unavailable.isEmpty
        if last < section.endPage { result["continuation"] = String(last + 1) }
        result["state"] = !projected.isEmpty ? "ready" : (!status.unavailable.isEmpty && status.missing.isEmpty ?
            "unavailable" : (!status.missing.isEmpty ? "unrecognized" : "missing"))
        return result
    }

    guard let page = args["page"] as? Int, page > 0, page <= pages else {
        throw Problem("缺少或无法识别页码")
    }
    var indexed = try indexedPage(library, id: id, page: page)
    if indexed["pending"] as? Bool == true, indexed["error"] == nil {
        _ = try progressIndex(library, id: id, pages: page...page, limit: 1)
        indexed = try indexedPage(library, id: id, page: page)
    }
    let sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: false)
    let status = try coverage(library, id: id, hash: hash, pages: pages, range: page...page)
    var result = baseEvidence(metadata)
    let path = sectionPath(for: page, sections: sections)
    result["page"] = page; result["section"] = path
    result["url"] = openLink(id: id, hash: hash, page: page)
    result["ocr"] = indexed["ocr"] as? Bool ?? false
    guard indexed["pending"] as? Bool != true, let blocks = indexed["blocks"] as? [JSON] else {
        let unavailable = indexed["error"] != nil
        result["state"] = unavailable ? "unavailable" : "unrecognized"
        result["pending"] = !unavailable; result["blocks"] = []; result["paragraphs"] = []
        result["missing"] = unavailable ? [] : [page]
        result["unavailable"] = unavailable ? [page] : []
        result["incomplete"] = true
        if unavailable { result["error"] = "原页暂不可用" }
        return result
    }
    var projected = paragraphs(blocks, page: page, path: path, metadata: metadata, sections: sections)
    for index in projected.indices { projected[index]["number"] = index + 1 }
    if let requested = args["paragraph"] as? Int {
        guard requested > 0, let selected = projected.first(where: { $0["number"] as? Int == requested }) else {
            result["state"] = "missing"; result["blocks"] = []; result["paragraphs"] = []
            result["missing"] = status.missing; result["unavailable"] = status.unavailable
            result["indexedPages"] = status.indexed
            result["incomplete"] = !status.missing.isEmpty || !status.unavailable.isEmpty
            return result
        }
        projected = [selected]
        result["section"] = selected["section"]
        result["blocks"] = []
    } else {
        result["blocks"] = blocks
    }
    result["state"] = "ready"; result["pending"] = false
    result["paragraphs"] = projected; result["missing"] = status.missing
    result["unavailable"] = status.unavailable; result["indexedPages"] = status.indexed
    result["incomplete"] = !status.missing.isEmpty || !status.unavailable.isEmpty
    return result
}

private func searchEvidence(_ library: Library, metadata: JSON, args: JSON) throws -> JSON {
    guard let query = (args["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !query.isEmpty else { throw Problem("证据检索词不能为空") }
    let id = metadata["id"] as! String, hash = metadata["hash"] as! String
    let pages = metadata["pages"] as! Int
    let requestedSection = args["section"] as? String
    var sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: false)
    var section: EvidenceSection?
    var budget = 2
    if let name = requestedSection {
        section = matchedSection(name, in: sections)
        if section == nil, pages > 0 {
            budget -= try progressIndex(library, id: id, pages: 1...pages)
            sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: false)
            section = matchedSection(name, in: sections)
        }
        guard let found = section else {
            let status = try coverage(library, id: id, hash: hash, pages: pages)
            var result = baseEvidence(metadata)
            result["query"] = query; result["hits"] = []; result["section"] = []
            result["state"] = !status.missing.isEmpty ? "unrecognized" :
                (!status.unavailable.isEmpty ? "unavailable" : "missing")
            result["missing"] = status.missing; result["unavailable"] = status.unavailable
            result["indexedPages"] = status.indexed
            result["incomplete"] = !status.missing.isEmpty || !status.unavailable.isEmpty
            return result
        }
        section = found
    } else { section = nil }
    if pages > 0, budget > 0 {
        let range = section.map { $0.page...$0.endPage } ?? 1...pages
        if try progressIndex(library, id: id, pages: range, limit: budget) > 0 {
            sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: false)
            if let name = requestedSection { section = matchedSection(name, in: sections) }
        }
    }
    let range = section.map { $0.page...$0.endPage }
    let rawHits = try searchIndex(library, query: query, id: id, pages: range, limit: 501)
    let rawTruncated = rawHits.count > 500
    let foldedQuery = query.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
    var hits: [JSON] = []
    if let section {
        var seenPages = Set<Int>()
        for raw in rawHits.prefix(500) {
            guard hits.count < 21, let page = raw["page"] as? Int,
                  section.page...section.endPage ~= page, seenPages.insert(page).inserted else { continue }
            let indexed = try indexedPage(library, id: id, page: page)
            guard let blocks = indexed["blocks"] as? [JSON] else { continue }
            for paragraph in paragraphs(blocks, page: page, path: section.path,
                                        metadata: metadata, section: section) where hits.count < 21 {
                let text = paragraph["text"] as? String ?? ""
                guard text.folding(options: [.caseInsensitive, .diacriticInsensitive],
                                   locale: .current).contains(foldedQuery) else { continue }
                var hit: JSON = ["id": id, "hash": hash, "key": metadata["key"]!,
                                 "version": metadata["version"]!, "page": page, "text": text,
                                 "ocr": indexed["ocr"] as? Bool ?? false, "section": section.path]
                if let box = (paragraph["boxes"] as? [[Double]])?.first { hit["box"] = box }
                hit["url"] = openLink(id: id, hash: hash, page: page, box: hit["box"] as? [Double])
                hits.append(hit)
            }
        }
    } else {
        hits = rawHits.prefix(21).compactMap { raw in
            guard let page = raw["page"] as? Int else { return nil }
            var hit = raw
            hit["key"] = metadata["key"]; hit["version"] = metadata["version"]
            hit["section"] = sectionPath(for: page, y: (raw["box"] as? [Double])?[1], sections: sections)
            hit["url"] = openLink(id: id, hash: hash, page: page, box: raw["box"] as? [Double])
            return hit
        }
    }
    let status = try coverage(library, id: id, hash: hash, pages: pages, range: range)
    let truncated = rawTruncated || hits.count > 20
    if hits.count > 20 { hits.removeLast(hits.count - 20) }
    var result = baseEvidence(metadata)
    result["query"] = query; result["hits"] = hits; result["section"] = section?.path ?? []
    result["indexedPages"] = status.indexed; result["missing"] = status.missing
    result["unavailable"] = status.unavailable; result["incomplete"] = !status.missing.isEmpty || !status.unavailable.isEmpty
    result["truncated"] = truncated
    result["state"] = !hits.isEmpty ? "ready" : (!status.unavailable.isEmpty && status.missing.isEmpty ? "unavailable" :
        (!status.missing.isEmpty ? "unrecognized" : "missing"))
    return result
}

func agentEvidence(_ library: Library, paper: JSON, args: JSON) throws -> JSON {
    guard let id = args["id"] as? String else { throw Problem("缺少文献标识") }
    if paper["pages"] as? Int == 0 {
        return ["paper":paper, "id":id, "state":"unavailable", "incomplete":true,
                "error":"尚未添加 PDF", "hits":[], "paragraphs":[], "sections":[], "blocks":[]]
    }
    let metadata = try evidencePaper(paper, id: id)
    try prepareIndex(library)
    guard (try? library.file(id)) != nil else {
        var result = baseEvidence(metadata)
        result["state"] = "unavailable"
        result["error"] = "附件不可用"
        result["incomplete"] = true
        result["unavailable"] = Array(1...(metadata["pages"] as! Int))
        result["missing"] = []
        result["hits"] = []
        result["sections"] = []
        result["paragraphs"] = []
        result["blocks"] = []
        return result
    }
    switch args["op"] as? String {
    case "read": return try readEvidence(library, metadata: metadata, args: args)
    case "sections":
        let pages = metadata["pages"] as! Int, hash = metadata["hash"] as! String
        let sections = try evidenceSections(library, id: id, hash: hash, pages: pages, allowIndexing: true)
        let status = try coverage(library, id: id, hash: hash, pages: pages)
        var result = baseEvidence(metadata)
        result["sections"] = sections.map { section in
            var item = section.json
            item["id"] = id; item["key"] = metadata["key"]; item["hash"] = hash
            item["version"] = metadata["version"]
            item["url"] = openLink(id: id, hash: hash, page: section.page)
            return item
        }
        result["missing"] = status.missing
        result["unavailable"] = status.unavailable; result["indexedPages"] = status.indexed
        result["incomplete"] = !status.missing.isEmpty || !status.unavailable.isEmpty
        result["state"] = !sections.isEmpty ? "ready" : (!status.unavailable.isEmpty && status.missing.isEmpty ? "unavailable" :
            (!status.missing.isEmpty ? "unrecognized" : "missing"))
        return result
    case "evidence": return try searchEvidence(library, metadata: metadata, args: args)
    default: throw Problem("不支持的证据操作")
    }
}

private func citationText(_ value: Any?) -> String {
    if let value = value as? String { return value.trimmingCharacters(in: .whitespacesAndNewlines) }
    if let value = value as? Int { return String(value) }
    return ""
}

func formattedCitation(_ paper: JSON, style: String) throws -> String {
    let authors = citationText(paper["authors"]), year = citationText(paper["year"])
    switch style {
    case "author-year":
        let names = authors.components(separatedBy: CharacterSet(charactersIn: ";；\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        var lead = names.first ?? ""
        if let comma = lead.firstIndex(of: ",") { lead = String(lead[..<comma]) }
        else if let last = lead.split(whereSeparator: \.isWhitespace).last { lead = String(last) }
        if names.count > 1, !lead.isEmpty { lead += " et al." }
        return [lead, year].filter { !$0.isEmpty }.joined(separator: ", ")
    case "reference":
        let title = citationText(paper["title"]), journal = citationText(paper["journal"])
        let doi = citationText(paper["doi"])
        var parts: [String] = []
        if !authors.isEmpty { parts.append(authors) }
        if !year.isEmpty { parts.append("(" + year + ")") }
        if !title.isEmpty { parts.append(title) }
        if !journal.isEmpty { parts.append(journal) }
        if !doi.isEmpty { parts.append("https://doi.org/" + doi) }
        return parts.joined(separator: ". ")
    case "latex":
        let key = citationText(paper["key"])
        guard validCitationKey(key) else {
            throw Problem("引用键不可用于 LaTeX")
        }
        return "\\cite{" + key + "}"
    default: throw Problem("不支持的引用格式")
    }
}
