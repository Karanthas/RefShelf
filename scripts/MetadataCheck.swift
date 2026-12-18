import Foundation

@main
struct MetadataCheck {
    static func main() throws {
        let temp = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let lib = try Library(root: temp.appendingPathComponent("Library"))
        let file = temp.appendingPathComponent("2025.pdf")
        try Check.sample(at: file)
        let report = try lib.importPDFs([file], project: nil)
        guard let id = (report["newIDs"] as? [String])?.first, let libraryID = try lib.snapshot()["libraryID"] as? String
        else { throw Problem("没有返回新条目") }
        let original = try lib.metadataDetail(["libraryID": libraryID, "id": id])
        func write(_ mode: String, _ paper: JSON, _ fields: JSON) throws -> JSON {
            let item: JSON = ["id": id, "hash": original["hash"]!, "version": paper["version"]!, "fields": fields,
                              "fieldSources": ["year": "Crossref", "journal": "Crossref"]]
            return try lib.saveMetadata(["libraryID": libraryID, "mode": mode, "items": [item]])
        }
        _ = try write("edit", original, ["authors": "Smith, Jane"])
        let stale = try write("auto", original, ["authors": "Late"])
        guard (stale["results"] as? [JSON])?.first?["status"] as? String == "conflict",
              let batch = try write("apply", lib.load(id), ["year": "2026", "journal": "Sample"])["batch"] as? String
        else { throw Problem("旧版本校验或采纳失败") }
        _ = try write("edit", lib.load(id), ["year": "2024"])
        _ = try lib.undoMetadata(["libraryID": libraryID, "batch": batch])
        let restored = try lib.load(id)
        guard restored["authors"] as? String == "Smith, Jane", restored["year"] as? String == "2024",
              restored["journal"] as? String == "", original["year"] as? String == ""
        else { throw Problem("撤销覆盖了人工值或文件名年份已写入") }
        let revised = temp.appendingPathComponent("revision.pdf")
        try (Data(contentsOf: file) + Data("\n% revision\n".utf8)).write(to: revised)
        let linked = try lib.importPDFs([revised], project: nil, versionOf: id)
        guard let other = (linked["newIDs"] as? [String])?.first, other != id,
              try lib.load(other)["key"] as? String != original["key"] as? String,
              try lib.load(id)["versions"] as? [String] == [other],
              try lib.load(other)["versions"] as? [String] == [id] else { throw Problem("版本关联或引用键错误") }
        print("通过 · 题录编辑、过期保护、按字段撤销、独立版本")
    }
}
