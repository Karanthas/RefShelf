import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'

const METADATA_LIMIT = 2 * 1024 * 1024
const PDF_LIMIT = 100 * 1024 * 1024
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
const PRIVATE = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
])
  PRIVATE.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['2001:db8::', 32],
  ['ff00::', 8],
])
  PRIVATE.addSubnet(network, prefix, 'ipv6')

function problem(message, code = 'LOOKUP_ERROR') {
  const error = new Error(message)
  error.code = code
  return error
}
function clean(value, limit = 10000) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, limit)
}
function compact(row) {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== ''))
}
function decodeEntities(value) {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, name) => {
    const known = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (known[name.toLowerCase()]) return known[name.toLowerCase()]
    const number =
      name[0] === '#'
        ? Number.parseInt(
            name.slice(name[1]?.toLowerCase() === 'x' ? 2 : 1),
            name[1]?.toLowerCase() === 'x' ? 16 : 10,
          )
        : NaN
    return Number.isSafeInteger(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ''
  })
}
function xmlText(body, names) {
  for (const name of names) {
    const match = body.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))
    if (match) return clean(decodeEntities(match[1].replace(/<[^>]*>/g, '')))
  }
  return ''
}
function xmlTexts(body, name) {
  return [...body.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'gi'))]
    .map((match) => clean(decodeEntities(match[1].replace(/<[^>]*>/g, ''))))
    .filter(Boolean)
}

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

function publicHostSyntax(host) {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(value)) return publicAddress(value)
  if (!value.includes('.') || value.endsWith('.') || ['localhost', 'localhost.localdomain'].includes(value))
    return false
  if (
    ['.local', '.localhost', '.internal', '.lan', '.home', '.localdomain'].some((suffix) =>
      value.endsWith(suffix),
    )
  )
    return false
  const labels = value.split('.')
  return (
    !labels.every((label) => /^\d+$/.test(label)) &&
    labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        !label.startsWith('-') &&
        !label.endsWith('-') &&
        /^[a-z0-9-]+$/i.test(label),
    )
  )
}
function publicAddress(address) {
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1]
  if (mapped) return publicAddress(mapped)
  const family = isIP(address)
  if (family === 4) return !PRIVATE.check(address, 'ipv4')
  return family === 6 && /^[23]/.test(address) && !PRIVATE.check(address, 'ipv6')
}

function safeURL(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 4096) return null
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    !publicHostSyntax(url.hostname)
  )
    return null
  const sensitive =
    /^(?:utm_.+|gclid|fbclid|mc_.+|ref_|referrer|source|session|sid|token|access_token|api_?key|auth|authorization|code|cookie|credential|key|password|signature|policy|expires|key-pair-id|x-amz-.+|x-goog-.+)$/i
  for (const name of [...url.searchParams.keys()])
    if (sensitive.test(name) || /token|signature/i.test(name)) url.searchParams.delete(name)
  url.hash = ''
  return Buffer.byteLength(url.href) <= 4096 ? url : null
}

export function validateSource(raw) {
  const url = safeURL(raw)
  if (!url) throw problem('来源必须是公开的 HTTPS 地址', 'UNSAFE_URL')
  return url.href
}

