import Foundation

private let chunkSize = 4 * 1024 * 1024
private let pdfLimit = 192 * 1024 * 1024
private let damagedPDF = Problem("PDF 清单或分块校验失败，请在原件端重新同步后重试。")

private func validDigest(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private struct PDFManifest: Equatable {
    let hash: String
    let size: Int
    let chunks: [String]
    var name: String { "refshelf-pdf-\(hash).json" }
    func range(_ index: Int) -> Range<Int> {
        index * chunkSize ..< min(size, (index + 1) * chunkSize)
    }
}

struct PDFJob {
    let id, key, direction: String
    let pages: Int
    fileprivate let manifest: PDFManifest
    fileprivate var verified = Set<Int>()
    var version = 0
    fileprivate var done: Int { verified.reduce(0) { $0 + manifest.range($1).count } }
    fileprivate var preview: JSON { ["id":id, "key":key, "direction":direction, "size":manifest.size, "done":done] }
    fileprivate func part(_ folder: URL, _ i: Int, local: Bool = false) -> URL {
        folder.appendingPathComponent((local ? "." : "") + "refshelf-pdf-\(manifest.hash)-\(i).part")
    }
}

private func freeBytes(_ folder: URL) -> Int? {
    (try? FileManager.default.attributesOfFileSystem(forPath: folder.path)[.systemFreeSize] as? NSNumber)?.intValue
}

// Only ENOENT means absent. Never treat a link, directory or access error as a missing part.
private func existingSize(_ file: URL) throws -> Int? {
    var info = stat()
    if lstat(file.path, &info) != 0 {
        if errno == ENOENT { return nil }
        throw Problem("无法读取 PDF 同步目录，请检查连接和权限。")
    }
    guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { throw damagedPDF }
    return Int(info.st_size)
}

extension Library {
    private func sameVolume(_ directory: URL) throws -> Bool {
        var local = stat(), shared = stat()
        guard lstat(root.path, &local) == 0, lstat(directory.path, &shared) == 0 else { throw staleLibrary }
        return local.st_dev == shared.st_dev
    }

    private func manifestBytes(_ ticket: LibrarySyncTicket, hash: String) throws -> Data? {
        guard validDigest(hash) else { throw damagedPDF }
        let name = "refshelf-pdf-\(hash).json"
        if let dav = ticket.dav { return try dav.get(name, limit: 8192) }
        let url = ticket.directory.appendingPathComponent(name)
        guard try existingSize(url) != nil else { return nil }
        return try syncBytes(url, limit: 8192)
    }

    private func manifest(_ ticket: LibrarySyncTicket, hash: String) throws -> PDFManifest? {
        try parseManifest(manifestBytes(ticket, hash: hash), hash: hash)
    }

    private func parseManifest(_ bytes: Data?, hash: String) throws -> PDFManifest? {
        guard let bytes else { return nil }
        guard let text = String(data: bytes, encoding: .utf8), !bytes.contains(0),
              try !run("""
                  SELECT 1 WHERE json_valid(?1) AND (SELECT count(*) FROM json_each(?1))=4
                    AND json_type(?1,'$.schema')='integer' AND json_type(?1,'$.size')='integer'
                  """, [text]).isEmpty,
              let row = try JSONSerialization.jsonObject(with: bytes) as? JSON, row.count == 4,
              jsonInteger(row["schema"]) == 1, row["hash"] as? String == hash,
              let size = jsonInteger(row["size"]), (1...pdfLimit).contains(size),
              let chunks = row["chunks"] as? [String], chunks.count == (size + chunkSize - 1) / chunkSize,
              chunks.allSatisfy(validDigest) else { throw damagedPDF }
        return PDFManifest(hash: hash, size: size, chunks: chunks)
    }

    private func checkedPart(_ url: URL, _ m: PDFManifest, _ i: Int, dav: WebDAV? = nil) throws -> Data? {
        if let dav {
            guard let data = try dav.get(url.lastPathComponent, limit: chunkSize) else { return nil }
            guard data.count == m.range(i).count, digest(data) == m.chunks[i] else {
                throw Problem("WebDAV 分块损坏，请用可信备份修复。")
            }
            return data
        }
        guard try existingSize(url) == m.range(i).count else { return nil }
        let data = try syncBytes(url, limit: chunkSize)
        return data.count == m.range(i).count && digest(data) == m.chunks[i] ? data : nil
    }

    private func source(_ id: String, hash: String) throws -> PDFManifest? {
        guard UUID(uuidString: id) != nil else { throw staleLibrary }
        let file = files.appendingPathComponent(id + ".pdf")
        guard let size = try existingSize(file), size > 0 else { throw Problem("请检查 PDF 原件是否存在。") }
        if size > pdfLimit { return nil }
        let data = try syncBytes(file, limit: pdfLimit)
        guard digest(data) == hash else { throw damagedPDF }
        let chunks = stride(from: 0, to: data.count, by: chunkSize).map {
            digest(data[$0 ..< min($0 + chunkSize, data.count)])
        }
        return PDFManifest(hash: hash, size: data.count, chunks: chunks)
    }

    func preparePDFJobs(_ ticket: inout LibrarySyncTicket, remote: [String:JSON]) throws -> JSON {
        let rows = try run("SELECT id,key,hash,pages,trashed FROM papers")
        var candidates = remote, jobs = [String:PDFJob](), seen = Set<String>(), blocked = [String]()
        for row in rows {
            guard let id = row["id"] as? String else { throw staleLibrary }
            let here = row["trashed"] as? Int == 1, there = remote[id]?["trashed"] as? Bool
            if here || there == true {
                // Only an unchanged, trashed ancestor makes the other side's restore unambiguous.
                // Never authorize upload from a local item that is still in the trash.
                guard let there, here != there, !here || row["pages"] as? Int == 0,
                      let local = ticket.local[id], let incoming = remote[id],
                      let base = try syncBase(id), base["trashed"] as? Bool == true,
                      ((here ? local : incoming) as NSDictionary).isEqual(to: base) else {
                    candidates[id] = nil
                    continue
                }
                candidates[id] = here ? incoming : local
            } else if row["pages"] as? Int != 0 {
                candidates[id] = row
            } else if remote[id] == nil {
                candidates[id] = try syncBase(id)
            }
        }
        let local = Set(rows.compactMap { $0["pages"] as? Int == 0 ? nil : $0["id"] as? String })
        for id in candidates.keys.sorted() {
            guard let item = candidates[id], item["trashed"] as? Bool != true,
                  let pages = item["pages"] as? Int, pages > 0, let hash = item["hash"] as? String,
                  let key = item["key"] as? String, seen.insert(hash).inserted else { continue }
            guard validDigest(hash) else { throw damagedPDF }
            let upload = local.contains(id)
            // Polls reuse known originals. An explicit test checks every part for repair.
            let cacheKey = ticket.enabled ? ticket.dav.map { digest(Data(($0.url + "\0" + $0.username + "\0" + hash).utf8)) } : nil
            if let cacheKey, upload, ticket.local[id] == nil, knownDAVPDFs.contains(cacheKey) { continue }
            let bytes: Data?
            do { bytes = try manifestBytes(ticket, hash: hash) }
            catch {
                if ticket.dav != nil { throw error }
                blocked.append(key)
                continue
            }
            let uploaded: PDFManifest?
            do { uploaded = try parseManifest(bytes, hash: hash) }
            catch { blocked.append(key); continue }
            if let cacheKey, upload, uploaded != nil, ticket.local[id] == nil {
                knownDAVPDFs.insert(cacheKey)
                continue
            }
            guard let m = try upload ? source(id, hash: hash) : uploaded ?? PDFManifest(hash: hash, size: 0, chunks: [])
            else { blocked.append(key); continue }
            if let uploaded, uploaded != m { blocked.append(key); continue }
            var job = PDFJob(id: id, key: key, direction: upload ? "upload" : uploaded == nil ? "waiting" : "download",
                             pages: pages, manifest: m)
            if let cacheKey, upload, uploaded != nil {
                knownDAVPDFs.insert(cacheKey)
                job.verified = Set(m.chunks.indices)
                ticket.completedPDFs[id] = job
                continue
            }
            for i in m.chunks.indices {
                let url = job.part(upload ? ticket.directory : root, i, local: !upload)
                if try checkedPart(url, m, i, dav: upload ? ticket.dav : nil) != nil { job.verified.insert(i) }
                else if upload && ticket.dav != nil && uploaded == nil { break }
            }
            if upload && uploaded != nil && job.done == m.size {
                // Already complete files need no step but may still back this batch's outgoing records.
                if ticket.local[id]?["hash"] as? String == hash { ticket.completedPDFs[id] = job }
                continue
            }
            jobs[id] = job
        }
        ticket.pdfJobs = jobs
        var preview: JSON = ["jobs":jobs.keys.sorted().map { jobs[$0]!.preview },
                             "localFree":freeBytes(root) as Any? ?? NSNull(),
                             "sharedFree":ticket.dav == nil ? (freeBytes(ticket.directory) as Any? ?? NSNull()) : NSNull()]
        if !blocked.isEmpty { preview["blocked"] = blocked }
        if ticket.dav == nil, try sameVolume(ticket.directory) { preview["sameVolume"] = true }
        return preview
    }

    private func requireSpace(_ ticket: LibrarySyncTicket) throws {
        var local = 0, shared = 0
        for job in (ticket.pdfJobs ?? [:]).values {
            if job.direction == "upload" { shared += job.manifest.size - job.done }
            if job.direction == "download" { local += job.manifest.size * 2 - job.done }
        }
        if ticket.dav == nil, try sameVolume(ticket.directory) {
            local += shared
            shared = local
        }
        if let free = freeBytes(root), free < local { throw Problem("本机空间不足，需要 \(local) 字节。") }
        if ticket.dav == nil, let free = freeBytes(ticket.directory), free < shared { throw Problem("共享目录空间不足，需要 \(shared) 字节。") }
    }

    func verifyUploads(_ ticket: LibrarySyncTicket, push: Set<String>) throws {
        guard try LibraryLocation.libraryIdentity(root) == ticket.libraryIdentity else { throw staleLibrary }
        try requireSpace(ticket)
        let uploads = (ticket.pdfJobs ?? [:]).values.filter { $0.direction == "upload" }
        for job in uploads + push.compactMap({ ticket.completedPDFs[$0] }) {
            let m = job.manifest
            guard job.done == m.size, try manifest(ticket, hash: m.hash) == m else { throw Problem("请先完成 PDF 上传。") }
            if ticket.completedPDFs[job.id] == nil { try verifySyncPDF(job.id) }
            for i in m.chunks.indices {
                guard try checkedPart(job.part(ticket.directory, i), m, i, dav: ticket.dav) != nil else { throw damagedPDF }
            }
        }
    }

    func downloadVersion(_ job: PDFJob) throws -> Int? {
        guard let item = try syncBase(job.id), item["hash"] as? String == job.manifest.hash,
              item["key"] as? String == job.key, item["pages"] as? Int == job.pages,
              item["trashed"] as? Bool == false else { return nil }
        return try run("SELECT version FROM papers WHERE id=? AND key=? AND hash=? AND pages=0 AND trashed=0",
                       [job.id,job.key,"ref:" + job.id]).first?["version"] as? Int
    }

    func syncPDFStep(_ args: JSON) throws -> JSON {
        guard Set(args.keys).isSubset(of: ["op","libraryID","ticket","id"]), args["libraryID"] as? String == libraryID,
              var ticket = pendingLibrarySync, args["ticket"] as? String == ticket.token,
              let id = args["id"] as? String, var job = ticket.pdfJobs?[id],
              job.direction == (ticket.receiving ? "download" : "upload") else { throw staleLibrary }
        try checkTransfer(ticket)
        try requireSpace(ticket)
        let m = job.manifest, shared = ticket.directory, download = ticket.receiving
        let published = try manifest(ticket, hash: m.hash)
        guard published == m || (!download && published == nil) else { throw damagedPDF }
        if download {
            guard try downloadVersion(job) == job.version else { throw staleLibrary }
        } else {
            guard try !run("SELECT 1 FROM papers WHERE id=? AND key=? AND hash=? AND pages=? AND trashed=0",
                           [id,job.key,m.hash,job.pages]).isEmpty else { throw staleLibrary }
        }
        let destination = download ? root : shared
        if let i = m.chunks.indices.first(where: { !job.verified.contains($0) }) {
            let target = job.part(destination, i, local: download)
            let remote = download ? nil : ticket.dav
            let previous = try remote != nil || existingSize(target) == nil ? nil : LibraryLocation.identity(target, directory: false)
            if try checkedPart(target, m, i, dav: remote) == nil {
                let data: Data
                if download {
                    guard let bytes = try checkedPart(job.part(shared, i), m, i, dav: ticket.dav) else {
                        if ticket.dav != nil { throw Problem("WebDAV 缺块 · 请在原件端停用后重新测试并启用「自动同步 PDF」。") }
                        throw damagedPDF
                    }
                    data = bytes
                } else {
                    data = try syncBytes(files.appendingPathComponent(id + ".pdf"), limit: pdfLimit, range: m.range(i))
                    guard digest(data) == m.chunks[i] else { throw damagedPDF }
                }
                if let remote {
                    try requireDAV(ticket)
                    try checkState(ticket)
                    try remote.publish(data, name: target.lastPathComponent)
                } else {
                    let identity = try download ? LibraryLocation.identity(root, directory: true) : ticket.identity
                    try publishSync(data, directory: destination, identity: identity, name: target.lastPathComponent,
                                    replacingBadPart: previous) { try checkTransfer(ticket) }
                }
            }
            job.verified.insert(i)
        }
        let complete = job.done == m.size
        if complete {
            var pdf = Data()
            // A part verified in a previous step can disappear before the manifest is published.
            for i in m.chunks.indices {
                guard let bytes = try checkedPart(job.part(destination, i, local: download), m, i,
                                                  dav: download ? nil : ticket.dav) else {
                    job.verified.remove(i)
                    pendingLibrarySync?.pdfJobs?[id] = job
                    throw damagedPDF
                }
                if download { pdf.append(bytes) }
            }
            try checkTransfer(ticket)
            if download {
                guard try manifest(ticket, hash: m.hash) == m, pdf.count == m.size, digest(pdf) == m.hash,
                      try downloadVersion(job) == job.version else { throw damagedPDF }
                try attachReference(id, version: job.version, url: files.appendingPathComponent(id + ".pdf"),
                                    bytes: pdf, synced: true)
                for i in m.chunks.indices { unlink(job.part(root, i, local: true).path) }
            } else if published == nil {
                try verifySyncPDF(id)
                let bytes = try JSONSerialization.data(withJSONObject: ["schema":1,"hash":m.hash,"size":m.size,"chunks":m.chunks])
                if let dav = ticket.dav { try dav.publish(bytes, name: m.name) }
                else { try publishSync(bytes, directory: shared, identity: ticket.identity, name: m.name) { try checkTransfer(ticket) } }
            }
        }
        if complete && download { ticket.pdfJobs?[id] = nil }
        else { ticket.pdfJobs?[id] = job }
        pendingLibrarySync = ticket
        return ["done":job.done, "complete":complete]
    }
}
