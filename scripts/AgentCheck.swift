import AppKit
import Foundation
import PDFKit

private func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw Problem("AgentCheck · " + message) }
}

private func makePDF(_ url: URL, text: String) throws {
    var box = CGRect(x:0,y:0,width:612,height:792)
    guard let pdf = CGContext(url as CFURL, mediaBox:&box, nil) else { throw Problem("无法生成检查 PDF") }
    pdf.beginPDFPage(nil)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext:pdf,flipped:false)
    for (i, line) in ["1. Results", text, "2. Discussion", "Other section"].enumerated() {
        (line as NSString).draw(at: NSPoint(x:72, y:650 - 50 * i), withAttributes:[.font:NSFont.systemFont(ofSize:16)])
    }
    NSGraphicsContext.restoreGraphicsState()
    pdf.endPDFPage()
    pdf.closePDF()
}

@main
struct AgentCheck {
    static func main() throws {
        guard CommandLine.arguments.count == 2 else { throw Problem("用法: AgentCheck <临时目录>") }
        let temp = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true).resolvingSymlinksInPath()
        let suite = "RefShelf.AgentCheck." + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let storage = LibraryLocation(defaults: defaults, support: temp)
        let library = try Library(root: temp.appendingPathComponent("agent-library"))
        defaults.set(library.root, forKey: "libraryDirectory")
        let project = "Agent Check"
        try library.addProject(project)
        try library.addProject("Other Project")
        let main = temp.appendingPathComponent("Main.pdf"), copy = temp.appendingPathComponent("Copy.pdf")
        let fresh = temp.appendingPathComponent("New.pdf"), outside = temp.appendingPathComponent("Outside.pdf")
        for url in [main, copy, fresh, outside] { try makePDF(url, text: "Authorized paper " + url.lastPathComponent) }
        _ = try library.importPDFs([main, copy], project: project)
        _ = try library.importPDFs([outside], project: "Other Project")
        let papers = try library.snapshot()["papers"] as? [JSON] ?? []
        guard var target = papers.first(where: { $0["key"] as? String == "Main" }),
              var source = papers.first(where: { $0["key"] as? String == "Copy" }),
              let a = target["id"] as? String, let b = source["id"] as? String,
              let outsideID = papers.first(where: { $0["key"] as? String == "Outside" })?["id"] as? String
        else { throw Problem("检查数据未建立") }
        target["doi"] = "10.1234/fixture"
        target["title"] = "Sample"
        target["authors"] = "Ada Doe"
        target["projects"] = [project, "Other Project"]
        source["doi"] = target["doi"]
        source["title"] = target["title"]
        source["authors"] = "Different Name"
        source["journal"] = "Example Journal"
        source["marks"] = [["id":"mark", "note":"Original note", "text":"Authorized", "page":1,
                            "translation":"", "hash":source["hash"]!, "boxes":[[0.1,0.1,0.25,0.1]]]] as [JSON]
        target = try library.save(target)
        source = try library.save(source)

        let agent = Agent(library: library, storage: storage)
        var approvals = 0
        let authorized = try agent.request([
            "op": "authorize", "client": "AgentCheck", "project": project, "ids": [a, b],
            "sources": [fresh.path, outside.path], "merges": [["target":a, "source":b]],
            "permissions": ["metadata", "year", "evidence", "bib", "import", "merge"]
        ]) { grant in
            approvals += 1
            return grant.client == "AgentCheck" && grant.project == project && grant.ids == [a,b]
                && grant.sources == [fresh.path, outside.path] && grant.merges == [MergePair(target:a, source:b)]
        }
        try require((authorized["ids"] as? [String]) == [a,b].sorted(), "授权范围未冻结")
        func ask(_ args: JSON) throws -> JSON {
            let response = try agent.request(args) { _ in approvals += 1; return false }
            try require(JSONSerialization.isValidJSONObject(response), "返回值无法编码")
            return response
        }
        func items(_ args: JSON) throws -> [JSON] {
            guard let rows = try ask(args)["items"] as? [JSON] else { throw Problem("缺少操作结果") }
            return rows
        }
        let topics = try ask(["op":"sections","id":a])["sections"] as? [JSON]
        guard let name = topics?.first?["title"] as? String, name.contains("Results") else { throw Problem("缺少章节") }
        let passage = try ask(["op":"read","id":a,"section":name,"paragraph":1])
        let paragraph = (passage["paragraphs"] as? [JSON])?.first
        let link = "refshelf://open/" + a + "/" + (target["hash"] as! String) + "/1"
        try require((paragraph?["text"] as? String)?.contains("Authorized") == true &&
                    (paragraph?["url"] as? String)?.hasPrefix(link + "?") == true &&
                    paragraph?["key"] as? String == "Main" && (paragraph?["boxes"] as? [[Double]])?.isEmpty == false,
                    "章节段落未保留出处与原页框")
        let evidence = try ask(["op":"evidence","id":a,"query":"Authorized","section":name])
        let hit = (evidence["hits"] as? [JSON])?.first
        try require(hit?["page"] as? Int == 1 && (hit?["url"] as? String)?.hasPrefix(link) == true &&
                    (hit?["text"] as? String)?.contains("Discussion") == false, "原文命中越过章节边界")
        let citation = try items(["op":"cite","ids":[a],"style":"author-year"])
        try require(citation.first?["text"] as? String == "Doe", "缺失的年份应留空")

