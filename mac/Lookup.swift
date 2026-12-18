import Darwin
import Foundation

private let metadataLimit = 2 * 1024 * 1024
private let pdfLimit = 100 * 1024 * 1024

private func cleaned(_ value: String?) -> String? {
    guard let value else { return nil }
    let result = value.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    return result.isEmpty ? nil : result
}

private func compact(_ values: JSON) -> JSON {
    values.filter { _, value in
        if let string = value as? String { return !string.isEmpty }
        return true
    }
}

private func encodedPathSegment(_ value: String) -> String? {
    value.addingPercentEncoding(withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~")))
}

enum TransferPolicy {
    case metadata(host: String)
    case pdf(originalHost: String)
    case release(source: URL, asset: Bool)

    func validate(_ url: URL) throws -> URL {
        switch self {
        case .release(let source, let asset):
            guard url.absoluteString == source.absoluteString ||
                  (asset && url.scheme == "https" && url.host == "release-assets.githubusercontent.com"
                   && url.user == nil && url.password == nil && url.port == nil) else {
                throw Problem("更新服务返回了未经授权的地址")
            }
            return url
        case .metadata(let host):
            guard url.scheme?.lowercased() == "https", url.host?.lowercased() == host,
                  url.user == nil, url.password == nil, url.port == nil || url.port == 443 else {
                throw Problem("书目服务返回了不安全的跳转")
            }
            return url
        case .pdf(let originalHost):
            guard let safe = safeReferenceURL(url.absoluteString), let rawHost = safe.host,
                  let host = canonicalHost(rawHost),
                  host == originalHost else {
                throw Problem("PDF 下载跳转到了未经确认的网站")
            }
            try requirePublicDNS(host)
            return safe
        }
    }
}

private final class RestrictedTransfer: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate {
    private let limit: Int
    private let policy: TransferPolicy
    private var received = Data()
    private var response: HTTPURLResponse?
    private var continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>?
    private var session: URLSession?
    private var terminalError: Error?

    init(limit: Int, policy: TransferPolicy) {
        self.limit = limit
        self.policy = policy
    }

    func start(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 15
            configuration.timeoutIntervalForResource = 30
            if case .release(_, true) = policy { configuration.timeoutIntervalForResource = 300 }
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            configuration.urlCache = nil
            configuration.httpCookieStorage = nil
            configuration.httpShouldSetCookies = false
            configuration.urlCredentialStorage = nil
            configuration.httpMaximumConnectionsPerHost = 1
            let queue = OperationQueue()
            queue.maxConcurrentOperationCount = 1
            let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
            self.session = session
            session.dataTask(with: request).resume()
        }
    }

    private func fail(_ error: Error, task: URLSessionTask) {
        guard terminalError == nil else { return }
        terminalError = error
        task.cancel()
    }

    private func finish(_ result: Result<(Data, HTTPURLResponse), Error>) {
        guard let continuation else { return }
        self.continuation = nil
        continuation.resume(with: result)
        session?.finishTasksAndInvalidate()
        session = nil
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else {
            terminalError = Problem("服务没有返回 HTTP 响应")
            completionHandler(.cancel)
            return
        }
        guard (200...299).contains(http.statusCode) else {
            terminalError = Problem("服务请求失败 · HTTP \(http.statusCode)")
            completionHandler(.cancel)
            return
        }
        if response.expectedContentLength > Int64(limit) {
            terminalError = Problem("下载内容超过大小限制")
            completionHandler(.cancel)
            return
        }
        self.response = http
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard terminalError == nil else { return }
        guard data.count <= limit - received.count else {
            fail(Problem("下载内容超过大小限制"), task: dataTask)
            return
        }
        received.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        do {
            guard let url = request.url else { throw Problem("服务返回了无效跳转") }
            let safe = try policy.validate(url)
            var replacement = request
            replacement.url = safe
            replacement.httpMethod = "GET"
            replacement.httpBody = nil
            replacement.httpShouldHandleCookies = false
            replacement.setValue(nil, forHTTPHeaderField: "Authorization")
            replacement.setValue(nil, forHTTPHeaderField: "Proxy-Authorization")
            replacement.setValue(nil, forHTTPHeaderField: "Cookie")
            completionHandler(replacement)
        } catch {
            terminalError = error
            completionHandler(nil)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil)
        } else {
            terminalError = Problem("下载目标要求登录")
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil)
        } else {
            terminalError = Problem("下载目标要求登录")
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let terminalError { finish(.failure(terminalError)); return }
        if let error { finish(.failure(Problem("网络请求失败 · " + error.localizedDescription))); return }
        guard let response else { finish(.failure(Problem("服务没有返回响应"))); return }
        finish(.success((received, response)))
    }
}

