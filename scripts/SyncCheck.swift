import Foundation
import PDFKit

@main
struct SyncCheck {
    static func main() throws {
        let fm = FileManager.default
        guard CommandLine.arguments.count == 2 else { throw Problem("需要临时工作目录") }
        let work = try Library.directory(URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true))
        guard try work.deletingLastPathComponent().path == Library.directory(fm.temporaryDirectory).path,
              work.lastPathComponent.hasPrefix("tmp.") else { throw Problem("仅支持 mktemp -d 创建的样例目录") }
        let result: JSON
        do {
            let data = try Data(contentsOf: work.appendingPathComponent("request.json"))
            guard let request = try JSONSerialization.jsonObject(with: data) as? JSON else { throw Problem("请求无效") }
            result = try run(request, in: work)
        } catch { result = ["error": error.localizedDescription] }
        try JSONSerialization.data(withJSONObject: result).write(to: work.appendingPathComponent("response.json"), options: .atomic)
    }

    static func run(_ request: JSON, in work: URL) throws -> JSON {
        let empty = request["empty"] as? Bool == true || request["op"] as? String == "empty"
        let mac = work.appendingPathComponent(empty ? "Empty" : "Mac")
        let shared = work.appendingPathComponent("shared")
        let fm = FileManager.default
        if request["op"] as? String == "seed" {
            try fm.createDirectory(at: mac, withIntermediateDirectories: false)
            try fm.createDirectory(at: shared, withIntermediateDirectories: false)
            let lib = try Library(root: mac)
            let sample = work.appendingPathComponent("sample.pdf")
            try Check.sample(at: sample)
            if request["large"] as? Bool == true {
                // Padding before the xref table shifts only its own offset.
                var bytes = try Data(contentsOf: sample)
                guard let start = bytes.range(of: Data("startxref".utf8), options: .backwards),
                      let offset = bytes.range(of: Data("\nxref".utf8), options: .backwards)?.lowerBound else {
                    throw Problem("样例缺少交叉引用")
                }
                let padding = 4 * 1024 * 1024
                bytes.replaceSubrange(start.upperBound..., with: Data("\n\(offset + 1 + padding)\n%%EOF\n".utf8))
                bytes.insert(contentsOf: Data(repeating: 10, count: padding), at: offset)
                try bytes.write(to: sample, options: .atomic)
            }
            let report = try lib.importPDFs([sample], project: nil)
            guard let id = (report["newIDs"] as? [String])?.first else { throw Problem("样例导入失败") }
            var paper = try lib.load(id)
            let segment: JSON = ["page": 2, "text": "Scanned page number 2.", "boxes": [[48.0 / 612, 90.0 / 792, 264.0 / 612, 26.0 / 792]]]
            paper["marks"] = [["id": "first", "hash": paper["hash"]!, "note": "base", "translation": "",
                               "page": 1, "text": "The effect did not exceed 15 percent.",
                               "boxes": [[48.0 / 612, 90.0 / 792, 354.0 / 612, 26.0 / 792]], "segments": [segment]]] as [JSON]
            let saved = try lib.save(paper)
            try lib.backup(to: work.appendingPathComponent("Windows"))
            if request["large"] as? Bool == true {
                _ = try indexNext(lib, preferredID: id, preferredPage: 1)
                try correctIndex(lib, id: id, page: 1, index: 0, text: "The effect did not exceed fifteen percent.")
            }
            return saved
        }
        if empty && !fm.fileExists(atPath: mac.path) { try fm.createDirectory(at: mac, withIntermediateDirectories: false) }
        _ = try LibraryLocation.identity(mac, directory: true)
        let lib = try Library(root: mac, create: empty)
        switch request["op"] as? String {
        case "empty", "snapshot": return try lib.snapshot()
        #if WEBDAV_CHECK
        case "crossRecover":
            let target = work.appendingPathComponent("MacCross")
            try Library.restore(from: work.appendingPathComponent("WindowsRebackup"), to: target)
            let copy = try Library(root: target, create: false)
            guard try copy.syncDAV("syncDavStatus", ["libraryID":copy.libraryID]) is NSNull else { throw staleLibrary }
            return try copy.snapshot()
        case "recover":
            let name = empty ? "MacEmpty" : "Mac"
            let backup = work.appendingPathComponent(name + "Backup")
            let target = work.appendingPathComponent(name + "Restored")
            let review = work.appendingPathComponent(name + "Review")
            try fm.createDirectory(at: review, withIntermediateDirectories: false)
            try lib.seedCheckDAV()
            try lib.backup(to: backup)
            try Library.restore(from: backup, to: target)
            var rejected = false
            do { try Library.restore(from: backup, to: target) } catch { rejected = true }
            let copy = try Library(root: target, create: false)
            let snapshot = try copy.snapshot()
            let session = try copy.syncLibraryOpen(["libraryID":copy.libraryID], directory: review)
            guard rejected, (snapshot["librarySync"] as? JSON)?["paired"] as? Bool != true,
                  session["first"] as? Bool == true, (session["base"] as? [JSON])?.isEmpty == true,
                  let local = session["local"] as? [JSON]
            else { throw Problem("恢复副本必须重新配对") }
            if try !lib.run("SELECT 1 FROM sqlite_schema WHERE name='sync_library_base'").isEmpty {
                for item in local {
                    guard let id = item["id"] as? String, let base = try lib.syncBase(id),
                          try lib.load(id)["pages"] as? Int == 0 else { continue }
                    for field in ["hash","pages","marks","corrections","evidence"] where base[field] != nil {
                        guard (base[field] as? NSObject)?.isEqual(item[field]) == true
                        else { throw Problem("恢复副本丢失缺件资料") }
                    }
                }
            }
            let status = try copy.syncDAV("syncDavStatus", ["libraryID":copy.libraryID])
            guard status is NSNull, try lib.syncDAV("syncDavStatus", ["libraryID":lib.libraryID]) is JSON
            else { throw Problem("恢复副本继承或清除了原库凭据") }
            try copy.backup(to: work.appendingPathComponent(name + "Rebackup"))
            return ["snapshot":snapshot, "status":status]
        #endif
        case "transfer", "dav":
            let dav = request["op"] as? String == "dav"
            let opened: JSON
            if dav {
                #if WEBDAV_CHECK
                var args = request.filter { ["url","username","password","pdfs"].contains($0.key) }
                args["libraryID"] = lib.libraryID
                guard let session = try lib.syncDAV("syncDavTest", args) as? JSON else { throw staleLibrary }
                opened = session
                if request["enable"] as? Bool == true {
                    _ = try lib.syncDAV("syncDavEnable", ["libraryID":lib.libraryID, "ticket":opened["ticket"]!])
                }
                #else
                throw staleLibrary
                #endif
            } else {
                opened = try lib.syncLibraryOpen(["libraryID": lib.libraryID, "pdfs": true], directory: shared)
            }
            var response: JSON = ["open":opened], steps = [JSON]()
            func transfer(_ direction: String, ticket: Any?) throws {
                for id in request[direction] as? [String] ?? [] {
                    guard let token = ticket as? String else { throw Problem("缺少传输授权") }
                    steps.append(try lib.syncPDFStep(["libraryID":lib.libraryID, "ticket":token, "id":id]))
                }
            }
            try transfer("up", ticket: opened["ticket"])
            if var commit = request["commit"] as? JSON {
                commit["libraryID"] = lib.libraryID
                commit["ticket"] = opened["ticket"]
                commit["pdfs"] = opened["pdfs"] != nil
                response["result"] = try lib.syncLibraryCommit(commit)
            }
            try transfer("down", ticket: (response["result"] as? JSON)?["pdfTicket"])
            response["steps"] = steps
            response["snapshot"] = try lib.snapshot()
            #if WEBDAV_CHECK
            if dav {
                if request["disable"] as? Bool == true {
                    lib.cancelSync()
                    let reopened = try Library(root: mac, create: false)
                    let args: JSON = ["libraryID":reopened.libraryID]
                    guard let session = try reopened.syncDAV("syncDavOpen", args) as? JSON,
                          session["ticket"] as? String == reopened.pendingLibrarySync?.token else { throw staleLibrary }
                    reopened.cancelSync()
                    _ = try reopened.syncDAV("syncDavDisable", args)
                    guard (try? reopened.syncDAV("syncDavOpen", args)) == nil else { throw Problem("停用后仍可打开") }
                }
                response["status"] = try lib.syncDAV("syncDavStatus", ["libraryID":lib.libraryID])
            }
            #endif
            return response
        case "library":
            var result = try lib.syncLibraryOpen(["libraryID": lib.libraryID], directory: shared)
            if var commit = request["commit"] as? JSON {
                commit["libraryID"] = lib.libraryID
                commit["ticket"] = result["ticket"]
                if let name = request["interveningProject"] as? String { try lib.addProject(name) }
                result = try lib.syncLibraryCommit(commit)
            }
            result["snapshot"] = try lib.snapshot()
            return result
        default: break
        }
        guard let id = try request["id"] as? String ?? lib.run("SELECT id FROM papers ORDER BY created LIMIT 1").first?["id"] as? String else { throw Problem("缺少样例") }
        var paper = try lib.load(id)
        switch request["op"] as? String {
        case "read": return paper
        case "offline":
            let bytes = try Data(contentsOf: lib.file(id))
            guard let pdf = PDFDocument(data: bytes), !pdf.isLocked, pdf.pageCount > 0,
                  (0..<pdf.pageCount).allSatisfy({ pdf.page(at: $0) != nil }) else { throw Problem("无法离线阅读样例") }
            _ = try indexNext(lib, preferredID: id, preferredPage: 1)
            return ["hash":lib.digest(bytes), "pages":pdf.pageCount, "paper":paper,
                    "corrections":try lib.run("SELECT page,text FROM index_corrections WHERE id=? ORDER BY page,ordinal", [id])]
        case "alias":
            if request["remove"] as? Bool == true {
                try lib.run("DELETE FROM paper_merges WHERE source_id=?", [id])
            } else {
                guard let target = request["target"] as? String, target != id else { throw Problem("缺少样例合并目标") }
                let other = try lib.load(target)
                try lib.run("""
                    INSERT INTO paper_merges(source_id,target_id,source_key,target_key,operation_id)
                    VALUES(?,?,?,?,?)
                    """, [id,target,paper["key"]!,other["key"]!,UUID().uuidString])
            }
            return try lib.snapshot()
        case "metadata":
            let item: JSON = ["id": id, "hash": paper["hash"]!, "version": paper["version"]!,
                              "fields": ["journal":"Mac Journal"], "fieldSources": ["journal":"Crossref"]]
            return try lib.saveMetadata(["libraryID":lib.libraryID, "mode":"apply", "items":[item]])
        case "undo":
            return try lib.undoMetadata(["libraryID":lib.libraryID, "batch":request["batch"] as? String ?? ""])
        case "change":
            if let project = request["project"] as? String { try lib.addProject(project) }
            return try lib.save(paper.merging(request["patch"] as? JSON ?? [:]) { _, new in new })
        case "version":
            let revised = work.appendingPathComponent("revised.pdf")
            var bytes = try Data(contentsOf: work.appendingPathComponent("sample.pdf"))
            bytes.append(Data("\n% revised\n".utf8))
            try bytes.write(to: revised, options: .atomic)
            let report = try lib.importPDFs([revised], project: nil, versionOf: id)
            guard let next = (report["newIDs"] as? [String])?.first else { throw Problem("样例版本导入失败") }
            return try lib.load(next)
        case "attach":
            try lib.attachReference(id, version: paper["version"] as! Int,
                                    url: work.appendingPathComponent(request["revised"] as? Bool == true ? "revised.pdf" : "sample.pdf"))
            return try lib.load(id)
        case "edit":
            guard var marks = paper["marks"] as? [JSON], !marks.isEmpty else { throw Problem("缺少样例批注") }
            for field in ["note", "translation"] {
                if let value = request[field] as? String { marks[0][field] = value }
            }
            paper["marks"] = marks
            return try lib.save(paper)
        case "sync", "replacePDF":
            let replace = request["op"] as? String == "replacePDF"
            let file = lib.files.appendingPathComponent(id + ".pdf")
            let fixedTime: [FileAttributeKey: Any] = [.modificationDate: Date(timeIntervalSince1970: 1_700_000_000)]
            if replace { try fm.setAttributes(fixedTime, ofItemAtPath: file.path) }
            let opened = try lib.syncOpen(["libraryID": lib.libraryID, "id": id, "hash": paper["hash"]!,
                                           "version": paper["version"]!], directory: shared)
            if replace {
                try Data("wrong PDF".utf8).write(to: file, options: .atomic)
                try fm.setAttributes(fixedTime, ofItemAtPath: file.path)
            }
            guard let marks = request["marks"] else {
                return ["base": opened["base"]!, "remote": opened["remote"]!, "paper": paper]
            }
            var result = try lib.syncCommit(["libraryID": lib.libraryID, "ticket": opened["ticket"]!, "marks": marks])
            result["paper"] = try lib.load(id)
            return result
        default: throw Problem("无效操作")
        }
    }
}
