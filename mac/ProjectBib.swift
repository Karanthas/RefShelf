import CryptoKit
import Darwin
import Foundation

struct ProjectBib {
    private enum FileIssue: LocalizedError {
        case conflict(String), missing(String), transient(String)
        var errorDescription: String? {
            switch self { case .conflict(let message), .missing(let message), .transient(let message): message }
        }
        var status: String {
            switch self { case .conflict: "conflict"; case .missing: "missing"; case .transient: "error" }
        }
    }

    private struct Link: Codable, Equatable {
        let project: String
        let format: String
        let path: String
        var hash: String
        var device: UInt64
        var inode: UInt64
        var status: String
        var message: String?

        var json: JSON {
            var value: JSON = ["project": project, "format": format,
                               "file": URL(fileURLWithPath: path).lastPathComponent, "status": status]
            if let message { value["message"] = message }
            return value
        }
    }

    private let defaults: UserDefaults
    private let fm = FileManager.default

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    private func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func canonicalDirectory(_ url: URL) throws -> URL {
        guard let pointer = realpath(url.path, nil) else { throw Problem("找不到书目文件所在目录") }
        defer { free(pointer) }
        return URL(fileURLWithFileSystemRepresentation: pointer, isDirectory: true, relativeTo: nil)
    }

    private func libraryKey(_ library: URL) throws -> String {
        "projectBibliography." + digest(Data(try canonicalDirectory(library).path.utf8))
    }

    private func records(_ library: URL) throws -> [Link] {
        guard let data = defaults.data(forKey: try libraryKey(library)) else { return [] }
        do { return try JSONDecoder().decode([Link].self, from: data) }
        catch { throw Problem("项目书目绑定记录已损坏") }
    }

    private func save(_ links: [Link], library: URL) throws {
        defaults.set(try JSONEncoder().encode(links), forKey: try libraryKey(library))
    }

    private func target(_ url: URL) throws -> URL {
        guard url.isFileURL, url.pathExtension.lowercased() == "bib", !url.lastPathComponent.hasPrefix(".")
        else { throw Problem("请选择新的 .bib 文件") }
        return try canonicalDirectory(url.deletingLastPathComponent()).appendingPathComponent(url.lastPathComponent)
    }

    private func identity(_ url: URL) throws -> (device: UInt64, inode: UInt64) {
        var value = stat()
        guard lstat(url.path, &value) == 0 else {
            throw errno == ENOENT ? FileIssue.missing("项目书目文件已丢失") : FileIssue.transient("无法读取项目书目文件")
        }
        guard value.st_mode & S_IFMT == S_IFREG, value.st_nlink == 1 else {
            throw FileIssue.conflict("项目书目文件已被替换")
        }
        return (UInt64(value.st_dev), UInt64(value.st_ino))
    }

    private func current(_ link: Link) throws -> (URL, Data, (device: UInt64, inode: UInt64)) {
        let url: URL
        do { url = try target(URL(fileURLWithPath: link.path)) }
        catch { throw FileIssue.missing("项目书目所在目录已丢失") }
        guard url.path == link.path else { throw FileIssue.conflict("项目书目路径已变化") }
        let id = try identity(url)
        guard id.device == link.device, id.inode == link.inode else { throw FileIssue.conflict("项目书目文件已被替换") }
        let data: Data
        do { data = try Data(contentsOf: url) }
        catch { throw FileIssue.transient("无法读取项目书目文件") }
        guard digest(data) == link.hash else { throw FileIssue.conflict("项目书目文件已在外部修改") }
        return (url, data, id)
    }

    private func replace(_ content: Data, link: inout Link) throws {
        let (url, old, oldID) = try current(link)
        if old == content { return }
        let temporary = url.deletingLastPathComponent().appendingPathComponent(".refshelf-" + UUID().uuidString + ".tmp")
        do { try content.write(to: temporary, options: .withoutOverwriting) }
        catch { throw FileIssue.transient("无法创建临时书目文件") }
        var removeTemporary = true
        defer { if removeTemporary { try? fm.removeItem(at: temporary) } }
        guard (try? Data(contentsOf: temporary)) == content else { throw FileIssue.transient("无法校验临时书目文件") }
        _ = try current(link)
        guard renamex_np(temporary.path, url.path, UInt32(RENAME_SWAP)) == 0 else {
            throw FileIssue.transient("无法替换项目书目文件")
        }
        do {
            let swapped = try identity(temporary)
            guard swapped == oldID, (try? Data(contentsOf: temporary)) == old, digest(old) == link.hash else {
                throw FileIssue.conflict("项目书目文件在更新时发生变化")
            }
        } catch {
            guard renamex_np(temporary.path, url.path, UInt32(RENAME_SWAP)) == 0 else {
                removeTemporary = false
                throw FileIssue.transient("无法恢复旧书目，恢复副本保存在 " + temporary.lastPathComponent)
            }
            throw error
        }
        try? fm.removeItem(at: temporary)
        removeTemporary = false
        let newID = try identity(url)
        link.hash = digest(content)
        link.device = newID.device
        link.inode = newID.inode
    }