func requestData(_ url: URL, limit: Int, policy: TransferPolicy, accept: String) async throws -> (Data, HTTPURLResponse) {
    let checked = try policy.validate(url)
    var request = URLRequest(url: checked, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
    request.httpMethod = "GET"
    request.httpShouldHandleCookies = false
    request.setValue(accept, forHTTPHeaderField: "Accept")
    request.setValue("RefShelf/" + (Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String ?? "dev"), forHTTPHeaderField:"User-Agent")
    return try await RestrictedTransfer(limit: limit, policy: policy).start(request)
}

func lookupReference(provider: String, identifier: String) async throws -> JSON {
    guard ["doi", "arxiv", "pmid"].contains(provider) else { throw Problem("不支持的标识符来源") }
    guard let identifier = normalizedIdentifier(identifier, provider: provider), identifier.utf8.count <= 512 else {
        throw Problem("标识符格式不正确")
    }
    switch provider {
    case "doi": return try await lookupDOI(identifier)
    case "arxiv": return try await lookupArXiv(identifier)
    case "pmid": return try await lookupPMID(identifier)
    default: preconditionFailure("provider was validated")
    }
}

private func lookupDOI(_ identifier: String) async throws -> JSON {
    guard let segment = encodedPathSegment(identifier),
          let url = URL(string: "https://api.crossref.org/works/" + segment) else { throw Problem("DOI 无法查询") }
    let (data, _) = try await requestData(url, limit: metadataLimit, policy: .metadata(host: "api.crossref.org"), accept: "application/json")
    guard let root = try JSONSerialization.jsonObject(with: data) as? JSON,
          root["status"] as? String == "ok", let message = root["message"] as? JSON,
          let returned = cleaned(message["DOI"] as? String), returned.caseInsensitiveCompare(identifier) == .orderedSame,
          let title = cleaned((message["title"] as? [String])?.first) else { throw Problem("Crossref 返回的 DOI 或题录不匹配") }

    let authors = (message["author"] as? [JSON] ?? []).compactMap { author -> String? in
        if let name = cleaned(author["name"] as? String) { return name }
        return cleaned([author["given"] as? String, author["family"] as? String].compactMap { $0 }.joined(separator: " "))
    }.joined(separator: "; ")
    let year = ((message["issued"] as? JSON)?["date-parts"] as? [[Int]])?.first?.first.map(String.init) ?? ""
    let journal = cleaned((message["container-title"] as? [String])?.first) ?? ""
    let pageURL = safeReferenceURL(message["URL"] as? String ?? "")?.absoluteString ?? "https://doi.org/" + (encodedPathSegment(identifier) ?? identifier)
    let pdfURL = (message["link"] as? [JSON] ?? []).first { link in
        (link["content-type"] as? String)?.lowercased() == "application/pdf" && safeReferenceURL(link["URL"] as? String ?? "") != nil
    }.flatMap { safeReferenceURL($0["URL"] as? String ?? "")?.absoluteString } ?? ""
    return compact(["title": title, "authors": authors, "year": year, "journal": journal,
                    "doi": returned.lowercased(), "url": pageURL, "pdfURL": pdfURL, "origin": "Crossref"])
}

private final class ArXivParser: NSObject, XMLParserDelegate {
    var result: JSON = [:]
    var parseError: Error?
    private var inEntry = false
    private var text = ""
    private var authors: [String] = []

    func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?,
                qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
        let name = (qName ?? elementName).lowercased()
        if name == "entry" { inEntry = true }
        guard inEntry else { return }
        text = ""
    }

    func parser(_ parser: XMLParser, foundCharacters string: String) { if inEntry { text += string } }

    func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
        let name = (qName ?? elementName).lowercased()
        guard inEntry else { return }
        let value = cleaned(text)
        switch name {
        case "title", "id", "published": result[name] = value
        case "name": if let value { authors.append(value) }
        case "arxiv:doi", "doi": result["doi"] = value
        case "arxiv:journal_ref", "journal_ref": result["journal"] = value
        default: break
        }
        if name == "entry" {
            result["authors"] = authors.joined(separator: "; ")
            inEntry = false
            parser.abortParsing()
        }
        text = ""
    }

    func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
        if (parseError as NSError).code != XMLParser.ErrorCode.delegateAbortedParseError.rawValue { self.parseError = parseError }
    }
}

