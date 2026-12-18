import AppKit
import PDFKit

#if !IMPORT_CHECK
@main
#endif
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
        let suite = "RefShelf.Check." + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let storage = LibraryLocation(defaults: defaults, support: temp)
        guard storage.info()["status"] as? String == "first", !FileManager.default.fileExists(atPath: storage.defaultRoot.path)
        else { throw Problem("首次使用不应选中或创建空库") }
        let root = temp.appendingPathComponent("Library")
        let (library, _) = try storage.activate(root, create: true)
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
            _ = try library.save(["id": id, "hash": first["hash"]!, "version": first["version"]!,
                                  "title": "Evidence sample"], partial: true)
            throw Problem("旧版本覆盖了修改")
        } catch let problem as Problem where problem.message.contains("已被修改") {}

        let restart = LibraryLocation(defaults: UserDefaults(suiteName: suite)!, support: temp)
        guard let selected = restart.selected, restart.info()["path"] as? String == library.root.path,
              restart.info()["status"] as? String == "ready" else { throw Problem("重启未保留自选目录") }
        let (reopened, _) = try restart.activate(selected)
        let copy = try reopened.file(id)
        guard let saved = try reopened.snapshot()["papers"] as? [JSON],
              saved.first(where: { $0["title"] as? String == "Evidence & methods" })?["key"] as? String == key,
              copy != source, try Data(contentsOf: copy) == original, try Data(contentsOf: source) == original,
              PDFDocument(url: copy)?.pageCount == 2,
              try reopened.bib([id]).contains("{\(key),") else { throw Problem("重开、原件或引用键校验失败") }
        guard let current = saved.first, let draft = (current["drafts"] as? [JSON])?.first,
              let token = draft["token"] as? String,
              (draft["paper"] as? JSON)?["title"] as? String == "Evidence sample",
              (draft["paper"] as? JSON)?["year"] as? String == "2026"
        else { throw Problem("冲突草稿没有保留") }
        try reopened.resolveDraft(current, token: token)
        var paper = try reopened.load(id)
        let title = #"双语 NASA & C_1 {test} 50% #2 $5 ~ ^ \ }"#
        paper["title"] = title
        paper["authors"] = "王 明； Lee, Ada; Research and Development Team"
        paper["journal"] = "科学 & Methods"
        paper["doi"] = "https://doi.org/10.1234/test_a"
        paper["url"] = "https://example.org/a_b?x=1&y=2"
        paper["pmid"] = "123456"
        paper["marks"] = [["id": "mark", "hash": paper["hash"]!, "page": 1, "text": "effect",
                           "boxes": [[0.1, 0.1, 0.2, 0.03]], "note": "Review", "translation": ""]] as [JSON]
        _ = try reopened.save(paper, actor: "desktop:import")
        for format in ["bibtex", "biblatex"] {
            let output = try reopened.bib([id, id], format: format)
            let entries = parseReferences(output, format: "bib")
            let modern = format == "biblatex"
            guard entries.count == 1, let entry = entries.first, entry["error"] == nil,
                  entry["key"] as? String == key, entry["title"] as? String == title,
                  entry["authors"] as? String == "王 明; Lee, Ada; Research and Development Team",
                  entry["journal"] as? String == "科学 & Methods", entry["pmid"] as? String == "123456",
                  entry["doi"] as? String == "10.1234/test_a", entry["url"] as? String == paper["url"] as? String,
                  output.contains(modern ? "journaltitle = " : "journal = "),
                  output.contains(modern ? "date = {2026}" : "year = {2026}")
            else { throw Problem("书目往返失败 \(format) \(output) \(entries)") }
            try Data(output.utf8).write(to: temp.appendingPathComponent(format + ".bib"), options: .withoutOverwriting)
        }
        print("通过 · 双语 BibTeX / BibLaTeX，作者、特殊字符、标识符及引用键往返一致")
        let backup = temp.appendingPathComponent("Backup")
        try reopened.backup(to: backup)
        let backupDatabase = try Data(contentsOf: backup.appendingPathComponent("library.sqlite"))
        let backupPDF = try Data(contentsOf: backup.appendingPathComponent("files/\(id).pdf"))
        try Data("Finder metadata".utf8).write(to: backup.appendingPathComponent("files/.DS_Store"))
        let restoredRoot = temp.appendingPathComponent("Restored")
        try Library.restore(from: backup, to: restoredRoot)
        let restored = try Library(root: restoredRoot)
        guard let restoredPapers = try restored.snapshot()["papers"] as? [JSON], restoredPapers.count == 1,
              restoredPapers.first?["key"] as? String == key,
              restoredPapers.first?["title"] as? String == title,
              try Data(contentsOf: restored.file(id)) == original,
              !FileManager.default.fileExists(atPath: restoredRoot.appendingPathComponent("files/.DS_Store").path),
              try Data(contentsOf: backup.appendingPathComponent("library.sqlite")) == backupDatabase,
              try Data(contentsOf: backup.appendingPathComponent("files/\(id).pdf")) == backupPDF
        else { throw Problem("恢复副本缺少题录或原件") }

        let backupAlias = temp.appendingPathComponent("Backup alias")
        try FileManager.default.createSymbolicLink(at: backupAlias, withDestinationURL: backup)
        do {
            try Library.restore(from: backup, to: backupAlias.appendingPathComponent("Inside"))
            throw Problem("仍可恢复到备份内部")
        } catch let problem as Problem where problem.message.contains("不能位于备份内") {}

        let damaged = temp.appendingPathComponent("Damaged backup")
        try FileManager.default.copyItem(at: backup, to: damaged)
        let damagedPDF = damaged.appendingPathComponent("files/\(id).pdf")
        var changed = try Data(contentsOf: damagedPDF)
        changed[changed.startIndex] ^= 0xff
        try changed.write(to: damagedPDF)
        let rejected = temp.appendingPathComponent("Rejected restore")
        do {
            try Library.restore(from: damaged, to: rejected)
            throw Problem("损坏附件仍可恢复")
        } catch let problem as Problem where problem.message.contains("校验失败") {}
        guard !FileManager.default.fileExists(atPath: rejected.path),
              try Data(contentsOf: reopened.file(id)) == original,
              try Data(contentsOf: backup.appendingPathComponent("library.sqlite")) == backupDatabase,
              try Data(contentsOf: backup.appendingPathComponent("files/\(id).pdf")) == backupPDF
        else { throw Problem("恢复失败改变了工作库或备份") }
        print("通过 · 收录去重 → 修订及冲突草稿 → 重开查找原件 → BibTeX \(key) → 独立备份与恢复")
        defaults.set(backup, forKey: "lastLibraryBackup")
        do {
            _ = try restart.withAccess(exclusive: true) { try restart.migrate(reopened, to: backup) { _ in } }
            throw Problem("未拒绝非空目录")
        } catch let problem as Problem where problem.message.contains("已有内容") {}
        guard restart.selected?.path == reopened.root.path,
              try Data(contentsOf: backup.appendingPathComponent("library.sqlite")) == backupDatabase
        else { throw Problem("拒绝覆盖时改变了活动库或备份") }
        let destination = temp.appendingPathComponent("Moved")
        _ = try restart.withAccess(exclusive: true) { try restart.migrate(reopened, to: destination) { _ in } }
        guard let moved = restart.selected, moved.lastPathComponent == "Moved",
              restart.info()["previousPath"] as? String == reopened.root.path,
              restart.info()["backupPath"] as? String == backup.path
        else { throw Problem("迁移未切换到新库或丢失来源和备份路径") }
        let migrated = try Library(root: moved, create: false)
        guard let mark = (try migrated.load(id)["marks"] as? [JSON])?.first,
              mark["text"] as? String == "effect", mark["note"] as? String == "Review",
              try Data(contentsOf: migrated.file(id)) == original,
              try Data(contentsOf: reopened.file(id)) == original, try Data(contentsOf: source) == original
        else { throw Problem("迁移后原件、批注或笔记不完整") }
        print("通过 · 首次选址、重开、迁移与新旧库原件、批注和笔记")
    }
}
