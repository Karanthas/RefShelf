import AppKit
import Foundation
import PDFKit
import Vision

// v3 did not distinguish a mixed page with failed OCR from a fully indexed page.
let indexVersion = 4

private struct WordBox {
    let text: String
    let box: [Double]
}

private struct IndexBlock {
    let text: String
    var correction: String?
    let box: [Double]
    let confidence: Double
    let words: [WordBox]
    let ocr: Bool
}

func prepareIndex(_ lib: Library) throws {
    try lib.run("""
        CREATE TABLE IF NOT EXISTS index_pages(
            id TEXT NOT NULL, page INTEGER NOT NULL, hash TEXT NOT NULL,
            version INTEGER NOT NULL, status TEXT NOT NULL, ocr INTEGER NOT NULL DEFAULT 0,
            error TEXT, updated REAL NOT NULL,
            PRIMARY KEY(id, page),
            FOREIGN KEY(id) REFERENCES papers(id) ON DELETE CASCADE
        )
        """)
    try lib.run("""
        CREATE TABLE IF NOT EXISTS index_blocks(
            id TEXT NOT NULL, page INTEGER NOT NULL, ordinal INTEGER NOT NULL,
            text TEXT NOT NULL, search TEXT NOT NULL,
            raw_text TEXT NOT NULL,
            x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
            confidence REAL NOT NULL, words TEXT NOT NULL DEFAULT '[]', ocr INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(id, page, ordinal),
            FOREIGN KEY(id, page) REFERENCES index_pages(id, page) ON DELETE CASCADE
        )
        """)
    let columns = Set(try lib.run("PRAGMA table_info(index_blocks)").compactMap { $0["name"] as? String })
    if !columns.contains("raw_text") {
        try lib.run("ALTER TABLE index_blocks ADD COLUMN raw_text TEXT NOT NULL DEFAULT ''")
        try lib.run("UPDATE index_blocks SET raw_text=text WHERE raw_text='' ")
    }
    if !columns.contains("words") {
        try lib.run("ALTER TABLE index_blocks ADD COLUMN words TEXT NOT NULL DEFAULT '[]'")
    }
    if !columns.contains("ocr") {
        try lib.run("ALTER TABLE index_blocks ADD COLUMN ocr INTEGER NOT NULL DEFAULT 0")
    }
    try lib.run("""
        CREATE VIRTUAL TABLE IF NOT EXISTS index_fts
        USING fts5(id UNINDEXED, page UNINDEXED, body, tokenize='trigram')
        """)
    try lib.run("""
        CREATE TABLE IF NOT EXISTS index_corrections(
            id TEXT NOT NULL, page INTEGER NOT NULL, ordinal INTEGER NOT NULL,
            text TEXT NOT NULL, updated REAL NOT NULL,
            PRIMARY KEY(id, page, ordinal),
            FOREIGN KEY(id) REFERENCES papers(id) ON DELETE CASCADE
        )
        """)
    try lib.run("DROP INDEX IF EXISTS index_blocks_search")
    try lib.run("CREATE INDEX IF NOT EXISTS index_pages_status ON index_pages(status)")
}

private func searchable(_ text: String) -> String {
    text.precomposedStringWithCompatibilityMapping
        .folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: .current)
        .lowercased()
}

