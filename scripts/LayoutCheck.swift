import AppKit
import Foundation

@main
enum LayoutCheck {
    static let page = CGRect(x: 0, y: 0, width: 612, height: 792)

    static func draw(_ text: String, at point: CGPoint, size: CGFloat = 20) {
        (text as NSString).draw(at: point, withAttributes: [
            .font: NSFont.systemFont(ofSize: size), .foregroundColor: NSColor.black
        ])
    }

    static func sample(at url: URL) throws {
        guard let context = CGContext(url as CFURL, mediaBox: nil, nil) else { throw Problem("无法创建样例") }
        context.beginPDFPage([kCGPDFContextMediaBox as String: page] as CFDictionary)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        draw("Native paragraph remains selectable in this mixed page.", at: CGPoint(x: 55, y: 400))
        NSGraphicsContext.restoreGraphicsState()
        let scan = NSImage(size: NSSize(width: 532, height: 240), flipped: false) { _ in
            NSColor.white.setFill()
            NSRect(x: 0, y: 0, width: 532, height: 240).fill()
            draw("LEFT FIRST", at: CGPoint(x: 20, y: 170))
            draw("LEFT SECOND", at: CGPoint(x: 20, y: 110))
            draw("REPEAT SOURCE", at: CGPoint(x: 20, y: 50))
            draw("RIGHT FIRST", at: CGPoint(x: 290, y: 170))
            draw("RIGHT SECOND", at: CGPoint(x: 290, y: 110))
            draw("REPEAT SOURCE", at: CGPoint(x: 290, y: 50))
            return true
        }
        guard let image = scan.cgImage(forProposedRect: nil, context: nil, hints: nil) else { throw Problem("无法创建扫描块") }
        context.draw(image, in: CGRect(x: 40, y: 80, width: 532, height: 240))
        context.endPDFPage()

        context.beginPDFPage([kCGPDFContextMediaBox as String: page] as CFDictionary)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        draw("SECOND appears on another page for scoped search.", at: CGPoint(x: 55, y: 400))
        NSGraphicsContext.restoreGraphicsState()
        context.endPDFPage()
        context.closePDF()
    }

