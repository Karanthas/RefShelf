const FIELD_LIMITS = Object.freeze({
  title: 1600,
  authors: 3000,
  year: 4,
  journal: 600,
  doi: 400,
  arxiv: 128,
  pmid: 16,
  url: 4096,
  pdfURL: 4096,
})

const bytes = (value) => new TextEncoder().encode(value).length
const problem = (message, code = 'LOOKUP_ERROR') => Object.assign(new Error(message), { code })
const clean = (value, limit = 10000) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : ''
const compact = (row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== ''))
const decodeEntities = (value) =>
  value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, name) => {
    const known = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (known[name.toLowerCase()]) return known[name.toLowerCase()]
    const hex = name[1]?.toLowerCase() === 'x'
    const number = name[0] === '#' ? Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10) : NaN
    return Number.isSafeInteger(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ''
  })
const xmlText = (body, names) => {
  for (const name of names) {
    const match = body.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))
    if (match) return clean(decodeEntities(match[1].replace(/<[^>]*>/g, '')))
  }
  return ''
}
const xmlTexts = (body, name) =>
  [...body.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'gi'))]
    .map((match) => clean(decodeEntities(match[1].replace(/<[^>]*>/g, ''))))
    .filter(Boolean)

export function normalizeIdentifier(raw, provider) {
  let value = clean(raw, 4096)
  if (!value || /^file:/i.test(value) || value.startsWith('/')) return ''
  try {
    value = decodeURIComponent(value)
  } catch {}
  if (provider === 'doi') {
    value = value
      .split(/[?#]/, 1)[0]
      .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
      .replace(/^doi\s*:\s*/i, '')
      .replace(/^[\s<>"']+|[\s<>"']+$/g, '')
      .replace(/[.,;:!?]+$/g, '')
    if (value.endsWith(')') && (value.match(/\(/g) ?? []).length < (value.match(/\)/g) ?? []).length)
      value = value.slice(0, -1)
    return /^10\.\d{4,9}\/\S+$/i.test(value) && !/\s/.test(value) ? value.toLowerCase() : ''
  }
  if (provider === 'arxiv') {
    value = value
      .replace(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\//i, '')
      .replace(/^arxiv\s*:\s*/i, '')
      .split(/[?#]/, 1)[0]
      .replace(/\.pdf$/i, '')
      .replace(/^[\s<>"'.,;]+|[\s<>"'.,;]+$/g, '')
    return /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.+-]*(?:\.[a-z][a-z0-9.+-]*)?\/\d{7})(?:v\d+)?$/i.test(value)
      ? value.toLowerCase()
      : ''
  }
  if (provider === 'pmid') {
    value = value
      .replace(/^https?:\/\/(?:www\.)?pubmed\.ncbi\.nlm\.nih\.gov\//i, '')
      .replace(/^https?:\/\/(?:www\.)?ncbi\.nlm\.nih\.gov\/pubmed\//i, '')
      .replace(/^pmid\s*:\s*/i, '')
      .split(/[?#]/, 1)[0]
      .replace(/\/$/, '')
      .replace(/^[\s<>"'.,;]+|[\s<>"'.,;]+$/g, '')
    return /^[1-9]\d{0,11}$/.test(value) ? value : ''
  }
  return ''
}

function publicHost(host) {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '')
  const ipv4 = value.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)?.slice(1).map(Number)
  if (ipv4) {
    if (ipv4.some((part) => part > 255)) return false
    const [a, b, c] = ipv4
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && [0, 168].includes(b)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    )
  }
  if (value.includes(':')) return /^[23]/.test(value) && !/^2001:db8:/i.test(value)
  if (!value.includes('.') || value.endsWith('.')) return false
  if (['localhost', 'localhost.localdomain'].includes(value)) return false
  if (['.local', '.localhost', '.internal', '.lan', '.home', '.localdomain'].some((suffix) => value.endsWith(suffix)))
    return false
  return value.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

export function validateSource(raw) {
  if (typeof raw !== 'string' || bytes(raw) > 4096) throw problem('来源必须是公开的 HTTPS 地址', 'UNSAFE_URL')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw problem('来源必须是公开的 HTTPS 地址', 'UNSAFE_URL')
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !publicHost(url.hostname))
    throw problem('来源必须是公开的 HTTPS 地址', 'UNSAFE_URL')
  const sensitive = /^(?:utm_.+|gclid|fbclid|mc_.+|ref_|referrer|source|session|sid|token|access_token|api_?key|auth|authorization|code|cookie|credential|key|password|signature|policy|expires|key-pair-id|x-amz-.+|x-goog-.+)$/i
  for (const name of [...url.searchParams.keys()])
    if (sensitive.test(name) || /token|signature/i.test(name)) url.searchParams.delete(name)
  url.hash = ''
  if (bytes(url.href) > 4096) throw problem('来源必须是公开的 HTTPS 地址', 'UNSAFE_URL')
  return url.href
}

export function parseWebLink(rawLink) {
  if (typeof rawLink !== 'string' || bytes(rawLink) > 24576) throw problem('网页题录链接无效', 'INVALID_LINK')
  let url
  try {
    url = new URL(rawLink)
  } catch {
    throw problem('网页题录链接无效', 'INVALID_LINK')
  }
  if (url.protocol !== 'refshelf:' || url.hostname !== 'import' || url.username || url.password || url.port || url.hash || (url.pathname && url.pathname !== '/'))
    throw problem('网页题录链接无效', 'INVALID_LINK')
  const row = { format: 'web', raw: '' }
  for (const [name, raw] of url.searchParams) {
    const limit = FIELD_LIMITS[name]
    if (!Object.hasOwn(FIELD_LIMITS, name) || Object.hasOwn(row, name) || !raw || bytes(raw) > limit || /[\u0000-\u001f\u007f]/.test(raw))
      throw problem('网页题录字段无效', 'INVALID_LINK')
    if (name === 'url' || name === 'pdfURL') row[name] = validateSource(raw)
    else if (['doi', 'arxiv', 'pmid'].includes(name)) {
      row[name] = normalizeIdentifier(raw, name)
      if (!row[name]) throw problem('网页题录标识符无效', 'INVALID_LINK')
    } else if (name === 'year') {
      if (!/^\d{4}$/.test(raw)) throw problem('网页题录年份无效', 'INVALID_LINK')
      row.year = raw
    } else row[name] = clean(raw, limit)
  }
  if (!row.title || !row.url) throw problem('网页题录缺少题名或来源', 'INVALID_LINK')
  row.origin = new URL(row.url).hostname
  return row
}

export function metadataRequest(reference) {
  if (!reference || typeof reference !== 'object' || Array.isArray(reference))
    throw problem('请先更正标识符', 'INVALID_IDENTIFIER')
  const provider = clean(reference.provider, 16).toLowerCase()
  if (!['doi', 'arxiv', 'pmid'].includes(provider)) throw problem('不支持的标识符来源', 'INVALID_IDENTIFIER')
  const identifier = normalizeIdentifier(reference.identifier || reference[provider] || reference.raw || '', provider)
  if (!identifier || bytes(identifier) > 512) throw problem('标识符格式不正确', 'INVALID_IDENTIFIER')
  const url = provider === 'doi'
    ? `https://api.crossref.org/works/${encodeURIComponent(identifier)}`
    : provider === 'arxiv'
      ? `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(identifier)}&max_results=1`
      : `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${encodeURIComponent(identifier)}&retmode=json`
  return { provider, identifier, url }
}

export function parseMetadata(reference, source) {
  const { provider, identifier } = metadataRequest(reference)
  const body = typeof source === 'string' ? source : new TextDecoder().decode(source)
  if (provider === 'doi') {
    let root
    try { root = JSON.parse(body) } catch { throw problem('Crossref 题录无法解析') }
    const message = root?.message
    const returned = normalizeIdentifier(message?.DOI ?? '', 'doi')
    const title = clean(message?.title?.[0], FIELD_LIMITS.title)
    if (root?.status !== 'ok' || returned !== identifier || !title) throw problem('Crossref 返回的 DOI 或题录不匹配')
    const authors = (message.author ?? []).map((author) => clean(author.name || [author.given, author.family].filter(Boolean).join(' '), 500)).filter(Boolean).join('; ')
    const year = String(message?.issued?.['date-parts']?.[0]?.[0] ?? '')
    const page = (() => { try { return validateSource(message.URL ?? '') } catch { return `https://doi.org/${encodeURIComponent(identifier)}` } })()
    const pdfURL = (message.link ?? []).find((item) => String(item?.['content-type']).toLowerCase() === 'application/pdf' && (() => { try { validateSource(item.URL); return true } catch { return false } })())?.URL ?? ''
    return compact({ title, authors, year: /^\d{4}$/.test(year) ? year : '', journal: clean(message?.['container-title']?.[0], FIELD_LIMITS.journal), doi: returned, url: page, pdfURL: pdfURL ? validateSource(pdfURL) : '', origin: 'Crossref' })
  }
  if (provider === 'arxiv') {
    const entry = body.match(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i)?.[1] ?? ''
    const returned = normalizeIdentifier(xmlText(entry, ['id']).replace(/^.*\/abs\//i, ''), 'arxiv')
    const parts = (value) => value.match(/^(.*?)(v\d+)?$/i)?.slice(1) ?? ['', '']
    const [requestedBase, requestedVersion = ''] = parts(identifier)
    const [returnedBase, returnedVersion = ''] = parts(returned)
    const title = xmlText(entry, ['title'])
    if (!entry || requestedBase !== returnedBase || (requestedVersion && requestedVersion !== returnedVersion) || !title)
      throw problem('arXiv 返回的标识符或题录不匹配')
    const published = xmlText(entry, ['published'])
    return compact({ title, authors: xmlTexts(entry, 'name').join('; '), year: /^\d{4}/.test(published) ? published.slice(0, 4) : '', journal: xmlText(entry, ['arxiv:journal_ref', 'journal_ref']), doi: normalizeIdentifier(xmlText(entry, ['arxiv:doi', 'doi']), 'doi'), arxiv: returned, url: `https://arxiv.org/abs/${returned}`, pdfURL: `https://arxiv.org/pdf/${returned}`, origin: 'arXiv' })
  }
  let root
  try { root = JSON.parse(body) } catch { throw problem('PubMed 题录无法解析') }
  const record = root?.result?.[identifier]
  const title = clean(record?.title, FIELD_LIMITS.title)
  if (!root?.result?.uids?.includes(identifier) || String(record?.uid ?? '') !== identifier || !title)
    throw problem('PubMed 返回的 PMID 或题录不匹配')
  const date = clean(record.pubdate)
  return compact({ title, authors: (record.authors ?? []).map((author) => clean(author?.name, 500)).filter(Boolean).join('; '), year: date.match(/\b\d{4}\b/)?.[0] ?? '', journal: clean(record.fulljournalname || record.source, FIELD_LIMITS.journal), doi: normalizeIdentifier((record.articleids ?? []).find((item) => String(item?.idtype).toLowerCase() === 'doi')?.value ?? '', 'doi'), pmid: identifier, url: `https://pubmed.ncbi.nlm.nih.gov/${identifier}/`, origin: 'PubMed' })
}
