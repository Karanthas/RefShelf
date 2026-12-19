import Foundation
import Security

private let connection = Problem("WebDAV 连接失败，请检查网络、证书和目录权限。")
private let credentials = Problem("无法使用系统钥匙串，请检查访问权限。")

struct WebDAV: Equatable {
    let url, username, password: String
    let pdfs: Bool
    var status: JSON { ["url":url, "username":username, "pdfs":pdfs] }

    init(_ input: JSON) throws {
        guard let raw = input["url"] as? String, raw.utf8.count <= 2048,
              !raw.contains("\\"), raw.rangeOfCharacter(from: .controlCharacters) == nil,
              let parts = URLComponents(string: raw), parts.scheme?.lowercased() == "https",
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              let host = parts.host, !host.isEmpty,
              let authority = raw.dropFirst(8).split(separator: "/", omittingEmptySubsequences: false).first,
              authority.range(of: #"^(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]{1,5})?$"#, options: .regularExpression) != nil,
              (1...65535).contains(parts.port ?? 443),
              !parts.percentEncodedPath.lowercased().contains("%2f"),
              let path = parts.percentEncodedPath.removingPercentEncoding, path.hasPrefix("/"), path != "/",
              !path.contains("//"), !path.contains("\\"), !path.contains("%"),
              path.rangeOfCharacter(from: .controlCharacters) == nil,
              path.split(separator: "/").allSatisfy({ $0 != "." && $0 != ".." }),
              let address = parts.url?.absoluteString, !address.contains("\"")
        else { throw Problem("请填写有效的 HTTPS WebDAV 文件夹地址。") }
        guard let user = input["username"] as? String, !user.contains(":"),
              let secret = input["password"] as? String,
              [user,secret].allSatisfy({ !$0.isEmpty && $0.utf8.count <= 1024 && $0.rangeOfCharacter(from: .controlCharacters) == nil }),
              let flag = input["pdfs"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID()
        else { throw Problem("请检查 WebDAV 账号或密码。") }
        url = address.hasSuffix("/") ? address : address + "/"
        username = user
        password = secret
        pdfs = flag.boolValue
    }

    // curl reads its only configuration from stdin. No inherited proxy, CA override
    // or user configuration, and no account, URL or password in process arguments.
    private func request(_ method: String, _ name: String, body: Data? = nil, limit: Int = 8192) throws -> (Int, Data) {
        guard name.utf8.allSatisfy({ (45...46).contains($0) || (48...57).contains($0) ||
                                    (65...90).contains($0) || (97...122).contains($0) }),
              !name.hasPrefix("."), pdfs || !name.hasPrefix("refshelf-pdf-") else { throw staleLibrary }
        let process = Process(), input = Pipe(), output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
        process.environment = [:]
        var args = ["-q","--silent","--globoff","--proto","=https","--noproxy","*","--max-redirs","0",
                    "--connect-timeout","5","--max-time","25","--max-filesize",String(limit),
                    "--request",method,"--write-out","%{http_code}","--config","-"]
        #if WEBDAV_CHECK
        guard let ca = ProcessInfo.processInfo.environment["REFSHELF_DAV_CA"] else { throw connection }
        args += ["--cacert",ca]
        #endif
        let fm = FileManager.default
        let upload = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        if let body {
            try body.write(to: upload, options: .withoutOverwriting)
            args += ["--header","If-None-Match: *","--upload-file",upload.path]
        }
        defer { if body != nil { try? fm.removeItem(at: upload) } }
        process.arguments = args
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let basic = Data("\(username):\(password)".utf8).base64EncodedString()
        let config = "url = \"\(url)\(name)\"\nheader = \"Authorization: Basic \(basic)\"\n"
        do {
            try process.run()
            defer { if process.isRunning { process.terminate() } }
            try input.fileHandleForWriting.write(contentsOf: Data(config.utf8))
            try input.fileHandleForWriting.close()
            var bytes = Data()
            while let chunk = try output.fileHandleForReading.read(upToCount: 65536), !chunk.isEmpty {
                guard bytes.count + chunk.count <= limit + 3 else { throw connection }
                bytes.append(chunk)
            }
            process.waitUntilExit()
            guard process.terminationStatus == 0, bytes.count >= 3,
                  let status = Int(String(decoding: bytes.suffix(3), as: UTF8.self)) else { throw connection }
            if status == 401 || status == 403 { throw Problem("请检查 WebDAV 账号或密码及目录权限。") }
            bytes.removeLast(3)
            return (status, bytes)
        } catch let error as Problem { throw error }
        catch { throw connection }
    }

    func probe() throws {
        let name = "refshelf-test-" + UUID().uuidString
        let data = Data(UUID().uuidString.utf8)
        guard try request("PUT", name, body: data).0 == 201 else { throw connection }
        do {
            guard try get(name, limit: 8192) == data,
                  try request("PUT", name, body: Data([0])).0 == 412,
                  try get(name, limit: 8192) == data else { throw connection }
        } catch {
            _ = try? request("DELETE", name)
            throw error
        }
        guard try [200,204].contains(request("DELETE", name).0) else { throw connection }
    }

    func get(_ name: String, limit: Int) throws -> Data? {
        let (status, data) = try request("GET", name, limit: limit)
        if status == 404 { return nil }
        guard status == 200 else { throw connection }
        return data
    }

    func publish(_ bytes: Data, name: String) throws {
        let (status, _) = try request("PUT", name, body: bytes)
        if status == 412 { throw staleLibrary }
        guard status == 201, try get(name, limit: bytes.count) == bytes else { throw connection }
    }
}

private struct DAVStore {
    let account: String
    #if WEBDAV_CHECK
    private static var memory = [String: Data]()
    #else
    private var query: JSON {
        [kSecClass as String:kSecClassGenericPassword, kSecAttrService as String:"RefShelf.WebDAV",
         kSecAttrAccount as String:account, kSecAttrSynchronizable as String:false]
    }
    #endif

    func read() throws -> WebDAV? {
        #if WEBDAV_CHECK
        guard let bytes = Self.memory[account] else { return nil }
        #else
        var search = query, result: CFTypeRef?
        search[kSecReturnData as String] = true
        let code = SecItemCopyMatching(search as CFDictionary, &result)
        if code == errSecItemNotFound { return nil }
        guard code == errSecSuccess, let bytes = result as? Data else { throw credentials }
        #endif
        guard let object = try JSONSerialization.jsonObject(with: bytes) as? JSON else { throw credentials }
        return try WebDAV(object)
    }
    func save(_ dav: WebDAV?) throws {
        if let dav {
            var object = dav.status
            object["password"] = dav.password
            let bytes = try JSONSerialization.data(withJSONObject: object)
            #if WEBDAV_CHECK
            Self.memory[account] = bytes
            #else
            var item = query
            item[kSecValueData as String] = bytes
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw credentials }
            #endif
        } else {
            #if WEBDAV_CHECK
            Self.memory[account] = nil
            #else
            let code = SecItemDelete(query as CFDictionary)
            guard code == errSecSuccess || code == errSecItemNotFound else { throw credentials }
            #endif
        }
    }
}

extension Library {
    #if WEBDAV_CHECK
    func seedCheckDAV() throws {
        try davStore().save(WebDAV(["url":"https://127.0.0.1/test/", "username":"test",
                                    "password":UUID().uuidString, "pdfs":false]))
    }
    #endif