    static func main() throws {
        let temporary = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let source = temporary.appendingPathComponent("mixed-columns.pdf")
        try sample(at: source)
        let library = try Library(root: temporary.appendingPathComponent("Library"))
        _ = try library.importPDFs([source], project: nil)
        guard let paper = (try library.snapshot()["papers"] as? [JSON])?.first,
              let id = paper["id"] as? String else { throw Problem("样例导入失败") }
        _ = try indexNext(library, preferredID: id, preferredPage: 1, onlyID: id)
        _ = try indexNext(library, preferredID: id, preferredPage: 2, onlyID: id)

        guard let blocks = try indexedPage(library, id: id, page: 1)["blocks"] as? [JSON] else {
            throw Problem("混排页没有完成索引")
        }
        let texts = blocks.compactMap { $0["text"] as? String }
        guard let leftFirst = texts.firstIndex(where: { $0.contains("LEFT FIRST") }),
              let leftSecond = texts.firstIndex(where: { $0.contains("LEFT SECOND") }),
              let rightFirst = texts.firstIndex(where: { $0.contains("RIGHT FIRST") }),
              leftFirst < leftSecond, leftSecond < rightFirst,
              blocks.contains(where: { $0["ocr"] as? Bool == false }),
              blocks.contains(where: { $0["ocr"] as? Bool == true }) else { throw Problem("双栏或混排来源错误 · \(texts)") }

        let scoped = try searchIndex(library, query: "SECOND", id: id)
        let global = try searchIndex(library, query: "SECOND")
        guard scoped.compactMap({ $0["page"] as? Int }) == [1, 1, 2], global.count == 1,
              let hit = scoped.first(where: { $0["page"] as? Int == 1 }),
              let hitBox = hit["box"] as? [Double], hitBox.count == 4,
              let line = blocks.first(where: { ($0["text"] as? String)?.contains("LEFT SECOND") == true }),
              let lineBox = line["box"] as? [Double], hitBox[2] < lineBox[2] else {
            throw Problem("逐页搜索或 OCR 词框回退错误")
        }
        try library.addProject("Review")
        var projected = paper
        projected["projects"] = ["Review"]
        _ = try library.save(projected)
        guard try searchIndex(library, query: "SECOND", project: "Review").count == 1,
              try searchIndex(library, query: "SECOND", project: "Elsewhere").isEmpty else {
            throw Problem("项目正文搜索没有先限定项目")
        }

        let repeated = blocks.enumerated().filter { item in (item.element["text"] as? String)?.contains("REPEAT SOURCE") == true }
        guard repeated.count == 2,
              let leftRepeat = repeated.first(where: { (($0.element["box"] as? [Double])?[0] ?? 1) < 0.5 })?.offset,
              let rightRepeat = repeated.first(where: { (($0.element["box"] as? [Double])?[0] ?? 0) > 0.5 })?.offset else {
            throw Problem("重复原文样例识别失败")
        }
        try library.run("UPDATE index_blocks SET confidence=0.2 WHERE id=? AND page=1 AND ordinal=?", [id, leftRepeat])
        let uncertain = try searchIndex(library, query: "REPEAT SOURCE", id: id)
        guard uncertain.count == 2, uncertain[0]["page"] as? Int == 1,
              uncertain[0]["box"] == nil, uncertain[1]["box"] != nil else {
            throw Problem("低置信结果应仅定位到页")
        }
        try correctIndex(library, id: id, page: 1, index: leftRepeat, text: "LEFT MANUAL")
        try correctIndex(library, id: id, page: 1, index: rightRepeat, text: "RIGHT MANUAL")
        try library.run("UPDATE index_pages SET version=3 WHERE id=? AND page=1", [id])
        guard try indexedPage(library, id: id, page: 1)["pending"] as? Bool == true else {
            throw Problem("旧索引无法证明混排页识别完整")
        }
        _ = try indexNext(library, preferredID: id, preferredPage: 1, onlyID: id)
        let reindexed = try indexedPage(library, id: id, page: 1)["blocks"] as? [JSON] ?? []
        let corrections = reindexed.filter { $0["corrected"] as? Bool == true }
        guard corrections.count == 2, corrections.first?["text"] as? String == "LEFT MANUAL",
              corrections.last?["text"] as? String == "RIGHT MANUAL" else {
            throw Problem("重新排版后没有保留同文异位的人工校正 · \(corrections)")
        }
        try library.run("UPDATE index_pages SET status='partial',error='OCR unavailable' WHERE id=? AND page=1", [id])
        let partial = try indexedPage(library, id: id, page: 1)
        let exported = try structuredText(library, id: id)
        let partialRead = try agentEvidence(library, paper: library.load(id),
                                            args: ["id": id, "op": "read", "page": 1, "paragraph": 999])
        let progress = try indexProgress(library)
        guard partial["partial"] as? Bool == true, partial["error"] as? String == "OCR unavailable",
              (partial["blocks"] as? [JSON])?.isEmpty == false,
              exported["unavailable"] as? [Int] == [1], exported["incomplete"] as? Bool == true,
              exported["state"] as? String == "unavailable",
              partialRead["unavailable"] as? [Int] == [1], partialRead["incomplete"] as? Bool == true,
              progress["failed"] as? Int == 1,
              try !searchIndex(library, query: "LEFT MANUAL", id: id).isEmpty else {
            throw Problem("局部 OCR 失败没有保留可读正文和不完整状态")
        }
        try retryIndex(library)
        guard try indexedPage(library, id: id, page: 1)["pending"] as? Bool == true else {
            throw Problem("局部 OCR 失败无法重试")
        }
        print("LayoutCheck passed: mixed OCR · column order · word and page links · scoped lines · correction carry")
    }
}