private func clean(_ text: String) -> String {
    text.replacingOccurrences(of: "\u{00ad}", with: "")
        .replacingOccurrences(of: #"(?<=\p{L})-\s*\n\s*(?=\p{Ll})"#, with: "", options: .regularExpression)
        .replacingOccurrences(of: #"[\t ]+"#, with: " ", options: .regularExpression)
        .replacingOccurrences(of: #"\s*\n\s*"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

private func clipped(_ value: Double) -> Double { min(1, max(0, value)) }

private func normalized(_ rect: CGRect, on page: PDFPage) -> [Double]? {
    let crop = page.bounds(for: .cropBox)
    guard crop.width > 0, crop.height > 0, rect.width > 0, rect.height > 0 else { return nil }
    let transform = page.transform(for: .cropBox)
    let shownCrop = crop.applying(transform).standardized
    let shown = rect.applying(transform).standardized
    guard shownCrop.width > 0, shownCrop.height > 0 else { return nil }
    let x = clipped((shown.minX - shownCrop.minX) / shownCrop.width)
    let y = clipped((shownCrop.maxY - shown.maxY) / shownCrop.height)
    let maxX = clipped((shown.maxX - shownCrop.minX) / shownCrop.width)
    let maxY = clipped((shownCrop.maxY - shown.minY) / shownCrop.height)
    guard maxX > x, maxY > y else { return nil }
    return [x, y, maxX - x, maxY - y]
}

private func readingOrder(_ blocks: [IndexBlock]) -> [IndexBlock] {
    func topDown(_ values: [IndexBlock]) -> [IndexBlock] {
        values.sorted { left, right in
            left.box[1] == right.box[1] ? left.box[0] < right.box[0] : left.box[1] < right.box[1]
        }
    }
    func columns(_ values: [IndexBlock]) -> [IndexBlock] {
        let left = values.filter { $0.box[0] + $0.box[2] / 2 <= 0.5 }
        let right = values.filter { $0.box[0] + $0.box[2] / 2 > 0.5 }
        return left.count >= 2 && right.count >= 2 ? topDown(left) + topDown(right) : topDown(values)
    }
    func spansPage(_ block: IndexBlock) -> Bool {
        block.box[2] > 0.62 || (block.box[0] < 0.42 && block.box[0] + block.box[2] > 0.58)
    }
    let spanning = topDown(blocks.filter(spansPage))
    var remaining = blocks.filter { !spansPage($0) }, result: [IndexBlock] = []
    for separator in spanning {
        let before = remaining.filter { $0.box[1] < separator.box[1] }
        result += columns(before)
        result.append(separator)
        remaining.removeAll { $0.box[1] < separator.box[1] }
    }
    return result + columns(remaining)
}

private func pdfBlocks(_ page: PDFPage) -> [IndexBlock] {
    guard let selection = page.selection(for: NSRange(location: 0, length: page.string?.utf16.count ?? 0)) else {
        return []
    }
    var blocks: [IndexBlock] = []
    for line in selection.selectionsByLine() {
        let text = clean(line.string ?? "")
        guard !text.isEmpty, let box = normalized(line.bounds(for: page), on: page) else { continue }
        blocks.append(IndexBlock(text: text, box: box, confidence: 1, words: [], ocr: false))
    }
    if blocks.isEmpty {
        let text = clean(page.string ?? "")
        if !text.isEmpty, let box = normalized(selection.bounds(for: page), on: page) {
            blocks.append(IndexBlock(text: text, box: box, confidence: 1, words: [], ocr: false))
        }
    }
    return readingOrder(blocks)
}

private func pageImage(_ page: PDFPage) -> CGImage? {
    let bounds = page.bounds(for: .cropBox)
    guard bounds.width > 0, bounds.height > 0 else { return nil }
    // A moderate raster avoids Vision allocating a large video-format pixel buffer while
    // remaining sufficient for ordinary printed pages.
    let maximum = 1400.0
    let scale = min(3, maximum / max(bounds.width, bounds.height))
    let thumbnail = page.thumbnail(of: NSSize(width: max(1, bounds.width * scale), height: max(1, bounds.height * scale)), for: .cropBox)
    let image = NSImage(size: thumbnail.size, flipped: false) { area in
        NSColor.white.setFill()
        area.fill()
        thumbnail.draw(in: area)
        return true
    }
    var proposed = CGRect(origin: .zero, size: image.size)
    return image.cgImage(forProposedRect: &proposed, context: nil, hints: nil)
}

private func ocrBlocks(_ page: PDFPage, region: CGRect? = nil) throws -> [IndexBlock] {
    guard let image = pageImage(page) else { throw Problem("无法渲染这一页") }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let desired = ["zh-Hans", "zh-Hant", "en-US"]
    let supported = try request.supportedRecognitionLanguages()
    request.recognitionLanguages = desired.filter(supported.contains)
    request.automaticallyDetectsLanguage = true
    if let region { request.regionOfInterest = region }
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    guard let observations = request.results else { return [] }
    func topLeft(_ observed: CGRect) -> [Double]? {
        let rect: CGRect
        if let region {
            rect = CGRect(x: region.minX + observed.minX * region.width,
                          y: region.minY + observed.minY * region.height,
                          width: observed.width * region.width,
                          height: observed.height * region.height)
        } else {
            rect = observed
        }
        let x = clipped(rect.minX), y = clipped(1 - rect.maxY)
        let maxX = clipped(rect.maxX), maxY = clipped(1 - rect.minY)
        guard maxX > x, maxY > y else { return nil }
        return [x, y, maxX - x, maxY - y]
    }
    let expression = try NSRegularExpression(pattern: #"\S+"#)
    let blocks: [IndexBlock] = observations.compactMap { observation -> IndexBlock? in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let text = clean(candidate.string)
        guard !text.isEmpty, let lineBox = topLeft(observation.boundingBox) else { return nil }
        let range = NSRange(candidate.string.startIndex..., in: candidate.string)
        let words = expression.matches(in: candidate.string, range: range).compactMap { match -> WordBox? in
            guard let wordRange = Range(match.range, in: candidate.string),
                  let observed = try? candidate.boundingBox(for: wordRange),
                  let box = topLeft(observed.boundingBox) else { return nil }
            return WordBox(text: String(candidate.string[wordRange]), box: box)
        }
        return IndexBlock(text: text, box: lineBox, confidence: Double(candidate.confidence), words: words, ocr: true)
    }
    return readingOrder(blocks)
}

private func encodedWords(_ words: [WordBox]) throws -> String {
    let value = words.map { ["text": $0.text, "box": $0.box] as JSON }
    let data = try JSONSerialization.data(withJSONObject: value)
    guard let result = String(data: data, encoding: .utf8) else { throw Problem("无法保存文字位置") }
    return result
}

private func decodedWords(_ value: Any?) -> [WordBox] {
    guard let raw = value as? String, let data = raw.data(using: .utf8),
          let values = try? JSONSerialization.jsonObject(with: data) as? [JSON] else { return [] }
    return values.compactMap { value in
        guard let text = value["text"] as? String, let box = value["box"] as? [Double], box.count == 4 else { return nil }
        return WordBox(text: text, box: box)
    }
}

private func focusedBox(_ needle: String, words: [WordBox], fallback: [Double]) -> [Double] {
    let searches = words.map { searchable($0.text) }
    let body = searches.joined(separator: " ")
    guard let match = body.range(of: needle) else { return fallback }
    let start = body.distance(from: body.startIndex, to: match.lowerBound)
    let end = body.distance(from: body.startIndex, to: match.upperBound)
    var cursor = 0, selected: [WordBox] = []
    for (index, word) in words.enumerated() {
        let next = cursor + searches[index].count
        if next > start && cursor < end { selected.append(word) }
        cursor = next + 1
    }
    guard let first = selected.first else { return fallback }
    let minX = selected.reduce(first.box[0]) { min($0, $1.box[0]) }
    let minY = selected.reduce(first.box[1]) { min($0, $1.box[1]) }
    let maxX = selected.reduce(first.box[0] + first.box[2]) { max($0, $1.box[0] + $1.box[2]) }
    let maxY = selected.reduce(first.box[1] + first.box[3]) { max($0, $1.box[1] + $1.box[3]) }
    return [minX, minY, maxX - minX, maxY - minY]
}

func regionOCR(_ lib: Library, id: String, page: Int, box: [Double]) throws -> JSON {
    guard page > 0, box.count == 4, box.allSatisfy(\.isFinite),
          box[0] >= 0, box[1] >= 0, box[2] > 0, box[3] > 0,
          box[0] + box[2] <= 1.0001, box[1] + box[3] <= 1.0001 else {
        throw Problem("识别区域无效")
    }
    guard let document = PDFDocument(url: try lib.file(id)), let pdfPage = document.page(at: page - 1) else {
        throw Problem("未找到这一页")
    }
    let left = clipped(box[0]), top = clipped(box[1])
    let right = clipped(box[0] + box[2]), bottom = clipped(box[1] + box[3])
    let roi = CGRect(x: left, y: 1 - bottom, width: right - left, height: bottom - top)
    let topLeftROI = CGRect(x: left, y: top, width: right - left, height: bottom - top)
    let blocks: [JSON] = try ocrBlocks(pdfPage, region: roi).compactMap { block in
        let rect = CGRect(x: block.box[0], y: block.box[1], width: block.box[2], height: block.box[3])
            .intersection(topLeftROI)
        guard !rect.isNull, rect.width > 0, rect.height > 0 else { return nil }
        return ["text": block.text,
                "box": [clipped(rect.minX), clipped(rect.minY), clipped(rect.width), clipped(rect.height)],
                "confidence": block.confidence, "ocr": true]
    }
    return ["ocr": true, "blocks": blocks]
}

private func hasImageXObject(_ page: PDFPage) -> Bool {
    guard let dictionary = page.pageRef?.dictionary else { return false }
    var resources: CGPDFDictionaryRef?, objects: CGPDFDictionaryRef?
    guard CGPDFDictionaryGetDictionary(dictionary, "Resources", &resources), let resources,
          CGPDFDictionaryGetDictionary(resources, "XObject", &objects), let objects else { return false }
    var found = false
    withUnsafeMutablePointer(to: &found) { pointer in
        CGPDFDictionaryApplyFunction(objects, { _, object, info in
            guard let info else { return }
            var stream: CGPDFStreamRef?, subtype: UnsafePointer<CChar>?
            guard CGPDFObjectGetValue(object, .stream, &stream), let stream,
                  let dictionary = CGPDFStreamGetDictionary(stream),
                  CGPDFDictionaryGetName(dictionary, "Subtype", &subtype), let subtype else { return }
            if String(cString: subtype) == "Image" { info.assumingMemoryBound(to: Bool.self).pointee = true }
        }, pointer)
    }
    return found
}

private func shouldOCR(_ page: PDFPage, _ blocks: [IndexBlock]) -> Bool {
    guard !blocks.isEmpty else { return true }
    let text = blocks.map(\.text).joined(separator: " ")
    let useful = text.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.count
    let visible = text.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) }.count
    let confinedToMargin = blocks.allSatisfy { $0.box[1] + $0.box[3] < 0.30 || $0.box[1] > 0.70 }
    return confinedToMargin || (useful < 1_200 && hasImageXObject(page)) ||
        text.contains("�") || (visible > 20 && useful * 3 < visible)
}

private func overlaps(_ left: [Double], _ right: [Double]) -> Bool {
    let width = max(0, min(left[0] + left[2], right[0] + right[2]) - max(left[0], right[0]))
    let height = max(0, min(left[1] + left[3], right[1] + right[3]) - max(left[1], right[1]))
    let intersection = width * height
    let smaller = min(left[2] * left[3], right[2] * right[3])
    return smaller > 0 && intersection / smaller > 0.45
}

private func merge(native: [IndexBlock], ocr: [IndexBlock]) -> [IndexBlock] {
    var result = native
    for candidate in ocr {
        let candidateText = searchable(candidate.text).filter { !$0.isWhitespace }
        let duplicate = native.contains { existing in
            let existingText = searchable(existing.text).filter { !$0.isWhitespace }
            return overlaps(existing.box, candidate.box) &&
                (candidateText == existingText || candidateText.contains(existingText) || existingText.contains(candidateText))
        }
        if !duplicate { result.append(candidate) }
    }
    return readingOrder(result)
}

private struct SavedCorrection {
    let text: String
    let raw: String
    let box: [Double]
}

private func carryCorrections(_ saved: [SavedCorrection], into source: [IndexBlock]) -> [IndexBlock] {
    guard !saved.isEmpty else { return source }
    var blocks = source
    for correction in saved {
        // A repeated line in another column must never receive this edit.
        let nearby = blocks.indices.filter { blocks[$0].correction == nil && overlaps(blocks[$0].box, correction.box) }
        let raw = searchable(correction.raw)
        if let index = nearby.first(where: { searchable(blocks[$0].text) == raw }) {
            blocks[index].correction = correction.text
        } else {
            let kept = IndexBlock(text: correction.raw, correction: correction.text,
                                  box: correction.box, confidence: 0.5, words: [], ocr: true)
            if nearby.count == 1, let index = nearby.first, blocks[index].ocr {
                blocks[index] = kept
            } else {
                blocks.append(kept)
            }
        }
    }
    return readingOrder(blocks)
}

private func hasPendingPage(_ lib: Library) throws -> Bool {
    let rows = try lib.run("""
        SELECT 1 FROM papers p WHERE p.trashed=0 AND p.pages>0 AND
          (SELECT COUNT(*) FROM index_pages i WHERE i.id=p.id AND i.hash=p.hash
             AND i.version=? AND i.status IN ('done','partial','error')) < p.pages
        LIMIT 1
        """, [indexVersion])
    return !rows.isEmpty
}

func indexNext(_ lib: Library, preferredID: String?, preferredPage: Int?, onlyID: String? = nil) throws -> Bool {
    try prepareIndex(lib)
    var args: [Any] = [indexVersion]
    if let onlyID { args.append(onlyID) }
    var paperPreference = "CASE WHEN 1 THEN 0 END,"
    var pagePreference = "CASE WHEN 1 THEN 0 END,"
    if let preferredID, let preferredPage, preferredPage > 0 {
        paperPreference = "CASE WHEN p.id = ? THEN 0 ELSE 1 END,"
        args.append(preferredID)
        pagePreference = "CASE WHEN c.id = ? AND numbers.page = ? THEN 0 ELSE 1 END,"
    }
    args.append(indexVersion)
    if let preferredID, let preferredPage, preferredPage > 0 {
        args.append(preferredID)
        args.append(preferredPage)
    }
    let rows = try lib.run("""
        WITH RECURSIVE candidate(id,hash,pages) AS (
            SELECT p.id,p.hash,p.pages FROM papers p
            WHERE p.trashed=0 AND p.pages>0 AND (SELECT COUNT(*) FROM index_pages i
              WHERE i.id=p.id AND i.hash=p.hash AND i.version=? AND i.status IN ('done','partial','error')) < p.pages
            \(onlyID == nil ? "" : "AND p.id = ?")
            ORDER BY \(paperPreference) p.created,p.id LIMIT 1
        ), numbers(page) AS (
            SELECT 1 WHERE (SELECT pages FROM candidate) > 0
            UNION ALL SELECT page+1 FROM numbers WHERE page < (SELECT pages FROM candidate)
        )
        SELECT c.id,c.hash,numbers.page FROM candidate c JOIN numbers
        LEFT JOIN index_pages i ON i.id=c.id AND i.page=numbers.page
        WHERE i.id IS NULL OR i.hash!=c.hash OR i.version!=? OR i.status='pending'
        ORDER BY \(pagePreference) numbers.page LIMIT 1
        """, args)
    guard let row = rows.first, let id = row["id"] as? String,
          let hash = row["hash"] as? String, let pageNumber = row["page"] as? Int else { return false }
    do {
        guard let document = PDFDocument(url: try lib.file(id)),
              let page = document.page(at: pageNumber - 1) else { throw Problem("无法读取这一页") }
        let native = pdfBlocks(page)
        let attemptedOCR = shouldOCR(page, native)
        let recognized: [IndexBlock]
        var partialError: String?
        do { recognized = attemptedOCR ? try ocrBlocks(page) : [] }
        catch {
            if native.isEmpty { throw error }
            recognized = []
            partialError = error.localizedDescription
        }
        let extracted = recognized.isEmpty ? native : merge(native: native, ocr: recognized)
        // Lock only the short database replacement, after PDF/Vision work. This makes
        // correction ordinals and their replacement one atomic snapshot across processes.
        try lib.run("BEGIN IMMEDIATE")
        do {
            let saved = try lib.run("""
            SELECT c.text,b.raw_text,b.x,b.y,b.w,b.h FROM index_corrections c
            JOIN index_blocks b ON b.id=c.id AND b.page=c.page AND b.ordinal=c.ordinal
            WHERE c.id=? AND c.page=?
            """, [id, pageNumber]).compactMap { row -> SavedCorrection? in
                guard let text = row["text"] as? String, let raw = row["raw_text"] as? String,
                      let x = row["x"] as? Double, let y = row["y"] as? Double,
                      let w = row["w"] as? Double, let h = row["h"] as? Double else { return nil }
                return SavedCorrection(text: text, raw: raw, box: [x,y,w,h])
            }
            let blocks = carryCorrections(saved, into: extracted)
            let usedOCR = blocks.contains(where: \.ocr)
            try lib.run("DELETE FROM index_blocks WHERE id=? AND page=?", [id, pageNumber])
            try lib.run("DELETE FROM index_corrections WHERE id=? AND page=?", [id, pageNumber])
            try lib.run("""
                INSERT INTO index_pages(id,page,hash,version,status,ocr,error,updated)
                VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(id,page) DO UPDATE SET hash=excluded.hash,version=excluded.version,
                  status=excluded.status,ocr=excluded.ocr,error=excluded.error,updated=excluded.updated
                """, [id, pageNumber, hash, indexVersion, partialError == nil ? "done" : "partial",
                      usedOCR ? 1 : 0, (partialError as Any?) ?? NSNull(), Date().timeIntervalSince1970])
            for (ordinal, block) in blocks.enumerated() {
                let text = block.correction ?? block.text
                try lib.run("INSERT INTO index_blocks(id,page,ordinal,text,search,raw_text,x,y,w,h,confidence,words,ocr) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    [id, pageNumber, ordinal, text, searchable(text), block.text,
                     block.box[0], block.box[1], block.box[2], block.box[3], block.confidence,
                     try encodedWords(block.correction == nil ? block.words : []), block.ocr ? 1 : 0])
                if let correction = block.correction {
                    try lib.run("INSERT INTO index_corrections(id,page,ordinal,text,updated) VALUES(?,?,?,?,?)",
                                [id,pageNumber,ordinal,correction,Date().timeIntervalSince1970])
                }
            }
            let body = blocks.map { searchable($0.correction ?? $0.text) }.joined(separator: " ")
            try lib.run("DELETE FROM index_fts WHERE id=? AND page=?", [id, pageNumber])
            try lib.run("INSERT INTO index_fts(id,page,body) VALUES(?,?,?)", [id, pageNumber, body])
            try lib.run("COMMIT")
        } catch { _ = try? lib.run("ROLLBACK"); throw error }
    } catch {
        try lib.run("""
            INSERT INTO index_pages(id,page,hash,version,status,ocr,error,updated)
            VALUES(?,?,?,?,'error',0,?,?)
            ON CONFLICT(id,page) DO UPDATE SET hash=excluded.hash,version=excluded.version,
              status='error',error=excluded.error,updated=excluded.updated
            """, [id, pageNumber, hash, indexVersion, error.localizedDescription, Date().timeIntervalSince1970])
    }
    if onlyID != nil { return true }
    return try hasPendingPage(lib)
}

func searchIndex(_ lib: Library, query: String, id scopedID: String? = nil, project: String? = nil,
                 pages pageRange: ClosedRange<Int>? = nil, limit: Int? = nil) throws -> [JSON] {
    try prepareIndex(lib)
    let needle = searchable(query.trimmingCharacters(in: .whitespacesAndNewlines))
    guard !needle.isEmpty, needle.utf8.count <= 512 else { return [] }
    var args: [Any] = []
    let match: String
    if needle.count < 3 {
        match = "instr(f.body, ?) > 0"
        args.append(needle)
    } else {
        match = "index_fts MATCH ?"
        args.append("\"" + needle.replacingOccurrences(of: "\"", with: "\"\"") + "\"")
    }
    var scope = ""
    if let scopedID {
        scope = "AND p.id=?"
        args.append(scopedID)
    }
    if let project, !project.isEmpty {
        scope += " AND EXISTS(SELECT 1 FROM json_each(p.data,'$.projects') WHERE value=?)"
        args.append(project)
    }
    if let pageRange {
        scope += " AND CAST(f.page AS INTEGER) BETWEEN ? AND ?"
        args.append(pageRange.lowerBound)
        args.append(pageRange.upperBound)
    }
    let pages = try lib.run("""
        SELECT f.id,CAST(f.page AS INTEGER) AS page,p.hash
        FROM index_fts f
        JOIN index_pages i ON i.id=f.id AND i.page=CAST(f.page AS INTEGER) AND i.status IN ('done','partial')
        JOIN papers p ON p.id=f.id AND p.hash=i.hash AND p.trashed=0
        WHERE i.version=\(indexVersion) AND \(match) \(scope)
        ORDER BY f.id,CAST(f.page AS INTEGER)
        """, args)
    var seen = Set<String>(), hits: [JSON] = []
    for row in pages {
        guard let id = row["id"] as? String, scopedID != nil || !seen.contains(id),
              let page = row["page"] as? Int, let hash = row["hash"] as? String else { continue }
        let blocks = try lib.run("""
            SELECT b.text,b.search,b.x,b.y,b.w,b.h,b.words,b.ocr,b.confidence,c.ordinal AS corrected
            FROM index_blocks b LEFT JOIN index_corrections c
              ON c.id=b.id AND c.page=b.page AND c.ordinal=b.ordinal
            WHERE b.id=? AND b.page=? ORDER BY b.ordinal
            """, [id,page])
        let searches = blocks.map { $0["search"] as? String ?? "" }
        let body = searches.joined(separator: " ") as NSString
        // A library result represents a paper. In the reader each matching line is a stop.
        var start = 0
        for first in searches.indices {
            let end = start + searches[first].utf16.count
            defer { start = end + 1 }
            // Include the next line(s) for phrases crossing a line break.
            let through = min(body.length, end + needle.utf16.count - 1)
            let match = body.range(of: needle, options: .literal, range: NSRange(location: start, length: through - start))
            guard match.location < end,
                  let x = blocks[first]["x"] as? Double, let y = blocks[first]["y"] as? Double,
                  let w = blocks[first]["w"] as? Double, let h = blocks[first]["h"] as? Double else { continue }
            var last = first, cursor = end
            while cursor < NSMaxRange(match) && last + 1 < searches.count {
                last += 1
                cursor += searches[last].utf16.count + 1
            }
            let excerpt = max(0, first - 1)...min(blocks.count - 1, last + 1)
            let text = blocks[excerpt].compactMap { $0["text"] as? String }.joined(separator: " ")
            let line = blocks[first]
            var hit: JSON = ["id": id, "hash": hash, "page": page, "text": text, "ocr": line["ocr"] as? Int == 1]
            if (line["confidence"] as? Double ?? 0) >= 0.8 || line["corrected"] is Int {
                hit["box"] = focusedBox(needle, words: decodedWords(line["words"]), fallback: [x,y,w,h])
            }
            hits.append(hit)
            if hits.count == (limit ?? (scopedID == nil ? 100 : 500)) { return hits }
            if scopedID == nil { seen.insert(id); break }
        }
    }
    return hits
}

func cachedPage(_ lib: Library, id: String, hash: String, page: Int) throws -> JSON? {
    guard try !lib.run("SELECT 1 FROM papers WHERE id=? AND hash=? AND trashed=0", [id,hash]).isEmpty,
          try !lib.run("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='index_pages'").isEmpty else { return nil }
    let data = try indexedPage(lib, id: id, page: page, readOnly: true)
    return data["pending"] as? Bool == true ? nil : data
}

func indexedPage(_ lib: Library, id: String, page: Int, readOnly: Bool = false) throws -> JSON {
    if !readOnly { try prepareIndex(lib) }
    guard page > 0, let paper = try lib.run("SELECT hash,pages FROM papers WHERE id=? AND trashed=0", [id]).first,
          let hash = paper["hash"] as? String, let pages = paper["pages"] as? Int, page <= pages else { throw Problem("未找到这一页") }
    let state = try lib.run("SELECT hash,status,ocr,error FROM index_pages WHERE id=? AND page=? AND version=?", [id, page, indexVersion]).first
    guard let state, state["hash"] as? String == hash,
          ["done", "partial"].contains(state["status"] as? String ?? "") else {
        var result: JSON = ["ocr": false, "blocks": [], "pending": true]
        if let state, state["hash"] as? String == hash, state["status"] as? String == "error" { result["error"] = state["error"] }
        return result
    }
    let rows = try lib.run("""
        SELECT b.text,b.raw_text,b.x,b.y,b.w,b.h,b.confidence,b.words,b.ocr,
               CASE WHEN c.ordinal IS NULL THEN 0 ELSE 1 END AS corrected
        FROM index_blocks b LEFT JOIN index_corrections c
          ON c.id=b.id AND c.page=b.page AND c.ordinal=b.ordinal
        WHERE b.id=? AND b.page=? ORDER BY b.ordinal
        """, [id, page])
    let blocks: [JSON] = rows.compactMap { row in
        guard let text = row["text"] as? String, let x = row["x"] as? Double, let y = row["y"] as? Double,
              let w = row["w"] as? Double, let h = row["h"] as? Double else { return nil }
        let words: [JSON] = decodedWords(row["words"]).map { ["text": $0.text, "box": $0.box] }
        return ["text": text, "rawText": row["raw_text"] as? String ?? text,
                "box": [x,y,w,h], "confidence": row["confidence"] as? Double ?? 1,
                "corrected": row["corrected"] as? Int == 1, "words": words,
                "ocr": row["ocr"] as? Int == 1]
    }
    var result: JSON = ["ocr": state["ocr"] as? Int == 1, "blocks": blocks]
    if state["status"] as? String == "partial" {
        result["partial"] = true
        result["error"] = state["error"] as? String ?? "OCR 未完成"
    }
    return result
}

func blockKind(_ text: String) -> String {
    if text.range(of: #"(?i)^(fig(?:ure)?\.?|table|图|表)\s*\d"#, options: .regularExpression) != nil {
        return "caption"
    }
    let numbered = text.range(of: #"^(\d+(?:\.\d+)*[.)]?|[一二三四五六七八九十]+[、.])\s*\S+"#,
                              options: .regularExpression) != nil
    let letters = text.filter(\.isLetter)
    let uppercase = letters.count >= 4 && letters.allSatisfy(\.isUppercase)
    return text.count <= 120 && (numbered || uppercase) ? "section" : "paragraph"
}

func structuredElements(_ blocks: [JSON]) -> [JSON] {
    var elements: [JSON] = []
    var paragraphText: [String] = []
    var paragraphBoxes: [[Double]] = []
    var previousBottom: Double?
    func flushParagraph() {
        guard !paragraphText.isEmpty else { return }
        elements.append(["kind": "paragraph", "text": paragraphText.joined(separator: " "), "boxes": paragraphBoxes])
        paragraphText.removeAll(keepingCapacity: true)
        paragraphBoxes.removeAll(keepingCapacity: true)
        previousBottom = nil
    }
    for block in blocks {
        guard let text = block["text"] as? String, let box = block["box"] as? [Double], box.count == 4 else { continue }
        let kind = blockKind(text)
        let gap = previousBottom.map { box[1] - $0 } ?? 0
        if kind != "paragraph" || gap > 0.035 || gap < -0.035 { flushParagraph() }
        if kind == "paragraph" {
            paragraphText.append(text)
            paragraphBoxes.append(box)
            previousBottom = box[1] + box[3]
        } else {
            elements.append(["kind": kind, "text": text, "boxes": [box]])
        }
    }
    flushParagraph()
    return elements
}

// Human-readable Markdown and agent-readable JSON are projections of the exact same
// corrected blocks returned by indexedPage; neither representation is independently parsed.
func structuredText(_ lib: Library, id: String) throws -> JSON {
    try prepareIndex(lib)
    guard let paper = try lib.run("SELECT key,hash,pages FROM papers WHERE id=? AND trashed=0", [id]).first,
          let hash = paper["hash"] as? String, let key = paper["key"] as? String,
          let pages = paper["pages"] as? Int else { throw Problem("未找到这篇文献") }
    guard pages > 0 else {
        return ["id":id, "key":key, "hash":"", "parser":indexVersion, "state":"unavailable",
                "incomplete":true, "error":"尚未添加 PDF", "markdown":"", "pages":[], "missing":[]]
    }
    var outputPages: [JSON] = []
    var missing: [Int] = []
    var unavailable: [Int] = []
    var markdown: [String] = ["# " + key, "SHA-256 `\(hash)`"]
    for pageNumber in 1...pages {
        let indexed = try indexedPage(lib, id: id, page: pageNumber)
        guard indexed["pending"] as? Bool != true, let blocks = indexed["blocks"] as? [JSON] else {
            if indexed["error"] != nil { unavailable.append(pageNumber) }
            else { missing.append(pageNumber) }
            markdown.append("## Page \(pageNumber) · 未识别")
            continue
        }
        let elements = structuredElements(blocks)
        var outputPage: JSON = ["page": pageNumber, "ocr": indexed["ocr"] as? Bool ?? false,
                                "blocks": blocks, "elements": elements]
        if indexed["partial"] as? Bool == true {
            unavailable.append(pageNumber)
            outputPage["partial"] = true
            outputPage["error"] = indexed["error"]
        }
        outputPages.append(outputPage)
        markdown.append("## Page \(pageNumber)" + (indexed["partial"] as? Bool == true ? " · OCR 未完成" : ""))
        for element in elements {
            guard let kind = element["kind"] as? String, let text = element["text"] as? String else { continue }
            switch kind {
            case "section": markdown.append("### " + text)
            case "caption": markdown.append("> " + text)
            default: markdown.append(text)
            }
        }
    }
    return ["id": id, "key": key, "hash": hash, "parser": indexVersion,
            "markdown": markdown.joined(separator: "\n\n"), "pages": outputPages, "missing": missing,
            "unavailable": unavailable, "incomplete": !missing.isEmpty || !unavailable.isEmpty,
            "state": !missing.isEmpty ? "unrecognized" : (!unavailable.isEmpty ? "unavailable" : "ready")]
}

func correctIndex(_ lib: Library, id: String, page: Int, index: Int, text: String) throws {
    try prepareIndex(lib)
    let corrected = clean(text)
    guard page > 0, index >= 0, !corrected.isEmpty, corrected.utf8.count <= 16_384,
          try !lib.run("SELECT 1 FROM index_blocks WHERE id=? AND page=? AND ordinal=?", [id,page,index]).isEmpty
    else { throw Problem("无法修正这一行") }
    try lib.run("BEGIN IMMEDIATE")
    do {
        try lib.run("""
            INSERT INTO index_corrections(id,page,ordinal,text,updated) VALUES(?,?,?,?,?)
            ON CONFLICT(id,page,ordinal) DO UPDATE SET text=excluded.text,updated=excluded.updated
            """, [id,page,index,corrected,Date().timeIntervalSince1970])
        try lib.run("UPDATE index_blocks SET text=?,search=?,words='[]' WHERE id=? AND page=? AND ordinal=?",
                    [corrected,searchable(corrected),id,page,index])
        let body = try lib.run("SELECT search FROM index_blocks WHERE id=? AND page=? ORDER BY ordinal", [id,page])
            .compactMap { $0["search"] as? String }.joined(separator: " ")
        try lib.run("DELETE FROM index_fts WHERE id=? AND page=?", [id,page])
        try lib.run("INSERT INTO index_fts(id,page,body) VALUES(?,?,?)", [id,page,body])
        try lib.run("COMMIT")
    } catch { _ = try? lib.run("ROLLBACK"); throw error }
}

func indexProgress(_ lib: Library) throws -> JSON {
    try prepareIndex(lib)
    let total = try lib.run("SELECT COALESCE(SUM(pages),0) AS value FROM papers WHERE trashed=0").first?["value"] as? Int ?? 0
    let rows = try lib.run("""
        SELECT i.status,COUNT(*) AS value FROM index_pages i JOIN papers p ON p.id=i.id AND p.hash=i.hash
        WHERE p.trashed=0 AND p.pages>0 AND i.version=? GROUP BY i.status
        """, [indexVersion])
    var done = 0, failed = 0
    for row in rows {
        if row["status"] as? String == "done" { done = row["value"] as? Int ?? 0 }
        if ["partial", "error"].contains(row["status"] as? String ?? "") { failed += row["value"] as? Int ?? 0 }
    }
    return ["done": done, "total": total, "failed": failed]
}

func retryIndex(_ lib: Library) throws {
    try prepareIndex(lib)
    try lib.run("UPDATE index_pages SET status='pending',error=NULL,updated=? WHERE status IN ('partial','error')", [Date().timeIntervalSince1970])
}
