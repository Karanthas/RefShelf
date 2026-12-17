import Foundation
import PDFKit

@main
struct ImportCheck {
    static func main() throws {
        let temp = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let root = temp.appendingPathComponent("Library")
        let pdf = temp.appendingPathComponent("article.pdf")
        try Check.sample(at: pdf)
        let library = try Library(root: root)
        try library.addProject("Review")
        let bib = """
        @article{Lee:2025_A, title={Measuring {AI} Adoption}, author={Ada Lee and Li Wu},
            year=2025, journal={Sample}, doi={10.1234/test}}
        """
        let records = try library.stageReferences(parseReferences(bib, format: "bib"), project: "Review")
        guard let token = records.first?["token"] as? String,
              try library.commitReferences([["token":token]], project:nil)["added"] as? Int == 1,
              let papers = try library.snapshot()["papers"] as? [JSON],
              let entry = papers.first(where: { ($0["title"] as? String)?.contains("AI Adoption") == true }),
              entry["pages"] as? Int == 0, entry["key"] as? String == "Lee:2025_A",
              entry["projects"] as? [String] == ["Review"], let id = entry["id"] as? String
        else { throw Problem("题录或原引用键未保留") }
        let agent = Agent(library:library)
        _ = try agent.request(["op":"authorize","project":"Review","ids":[id],"client":"ImportCheck",
                               "permissions":["metadata","fulltext","evidence"]]) { $0.ids == [id] }
        let full = try agent.request(["op":"fulltext","id":id]) { _ in false }
        let read = try agent.request(["op":"read","id":id,"page":1]) { _ in false }
        let cite = try agent.request(["op":"cite","ids":[id],"style":"latex"]) { _ in false }
        guard full["state"] as? String == "unavailable", full["hash"] as? String == "",
              full["markdown"] as? String == "", read["state"] as? String == "unavailable",
              (cite["items"] as? [JSON])?.first?["text"] as? String == "\\cite{Lee:2025_A}"
        else { throw Problem("纯题录全文或引文状态错误") }
        agent.revoke()
        print("Metadata only: authorized read and fulltext unavailable, empty hash and Markdown, LaTeX citation retained")
        var edited = entry
        edited["authors"] = "Manual correction"
        guard let version = try library.save(edited)["version"] as? Int else { throw Problem("题录修订失败") }
        try library.attachReference(id, version: version, url: pdf)
        let db = try Library(root: root)
        let original = try db.load(id)
        guard try PDFDocument(url: db.file(id))?.pageCount == 2,
              original["key"] as? String == "Lee:2025_A", try db.bib([id]).contains("{Lee:2025_A,")
        else { throw Problem("原条目补件或引用失败") }

        // One conflict on the same record. No client-supplied key can silently displace it.
        let other = bib.replacingOccurrences(of: "Measuring", with: "Evaluating")
            .replacingOccurrences(of: "/test", with: "/second")
        let conflicts = try db.stageReferences(parseReferences(other, format: "bib"), project: "Review")
        guard let row = conflicts.first, row["keyConflict"] as? Bool == true,
              let key = row["key"] as? String, key != "Lee:2025_A", let token = row["token"] as? String,
              try db.commitReferences([["token":token]], project:nil)["added"] as? Int == 0,
              try db.commitReferences([["token":token,"acceptKey":true]], project:nil)["added"] as? Int == 1,
              try db.load(id)["authors"] as? String == "Manual correction",
              try db.load(id)["key"] as? String == "Lee:2025_A",
              try db.run("SELECT id FROM papers WHERE key=?", [key]).count == 1
        else { throw Problem("引用键冲突未确认或原条目被覆盖") }
        try db.undoReference(token, version:1)
        guard try db.load(token)["trashed"] as? Bool == true,
              try db.run("SELECT undo_version FROM reference_keys WHERE id=?", [token]).first?["undo_version"] as? Int == 2
        else { throw Problem("未记录引用键冲突的撤销版本") }
        let ids = parseReferences("doi: 10.1234/test, arXiv:2401.01234v2\nPMID: 123456", format:"ids")
        guard ids.compactMap({ $0["provider"] as? String }) == ["doi","arxiv","pmid"],
              parseReferences("TY  - JOUR\nTI  - Measuring AI Adoption\nER  - ",format:"ris").first?["title"] as? String == "Measuring AI Adoption",
              let request = try db.stageReferences([ids[0]],project:"Review").first,
              let pending = try db.finishLookup(request,result:.failure(Problem("Offline")))["token"] as? String,
              try Library(root:root).queuedReference(pending)["error"] as? String == "Offline"
        else { throw Problem("标识符解析或待查保留失败") }
        let reopened = try Library(root:root)
        let retry = try reopened.retryReference(pending,text:"10.1234/test")
        let primary = "https://doi.org/10.1234/test"
        let resolved = try reopened.finishLookup(retry,result:.success(["title":"Measuring AI Adoption","url":primary]))
        guard resolved["token"] as? String == pending, resolved["project"] as? String == "Review",
              resolved["error"] == nil, resolved["duplicate"] as? String == id,
              try reopened.commitReferences([["token":pending]],project:nil)["duplicates"] as? Int == 1,
              try reopened.pendingReferences().isEmpty
        else { throw Problem("单条重试未保留项目或重复收录") }
        let secondary = "https://journals.example.org/article/42"
        guard let link = URL(string:"refshelf://import?title=Sample&doi=10.1234%2Ftest&url=" + secondary),
              let candidate = browserReference(link),
              let web = try reopened.stageReferences([candidate],project:nil).first?["token"] as? String,
              try reopened.commitReferences([["token":web]],project:nil)["duplicates"] as? Int == 1
        else { throw Problem("无法关联同 DOI 网页") }
        let final = try reopened.load(id)
        guard final["url"] as? String == primary, final["authors"] as? String == "Manual correction",
              final["key"] as? String == "Lee:2025_A", recordedLink(final,url:secondary)?.absoluteString == secondary
        else { throw Problem("网页来源或原记录未保留") }
        print("ImportCheck passed: title, manual edit before attachment, stable ID and key, two-page PDF, key conflict and undo, RIS, mixed IDs, retry after reopen with simulated response, both DOI and journal links retained")
    }
}