export function parseWebLink(rawLink) {
  if (typeof rawLink !== 'string' || Buffer.byteLength(rawLink) > 24576)
    throw problem('网页题录链接无效', 'INVALID_LINK')
  let url
  try {
    url = new URL(rawLink)
  } catch {
    throw problem('网页题录链接无效', 'INVALID_LINK')
  }
  if (
    url.protocol !== 'refshelf:' ||
    url.hostname !== 'import' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    (url.pathname && url.pathname !== '/')
  )
    throw problem('网页题录链接无效', 'INVALID_LINK')
  const row = { format: 'web', raw: '' }
  for (const [name, raw] of url.searchParams) {
    const limit = FIELD_LIMITS[name]
    if (
      !Object.hasOwn(FIELD_LIMITS, name) ||
      Object.hasOwn(row, name) ||
      !raw ||
      Buffer.byteLength(raw) > limit ||
      /[\u0000-\u001f\u007f]/.test(raw)
    )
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

async function addresses(hostname) {
  if (isIP(hostname)) {
    if (!publicAddress(hostname)) throw problem('不允许连接本地或专用网络', 'UNSAFE_URL')
    return [{ address: hostname, family: isIP(hostname) }]
  }
  let resolved
  try {
    resolved = await dnsLookup(hostname, { all: true, verbatim: true })
  } catch {
    throw problem('无法解析下载地址', 'NETWORK_ERROR')
  }
  if (!resolved.length) throw problem('下载地址没有公开网络记录', 'NETWORK_ERROR')
  if (resolved.some(({ address }) => !publicAddress(address)))
    throw problem('下载地址解析到了本地或专用网络', 'UNSAFE_URL')
  return resolved
}

async function requestData(raw, { limit, accept, expectedHost, metadata = false, redirects = 0 }) {
  const url = safeURL(raw)
  if (!url || url.hostname.toLowerCase() !== expectedHost) throw problem('服务返回了不安全的跳转', 'UNSAFE_URL')
  // The three provider URLs are constructed here, never supplied by a page.
  // Publisher PDF links also require a public address pinned to the connection.
  const resolved = metadata ? [] : await addresses(url.hostname)
  const pinned = resolved[0]
  const allowed = new BlockList()
  for (const { address, family } of resolved) allowed.addAddress(address, family === 4 ? 'ipv4' : 'ipv6')
  return await new Promise((resolve, reject) => {
    let settled = false
    const fail = (error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
    }
    const request = httpsRequest(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: 'GET',
        servername: isIP(url.hostname) ? undefined : url.hostname,
        headers: { accept, 'user-agent': 'RefShelf/Windows' },
        agent: false,
        lookup: metadata
          ? undefined
          : (_hostname, options, callback) =>
              options.all ? callback(null, resolved) : callback(null, pinned.address, pinned.family),
        timeout: 15000,
      },
      (response) => {
        const status = response.statusCode ?? 0
        if ([301, 302, 303, 307, 308].includes(status)) {
          response.resume()
          if (redirects >= 4 || !response.headers.location)
            return fail(problem('服务返回了过多或无效跳转', 'NETWORK_ERROR'))
          let next
          try {
            next = new URL(response.headers.location, url)
          } catch {
            return fail(problem('服务返回了无效跳转', 'NETWORK_ERROR'))
          }
          return requestData(next.href, {
            limit,
            accept,
            expectedHost,
            metadata,
            redirects: redirects + 1,
          }).then((result) => {
            settled = true
            resolve(result)
          }, fail)
        }
        if (status < 200 || status > 299) {
          response.resume()
          return fail(problem(`服务请求失败 · HTTP ${status}`, 'NETWORK_ERROR'))
        }
        const declared = Number(response.headers['content-length'] ?? 0)
        if (!Number.isSafeInteger(declared) || declared < 0 || declared > limit) {
          response.resume()
          return fail(problem('下载内容超过大小限制', 'TOO_LARGE'))
        }
        const chunks = []
        let size = 0
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > limit) {
            request.destroy()
            fail(problem('下载内容超过大小限制', 'TOO_LARGE'))
          } else chunks.push(chunk)
        })
        response.on('end', () => {
          if (!settled) {
            settled = true
            resolve({ body: Buffer.concat(chunks), headers: response.headers })
          }
        })
        response.on('error', fail)
      },
    )
    if (!metadata)
      request.on('socket', (socket) =>
        socket.once('secureConnect', () => {
          const remote = socket.remoteAddress ?? ''
          const mapped = remote.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1]
          if (
            !publicAddress(remote) ||
            !(mapped
              ? allowed.check(mapped, 'ipv4')
              : allowed.check(remote, isIP(remote) === 4 ? 'ipv4' : 'ipv6'))
          )
            request.destroy(problem('实际连接地址与已校验地址不符', 'UNSAFE_URL'))
        }),
      )
    request.on('timeout', () => request.destroy(problem('网络请求超时', 'NETWORK_ERROR')))
    request.on('error', (error) =>
      fail(error?.code === 'UNSAFE_URL' ? error : problem(`网络请求失败 · ${error.message}`, 'NETWORK_ERROR')),
    )
    request.end()
  })
}

function providerAndID(reference) {
  if (!reference || typeof reference !== 'object' || Array.isArray(reference))
    throw problem('请先更正标识符', 'INVALID_IDENTIFIER')
  const provider = clean(reference.provider, 16).toLowerCase()
  if (!['doi', 'arxiv', 'pmid'].includes(provider)) throw problem('不支持的标识符来源', 'INVALID_IDENTIFIER')
  const identifier = normalizeIdentifier(
    reference.identifier || reference[provider] || reference.raw || '',
    provider,
  )
  if (!identifier || Buffer.byteLength(identifier) > 512)
    throw problem('标识符格式不正确', 'INVALID_IDENTIFIER')
  return { provider, identifier }
}
function arxivParts(value) {
  const match = value.match(/^(.*?)(v\d+)?$/i)
  return [match[1], match[2] ?? '']
}

