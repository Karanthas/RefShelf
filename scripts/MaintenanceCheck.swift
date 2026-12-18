import Foundation

// Never write the user's preferences, launch Installer or call trashItem in this fixture.
private final class MemoryDefaults: UserDefaults {
    var values = JSON()
    override func object(forKey key: String) -> Any? { values[key] }
    override func set(_ value: Any?, forKey key: String) { values[key] = value }
    override func set(_ url: URL?, forKey key: String) { values[key] = url }
    override func url(forKey key: String) -> URL? { values[key] as? URL }
    override func dictionary(forKey key: String) -> JSON? { values[key] as? JSON }
    override func string(forKey key: String) -> String? { values[key] as? String }
    override func stringArray(forKey key: String) -> [String]? { values[key] as? [String] }
    override func synchronize() -> Bool { true }
}

@main
struct MaintenanceCheck {
    static func rejects(_ action: () throws -> Void) {
        do { try action(); fatalError("Unsafe request was accepted") } catch {}
    }

    static func main() throws {
        let fm = FileManager.default
        let temp = try Library.directory(URL(fileURLWithPath: CommandLine.arguments[1])).appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: temp) }
        let storage = LibraryLocation(defaults: MemoryDefaults(), support: temp)
        let first = temp.appendingPathComponent("A"), second = temp.appendingPathComponent("B")
        _ = try storage.activate(first, create: true)
        _ = try storage.activate(second, create: true)
        guard storage.defaults.dictionary(forKey: "libraryHistory")?.count == 2 else { throw Problem("testVerifiedLibraryHistory") }
        let shown = storage.removableLibraries()
        guard Set(shown.keys) == [first.path, second.path],
              try storage.validateRemoval([], shown: [:]).isEmpty,
              try storage.validateRemoval([second.path, first.path], shown: shown).count == 2 else {
            throw Problem("Expected independent app-only and two-library choices")
        }
        rejects { _ = try storage.validateRemoval([first.path, first.path], shown: shown) }
        rejects { _ = try storage.validateRemoval([temp.path], shown: shown) }
        let generation = storage.generation
        storage.forgetRemovedLibrary(second.path)
        precondition(storage.selected == nil && generation != storage.generation)
        _ = try storage.activate(second)
        do {
            let writer = try Library(root: first, create: false)
            try writer.run("BEGIN IMMEDIATE")
            rejects { _ = try storage.validateRemoval([first.path], shown: shown) }
            try writer.run("ROLLBACK")
            let backup = temp.appendingPathComponent("Backup")
            try writer.backup(to: backup)
            storage.rememberBackup(backup)
            _ = try storage.activate(backup)
            precondition(storage.removableLibraries()[backup.path] == nil)
            let movedBackup = temp.appendingPathComponent("Archived")
            try fm.moveItem(at: backup, to: movedBackup)
            _ = try storage.activate(movedBackup)
            precondition(storage.removableLibraries()[movedBackup.path] == nil)
            let id = UUID().uuidString, bytes = Data("managed".utf8)
            let original = temp.appendingPathComponent("external.pdf")
            try bytes.write(to: original)
            try writer.insertPDF(ImportPDF(source: original, bytes: bytes, hash: writer.digest(bytes),
                pages: 1, metadata: [:], fieldSources: [:], key: "Test"), id: id, actor: "desktop")
            let attachment = try writer.file(id)
            let checked = try storage.validateRemoval([first.path], shown: shown)
            try storage.recheckRemoval(checked[0], identity: shown[first.path])
            try fm.removeItem(at: attachment)
            try fm.createSymbolicLink(at: attachment, withDestinationURL: original)
            rejects { try storage.recheckRemoval(checked[0], identity: shown[first.path]) }
            try fm.removeItem(at: attachment)
            try Data("replaced".utf8).write(to: attachment)
            try checked[0].run("ROLLBACK")
            rejects { _ = try storage.validateRemoval([first.path], shown: shown) }
            guard try Data(contentsOf: original) == bytes else { throw Problem("original changed") }
            try bytes.write(to: attachment)
        }
        let unknown = second.appendingPathComponent("files/\(UUID().uuidString).pdf")
        try Data("external".utf8).write(to: unknown)
        rejects { _ = try storage.validateRemoval([second.path], shown: shown) }
        try fm.moveItem(at: unknown, to: second.appendingPathComponent("notes.txt"))
        rejects { _ = try storage.validateRemoval([first.path, second.path], shown: shown) }
        let moved = temp.appendingPathComponent("Old")
        try fm.moveItem(at: first, to: moved)
        try fm.createSymbolicLink(at: first, withDestinationURL: moved)
        rejects { _ = try storage.validateRemoval([first.path], shown: shown) }
        try fm.removeItem(at: first)
        _ = try Library(root: first)
        rejects { _ = try storage.validateRemoval([first.path], shown: shown) }
        precondition(storage.removableLibraries().isEmpty)

        let name = "RefShelf-1.2.10-macOS-arm64.pkg"
        let url = "https://github.com/Karanthas/RefShelf/releases/download/V1.2.10/" + name
        let digest = "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        let asset = UpdateRelease.Asset(name: name, browser_download_url: url, digest: digest)
        let release = UpdateRelease(tag_name: "V1.2.10", draft: false, prerelease: false, assets: [asset])
        guard try release.newer(than: "1.2.9") == "1.2.10",
              try release.newer(than: "1.2.10") == nil,
              try release.newer(than: "1.2.9", skipping: "1.2.10") == nil,
              try release.newer(than: "1.2.9", skipping: "1.2.8") == "1.2.10" else { throw Problem("version filter") }
        try release.package(for: "1.2.10", installed: "1.2.9").verify(Data("abc".utf8))
        rejects { try asset.verify(Data("bad".utf8)) }
        rejects { _ = try release.package(for: "1.2.11", installed: "1.2.9") }
        for invalid in [UpdateRelease.Asset(name: name, browser_download_url: url, digest: nil),
                        UpdateRelease.Asset(name: name, browser_download_url: url + "?override", digest: digest)] {
            let bad = UpdateRelease(tag_name: release.tag_name, draft: false, prerelease: false, assets: [invalid])
            rejects { _ = try bad.package(for: "1.2.10", installed: "1.2.9") }
        }
        let policy = TransferPolicy.release(source: URL(string: url)!, asset: true)
        _ = try policy.validate(URL(string: "https://release-assets.githubusercontent.com/asset")!)
        rejects { _ = try policy.validate(URL(string: "https://release-assets.githubusercontent.com.example/asset")!) }
        if CommandLine.arguments.count > 2 {
            let json = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))
            let actual = try JSONDecoder().decode(UpdateRelease.self, from: json)
            _ = try actual.package(for: "1.2.1", installed: "1.2.0")
        }
        print("Mac maintenance fixtures passed")
    }
}
