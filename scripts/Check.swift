import AppKit
import PDFKit

@main
struct Check {
    static func sample(at url: URL) throws {
        let area = CGRect(x: 0, y: 0, width: 612, height: 792)
        var box = area
        let context = CGContext(url as CFURL, mediaBox: &box,
                                [kCGPDFContextTitle: "Evidence sample"] as CFDictionary)!
        let font = NSFont.systemFont(ofSize: 22)
        func draw(_ text: String) {
            NSColor.white.setFill()
            area.fill()
            (text as NSString).draw(at: NSPoint(x: 48, y: 680),
                                    withAttributes: [.font: font, .foregroundColor: NSColor.black])
        }
        context.beginPDFPage(nil)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        draw("The effect did not exceed 15 percent.")
        NSGraphicsContext.restoreGraphicsState()
        context.endPDFPage()
        let scan = NSImage(size: area.size, flipped: false) { _ in
            draw("Scanned page number 2.")
            return true
        }
        context.beginPDFPage(nil)
        context.draw(scan.cgImage(forProposedRect: nil, context: nil, hints: nil)!, in: area)
        context.endPDFPage()
        context.closePDF()
    }

    static func main() throws {
        let temp = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let source = temp.appendingPathComponent("sample.pdf")
        try sample(at: source)
        if let path = ProcessInfo.processInfo.environment["PAPER_READER_SAMPLE"] {
            try FileManager.default.copyItem(at: source, to: URL(fileURLWithPath: path))
        }
        let original = try Data(contentsOf: source)
        let root = temp.appendingPathComponent("Library")
        let library = try Library(root: root)
        try library.addProject("Review")
        let report = try library.importPDFs([source, source], project: "Review")
        guard report["added"] as? Int == 1, report["duplicates"] as? Int == 1,
              let papers = try library.snapshot()["papers"] as? [JSON], papers.count == 1,
              let first = papers.first, let id = first["id"] as? String, let key = first["key"] as? String
        else { throw Problem("导入失败 \(report)") }
        var edit = first
        edit["title"] = "Evidence & methods"
        edit["year"] = "2026"
        _ = try library.save(edit)
        do {
            _ = try library.save(first)
            throw Problem("旧版本覆盖了修改")
        } catch let problem as Problem where problem.message.contains("已被修改") {}

        let reopened = try Library(root: root)
        let copy = try reopened.file(id)
        guard let saved = try reopened.snapshot()["papers"] as? [JSON],
              saved.first(where: { $0["title"] as? String == "Evidence & methods" })?["key"] as? String == key,
              copy != source, try Data(contentsOf: copy) == original, try Data(contentsOf: source) == original,
              PDFDocument(url: copy)?.pageCount == 2,
              try reopened.bib([id]).contains("{\(key),") else { throw Problem("重开、原件或引用键校验失败") }
        guard let current = saved.first, let draft = (current["drafts"] as? [JSON])?.first,
              let token = draft["token"] as? String,
              (draft["paper"] as? JSON)?["title"] as? String == "Evidence sample"
        else { throw Problem("冲突草稿没有保留") }
        try reopened.resolveDraft(current, token: token)
        let backup = temp.appendingPathComponent("Backup")
        try reopened.backup(to: backup)
        let savedPDF = try Library(root: backup).file(id)
        guard try Data(contentsOf: savedPDF) == original else { throw Problem("备份缺少原件") }
        print("通过 · 收录去重 → 修订及冲突草稿 → 重开查找原件 → BibTeX \(key) → 独立备份")
    }
}