export async function lookupReference(reference, transfer = requestData) {
  const { provider, identifier } = providerAndID(reference)
  if (provider === 'doi') {
    const url = `https://api.crossref.org/works/${encodeURIComponent(identifier)}`
    const { body } = await transfer(url, {
      limit: METADATA_LIMIT,
      metadata: true,
      accept: 'application/json',
      expectedHost: 'api.crossref.org',
    })
    let root
    try {
      root = JSON.parse(body)
    } catch {
      throw problem('Crossref 题录无法解析')
    }
    const message = root?.message,
      returned = normalizeIdentifier(message?.DOI ?? '', 'doi')
    const title = clean(message?.title?.[0], FIELD_LIMITS.title)
    if (root?.status !== 'ok' || returned !== identifier || !title)
      throw problem('Crossref 返回的 DOI 或题录不匹配')
    const authors = (message.author ?? [])
      .map((author) => clean(author.name || [author.given, author.family].filter(Boolean).join(' '), 500))
      .filter(Boolean)
      .join('; ')
    const year = String(message?.issued?.['date-parts']?.[0]?.[0] ?? '')
    const page = safeURL(message.URL ?? '')?.href || `https://doi.org/${encodeURIComponent(identifier)}`
    const pdfURL =
      (message.link ?? []).find(
        (item) => String(item?.['content-type']).toLowerCase() === 'application/pdf' && safeURL(item.URL),
      )?.URL ?? ''
    return compact({
      title,
      authors,
      year: /^\d{4}$/.test(year) ? year : '',
      journal: clean(message?.['container-title']?.[0], FIELD_LIMITS.journal),
      doi: returned,
      url: safeURL(page)?.href ?? '',
      pdfURL: safeURL(pdfURL)?.href ?? '',
      origin: 'Crossref',
    })
  }
  if (provider === 'arxiv') {
    const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(identifier)}&max_results=1`
    const { body } = await transfer(url, {
      limit: METADATA_LIMIT,
      metadata: true,
      accept: 'application/atom+xml',
      expectedHost: 'export.arxiv.org',
    })
    const entry = body.toString('utf8').match(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i)?.[1] ?? ''
    const returned = normalizeIdentifier(xmlText(entry, ['id']).replace(/^.*\/abs\//i, ''), 'arxiv')
    const [requestedBase, requestedVersion] = arxivParts(identifier),
      [returnedBase, returnedVersion] = arxivParts(returned)
    const title = xmlText(entry, ['title'])
    if (
      !entry ||
      requestedBase !== returnedBase ||
      (requestedVersion && requestedVersion !== returnedVersion) ||
      !title
    )
      throw problem('arXiv 返回的标识符或题录不匹配')
    const published = xmlText(entry, ['published']),
      doi = normalizeIdentifier(xmlText(entry, ['arxiv:doi', 'doi']), 'doi')
    return compact({
      title,
      authors: xmlTexts(entry, 'name').join('; '),
      year: /^\d{4}/.test(published) ? published.slice(0, 4) : '',
      journal: xmlText(entry, ['arxiv:journal_ref', 'journal_ref']),
      doi,
      arxiv: returned,
      url: `https://arxiv.org/abs/${returned}`,
      pdfURL: `https://arxiv.org/pdf/${returned}`,
      origin: 'arXiv',
    })
  }
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${encodeURIComponent(identifier)}&retmode=json`
  const { body } = await transfer(url, {
    limit: METADATA_LIMIT,
    metadata: true,
    accept: 'application/json',
    expectedHost: 'eutils.ncbi.nlm.nih.gov',
  })
  let root
  try {
    root = JSON.parse(body)
  } catch {
    throw problem('PubMed 题录无法解析')
  }
  const record = root?.result?.[identifier],
    title = clean(record?.title, FIELD_LIMITS.title)
  if (!root?.result?.uids?.includes(identifier) || String(record?.uid ?? '') !== identifier || !title)
    throw problem('PubMed 返回的 PMID 或题录不匹配')
  const date = clean(record.pubdate),
    doi = normalizeIdentifier(
      (record.articleids ?? []).find((item) => String(item?.idtype).toLowerCase() === 'doi')?.value ?? '',
      'doi',
    )
  return compact({
    title,
    authors: (record.authors ?? [])
      .map((author) => clean(author?.name, 500))
      .filter(Boolean)
      .join('; '),
    year: date.match(/\b\d{4}\b/)?.[0] ?? '',
    journal: clean(record.fulljournalname || record.source, FIELD_LIMITS.journal),
    doi,
    pmid: identifier,
    url: `https://pubmed.ncbi.nlm.nih.gov/${identifier}/`,
    origin: 'PubMed',
  })
}

export async function downloadPDF(raw) {
  const url = safeURL(raw)
  if (!url) throw problem('PDF 地址必须是公开的 HTTPS 地址', 'UNSAFE_URL')
  const { body, headers } = await requestData(url.href, {
    limit: PDF_LIMIT,
    accept: 'application/pdf',
    expectedHost: url.hostname.toLowerCase(),
  })
  const mime = String(headers['content-type'] ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase()
  if (
    !['', 'application/pdf', 'application/octet-stream'].includes(mime) ||
    !body.subarray(0, 5).equals(Buffer.from('%PDF-'))
  )
    throw problem('下载内容不是 PDF', 'INVALID_PDF')
  return body
}