    func list(library: URL) throws -> [JSON] { try records(library).map(\.json) }

    func manages(library: URL, target url: URL) throws -> Bool {
        let path = try target(url).path
        let links = try records(library)
        if links.contains(where: { $0.path == path }) { return true }
        var value = stat()
        guard lstat(path, &value) == 0 else { return false }
        return links.contains { $0.device == UInt64(value.st_dev) && $0.inode == UInt64(value.st_ino) }
    }

    func bind(library: URL, project: String, format: String, target url: URL, content: Data) throws -> [JSON] {
        guard !project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              ["bibtex", "biblatex"].contains(format) else { throw Problem("项目书目参数无效") }
        let url = try target(url)
        let root = try canonicalDirectory(library)
        guard !url.path.hasPrefix(root.path + "/") else { throw Problem("请选择文献库以外的 .bib 文件") }
        var links = try records(library)
        guard !links.contains(where: { $0.path == url.path }) else { throw Problem("该文件已用于自动更新") }
        guard !fm.fileExists(atPath: url.path) else { throw Problem("请选择新的文件名，已有文件不会被覆盖") }
        let replacement = links.firstIndex { $0.project == project && $0.format == format }
        var created = false
        var createdID: (device: UInt64, inode: UInt64)?
        do {
            try content.write(to: url, options: .withoutOverwriting)
            created = true
            let id = try identity(url)
            createdID = id
            let link = Link(project: project, format: format, path: url.path, hash: digest(content),
                            device: id.device, inode: id.inode, status: "ok", message: nil)
            if let replacement { links[replacement] = link } else { links.append(link) }
            try save(links, library: library)
        } catch {
            if created, let createdID, let currentID = try? identity(url),
               currentID.device == createdID.device, currentID.inode == createdID.inode,
               (try? Data(contentsOf: url)) == content { try? fm.removeItem(at: url) }
            throw error
        }
        return links.map(\.json)
    }

    func unbind(library: URL, project: String, format: String) throws -> [JSON] {
        var links = try records(library)
        links.removeAll { $0.project == project && $0.format == format }
        try save(links, library: library)
        return links.map(\.json)
    }

    private func ids(project: String, snapshot: JSON) throws -> [String] {
        guard let papers = snapshot["papers"] as? [JSON] else { throw Problem("文献库快照无效") }
        let members = papers.filter {
            $0["trashed"] as? Bool == false && ($0["projects"] as? [String])?.contains(project) == true
        }
        let memberIDs = Set(members.compactMap { $0["id"] as? String })
        return members.filter { paper in
            guard let target = paper["mergedInto"] as? String else { return true }
            return !memberIDs.contains(target)
        }.sorted {
            (($0["key"] as? String) ?? "", ($0["id"] as? String) ?? "")
                < (($1["key"] as? String) ?? "", ($1["id"] as? String) ?? "")
        }.compactMap { $0["id"] as? String }
    }

    func output(project: String, format: String, snapshot: JSON,
                render: ([String], String) throws -> String) throws -> Data {
        let selected = try ids(project: project, snapshot: snapshot)
        let text = selected.isEmpty ? "" : try render(selected, format)
        return Data(text.utf8)
    }

    func sync(library: URL, snapshot: JSON, render: ([String], String) throws -> String) throws -> [JSON] {
        let previous = try records(library)
        var links = previous
        guard let projects = snapshot["projects"] as? [String] else { throw Problem("文献库快照无效") }
        for index in links.indices where links[index].status == "ok" || links[index].status == "error" {
            let link = links[index]
            do {
                guard projects.contains(link.project) else { throw FileIssue.transient("项目已不存在，自动更新已暂停") }
                let data = try output(project: link.project, format: link.format, snapshot: snapshot, render: render)
                try replace(data, link: &links[index])
                links[index].status = "ok"
                links[index].message = nil
            } catch let issue as FileIssue {
                links[index].status = issue.status
                links[index].message = issue.localizedDescription
            } catch {
                links[index].status = "error"
                links[index].message = error.localizedDescription
            }
        }
        if links != previous { try save(links, library: library) }
        return links.map(\.json)
    }
}
