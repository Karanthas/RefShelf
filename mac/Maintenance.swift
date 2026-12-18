import AppKit
import CryptoKit
import Security

struct UpdateRelease: Decodable {
    struct Asset: Decodable {
        let name: String
        let browser_download_url: String
        let digest: String?

        func verify(_ bytes: Data) throws {
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            guard digest == "sha256:" + hash else { throw Problem("安装包校验失败，已取消更新。") }
        }
    }
    let tag_name: String
    let draft, prerelease: Bool
    let assets: [Asset]

    static var installed: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" }

    func newer(than installed: String, skipping skipped: String? = nil) throws -> String? {
        func parts(_ version: String) throws -> [Int] {
            let values = version.components(separatedBy: ".").compactMap(Int.init)
            guard values.count == 3, values.allSatisfy({ $0 >= 0 }),
                  values.map(String.init).joined(separator: ".") == version else { throw Problem("更新版本号无效") }
            return values
        }
        let version = tag_name.hasPrefix("v") || tag_name.hasPrefix("V") ? String(tag_name.dropFirst()) : tag_name
        guard !draft, !prerelease, version != skipped,
              try parts(installed).lexicographicallyPrecedes(parts(version)) else { return nil }
        return version
    }

    func package(for version: String, installed: String) throws -> Asset {
        let name = "RefShelf-\(version)-macOS-arm64.pkg"
        guard try newer(than: installed) == version,
              let asset = assets.first(where: { $0.name == name }),
              asset.browser_download_url == "https://github.com/Karanthas/RefShelf/releases/download/\(tag_name)/\(name)",
              asset.digest?.range(of: "^sha256:[a-f0-9]{64}$", options: .regularExpression) != nil
        else { throw Problem("新版或安装包信息已变化，请重新检查更新。") }
        return asset
    }

    static func latest() async throws -> UpdateRelease {
        let url = URL(string: "https://api.github.com/repos/Karanthas/RefShelf/releases/latest")!
        let (data, _) = try await requestData(url, limit: 2 * 1024 * 1024,
            policy: .release(source: url, asset: false), accept: "application/vnd.github+json")
        return try JSONDecoder().decode(Self.self, from: data)
    }

    static func download(_ version: String) async throws -> URL {
        let asset = try await latest().package(for: version, installed: installed)
        guard let url = URL(string: asset.browser_download_url) else { throw Problem("安装包地址无效") }
        let (bytes, _) = try await requestData(url, limit: 128 * 1024 * 1024,
            policy: .release(source: url, asset: true), accept: "application/octet-stream")
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let package = dir.appendingPathComponent(asset.name)
        do {
            try bytes.write(to: package, options: .withoutOverwriting)
            try asset.verify(Data(contentsOf: package, options: .mappedIfSafe))
            return package
        } catch {
            try? fm.removeItem(at: dir)
            throw error
        }
    }
}

extension LibraryLocation {
    private var backups: [String:String] {
        var known = defaults.dictionary(forKey: "libraryBackups") as? [String:String] ?? [:]
        if let last = defaults.url(forKey: "lastLibraryBackup") {
            let root = (try? Library.directory(last)) ?? last
            if known[root.path] == nil { known[root.path] = (try? Self.libraryIdentity(root)) ?? "" }
        }
        return known
    }

    func rememberBackup(_ root: URL) {
        var known = backups
        // Use the same realpath spelling as library history, including /private/var.
        let folder = (try? Library.directory(root)) ?? root
        known[folder.path] = (try? Self.libraryIdentity(folder)) ?? ""
        defaults.set(known, forKey: "libraryBackups")
    }

    func forgetRemovedLibrary(_ path: String) {
        var history = defaults.dictionary(forKey: "libraryHistory") ?? [:]
        history.removeValue(forKey: path)
        defaults.set(history, forKey: "libraryHistory")
        if defaults.url(forKey: "libraryDirectory")?.path == path {
            defaults.set(nil as URL?, forKey: "libraryDirectory")
            defaults.set(UUID().uuidString, forKey: "libraryGeneration")
        }
        if defaults.url(forKey: "previousLibraryDirectory")?.path == path {
            defaults.set(nil as URL?, forKey: "previousLibraryDirectory")
        }
        defaults.synchronize()
    }