private func arXivID(from value: String) -> String? {
    guard let range = value.range(of: "/abs/") else { return nil }
    return normalizedIdentifier(String(value[range.upperBound...]), provider: "arxiv")
}

private func arXivMatches(requested: String, returned: String) -> Bool {
    func parts(_ value: String) -> (String, String?) {
        guard let range = value.range(of: #"v\d+$"#, options: .regularExpression) else { return (value, nil) }
        return (String(value[..<range.lowerBound]), String(value[range]))
    }
    let request = parts(requested), response = parts(returned)
    return request.0 == response.0 && (request.1 == nil || request.1 == response.1)
}

private func lookupArXiv(_ identifier: String) async throws -> JSON {
    var components = URLComponents(string: "https://export.arxiv.org/api/query")!
    components.queryItems = [URLQueryItem(name: "id_list", value: identifier), URLQueryItem(name: "max_results", value: "1")]
    let (data, _) = try await requestData(components.url!, limit: metadataLimit, policy: .metadata(host: "export.arxiv.org"), accept: "application/atom+xml")
    let parserDelegate = ArXivParser()
    let parser = XMLParser(data: data)
    parser.shouldProcessNamespaces = false
    parser.delegate = parserDelegate
    _ = parser.parse()
    if let error = parserDelegate.parseError { throw Problem("arXiv 题录无法解析 · " + error.localizedDescription) }
    guard let rawID = parserDelegate.result["id"] as? String, let returned = arXivID(from: rawID),
          arXivMatches(requested: identifier, returned: returned),
          let title = cleaned(parserDelegate.result["title"] as? String) else { throw Problem("arXiv 返回的标识符或题录不匹配") }
    let published = parserDelegate.result["published"] as? String ?? ""
    let year = published.count >= 4 ? String(published.prefix(4)) : ""
    let doi = normalizedIdentifier(parserDelegate.result["doi"] as? String ?? "", provider: "doi") ?? ""
    var abstractURL = URLComponents()
    abstractURL.scheme = "https"
    abstractURL.host = "arxiv.org"
    abstractURL.path = "/abs/" + returned
    var pdfURL = URLComponents()
    pdfURL.scheme = "https"
    pdfURL.host = "arxiv.org"
    pdfURL.path = "/pdf/" + returned
    return compact(["title": title, "authors": parserDelegate.result["authors"] as? String ?? "", "year": year,
                    "journal": parserDelegate.result["journal"] as? String ?? "", "doi": doi,
                    "arxiv": returned, "url": abstractURL.url?.absoluteString ?? "",
                    "pdfURL": pdfURL.url?.absoluteString ?? "", "origin": "arXiv"])
}

private func lookupPMID(_ identifier: String) async throws -> JSON {
    var components = URLComponents(string: "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi")!
    components.queryItems = [URLQueryItem(name: "db", value: "pubmed"), URLQueryItem(name: "id", value: identifier),
                             URLQueryItem(name: "retmode", value: "json")]
    let (data, _) = try await requestData(components.url!, limit: metadataLimit,
                                          policy: .metadata(host: "eutils.ncbi.nlm.nih.gov"), accept: "application/json")
    guard let root = try JSONSerialization.jsonObject(with: data) as? JSON, let result = root["result"] as? JSON,
          (result["uids"] as? [String])?.contains(identifier) == true, let record = result[identifier] as? JSON,
          String(describing: record["uid"] ?? "") == identifier,
          let title = cleaned(record["title"] as? String) else { throw Problem("PubMed 返回的 PMID 或题录不匹配") }
    let authors = (record["authors"] as? [JSON] ?? []).compactMap { cleaned($0["name"] as? String) }.joined(separator: "; ")
    let date = cleaned(record["pubdate"] as? String) ?? ""
    let year = date.range(of: #"\b\d{4}\b"#, options: .regularExpression).map { String(date[$0]) } ?? ""
    let journal = cleaned(record["fulljournalname"] as? String) ?? cleaned(record["source"] as? String) ?? ""
    let doi = (record["articleids"] as? [JSON] ?? []).first { ($0["idtype"] as? String)?.lowercased() == "doi" }
        .flatMap { normalizedIdentifier($0["value"] as? String ?? "", provider: "doi") } ?? ""
    return compact(["title": title, "authors": authors, "year": year, "journal": journal, "doi": doi,
                    "pmid": identifier, "url": "https://pubmed.ncbi.nlm.nih.gov/\(identifier)/", "origin": "PubMed"])
}

func safeReferenceURL(_ raw: String) -> URL? {
    guard raw.utf8.count <= 4096, var components = URLComponents(string: raw),
          components.scheme?.lowercased() == "https", components.user == nil, components.password == nil,
          components.port == nil || components.port == 443, let rawHost = components.host,
          let host = canonicalHost(rawHost),
          isPublicHostSyntax(host) else { return nil }
    let sensitive = ["access_token", "api_key", "apikey", "auth", "authorization", "code", "cookie", "credential",
                     "key", "password", "session", "sid", "signature", "token", "policy", "expires", "key-pair-id"]
    components.queryItems = components.queryItems?.filter { item in
        let name = item.name.lowercased()
        return !name.hasPrefix("utm_") && !name.hasPrefix("x-amz-") && !name.hasPrefix("x-goog-") &&
            !sensitive.contains(name) && !name.contains("token") && !name.contains("signature")
    }
    if components.queryItems?.isEmpty == true { components.queryItems = nil }
    components.fragment = nil
    return components.url
}

private func canonicalHost(_ host: String) -> String? {
    let lower = host.lowercased()
    if lower.hasPrefix("[") && lower.hasSuffix("]") { return String(lower.dropFirst().dropLast()) }
    return lower.isEmpty ? nil : lower
}

private func isPublicHostSyntax(_ host: String) -> Bool {
    if let bytes = ipv4Bytes(host) { return isPublicIPv4(bytes) }
    if let bytes = ipv6Bytes(host) { return isPublicIPv6(bytes) }
    guard !host.isEmpty, host.contains("."), !host.hasSuffix("."),
          !["localhost", "localhost.localdomain"].contains(host),
          ![".local", ".localhost", ".internal", ".lan", ".home", ".localdomain"].contains(where: host.hasSuffix) else { return false }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard !labels.isEmpty, !labels.allSatisfy({ $0.allSatisfy(\.isNumber) }) else { return false }
    return labels.allSatisfy { label in
        !label.isEmpty && label.utf8.count <= 63 && label.first != "-" && label.last != "-" &&
            label.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-")).contains($0) }
    }
}

private func ipv4Bytes(_ host: String) -> [UInt8]? {
    var address = in_addr()
    guard inet_pton(AF_INET, host, &address) == 1 else { return nil }
    return withUnsafeBytes(of: &address) { Array($0) }
}

private func ipv6Bytes(_ host: String) -> [UInt8]? {
    var address = in6_addr()
    guard inet_pton(AF_INET6, host, &address) == 1 else { return nil }
    return withUnsafeBytes(of: &address) { Array($0) }
}

private func isPublicIPv4(_ b: [UInt8]) -> Bool {
    guard b.count == 4 else { return false }
    if b[0] == 0 || b[0] == 10 || b[0] == 127 || b[0] >= 224 { return false }
    if b[0] == 100 && (64...127).contains(b[1]) { return false }
    if b[0] == 169 && b[1] == 254 { return false }
    if b[0] == 172 && (16...31).contains(b[1]) { return false }
    if b[0] == 192 && (b[1] == 168 || (b[1] == 0 && b[2] == 0) || (b[1] == 0 && b[2] == 2)) { return false }
    if b[0] == 198 && (b[1] == 18 || b[1] == 19 || (b[1] == 51 && b[2] == 100)) { return false }
    if b[0] == 203 && b[1] == 0 && b[2] == 113 { return false }
    return true
}

private func isPublicIPv6(_ b: [UInt8]) -> Bool {
    guard b.count == 16 else { return false }
    if b.allSatisfy({ $0 == 0 }) || b.dropLast().allSatisfy({ $0 == 0 }) && b.last == 1 { return false }
    if b.prefix(10).allSatisfy({ $0 == 0 }), b[10] == 0xff, b[11] == 0xff {
        return isPublicIPv4(Array(b[12...15]))
    }
    if b.prefix(12).allSatisfy({ $0 == 0 }) { return isPublicIPv4(Array(b[12...15])) }
    guard b[0] & 0xe0 == 0x20 else { return false }
    return !(b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8)
}

private func requirePublicDNS(_ host: String) throws {
    if let address = ipv4Bytes(host) { guard isPublicIPv4(address) else { throw Problem("不允许连接本地或专用网络") }; return }
    if let address = ipv6Bytes(host) { guard isPublicIPv6(address) else { throw Problem("不允许连接本地或专用网络") }; return }
    var hints = addrinfo()
    hints.ai_family = AF_UNSPEC
    hints.ai_socktype = SOCK_STREAM
    hints.ai_protocol = IPPROTO_TCP
    var list: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, "443", &hints, &list) == 0, let first = list else { throw Problem("无法解析 PDF 下载地址") }
    defer { freeaddrinfo(first) }
    var cursor: UnsafeMutablePointer<addrinfo>? = first
    var found = false
    while let item = cursor {
        let info = item.pointee
        if info.ai_family == AF_INET, let raw = info.ai_addr {
            var address = raw.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
            guard isPublicIPv4(withUnsafeBytes(of: &address) { Array($0) }) else { throw Problem("PDF 地址解析到了本地或专用网络") }
            found = true
        } else if info.ai_family == AF_INET6, let raw = info.ai_addr {
            var address = raw.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
            guard isPublicIPv6(withUnsafeBytes(of: &address) { Array($0) }) else { throw Problem("PDF 地址解析到了本地或专用网络") }
            found = true
        }
        cursor = info.ai_next
    }
    guard found else { throw Problem("PDF 地址没有公开网络记录") }
}

func downloadReferencePDF(_ url: URL) async throws -> Data {
    guard let safe = safeReferenceURL(url.absoluteString), let rawHost = safe.host, let host = canonicalHost(rawHost) else {
        throw Problem("PDF 地址必须是公开的 HTTPS 地址")
    }
    let (data, response) = try await requestData(safe, limit: pdfLimit, policy: .pdf(originalHost: host), accept: "application/pdf")
    let mime = response.mimeType?.lowercased() ?? ""
    guard mime == "application/pdf" || mime == "application/octet-stream" || mime.isEmpty,
          data.starts(with: Data("%PDF-".utf8)) else { throw Problem("下载内容不是 PDF") }
    return data
}
