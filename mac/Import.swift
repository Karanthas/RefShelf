import Foundation

private let importFields = ["title", "authors", "year", "journal", "doi", "arxiv", "pmid", "url", "key"]

private func cleanImportText(_ value: String) -> String {
    value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

private func safeWebURL(_ value: String) -> String {
    let text = cleanImportText(value)
    guard let url = URL(string: text), let scheme = url.scheme?.lowercased(),
          (scheme == "http" || scheme == "https"), url.host != nil else { return "" }
    return text
}

private func fileRow(origin: String, format: String, raw: String) -> JSON {
    var row: JSON = ["origin": origin, "format": format, "raw": raw]
    for field in importFields { row[field] = "" }
    return row
}

private func failedFileRow(origin: String, format: String, raw: String, error: String) -> JSON {
    var row = fileRow(origin: origin, format: format, raw: raw)
    row["error"] = error
    return row
}

private func firstMatch(_ pattern: String, in text: String) -> String? {
    guard let expression = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
          let match = expression.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
          let range = Range(match.range(at: match.numberOfRanges > 1 ? 1 : 0), in: text)
    else { return nil }
    return String(text[range])
}

/// Normalizes a user-submitted identifier. It never treats paths or file URLs as identifiers.
func normalizedIdentifier(_ raw: String, provider: String) -> String? {
    var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !text.lowercased().hasPrefix("file:"), !text.hasPrefix("/") else { return nil }
    text = text.removingPercentEncoding ?? text

    switch provider.lowercased() {
    case "doi":
        if text.lowercased().hasPrefix("http") {
            text = text.components(separatedBy: CharacterSet(charactersIn: "?#")).first ?? text
        }
        text = text.replacingOccurrences(of: #"(?i)^https?://(?:dx\.)?doi\.org/"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?i)^doi\s*:\s*"#, with: "", options: .regularExpression)
        text = text.trimmingCharacters(in: CharacterSet(charactersIn: " \t\r\n<>\"'"))
        while let last = text.last, ".,;:!?".contains(last) { text.removeLast() }
        if text.last == ")", text.filter({ $0 == "(" }).count < text.filter({ $0 == ")" }).count { text.removeLast() }
        guard text.range(of: #"^10\.\d{4,9}/\S+$"#, options: [.regularExpression, .caseInsensitive]) != nil,
              !text.contains(where: { $0.isWhitespace }) else { return nil }
        return text.lowercased()

    case "arxiv":
        text = text.replacingOccurrences(of: #"(?i)^https?://(?:www\.)?arxiv\.org/(?:abs|pdf)/"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?i)^arxiv\s*:\s*"#, with: "", options: .regularExpression)
        text = text.components(separatedBy: CharacterSet(charactersIn: "?#")).first ?? text
        text = text.replacingOccurrences(of: #"(?i)\.pdf$"#, with: "", options: .regularExpression)
        text = text.trimmingCharacters(in: CharacterSet(charactersIn: " \t\r\n<>\"'.,;"))
        let modern = #"^\d{4}\.\d{4,5}(?:v\d+)?$"#
        let legacy = #"^[a-z][a-z0-9.+-]*(?:\.[a-z][a-z0-9.+-]*)?/\d{7}(?:v\d+)?$"#
        guard text.range(of: modern, options: [.regularExpression, .caseInsensitive]) != nil ||
                text.range(of: legacy, options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
        return text.lowercased()

    case "pmid":
        text = text.replacingOccurrences(of: #"(?i)^https?://(?:www\.)?pubmed\.ncbi\.nlm\.nih\.gov/"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?i)^https?://(?:www\.)?ncbi\.nlm\.nih\.gov/pubmed/"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?i)^pmid\s*:\s*"#, with: "", options: .regularExpression)
        text = text.components(separatedBy: CharacterSet(charactersIn: "?#")).first ?? text
        if text.last == "/" { text.removeLast() }
        text = text.trimmingCharacters(in: CharacterSet(charactersIn: " \t\r\n<>\"'.,;"))
        guard text.range(of: #"^[1-9]\d{0,11}$"#, options: .regularExpression) != nil else { return nil }
        return text
    default:
        return nil
    }
}

private func latexText(_ source: String) -> String {
    var text = source
        .replacingOccurrences(of: "\\textbraceleft{}", with: "\u{E000}")
        .replacingOccurrences(of: "\\textbraceright{}", with: "\u{E001}")
        .replacingOccurrences(of: "\\textbackslash{}", with: "\u{E002}")
        .replacingOccurrences(of: "\\{", with: "\u{E000}")
        .replacingOccurrences(of: "\\}", with: "\u{E001}")
    let replacements = [
        (#"\\textasciitilde\{\}"#, "~"),
        (#"\\textasciicircum\{\}"#, "^"), (#"\\([#$%&_{}])"#, "$1"),
        (#"\\(?:emph|textit|textbf|mathrm|textrm)\s*\{([^{}]*)\}"#, "$1")
    ]
    for (pattern, replacement) in replacements {
        text = text.replacingOccurrences(of: pattern, with: replacement, options: [.regularExpression, .caseInsensitive])
    }
    // Remaining braces are TeX grouping, not visible citation text.
    text = text.replacingOccurrences(of: #"(?<!\\)[{}]"#, with: "", options: .regularExpression)
        .replacingOccurrences(of: "\u{E000}", with: "{")
        .replacingOccurrences(of: "\u{E001}", with: "}")
        .replacingOccurrences(of: "\u{E002}", with: "\\")
    return cleanImportText(text)
}

private func splitBibAuthors(_ value: String) -> String {
    var result: [String] = [], start = value.startIndex, depth = 0, escaped = false, index = value.startIndex
    while index < value.endIndex {
        let character = value[index]
        if escaped { escaped = false }
        else if character == "\\" { escaped = true }
        else if character == "{" { depth += 1 }
        else if character == "}" { depth = max(0, depth - 1) }
        if depth == 0, value[index...].prefix(5).lowercased() == " and " {
            result.append(latexText(String(value[start..<index])))
            index = value.index(index, offsetBy: 5)
            start = index
            continue
        }
        index = value.index(after: index)
    }
    result.append(latexText(String(value[start...])))
    return result.filter { !$0.isEmpty }.joined(separator: "; ")
}

private struct BibCursor {
    let text: String
    var index: String.Index

    mutating func skipSpace() { while index < text.endIndex, text[index].isWhitespace { index = text.index(after: index) } }
    mutating func skipSeparators() {
        while index < text.endIndex, text[index].isWhitespace || text[index] == "," { index = text.index(after: index) }
    }
    mutating func name() -> String {
        skipSpace(); let start = index
        while index < text.endIndex, text[index].isLetter || text[index].isNumber || text[index] == "_" || text[index] == "-" {
            index = text.index(after: index)
        }
        return String(text[start..<index]).lowercased()
    }
    mutating func value(macros: [String: String]) -> String? {
        var parts: [String] = []
        repeat {
            skipSpace()
            guard index < text.endIndex else { return nil }
            let opener = text[index]
            if opener == "{" || opener == "\"" {
                let closer: Character = opener == "{" ? "}" : "\""
                index = text.index(after: index); let start = index
                var depth = opener == "{" ? 1 : 0, escaped = false
                while index < text.endIndex {
                    let character = text[index]
                    if escaped { escaped = false }
                    else if character == "\\" { escaped = true }
                    else if opener == "{" && character == "{" { depth += 1 }
                    else if character == closer {
                        if opener == "{" { depth -= 1 }
                        if opener == "\"" || depth == 0 {
                            parts.append(String(text[start..<index])); index = text.index(after: index); break
                        }
                    }
                    index = text.index(after: index)
                }
                if index == text.endIndex, opener == "{" && depth != 0 { return nil }
            } else {
                let start = index
                while index < text.endIndex, !text[index].isWhitespace, text[index] != ",", text[index] != "#" {
                    index = text.index(after: index)
                }
                let token = String(text[start..<index])
                parts.append(macros[token.lowercased()] ?? token)
            }
            skipSpace()
            if index >= text.endIndex || text[index] != "#" { break }
            index = text.index(after: index)
        } while true
        return parts.joined()
    }
}

private func bibEntries(_ text: String) -> [(type: String, body: String, raw: String, malformed: Bool)] {
    var result: [(String, String, String, Bool)] = [], cursor = text.startIndex
    while let at = text[cursor...].firstIndex(of: "@") {
        var index = text.index(after: at)
        while index < text.endIndex, text[index].isWhitespace { index = text.index(after: index) }
        let typeStart = index
        while index < text.endIndex, text[index].isLetter { index = text.index(after: index) }
        let type = String(text[typeStart..<index]).lowercased()
        while index < text.endIndex, text[index].isWhitespace { index = text.index(after: index) }
        guard index < text.endIndex, text[index] == "{" || text[index] == "(" else {
            let next = text[text.index(after: at)...].firstIndex(of: "@") ?? text.endIndex
            result.append((type, "", String(text[at..<next]), true)); cursor = next; continue
        }
        let opener = text[index], closer: Character = opener == "{" ? "}" : ")"
        let bodyStart = text.index(after: index); index = bodyStart
        var depth = 1, escaped = false, quoted = false
        while index < text.endIndex {
            let character = text[index]
            if escaped { escaped = false }
            else if character == "\\" { escaped = true }
            else if character == "\"" { quoted.toggle() }
            else if !quoted && character == opener { depth += 1 }
            else if !quoted && character == closer { depth -= 1; if depth == 0 { break } }
            index = text.index(after: index)
        }
        if depth == 0 {
            let end = text.index(after: index)
            result.append((type, String(text[bodyStart..<index]), String(text[at..<end]), false)); cursor = end
        } else {
            let next = text[bodyStart...].firstIndex(of: "@") ?? text.endIndex
            result.append((type, String(text[bodyStart..<next]), String(text[at..<next]), true)); cursor = next
        }
        if cursor == text.endIndex { break }
    }
    return result
}

private func parseBib(_ text: String) -> [JSON] {
    let months = ["jan":"January", "feb":"February", "mar":"March", "apr":"April", "may":"May", "jun":"June",
                  "jul":"July", "aug":"August", "sep":"September", "oct":"October", "nov":"November", "dec":"December"]
    var macros = months, rows: [JSON] = []
    for entry in bibEntries(text) {
        if entry.type == "comment" || entry.type == "preamble" { continue }
        if entry.malformed {
            rows.append(failedFileRow(origin: "BibTeX", format: "bib", raw: entry.raw, error: "BibTeX 记录括号不完整")); continue
        }
        if entry.type == "string" {
            var cursor = BibCursor(text: entry.body, index: entry.body.startIndex)
            let name = cursor.name(); cursor.skipSpace()
            if !name.isEmpty, cursor.index < entry.body.endIndex, entry.body[cursor.index] == "=" {
                cursor.index = entry.body.index(after: cursor.index)
                if let value = cursor.value(macros: macros) { macros[name] = latexText(value) }
            }
            continue
        }
        var row = fileRow(origin: "BibTeX", format: "bib", raw: entry.raw)
        guard !entry.type.isEmpty, let comma = entry.body.firstIndex(of: ",") else {
            row["error"] = "BibTeX 记录缺少引用键或字段"; rows.append(row); continue
        }
        row["key"] = cleanImportText(String(entry.body[..<comma]))
        let fieldsText = String(entry.body[entry.body.index(after: comma)...])
        var cursor = BibCursor(text: fieldsText, index: fieldsText.startIndex), fields: [String: String] = [:], malformed = false
        while cursor.index < fieldsText.endIndex {
            cursor.skipSeparators(); if cursor.index >= fieldsText.endIndex { break }
            let name = cursor.name(); cursor.skipSpace()
            guard !name.isEmpty, cursor.index < fieldsText.endIndex, fieldsText[cursor.index] == "=" else { malformed = true; break }
            cursor.index = fieldsText.index(after: cursor.index)
            guard let value = cursor.value(macros: macros) else { malformed = true; break }
            fields[name] = value
        }
        row["title"] = latexText(fields["title"] ?? "")
        row["authors"] = splitBibAuthors(fields["author"] ?? fields["authors"] ?? "")
        row["year"] = firstMatch(#"((?:18|19|20|21)\d{2})"#, in: fields["year"] ?? fields["date"] ?? "") ?? ""
        row["journal"] = latexText(fields["journal"] ?? fields["journaltitle"] ?? fields["booktitle"] ?? "")
        row["doi"] = normalizedIdentifier(fields["doi"] ?? "", provider: "doi") ?? ""
        row["arxiv"] = normalizedIdentifier(fields["eprint"] ?? fields["arxiv"] ?? "", provider: "arxiv") ?? ""
        let pubmed = fields["eprinttype"]?.lowercased() == "pubmed" ? fields["eprint"] : nil
        row["pmid"] = normalizedIdentifier(fields["pmid"] ?? pubmed ?? "", provider: "pmid") ?? ""
        row["url"] = safeWebURL(fields["url"] ?? "")
        if malformed { row["error"] = "BibTeX 字段格式不完整" }
        else if row["title"] as? String == "" { row["error"] = "BibTeX 记录缺少题名" }
        rows.append(row)
    }
    return rows
}

private func parseRIS(_ text: String) -> [JSON] {
    let lines = text.components(separatedBy: .newlines)
    var records: [[String]] = [], current: [String]? = nil
    for line in lines {
        if line.range(of: #"^TY\s*-"#, options: [.regularExpression, .caseInsensitive]) != nil {
            if let old = current { records.append(old) }
            current = [line]
        } else if current != nil {
            current!.append(line)
            if line.range(of: #"^ER\s*-"#, options: [.regularExpression, .caseInsensitive]) != nil {
                records.append(current!); current = nil
            }
        }
    }
    if let current { records.append(current) }
    return records.map { lines in
        let raw = lines.joined(separator: "\n"), ended = lines.contains { $0.range(of: #"^ER\s*-"#, options: [.regularExpression, .caseInsensitive]) != nil }
        var values: [String: [String]] = [:], lastTag: String?
        for line in lines {
            if let expression = try? NSRegularExpression(pattern: #"^([A-Z0-9]{2})\s*-\s?(.*)$"#, options: .caseInsensitive),
               let match = expression.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
               let tagRange = Range(match.range(at: 1), in: line), let valueRange = Range(match.range(at: 2), in: line) {
                let tag = String(line[tagRange]).uppercased(); values[tag, default: []].append(String(line[valueRange])); lastTag = tag
            } else if let tag = lastTag, !line.trimmingCharacters(in: .whitespaces).isEmpty, var prior = values[tag]?.popLast() {
                prior += " " + line.trimmingCharacters(in: .whitespaces); values[tag, default: []].append(prior)
            }
        }
        func first(_ tags: [String]) -> String { tags.lazy.compactMap { values[$0]?.first }.first.map(cleanImportText) ?? "" }
        var row = fileRow(origin: "RIS", format: "ris", raw: raw)
        row["title"] = first(["TI", "T1", "CT"])
        row["authors"] = (values["AU"] ?? values["A1"] ?? []).map(cleanImportText).filter { !$0.isEmpty }.joined(separator: "; ")
        row["year"] = firstMatch(#"((?:18|19|20|21)\d{2})"#, in: first(["PY", "Y1", "DA"])) ?? ""
        row["journal"] = first(["JO", "JF", "T2", "JA"])
        row["doi"] = normalizedIdentifier(first(["DO"]), provider: "doi") ?? ""
        let accession = first(["AN", "ID"])
        row["arxiv"] = normalizedIdentifier(accession, provider: "arxiv") ?? ""
        row["pmid"] = normalizedIdentifier(first(["PM"]), provider: "pmid") ?? ""
        row["url"] = safeWebURL(first(["UR", "L2", "L1"]))
        row["pdfURL"] = safeWebURL(first(["L1"]))
        row["key"] = first(["ID"])
        if !ended { row["error"] = "RIS 记录缺少 ER 边界" }
        else if row["title"] as? String == "" { row["error"] = "RIS 记录缺少题名" }
        return row
    }
}

private func identifierRow(_ identifier: String, provider: String, raw: String) -> JSON {
    let origins = ["doi": "Crossref", "arxiv": "arXiv", "pmid": "PubMed"]
    return ["identifier": identifier, "provider": provider, "origin": origins[provider]!, "format": "ids",
            "raw": raw, provider: identifier]
}

private func parseIdentifiers(_ text: String) -> [JSON] {
    let joined = text.replacingOccurrences(of: #"(?i)\b(doi|arxiv|pmid)(?:\s*[:：]\s*|\s+)"#,
                                           with: "$1:", options: .regularExpression)
    return joined.split { $0.isWhitespace || ",;，；".contains($0) }.map { part in
        let raw = String(part)
        for provider in ["doi", "arxiv", "pmid"] {
            if let normalized = normalizedIdentifier(raw, provider: provider) {
                return identifierRow(normalized, provider: provider, raw: raw)
            }
        }
        return ["format":"ids", "origin":"标识符", "raw":raw, "error":"无法识别标识符"]
    }
}

/// Parses bibliography text or a mixed list of identifiers without reading referenced files.
func parseReferences(_ text: String, format: String) -> [JSON] {
    let requested = format.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    let selected: String
    if requested == "auto" {
        if text.range(of: #"(?im)^\s*@[a-z]+\s*[\{(]"#, options: .regularExpression) != nil { selected = "bib" }
        else if text.range(of: #"(?im)^\s*TY\s*-"#, options: .regularExpression) != nil { selected = "ris" }
        else { selected = "ids" }
    } else { selected = requested == "bibtex" ? "bib" : requested }
    switch selected {
    case "bib": return parseBib(text)
    case "ris": return parseRIS(text)
    case "ids": return parseIdentifiers(text)
    default: return []
    }
}
