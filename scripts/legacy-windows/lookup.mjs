import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import {
  metadataRequest,
  parseMetadata,
} from '../../windows/metadata.js'

export { normalizeIdentifier, parseWebLink, validateSource } from '../../windows/metadata.js'

const METADATA_LIMIT = 2 * 1024 * 1024
const PDF_LIMIT = 100 * 1024 * 1024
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

export async function lookupReference(reference, transfer = requestData) {
  const request = metadataRequest(reference)
  const expectedHost = new URL(request.url).hostname
  const accept = request.provider === 'doi' || request.provider === 'pmid' ? 'application/json' : 'application/atom+xml'
  const { body } = await transfer(request.url, {
    limit: METADATA_LIMIT,
    metadata: true,
    accept,
    expectedHost,
  })
  return parseMetadata(reference, body)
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