    private func knownRoots() -> [String:String] {
        var history = defaults.dictionary(forKey: "libraryHistory") as? [String:String] ?? [:]
        for root in [selected, defaults.url(forKey: "previousLibraryDirectory"), defaultRoot].compactMap({ $0 })
            where history[root.path] == nil {
            history[root.path] = try? Self.libraryIdentity(root)
        }
        let copies = backups
        var protected = Array(copies.keys)
        if Bundle.main.bundleURL.pathExtension == "app" { protected.append(Bundle.main.bundleURL.path) }
        return history.filter { path, identity in
            path.hasPrefix("/") && path != "/" && path != FileManager.default.homeDirectoryForCurrentUser.path &&
            !copies.values.contains(identity) &&
            !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) &&
            !protected.contains { path == $0 || path.hasPrefix($0 + "/") || $0.hasPrefix(path + "/") }
        }
    }

    func removableLibraries() -> [String:String] {
        knownRoots().filter { path, identity in
            (try? inspect(path, identity: identity, exclusive: false)) != nil
        }
    }

    func validateRemoval(_ paths: [String], shown: [String:String]) throws -> [Library] {
        let known = knownRoots()
        guard Set(paths).count == paths.count else { throw Problem("文献库选择重复") }
        return try paths.map { path in
            guard let identity = shown[path], known[path] == identity else { throw Problem("文献库选择已失效，请重新核对。") }
            return try inspect(path, identity: identity, exclusive: true)
        }
    }

    private func entries(_ dir: URL) throws -> Set<String> {
        var names = Set(try FileManager.default.contentsOfDirectory(atPath: dir.path))
        if names.remove(".DS_Store") != nil {
            let store = dir.appendingPathComponent(".DS_Store")
            _ = try Self.identity(store, directory: false)
            let file = try FileHandle(forReadingFrom: store)
            defer { try? file.close() }
            guard try file.read(upToCount: 8) == Data([0,0,0,1,66,117,100,49]) else {
                throw Problem("目录含有未知文件。")
            }
        }
        return names
    }

    private func inspect(_ path: String, identity: String, exclusive: Bool) throws -> Library {
        let root = URL(fileURLWithPath: path, isDirectory: true)
        let unsafe = Problem("文献库已变化、正被使用或含有其他文件，无法安全回收。\n" + path)
        guard try Library.directory(root).path == path, try Self.libraryIdentity(root) == identity,
              try root.resourceValues(forKeys: [.isVolumeKey]).isVolume == false,
              FileManager.default.isDeletableFile(atPath: path) else { throw unsafe }
        guard try entries(root) == ["library.sqlite","files"] else { throw unsafe }
        let db = try Library(root: root, create: false, inspecting: true)
        if exclusive { try db.run("BEGIN EXCLUSIVE") }
        try checkAttachments(db, verify: exclusive)
        guard try Self.libraryIdentity(root) == identity else { throw unsafe }
        return db
    }

    private func checkAttachments(_ db: Library, verify: Bool) throws {
        let unsafe = Problem("附件已变化或含有其他文件，无法安全回收。\n" + db.root.path)
        try db.checkFilesDirectory()
        let rows = try db.run("SELECT id FROM papers WHERE pages != 0 OR hash != ('ref:' || id)")
        var actual = try entries(db.files)
        for row in rows {
            guard let id = row["id"] as? String, UUID(uuidString: id) != nil,
                  actual.remove(id + ".pdf") != nil else { throw unsafe }
            _ = try Self.identity(db.files.appendingPathComponent(id + ".pdf"), directory: false)
            if verify { _ = try db.file(id) }
        }
        guard actual.isEmpty else { throw unsafe }
    }

    func recheckRemoval(_ db: Library, identity: String?) throws {
        guard try Library.directory(db.root).path == db.root.path,
              try Self.libraryIdentity(db.root) == identity,
              try entries(db.root) == ["library.sqlite", "files"] else { throw Problem("文献库已变化。") }
        try checkAttachments(db, verify: true)
    }
}

func verifiedApplication() throws -> URL {
    let bundle = Bundle.main
    let url = bundle.bundleURL
    var running: SecCode?, code: SecStaticCode?, path: CFURL?
    guard bundle.bundleIdentifier == "local.paperreader.desktop", url.lastPathComponent == "RefShelf.app",
          try Library.directory(url).path == url.path,
          FileManager.default.isDeletableFile(atPath: url.path),
          bundle.executableURL?.path == url.appendingPathComponent("Contents/MacOS/RefShelf").path,
          SecCodeCopySelf([], &running) == errSecSuccess, let running,
          SecCodeCopyStaticCode(running, [], &code) == errSecSuccess, let code,
          SecCodeCopyPath(code, [], &path) == errSecSuccess, let path, (path as URL).path == url.path,
          SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate), nil) == errSecSuccess
    else { throw Problem("无法核对当前 RefShelf.app 的位置或签名，未卸载。") }
    return url
}

@MainActor
func confirmMaintenance(_ title: String, details: String, action: String) -> Bool {
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = title
    alert.informativeText = details
    alert.addButton(withTitle: "取消").keyEquivalent = "\r"
    alert.addButton(withTitle: action)
    return alert.runModal() == .alertSecondButtonReturn
}
