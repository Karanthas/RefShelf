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
    (text as NSString).draw(at: NSPoint(x:72, y:390), withAttributes:[.font:NSFont.systemFont(ofSize:18)])
    NSGraphicsContext.restoreGraphicsState()
    pdf.endPDFPage()
    pdf.closePDF()
}

@main
struct AgentCheck {
    static func main() throws {
        guard CommandLine.arguments.count == 2 else { throw Problem("用法: AgentCheck <临时目录>") }
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true).appendingPathComponent("agent-library")
        let checkPDF = root.deletingLastPathComponent().appendingPathComponent("RefShelf-check.pdf")
        let outsidePDF = root.deletingLastPathComponent().appendingPathComponent("outside.pdf")
        try FileManager.default.createDirectory(at: root.deletingLastPathComponent(), withIntermediateDirectories: true)
        try makePDF(checkPDF, text: "Authorized paper")
        try makePDF(outsidePDF, text: "Outside paper")

        let library = try Library(root: root)
        try library.addProject("Agent Check")
        try library.addProject("Other Project")
        _ = try library.importPDFs([checkPDF], project: "Agent Check")
        _ = try library.importPDFs([outsidePDF], project: "Other Project")
        let papers = try library.snapshot()["papers"] as? [JSON] ?? []
        guard let allowed = papers.first(where: { ($0["projects"] as? [String])?.contains("Agent Check") == true }),
              let allowedID = allowed["id"] as? String, let allowedVersion = allowed["version"] as? Int,
              let outsideID = papers.first(where: { ($0["projects"] as? [String])?.contains("Other Project") == true })?["id"] as? String
        else { throw Problem("检查数据未建立") }

        let agent = Agent(library: library)
        var approvals = 0
        let authorized = try agent.request([
            "op": "authorize", "client": "AgentCheck", "project": "Agent Check",
            "ids": [allowedID], "permissions": ["metadata", "year", "evidence"]
        ]) { grant in
            approvals += 1
            return grant.client == "AgentCheck" && grant.project == "Agent Check" && grant.ids == [allowedID]
        }
        try require((authorized["ids"] as? [String]) == [allowedID], "授权范围未冻结")
        let evidence = try agent.request(["op":"evidence","id":allowedID,"query":"Authorized"]) { _ in false }
        try require((evidence["hits"] as? [JSON])?.first?["page"] as? Int == 1, "关窗后未命中授权原页")

        let plan = try agent.request([
            "op": "plan", "operationID": "agent-check-year",
            "items": [["id": allowedID, "version": allowedVersion, "year": "2026", "source": "AgentCheck fixture"]]
        ]) { _ in false }
        try require(((plan["items"] as? [JSON])?.first?["status"] as? String) == "ready", "年份预览不正确")
        let applied = try agent.request([
            "op": "apply", "operationID": "agent-check-year",
            "items": [["id": allowedID, "version": allowedVersion, "year": "2026", "source": "AgentCheck fixture"]]
        ]) { _ in false }
        try require(((applied["items"] as? [JSON])?.first?["status"] as? String) == "applied", "年份未补全")
        let repeated = try agent.request([
            "op": "apply", "operationID": "agent-check-year",
            "items": [["id": allowedID, "version": allowedVersion, "year": "2026", "source": "AgentCheck fixture"]]
        ]) { _ in false }
        try require(((repeated["items"] as? [JSON])?.first?["status"] as? String) == "applied", "重试未返回原结果")
        let undone = try agent.request(["op": "undo", "operationID": "agent-check-year"]) { _ in false }
        try require(((undone["items"] as? [JSON])?.first?["status"] as? String) == "undone", "年份修改未撤销")

        var denied = false
        do { _ = try agent.request(["op": "get", "id": outsideID]) { _ in false } }
        catch { denied = true }
        try require(denied, "越界请求未拒绝")
        try require(approvals == 1, "生产操作绕过或重复调用审批器")
        print("AgentCheck passed: one authorized task, one out-of-scope request denied")
    }
}
