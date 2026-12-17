import { normalizeIdentifier, validateSource } from './metadata.js'

const bytes = (value) => new TextEncoder().encode(value).length
const fail = (message) => { throw Object.assign(new Error(message), { code: 'REFERENCE_ERROR' }) }
const text = (value, limit = 10000) => {
  if (typeof value !== 'string' || value.includes('\0') || bytes(value) > limit) fail('书目文本无效')
  return value.replace(/\s+/g, ' ').trim()
}
const safeURL = (raw) => {
  try { return validateSource(text(raw, 4096).replace(/^http:/i, 'https:')) } catch { return '' }
}
const rowBase = (origin, format, raw) => ({
  origin, format, raw, title: '', authors: '', year: '', journal: '', doi: '', arxiv: '', pmid: '', url: '', key: '',
})

function untex(input) {
  return String(input ?? '')
    .replace(/\\textbraceleft\s*\{\}/gi, '\uE000')
    .replace(/\\textbraceright\s*\{\}/gi, '\uE001')
    .replace(/\\textbackslash\s*\{\}/gi, '\uE002')
    .replace(/\\textasciitilde\s*\{\}/gi, '~')
    .replace(/\\textasciicircum\s*\{\}/gi, '^')
    .replace(/\\\{/g, '\uE000')
    .replace(/\\\}/g, '\uE001')
    .replace(/\\(?:emph|textit|textbf|mathrm|textrm)\s*\{([^{}]*)\}/gi, '$1')
    .replace(/\\([#$%&_])/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\uE000/g, '{')
    .replace(/\uE001/g, '}')
    .replace(/\uE002/g, '\\')
    .replace(/\s+/g, ' ')
    .trim()
}

function bibEntries(source) {
  const entries = []
  for (let at = source.indexOf('@'); at >= 0;) {
    const header = source.slice(at).match(/^@([A-Za-z]+)\s*([({])/)
    if (!header) { at = source.indexOf('@', at + 1); continue }
    const open = header[2], close = open === '{' ? '}' : ')', start = at + header[0].length
    let depth = 1, quoted = false, escaped = false, end = start
    for (; end < source.length; end++) {
      const c = source[end]
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') quoted = !quoted
      else if (!quoted && c === open) depth++
      else if (!quoted && c === close && --depth === 0) break
    }
    entries.push({ type: header[1].toLowerCase(), body: source.slice(start, end), raw: source.slice(at, Math.min(end + 1, source.length)), malformed: depth !== 0 })
    at = source.indexOf('@', Math.max(at + 1, end + 1))
  }
  return entries
}

function bibValue(input, start, macros) {
  const parts = []
  let index = start
  while (index < input.length) {
    while (/\s/.test(input[index] ?? '')) index++
    if (index >= input.length) return null
    const open = input[index]
    if (open === '{' || open === '"') {
      const close = open === '{' ? '}' : '"'
      let depth = open === '{' ? 1 : 0, escaped = false, closed = false, result = ''
      index++
      for (; index < input.length; index++) {
        const c = input[index]
        if (escaped) { result += c; escaped = false }
        else if (c === '\\') { result += c; escaped = true }
        else if (open === '{' && c === '{') { depth++; result += c }
        else if (c === close && (open === '"' || --depth === 0)) { index++; closed = true; break }
        else result += c
      }
      if (!closed) return null
      parts.push(result)
    } else {
      const match = input.slice(index).match(/^[^\s,#]+/)
      if (!match) return null
      index += match[0].length
      parts.push(macros.get(match[0].toLowerCase()) ?? match[0])
    }
    while (/\s/.test(input[index] ?? '')) index++
    if (input[index] !== '#') return { value: parts.join(''), index }
    index++
  }
  return { value: parts.join(''), index }
}

function bibFields(body, macros) {
  const comma = body.indexOf(',')
  if (comma < 1) return null
  const fields = {}, input = body.slice(comma + 1)
  let index = 0
  while (index < input.length) {
    while (/[\s,]/.test(input[index] ?? '')) index++
    if (index >= input.length) break
    const match = input.slice(index).match(/^([\w-]+)\s*=\s*/)
    if (!match) return null
    index += match[0].length
    const parsed = bibValue(input, index, macros)
    if (!parsed) return null
    fields[match[1].toLowerCase()] = parsed.value
    index = parsed.index
  }
  return { key: text(body.slice(0, comma), 200), fields }
}

function splitBibAuthors(input) {
  const authors = []
  let start = 0, depth = 0, escaped = false
  for (let index = 0; index < input.length; index++) {
    const character = input[index]
    if (escaped) escaped = false
    else if (character === '\\') escaped = true
    else if (character === '{') depth++
    else if (character === '}') depth = Math.max(0, depth - 1)
    if (!depth && input.slice(index, index + 5).toLowerCase() === ' and ') {
      authors.push(untex(input.slice(start, index)))
      index += 4
      start = index + 1
    }
  }
  authors.push(untex(input.slice(start)))
  return authors.filter(Boolean).join('; ')
}

function parseBib(source) {
  const macros = new Map(Object.entries({ jan: 'January', feb: 'February', mar: 'March', apr: 'April', may: 'May', jun: 'June', jul: 'July', aug: 'August', sep: 'September', oct: 'October', nov: 'November', dec: 'December' }))
  const rows = []
  for (const entry of bibEntries(source)) {
    if (['comment', 'preamble'].includes(entry.type)) continue
    if (entry.type === 'string') {
      const match = entry.body.match(/^\s*([\w-]+)\s*=\s*/)
      if (match) {
        const parsed = bibValue(entry.body, match[0].length, macros)
        if (parsed) macros.set(match[1].toLowerCase(), untex(parsed.value))
      }
      continue
    }
    const row = rowBase('BibTeX', 'bib', entry.raw)
    const parsed = entry.malformed ? null : bibFields(entry.body, macros)
    if (!parsed) {
      rows.push({ ...row, error: entry.malformed ? 'BibTeX 记录括号不完整' : 'BibTeX 字段格式不完整' })
      continue
    }
    const f = parsed.fields
    Object.assign(row, {
      key: parsed.key,
      title: untex(f.title),
      authors: splitBibAuthors(String(f.author ?? f.authors ?? '')),
      year: (String(f.year ?? f.date ?? '').match(/(?:18|19|20|21)\d{2}/) ?? [''])[0],
      journal: untex(f.journal ?? f.journaltitle ?? f.booktitle),
      doi: normalizeIdentifier(f.doi, 'doi') ?? '',
      arxiv: normalizeIdentifier(f.eprint ?? f.arxiv, 'arxiv') ?? '',
      pmid: normalizeIdentifier(f.pmid ?? (f.eprinttype?.toLowerCase() === 'pubmed' ? f.eprint : ''), 'pmid') ?? '',
      url: safeURL(f.url ?? ''),
    })
    if (!row.title) row.error = 'BibTeX 记录缺少题名'
    rows.push(row)
  }
  return rows
}

function parseRis(source) {
  const records = source.split(/(?=^TY\s*-)/im).filter((part) => /^TY\s*-/i.test(part))
  return records.map((raw) => {
    const row = rowBase('RIS', 'ris', raw.trim()), values = new Map()
    let last = ''
    for (const line of raw.split(/\r?\n/)) {
      const found = line.match(/^([A-Z0-9]{2})\s*-\s?(.*)$/i)
      if (found) {
        last = found[1].toUpperCase()
        values.set(last, [...(values.get(last) ?? []), found[2]])
      } else if (last && line.trim()) values.get(last)[values.get(last).length - 1] += ' ' + line.trim()
    }
    const first = (...keys) => text(keys.flatMap((key) => values.get(key) ?? [])[0] ?? '')
    Object.assign(row, {
      title: first('TI', 'T1', 'CT'),
      authors: (values.get('AU') ?? values.get('A1') ?? []).map((author) => text(author)).join('; '),
      year: (first('PY', 'Y1', 'DA').match(/(?:18|19|20|21)\d{2}/) ?? [''])[0],
      journal: first('JO', 'JF', 'T2', 'JA'),
      doi: normalizeIdentifier(first('DO'), 'doi') ?? '',
      arxiv: normalizeIdentifier(first('AN', 'ID'), 'arxiv') ?? '',
      pmid: normalizeIdentifier(first('PM'), 'pmid') ?? '',
      url: safeURL(first('UR', 'L2', 'L1')),
      pdfURL: safeURL(first('L1')),
      key: first('ID'),
    })
    if (!/^ER\s*-/im.test(raw)) row.error = 'RIS 记录缺少 ER 边界'
    else if (!row.title) row.error = 'RIS 记录缺少题名'
    return row
  })
}

function parseIds(source) {
  return source
    .replace(/\b(doi|arxiv|pmid)(?:\s*[:：]\s*|\s+)/gi, '$1:')
    .split(/[\s,;，；]+/)
    .filter(Boolean)
    .map((raw) => {
      for (const provider of ['doi', 'arxiv', 'pmid']) {
        const identifier = normalizeIdentifier(raw, provider)
        if (identifier) return { identifier, provider, origin: { doi: 'Crossref', arxiv: 'arXiv', pmid: 'PubMed' }[provider], format: 'ids', raw, [provider]: identifier }
      }
      return { format: 'ids', origin: '标识符', raw, error: '无法识别标识符' }
    })
}

export function parseReferences(source, format = 'auto') {
  if (typeof source !== 'string' || bytes(source) > 16 * 1024 * 1024) fail('书目内容过大')
  const requested = String(format).trim().toLowerCase()
  const selected = requested === 'auto'
    ? /^\s*@[a-z]+\s*[({]/im.test(source) ? 'bib' : /^\s*TY\s*-/im.test(source) ? 'ris' : 'ids'
    : requested === 'bibtex' ? 'bib' : requested
  if (selected === 'bib') return parseBib(String(source).replace(/^\uFEFF/, ''))
  if (selected === 'ris') return parseRis(String(source).replace(/^\uFEFF/, ''))
  if (selected === 'ids') return parseIds(String(source))
  return []
}
