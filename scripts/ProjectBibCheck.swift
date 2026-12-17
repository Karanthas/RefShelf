import Darwin
import Foundation

@main
struct ProjectBibCheck {
    static func main() throws {
        guard CommandLine.arguments.count == 2 else { throw Problem("需要临时目录") }
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let library = root.appendingPathComponent("Library", isDirectory: true)
        let output = root.appendingPathComponent("含 空格与'引号", isDirectory: true)
        try FileManager.default.createDirectory(at: library, withIntermediateDirectories: false)
        try FileManager.default.createDirectory(at: output, withIntermediateDirectories: false)
        let suite = "local.refshelf.project-bib-check." + UUID().uuidString
        guard let defaults = UserDefaults(suiteName: suite) else { throw Problem("无法创建测试偏好") }
        defer { defaults.removePersistentDomain(forName: suite) }
        let manager = ProjectBib(defaults: defaults)
        let tex = output.appendingPathComponent("论文资料.bib")
        let latex = output.appendingPathComponent("论文资料-biblatex.bib")
        let a: JSON = ["id":"a", "key":"Zulu", "projects":["论文"], "trashed":false]
        let b: JSON = ["id":"b", "key":"Alpha", "projects":["论文"], "trashed":false]
        let old: JSON = ["id":"old", "key":"Old", "projects":["论文"], "trashed":false, "mergedInto":"b"]
        let outside: JSON = ["id":"outside", "key":"Elsewhere", "projects":["其他"], "trashed":false]
        let snapshot: JSON = ["papers":[a,b,old,outside], "projects":["论文","其他"]]
        var rendered: [[String]] = []
        var revision = "v1"
        func render(_ ids: [String], _ format: String) -> String {
            rendered.append(ids)
            return revision + ":" + format + ":" + ids.joined(separator: ",")
        }

        let initial = try manager.output(project: "论文", format: "bibtex", snapshot: snapshot, render: render)
        guard String(data: initial, encoding: .utf8) == "v1:bibtex:b,a" else { throw Problem("项目排序或合并过滤失败") }
        _ = try manager.bind(library: library, project: "论文", format: "bibtex", target: tex, content: initial)
        _ = try manager.bind(library: library, project: "论文", format: "biblatex", target: latex,
                             content: manager.output(project: "论文", format: "biblatex", snapshot: snapshot, render: render))
        guard try manager.manages(library: library, target: tex),
              try String(contentsOf: tex, encoding: .utf8) == "v1:bibtex:b,a" else { throw Problem("绑定文件失败") }
        let alias = output.appendingPathComponent("hard-link.bib")
        try FileManager.default.linkItem(at: tex, to: alias)
        guard try manager.manages(library: library, target: alias) else { throw Problem("硬链接别名未受保护") }
        try FileManager.default.removeItem(at: alias)
        do {
            _ = try manager.bind(library: library, project: "其他", format: "bibtex",
                                 target: tex, content: initial)
            throw Problem("重复路径未拒绝")
        } catch let error as Problem where error.message.contains("已用于") {}
        do {
            _ = try manager.bind(library: library, project: "其他", format: "bibtex",
                                 target: library.appendingPathComponent("unsafe.bib"), content: Data())
            throw Problem("库内目标未拒绝")
        } catch let error as Problem where error.message.contains("文献库以外") {}

        let changed: JSON = ["papers":[
            ["id":"a", "key":"Zulu", "projects":["论文"], "trashed":false],
            ["id":"b", "key":"Beta", "projects":["论文"], "trashed":false]
        ], "projects":["论文"]]
        revision = "v2"
        var links = try manager.sync(library: library, snapshot: changed, render: render)
        guard links.allSatisfy({ $0["status"] as? String == "ok" }),
              try String(contentsOf: tex, encoding: .utf8) == "v2:bibtex:b,a" else { throw Problem("自动刷新失败") }

        try Data("external edit".utf8).write(to: tex)
        links = try manager.sync(library: library, snapshot: changed, render: render)
        guard links.first(where: { $0["format"] as? String == "bibtex" })?["status"] as? String == "conflict",
              try String(contentsOf: tex, encoding: .utf8) == "external edit" else { throw Problem("外部修改保护失败") }
        try Data("v2:bibtex:b,a".utf8).write(to: tex)
        links = try manager.sync(library: library, snapshot: changed, render: render)
        guard links.first(where: { $0["format"] as? String == "bibtex" })?["status"] as? String == "conflict" else {
            throw Problem("冲突未保持暂停")
        }

        try FileManager.default.removeItem(at: latex)
        links = try manager.sync(library: library, snapshot: changed, render: render)
        guard links.first(where: { $0["format"] as? String == "biblatex" })?["status"] as? String == "missing" else {
            throw Problem("丢失文件未暂停")
        }
        let replacement = output.appendingPathComponent("替换文件.bib")
        links = try manager.bind(library: library, project: "论文", format: "bibtex", target: replacement,
                                 content: Data("replacement".utf8))
        guard links.count == 2, FileManager.default.fileExists(atPath: tex.path),
              try manager.manages(library: library, target: replacement),
              !(try manager.manages(library: library, target: tex)) else { throw Problem("更换文件破坏旧文件或绑定") }
        let swapped = output.appendingPathComponent("external-swap.tmp")
        try Data("replacement".utf8).write(to: swapped)
        guard rename(swapped.path, replacement.path) == 0 else { throw Problem("无法准备替换测试") }
        links = try manager.sync(library: library, snapshot: changed, render: render)
        guard links.first(where: { $0["format"] as? String == "bibtex" })?["status"] as? String == "conflict" else {
            throw Problem("相同内容的外部替换未暂停")
        }
        links = try manager.unbind(library: library, project: "论文", format: "bibtex")
        guard links.count == 1, FileManager.default.fileExists(atPath: replacement.path) else { throw Problem("解除绑定删除了数据") }
        let another = root.appendingPathComponent("Another", isDirectory: true)
        try FileManager.default.createDirectory(at: another, withIntermediateDirectories: false)
        guard try manager.list(library: another).isEmpty else { throw Problem("恢复库继承了旧绑定") }

        let manuscript = output.appendingPathComponent("manuscript.bib")
        let original = Data("@article{Old,\n  title = {{Original}}\n}\n".utf8)
        _ = try manager.bind(library: another, project: "论文", format: "bibtex", target: manuscript, content: original)
        links = try manager.sync(library: another, snapshot: snapshot, render: render)
        guard links.first?["status"] as? String == "conflict",
              (links.first?["message"] as? String)?.contains("Old → Alpha") == true,
              try Data(contentsOf: manuscript) == original else { throw Problem("合并丢失了文稿旧键") }
        _ = try manager.unbind(library: another, project: "论文", format: "bibtex")

        let empty = output.appendingPathComponent("empty.bib")
        _ = try manager.bind(library: another, project: "空项目", format: "bibtex", target: empty,
                             content: Data("old".utf8))
        links = try manager.sync(library: another, snapshot: ["papers":[], "projects":[]], render: render)
        guard links.first?["status"] as? String == "error", try Data(contentsOf: empty) == Data("old".utf8) else {
            throw Problem("项目丢失时改写了文件")
        }
        links = try manager.sync(library: another, snapshot: ["papers":[], "projects":["空项目"]], render: render)
        guard links.first?["status"] as? String == "ok", try Data(contentsOf: empty).isEmpty else {
            throw Problem("空项目未清空既有绑定")
        }
        print("Project bibliography passed: stable project scope, two formats, conflict pause, missing files, safe paths, unbind and separate libraries.")
    }
}