    private func davStore() throws -> DAVStore {
        let identity = try LibraryLocation.libraryIdentity(root)
        guard identity == openedIdentity else { throw staleLibrary }
        return DAVStore(account: digest(Data((root.path + "\0" + identity).utf8)))
    }

    func requireDAV(_ ticket: LibrarySyncTicket) throws {
        if let dav = ticket.dav {
            guard ticket.enabled, try davStore().read() == dav else { throw staleLibrary }
        }
    }

    func syncDAV(_ op: String, _ args: JSON) throws -> Any {
        var fields: Set<String> = ["libraryID"]
        if op == "syncDavTest" { fields.formUnion(["url","username","password","pdfs"]) }
        if op == "syncDavEnable" { fields.insert("ticket") }
        guard Set(args.keys).subtracting(["op"]) == fields, args["libraryID"] as? String == libraryID else { throw staleLibrary }
        let store = try davStore()
        switch op {
        case "syncDavStatus": return try store.read()?.status as Any? ?? NSNull()
        case "syncDavDisable":
            cancelSync()
            knownDAVPDFs.removeAll()
            try store.save(nil)
            return NSNull()
        case "syncDavEnable":
            guard let ticket = pendingLibrarySync, args["ticket"] as? String == ticket.token,
                  !ticket.enabled, let dav = ticket.dav, try store.read() == nil else { throw staleLibrary }
            try checkState(ticket)
            try store.save(dav)
            pendingLibrarySync?.enabled = true
            return dav.status
        case "syncDavTest", "syncDavOpen":
            cancelSync()
            let testing = op == "syncDavTest"
            let dav: WebDAV
            if testing {
                dav = try WebDAV(args)
                guard try store.read() == nil else { throw Problem("请先停用已有 WebDAV 配置。") }
                knownDAVPDFs.removeAll()
                try dav.probe()
            } else {
                guard let saved = try store.read() else { throw Problem("请先启用 WebDAV。") }
                dav = saved
            }
            guard let openedIdentity else { throw staleLibrary }
            return try openSession(directory: root, identity: openedIdentity, pdfs: dav.pdfs, dav: dav, enabled: !testing)
        default: throw staleLibrary
        }
    }
}