        let year: JSON = ["id":a, "version":target["version"]!, "year":"2026", "source":"AgentCheck fixture"]
        let yearPlan = try items(["op":"plan","operationID":"year","items":[year]])
        let yearResult = try items(["op":"apply","operationID":"year","items":[year]])
        try require(yearPlan.first?["status"] as? String == "ready" && yearResult.first?["status"] as? String == "applied", "补年份失败")
        _ = try ask(["op":"end"])
        _ = try agent.request([
            "op":"authorize", "client":"OtherAgent", "project":"Other Project", "ids":[a],
            "sources":[], "merges":[], "permissions":["year"]
        ]) { _ in approvals += 1; return true }
        var hidden = false
        do { _ = try agent.request(["op":"audit","operationID":"year"]) { _ in false } }
        catch let problem as Problem { hidden = problem.message == "操作编号不可用" }
        try require(hidden, "跨项目共享文献泄露了年份操作记录")
        _ = try agent.request([
            "op": "authorize", "client": "AgentCheck", "project": project, "ids": [a, b],
            "sources": [fresh.path, outside.path], "merges": [["target":a, "source":b]],
            "permissions": ["metadata", "year", "evidence", "bib", "import", "merge"]
        ]) { _ in approvals += 1; return true }

        let files = [["source":fresh.path], ["source":outside.path]]
        let preview = try items(["op":"plan","kind":"import","operationID":"pdfs","items":files])
        let request: JSON = ["op":"apply","kind":"import","operationID":"pdfs","items":files]
        let imported = try items(request)
        let repeated = try items(request)
        let other = try library.load(outsideID)
        let scoped = try items(["op":"search"])
        let total = try library.run("SELECT COUNT(*) AS n FROM papers").first?["n"] as? Int
        try require(preview.compactMap { $0["status"] as? String } == ["ready","duplicate"] &&
                    imported.first?["status"] as? String == "added" && imported.last?["id"] == nil &&
                    imported.first?["id"] as? String == repeated.first?["id"] as? String &&
                    total == 4 && scoped.count == 2 && other["projects"] as? [String] == ["Other Project"] &&
                    other["version"] as? Int == 1, "重复收录、越界或重试异常")

        var pair: JSON = ["target":a, "source":b, "targetVersion":target["version"]!, "sourceVersion":source["version"]!]
        let stale = try items(["op":"plan","operationID":"pair","kind":"merge","items":[pair]])
        try require(stale.first?["status"] as? String == "conflict", "过期版本不能合并")
        pair["targetVersion"] = yearResult.first?["version"]
        let plan = try items(["op":"plan","operationID":"pair","kind":"merge","items":[pair]])
        try require(plan.first?["status"] as? String == "ready" && (plan.first?["attachments"] as? [JSON])?.count == 2 &&
                    plan.first?["sourceKey"] as? String == "Copy" && (plan.first?["fields"] as? [JSON])?.isEmpty == false, "合并预览不完整")
        let merged = try items(["op":"apply","operationID":"pair","kind":"merge","items":[pair]])
        let audit = try items(["op":"audit","operationID":"pair"])
        let after = try library.snapshot()["papers"] as? [JSON]
        let saved = after?.first { $0["id"] as? String == a }
        let modern = try ask(["op":"cite","ids":[a],"style":"biblatex"])["bib"] as? String ?? ""
        try require(modern.contains("journaltitle = {Example Journal}") && modern.contains("{Main,") &&
                    !modern.contains("{Copy,"), "BibLaTeX 没有按授权范围导出")
        let oldBib = try ask(["op":"export","ids":[b]])["bib"] as? String ?? ""
        try require(merged.first?["status"] as? String == "merged" && audit.first?["status"] as? String == "merged" &&
                    saved?["journal"] as? String == "Example Journal" && saved?["authors"] as? String == "Ada Doe" &&
                    saved?["aliases"] as? [String] == [b] && oldBib.contains("{Copy,") && !oldBib.contains("{Main,"),
                    "合并丢失书目或扩大导出范围")
        let undone = try items(["op":"undo","operationID":"pair"])
        let restored = try library.load(a), original = try library.load(b)
        let links = try library.activeMerges()
        try require(undone.first?["status"] as? String == "undone" && links.isEmpty &&
                    restored["journal"] as? String == "" && restored["year"] as? String == "2026" &&
                    original["key"] as? String == "Copy" && original["hash"] as? String == source["hash"] as? String &&
                    (original["marks"] as? [JSON])?.first?["note"] as? String == "Original note", "撤销未恢复原条目和批注")

        var denied = false
        do { _ = try ask(["op":"get","id":outsideID]) } catch { denied = true }
        try require(denied && approvals == 3, "未拒绝越界请求或重复申请授权")
        defaults.set(temp.appendingPathComponent("Other"), forKey: "libraryDirectory")
        try require((try? ask(["op":"get","id":a])) == nil, "切库后旧授权仍可读取")
        defaults.set(library.root, forKey: "libraryDirectory")
        _ = try ask(["op":"end"])
        var ended = false
        do { _ = try ask(["op":"get","id":a]) }
        catch let problem as Problem { ended = problem.message == "Agent 请求尚未授权" }
        try require(ended && approvals == 3, "结束任务后原文献授权仍有效")
        print("AgentCheck passed: project-scoped year history, chapter evidence, year fill, scoped import, merge audit and undo")
    }
}
