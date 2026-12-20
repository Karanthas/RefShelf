import AppKit
import Foundation
import PDFKit

private func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw Problem("AgentCheck · " + message) }
}

private func makePDF(_ url: URL, lines: [String], size: CGFloat = 16, y: Int = 650) throws {
    var box = CGRect(x:0,y:0,width:612,height:792)
    guard let pdf = CGContext(url as CFURL, mediaBox:&box, nil) else { throw Problem("无法生成检查 PDF") }
    pdf.beginPDFPage(nil)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext:pdf,flipped:false)
    for (i, line) in lines.enumerated() {
        (line as NSString).draw(at: NSPoint(x:72, y:y - 50 * i), withAttributes:[.font:NSFont.systemFont(ofSize:size)])
    }
    NSGraphicsContext.restoreGraphicsState()
    pdf.endPDFPage()
    pdf.closePDF()
}

private func expectProblem(_ code: String, _ work: () throws -> Void) throws {
    do {
        try work()
        throw Problem("AgentCheck · 未返回 \(code)")
    } catch let problem as Problem where problem.message.hasPrefix(code) {}
}

private func researchCheck(_ temp: URL) throws {
    let data = try Data(contentsOf:URL(fileURLWithPath:"scripts/research-sample.json"))
    guard let sample = try JSONSerialization.jsonObject(with:data) as? [String:[String]],
          Set(sample.keys) == ["A","B","C","D"], sample["C"]?.isEmpty == true
    else { throw Problem("AgentCheck · 研究样例无效") }

    let suite = "RefShelf.ResearchCheck." + UUID().uuidString
    let defaults = UserDefaults(suiteName:suite)!
    defer { defaults.removePersistentDomain(forName:suite) }
    let storage = LibraryLocation(defaults:defaults,support:temp)
    let library = try Library(root:temp.appendingPathComponent("research-library"))
    defaults.set(library.root,forKey:"libraryDirectory")
    let project = "Research Check"
    try library.addProject(project)
    for name in ["A","B","D"] {
        let url = temp.appendingPathComponent(name + ".pdf")
        // Short samples in the margin would trigger OCR instead of testing the text index.
        try makePDF(url,lines:sample[name]!,size:10,y:500)
        _ = try library.importPDFs([url],project:project)
    }
    let staged = try library.stageReferences(parseReferences("@article{C,title={Metadata only}}",format:"bib"),project:project)
    guard let token = staged.first?["token"] as? String,
          try library.commitReferences([["token":token]],project:nil)["added"] as? Int == 1
    else { throw Problem("AgentCheck · 纯题录样例未建立") }
    let papers = try library.snapshot()["papers"] as? [JSON] ?? []
    let ids = Dictionary(uniqueKeysWithValues:try ["A","B","C","D"].map { name -> (String,String) in
        guard let id = papers.first(where:{ $0["key"] as? String == name })?["id"] as? String else {
            throw Problem("AgentCheck · 缺少样例 \(name)")
        }
        return (name,id)
    })
    for name in ["A","B","D"] {
        while try indexNext(library,preferredID:nil,preferredPage:nil,onlyID:ids[name]!) {}
    }

    try storage.setResearchEnabled(true)
    let agent = Agent(library:library,storage:storage)
    let authorized = try agent.request([
        "op":"authorize", "client":"ResearchCheck", "project":project,
        "ids":[ids["A"]!,ids["B"]!,ids["C"]!], "permissions":["metadata","evidence"]
    ]) { $0.ids == Set([ids["A"]!,ids["B"]!,ids["C"]!]) }
    try require((authorized["ids"] as? [String])?.count == 3,"研究授权范围未冻结")
    func ask(_ args: JSON) throws -> JSON { try agent.request(args) { _ in false } }

    let first = try ask(["op":"research.search","terms":["accountability"],"limit":1])
    guard let firstItem = (first["items"] as? [JSON])?.first,
          let cursor = first["nextCursor"] as? String,
          let firstCoverage = first["coverage"] as? JSON
    else { throw Problem("AgentCheck · 首批研究结果不完整") }
    let second = try ask(["op":"research.search","cursor":cursor])
    guard let secondItem = (second["items"] as? [JSON])?.first,
          let secondCoverage = second["coverage"] as? JSON else { throw Problem("AgentCheck · 研究分页失败") }
    let found = Set([firstItem,secondItem].compactMap { $0["id"] as? String })
    try require(found == Set([ids["A"]!,ids["B"]!]) && !found.contains(ids["D"]!),"范围或分页泄露")
    for coverage in [firstCoverage,secondCoverage] {
        try require(coverage["inScope"] as? Int == 3 && coverage["complete"] as? Int == 2 &&
                    coverage["partial"] as? Int == 0 && coverage["unindexed"] as? Int == 0 &&
                    coverage["noPdf"] as? Int == 1 && coverage["matchedPapers"] as? Int == 2,
                    "覆盖统计错误")
    }
    try require(first["incomplete"] as? Bool == true && first["truncated"] as? Bool == true &&
                second["incomplete"] as? Bool == true && second["truncated"] as? Bool == false,
                "材料缺口与分页状态混淆")

    guard let itemA = [firstItem,secondItem].first(where:{ $0["id"] as? String == ids["A"] }),
          let evidenceID = itemA["evidenceId"] as? String else { throw Problem("AgentCheck · A 缺少证据编号") }
    let detail = try ask(["op":"research.inspect","evidenceId":evidenceID])
    let expected = "refshelf://open/" + ids["A"]! + "/" + (try library.load(ids["A"]!)["hash"] as! String) + "/1?"
    try require((detail["before"] as? [String])?.joined(separator:" ").contains("approvals") == true &&
                (detail["text"] as? String)?.contains("committee retained accountability") == true &&
                (detail["after"] as? [String])?.joined(separator:" ").contains("one business unit") == true &&
                detail["page"] as? Int == 1 && detail["url"] as? String == itemA["url"] as? String &&
                (detail["url"] as? String)?.hasPrefix(expected) == true,
                "展开未保留上下文或回跳")
    guard let ordinal = try library.run("SELECT ordinal FROM index_blocks WHERE id=? AND text LIKE '%committee retained%'",[ids["A"]!]).first?["ordinal"] as? Int
    else { throw Problem("AgentCheck · 找不到待校对行") }
    try correctIndex(library,id:ids["A"]!,page:1,index:ordinal,text:"The board retained accountability after correction.")
    try expectProblem("stale_evidence") { _ = try ask(["op":"research.inspect","evidenceId":evidenceID]) }

    _ = try ask(["op":"end"])
    try expectProblem("authorization_required") { _ = try ask(["op":"research.inspect","evidenceId":evidenceID]) }
    _ = try agent.request([
        "op":"authorize", "client":"ResearchCheck", "project":project,
        "ids":[ids["A"]!], "permissions":["metadata","evidence"]
    ]) { _ in true }
    try storage.setResearchEnabled(false)
    try expectProblem("research_disabled") { _ = try ask(["op":"research.search","terms":["accountability"]]) }
    let legacy = try ask(["op":"search"])
    let reopened = try Library(root:library.root,create:false)
    let pdf = try reopened.file(ids["A"]!)
    try require(legacy["items"] as? [JSON] != nil && PDFDocument(url:pdf)?.page(at:0) != nil,"停用研究影响基础阅读")

    try storage.setResearchEnabled(true)
    let a = ids["A"]!, b = ids["B"]!
    _ = try agent.request([
        "op":"authorize", "client":"ResearchCheck", "project":project,
        "ids":[a,b], "permissions":["metadata","evidence"]
    ]) { $0.ids == Set([a,b]) }
    let before = try ask(["op":"research.search","terms":["accountability"]])
    let pending = try ask(["op":"research.search","terms":["accountability","after correction"],"limit":1])
    guard let old = (before["items"] as? [JSON])?.first(where:{ $0["id"] as? String == b })?["evidenceId"] as? String,
          let next = pending["nextCursor"] as? String
    else { throw Problem("AgentCheck · 替换前 B 缺少证据编号") }
    let target = try library.file(b)
    let modified = try target.resourceValues(forKeys:[.contentModificationDateKey]).contentModificationDate!
    let replacement = temp.appendingPathComponent("replacement.pdf")
    try makePDF(replacement, lines:["Freshly changed document"], size:10, y:500)
    try Data(contentsOf:replacement).write(to:target, options:.atomic)
    try FileManager.default.setAttributes([.modificationDate:modified], ofItemAtPath:target.path)
    let remaining = try ask(["op":"research.search","cursor":next])
    try require((remaining["items"] as? [JSON])?.isEmpty == true && remaining["truncated"] as? Bool == false &&
                (remaining["coverage"] as? [String:Int])?["matchedPapers"] == 1 &&
                (remaining["gaps"] as? [JSON])?.first?["reason"] as? String == "attachment_changed",
                "续页未排除被替换的 B")
    for (term, expected) in [("Freshly", [String]()), ("accountability", [a])] {
        let result = try ask(["op":"research.search","terms":[term]])
        let gaps = result["gaps"] as? [JSON]
        try require(result["coverage"] as? [String:Int] == ["inScope":2, "complete":1, "partial":0,
                    "unindexed":1, "noPdf":0, "matchedPapers":expected.count] &&
                    result["incomplete"] as? Bool == true && result["truncated"] as? Bool == false &&
                    gaps?.count == 1 && gaps?.first?["id"] as? String == b &&
                    gaps?.first?["state"] as? String == "unindexed" &&
                    gaps?.first?["reason"] as? String == "attachment_changed" &&
                    (result["items"] as? [JSON])?.compactMap { $0["id"] as? String } == expected,
                    "替换 B 后覆盖或命中错误 · " + term)
    }
    try expectProblem("stale_evidence") { _ = try ask(["op":"research.inspect","evidenceId":old]) }
    print("ResearchCheck passed: scope, coverage, context, stale evidence, end, disable and replaced PDF")
}

@main
struct AgentCheck {
    static func main() throws {
        if CommandLine.arguments.dropFirst().first == "--research-worker" { try runResearchWorker(); return }
        if CommandLine.arguments.dropFirst().first == "--research" {
            guard CommandLine.arguments.count == 3 else { throw Problem("用法: AgentCheck --research <临时目录>") }
            try researchCheck(URL(fileURLWithPath:CommandLine.arguments[2],isDirectory:true).resolvingSymlinksInPath())
            return
        }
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
        for url in [main, copy, fresh, outside] { try makePDF(url, lines: ["1. Results", "Authorized paper " + url.lastPathComponent, "2. Discussion", "Other section"]) }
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
