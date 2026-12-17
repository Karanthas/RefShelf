import { createServer } from 'node:http'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { connect, createServer as createNetServer } from 'node:net'
import { constants as fsConstants } from 'node:fs'
import {
  access, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Store, libraryPath } from './store.mjs'
import { shell, recognizePNG } from './system.mjs'
import { References } from './references.mjs'
import { ProjectBib } from './project-bib.mjs'
import { downloadPDF, parseWebLink, validateSource } from './lookup.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BRIDGE = path.join(HERE, 'bridge.js')
const MAX_BODY = 256 * 1024 * 1024
const MAX_PDF = 190 * 1024 * 1024
const MAX_PNG = 48 * 1024 * 1024
const CSP = "default-src 'self'; script-src 'self' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.wasm', 'application/wasm'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'],
  ['.pfb', 'application/octet-stream'], ['.bcmap', 'application/octet-stream'],
])

const directOps = new Set([
  'importPDF', 'attachPDF', 'indexOutline', 'indexPage', 'indexError', 'pdf', 'page',
  'nextPage', 'search', 'progress', 'position', 'thumbnail', 'save', 'correct', 'pause', 'retry',
  'project', 'resolve',
])
const nativeOps = new Set([
  'ready', 'pickPDF', 'readPickedPDF', 'ocrPage', 'backup', 'restore', 'export', 'markdown',
  'json', 'newLibrary', 'openLibrary', 'original', 'reveal', 'showLibrary', 'showBackup',
  'hasBackup', 'revokeAgents',
  'wordRead', 'wordApply', 'wordCopy', 'bibBind', 'bibUnbind', 'bibSync',
])
const referenceOps = new Set([
  'importReferences', 'retryReference', 'lookupReference', 'commitReferences',
  'discardReferences', 'undoReference', 'openSource', 'downloadReference',
])

function problem(message, status = 400) {
  const error = new Error(message)
  error.status = status
  throw error
}
function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : problem('操作参数无效')
}
function string(value, name, limit = 8192) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limit) problem(`${name}无效`)
  return value
}
function bool(value, name) {
  if (typeof value !== 'boolean') problem(`${name}无效`)
  return value
}
function inside(parent, child) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}
function equalToken(actual, expected) {
  const left = Buffer.from(actual || ''), right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}
function responseHeaders(type, cache = 'no-store') {
  return {
    'content-type': type, 'cache-control': cache, 'content-security-policy': CSP,
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), clipboard-read=(), clipboard-write=(self)',
    'cross-origin-resource-policy': 'same-origin',
  }
}
function send(res, status, body, type = 'application/json; charset=utf-8', method = 'GET') {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
  res.writeHead(status, {...responseHeaders(type), 'content-length': bytes.length})
  res.end(method === 'HEAD' ? undefined : bytes)
}
function json(res, status, value) { send(res, status, JSON.stringify(value)) }

async function locateWebRoot(explicit) {
  const candidates = explicit ? [explicit] : [path.join(HERE, '..', 'web'), path.join(HERE, '..', 'dist')]
  for (const candidate of candidates) {
    const root = path.resolve(String(candidate))
    try { await access(path.join(root, 'index.html')); return await realpath(root) } catch {}
  }
  problem('找不到 RefShelf 网页资源', 500)
}
async function acquireLock(base) {
  const lock = path.join(base, '.host.lock')
  const nonce = randomUUID(), secret = randomBytes(32).toString('base64url')
  const pipe = `\\\\.\\pipe\\RefShelf-${createHash('sha256').update(base).digest('hex').slice(0, 24)}`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lock, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
      await handle.writeFile(JSON.stringify({pid: process.pid, nonce, secret, pipe}))
      await handle.close()
      const release = async () => {
        try {
          const current = JSON.parse(await readFile(lock, 'utf8'))
          if (current.nonce === nonce) await unlink(lock)
        } catch {}
      }
      return {release, secret, pipe}
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stale = false
      try {
        const current = JSON.parse(await readFile(lock, 'utf8'))
        if (!Number.isSafeInteger(current.pid) || current.pid < 1) stale = true
        else { try { process.kill(current.pid, 0) } catch (killError) { stale = killError?.code === 'ESRCH' } }
      } catch { stale = true }
      if (!stale) problem('RefShelf 已经在运行', 409)
      await unlink(lock).catch(() => {})
    }
  }
  problem('无法锁定 RefShelf 数据目录', 500)
}
async function atomicJSON(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(value), {encoding: 'utf8', mode: 0o600, flag: 'wx'})
  await rename(temporary, file)
}
async function readPreferences(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    if (error instanceof SyntaxError) return {}
    throw error
  }
}
async function savedBackup(file) {
  const backup = (await readPreferences(file)).backup
  if (typeof backup !== 'string' || !path.isAbsolute(backup)) return null
  try {
    if (!(await lstat(backup)).isDirectory() || !(await lstat(path.join(backup, 'library.sqlite'))).isFile())
      return null
    return backup
  } catch {
    return null
  }
}
export function parseLink(value) {
  let url
  try { url = new URL(string(value, 'RefShelf 链接', 24576)) } catch { problem('RefShelf 链接无效') }
  if (url.hostname === 'import') return {candidate: parseWebLink(value)}
  const parts = url.pathname.split('/').filter(Boolean)
  if (url.protocol !== 'refshelf:' || url.hostname !== 'open' || url.username || url.password || url.port || url.hash || parts.length !== 3)
    problem('只支持打开文献位置的 RefShelf 链接')
  const [rawID, rawHash, rawPage] = parts
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawID) ||
      !/^[0-9a-f]{64}$/i.test(rawHash) || !/^[1-9][0-9]{0,5}$/.test(rawPage)) problem('RefShelf 链接位置无效')
  const result = {id: rawID.toUpperCase(), hash: rawHash.toLowerCase(), page: Number(rawPage)}
  if (url.search) {
    const box = url.search.slice(1).split(',').map(Number)
    if (box.length !== 4 || box.some(number => !Number.isFinite(number)) || box[0] < 0 || box[1] < 0 ||
        box[2] <= 0 || box[3] <= 0 || box[0] + box[2] > 1.0001 || box[1] + box[3] > 1.0001)
      problem('RefShelf 链接区域无效')
    result.box = box
  }
  return result
}
async function forwardLink(base, rawLink) {
  let state
  try { state = JSON.parse(await readFile(path.join(base, '.host.lock'), 'utf8')) } catch { return false }
  if (typeof state.pipe !== 'string' || typeof state.secret !== 'string') return false
  return await new Promise(resolve => {
    const socket = connect(state.pipe)
    let reply = ''
    socket.setEncoding('utf8')
    socket.setTimeout(3000)
    socket.on('connect', () => socket.write(JSON.stringify({secret: state.secret, link: rawLink}) + '\n'))
    socket.on('data', chunk => { reply += chunk })
    socket.on('close', () => resolve(reply.trim() === 'ok'))
    socket.on('timeout', () => { socket.destroy(); resolve(false) })
    socket.on('error', () => resolve(false))
  })
}
async function hostIsRunning(base) {
  try {
    const state = JSON.parse(await readFile(path.join(base, '.host.lock'), 'utf8'))
    if (!Number.isSafeInteger(state.pid) || state.pid < 1) return false
    process.kill(state.pid, 0)
    return true
  } catch { return false }
}
async function collectPDFs(root, limit = 2000) {
  const found = [], pending = [await realpath(root)]
  while (pending.length) {
    const directory = pending.pop()
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const candidate = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) pending.push(candidate)
      else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.pdf') found.push(await realpath(candidate))
      if (found.length > limit) problem(`文件夹中的 PDF 超过 ${limit} 个`)
    }
  }
  return found
}
function validBase64(value, limit, label) {
  string(value, label, Math.ceil(limit * 4 / 3) + 8)
  if (value.length%4!==0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) problem(`${label}无效`)
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > limit || bytes.toString('base64') !== value) problem(`${label}无效`)
  return bytes
}
async function readBody(req) {
  const declared = Number(req.headers['content-length'] || 0)
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > MAX_BODY) problem('操作数据过大', 413)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) problem('操作数据过大', 413)
    chunks.push(chunk)
  }
  try { return object(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
  catch (error) { if (error.status) throw error; problem('请求 JSON 无效') }
}

export async function startHost(dataRoot, options = {}) {
  const base = path.resolve(String(dataRoot))
  await mkdir(base, {recursive: true, mode: 0o700})
  const lockState = await acquireLock(base)
  const releaseLock = lockState.release
  let webRoot, preferencesFile, cacheDir, libraryRoot, store, projectBib
  try {
    webRoot = await locateWebRoot(options.webRoot)
    const preferencesDir = path.join(base, 'Preferences')
    cacheDir = path.join(base, 'Cache')
    await mkdir(preferencesDir, {recursive: true, mode: 0o700})
    await mkdir(cacheDir, {recursive: true, mode: 0o700})
    preferencesFile = path.join(preferencesDir, 'host.json')
    projectBib = new ProjectBib(path.join(preferencesDir, 'project-bib.json'))
    try {
      libraryRoot = libraryPath(base, true)
      store = new Store(libraryRoot)
    } catch {
      // Keep open and restore available when the saved library is missing, damaged, or incompatible.
    }
  } catch (error) {
    await releaseLock()
    throw error
  }
  const picked = new Map()
  let references = store && new References(store)
  let dataVersion = store?.db.prepare('PRAGMA data_version').get().data_version
  const grantFolder = path.join(base, 'Agent')
  async function activeGrants() {
    try {
      const entries = await readdir(grantFolder, {withFileTypes:true})
      return entries.filter(e => e.isFile() && /^[a-f\d-]{36}\.grant$/i.test(e.name))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }
  const pendingLinks = []
  const token = randomBytes(32).toString('base64url')
  let bridge, indexTemplate
  try {
    bridge = await readFile(BRIDGE)
    indexTemplate = await readFile(path.join(webRoot, 'index.html'), 'utf8')
  } catch (error) {
    store?.close()
    await releaseLock()
    throw error
  }
  let origin = '', expectedHost = '', closing = false

  async function acceptLink(link) {
    if (link.candidate) {
      if (pendingLinks.length >= 16) problem('请先处理待核对的网页')
      pendingLinks.push(link)
      return
    }
    const snapshot = await store.call('snapshot', {})
    const paper = snapshot.papers?.find(value => value.id === link.id)
    if (!paper || paper.hash?.toLowerCase() !== link.hash || !Number.isInteger(paper.pages) || link.page > paper.pages)
      problem('链接中的文献或附件版本不在当前文献库中')
    pendingLinks.push(link)
    if (pendingLinks.length > 16) pendingLinks.shift()
  }
  const ipc = process.platform === 'win32' ? createNetServer({allowHalfOpen: true}, socket => {
    let input = ''
    socket.setEncoding('utf8')
    socket.setTimeout(3000, () => socket.destroy())
    socket.on('error', () => {})
    socket.on('data', async chunk => {
      input += chunk
      if (input.length > 32768) return socket.destroy()
      if (!input.includes('\n')) return
      socket.pause()
      try {
        const request = JSON.parse(input)
        if (!equalToken(request.secret, lockState.secret)) problem('桌面会话无效')
        await acceptLink(parseLink(request.link))
        socket.end('ok', () => socket.destroy())
      } catch { socket.end('error', () => socket.destroy()) }
    })
  }) : null
  try {
    if (store && options.initialLink) await acceptLink(options.initialLink)
    if (ipc) await new Promise((resolve, reject) => { ipc.once('error', reject); ipc.listen(lockState.pipe, resolve) })
  } catch (error) {
    store?.close()
    await releaseLock()
    throw error
  }

  async function switchLibrary(next, create) {
    const resolved = path.resolve(next)
    if (create) {
      await mkdir(resolved, {recursive: false}).catch(error => {
        if (error?.code !== 'EEXIST') throw error
      })
      const entries = await readdir(resolved)
      if (entries.length) problem('请选择空目录')
    } else {
      await access(path.join(resolved, 'library.sqlite'))
    }
    const replacement = new Store(resolved)
    const nextReferences = new References(replacement)
    let snapshot
    try {
      snapshot = await nextReferences.snapshot(await replacement.call('snapshot', {}))
      await atomicJSON(preferencesFile, {...await readPreferences(preferencesFile), library: resolved})
    } catch (error) {
      replacement.close()
      throw error
    }
    store?.close()
    store = replacement
    references = nextReferences
    dataVersion = store.db.prepare('PRAGMA data_version').get().data_version
    libraryRoot = resolved
    picked.clear()
    pendingLinks.length = 0
    return snapshot
  }

  async function pickerPDF(args) {
    const folder = bool(args.folder, '文件夹选项'), multiple = bool(args.multiple, '多选选项')
    let paths
    if (folder) {
      const selected = await shell({action: 'openFolder', title: '选择包含 PDF 的文件夹', create: false})
      paths = selected ? await collectPDFs(selected) : []
    } else {
      paths = await shell({action: 'openFiles', title: '选择 PDF', filter: 'PDF 文件 (*.pdf)|*.pdf', multiple})
      if (!Array.isArray(paths)) problem('系统选择器返回无效结果')
      paths = paths.slice(0, multiple ? 2000 : 1)
    }
    const now = Date.now()
    return await Promise.all(paths.map(async selected => {
      const resolved = await realpath(selected)
      const info = await stat(resolved)
      if (!info.isFile() || path.extname(resolved).toLowerCase() !== '.pdf') problem('所选项目不是 PDF')
      const opaque = randomBytes(24).toString('base64url')
      picked.set(opaque, {path: resolved, name: path.basename(resolved), expires: now + 30 * 60 * 1000})
      return {name: path.basename(resolved), token: opaque}
    }))
  }

  async function managedFile(op, args) {
    const id = string(args.id, '文献 ID', 128)
    const candidate = await store.call(op, {id})
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) problem('原件不可用')
    const resolved = await realpath(candidate)
    const files = await realpath(path.join(libraryRoot, 'files'))
    if (!inside(files, resolved) || path.extname(resolved).toLowerCase() !== '.pdf' || !(await stat(resolved)).isFile())
      problem('原件不在受管文献库中')
    return resolved
  }

  function wordToken(value) {
    const token = string(value, 'Word 状态令牌', 64)
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) problem('Word 状态令牌无效')
    return token
  }

  function wordField(value, update = false) {
    const field = object(value)
    const code = string(field.code, 'Word 域代码', 24000)
    if (!/^RS1_[A-Za-z0-9_-]{1,23996}$/.test(code)) problem('Word 域代码无效')
    const text = string(field.text, 'Word 域文本', 8 * 1024 * 1024)
    if (!text || /\0|[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text)) problem('Word 域文本无效')
    if (!update) return {code, text}
    if (!Number.isSafeInteger(field.index) || field.index < 1) problem('Word 域索引无效')
    return {index: field.index, code, text}
  }

  async function nativeCall(op, args) {
    for (const [key, value] of picked) if (value.expires < Date.now()) picked.delete(key)
    if (op === 'ready') return null
    if (op === 'hasBackup') return !!(await savedBackup(preferencesFile))
    if (op === 'showLibrary') {
      if (!libraryRoot) problem('当前没有打开的文献库')
      await shell({action: 'openFolderPath', path: await realpath(libraryRoot)})
      return null
    }
    if (op === 'showBackup') {
      const backup = await savedBackup(preferencesFile)
      if (!backup) problem('最近的备份已移动或不可用')
      await shell({action: 'openFolderPath', path: await realpath(backup)})
      return null
    }
    if (op === 'wordRead') return await shell({action: op})
    if (op === 'wordApply') {
      if (!Array.isArray(args.updates) || args.updates.length > 10000) problem('Word 域更新无效')
      if (!args.updates.length && args.insert === undefined && args.bibliography === undefined) problem('Word 更新内容为空')
      return await shell({action: op, token: wordToken(args.token), updates: args.updates.map(value => wordField(value, true)),
        ...(args.insert === undefined ? {} : {insert: wordField(args.insert)}),
        ...(args.bibliography === undefined ? {} : {bibliography: wordField(args.bibliography)})})
    }
    if (op === 'wordCopy') return await shell({action: op, token: wordToken(args.token)})
    if (op === 'bibBind' || op === 'bibUnbind' || op === 'bibSync') {
      for (const key of ['path', 'file', 'folder', 'directory', 'source', 'sourcePath', 'destination', 'target'])
        if (Object.hasOwn(args, key)) problem('网页不能指定本机路径')
      const current = store, root = libraryRoot
      const valid = () => current === store && root === libraryRoot
      try {
        if (op === 'bibSync') return await projectBib.sync(root, current, valid)
        if (op === 'bibUnbind') return await projectBib.unbind(root, args.project, args.format)
        const label = args.format === 'biblatex' ? 'BibLaTeX' : args.format === 'bibtex' ? 'BibTeX' : problem('书目格式无效')
        const target = await shell({action:'saveFile', title:'关联项目书目', filter:`${label} 文件 (*.bib)|*.bib`,
          name:'References.bib', overwrite:false})
        if (!target) return null
        if (!valid()) problem('文献库已切换')
        return await projectBib.bind(root, current, args.project, args.format, target, valid)
      } catch (error) { problem(error.message) }
    }
    if (op === 'revokeAgents') {
      const grants = await activeGrants()
      await Promise.all(grants.map(entry => rm(path.join(grantFolder,entry.name), {force:true})))
      return grants.length
    }
    if (op === 'pickPDF') { picked.clear(); return await pickerPDF(args) }
    if (op === 'readPickedPDF') {
      const opaque = string(args.token, '选择令牌', 128), entry = picked.get(opaque)
      if (!entry || entry.expires < Date.now()) problem('所选 PDF 已失效，请重新选择')
      const resolved = await realpath(entry.path)
      if (resolved !== entry.path) problem('所选 PDF 已变化')
      const info = await stat(resolved)
      if (!info.isFile() || info.size > MAX_PDF) problem('PDF 无效或过大')
      const bytes = await readFile(resolved)
      if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) problem('所选文件不是 PDF')
      // The user can retry the same selection after fixing an unreadable PDF.
      entry.expires = Date.now() + 5 * 60 * 1000
      return bytes.toString('base64')
    }
    if (op === 'ocrPage') {
      const bytes = validBase64(args.image, MAX_PNG, '页面图像')
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) problem('页面图像不是 PNG')
      return await recognizePNG(bytes, cacheDir)
    }
    if (op === 'original' || op === 'reveal') {
      const file = await managedFile(op, args)
      await shell({action: op === 'original' ? 'open' : 'reveal', path: file})
      return null
    }
    if (op === 'openLibrary' || op === 'newLibrary') {
      const selected = await shell({action: 'openFolder', title: op === 'newLibrary' ? '新建文献库' : '打开文献库', create: true})
      return selected ? await switchLibrary(selected, op === 'newLibrary') : null
    }
    if (op === 'backup') {
      const target = await shell({action: 'openFolder', title: '选择空目录保存备份', create: true})
      if (!target) return null
      await store.call(op, {...args, destination: target})
      await atomicJSON(preferencesFile, {
        ...await readPreferences(preferencesFile), library: libraryRoot, backup: await realpath(target),
      })
      return true
    }
    if (op === 'restore') {
      const source = await shell({action: 'openFolder', title: '选择 RefShelf 备份', create: false})
      if (!source) return null
      const target = await shell({action: 'openFolder', title: '选择空目录恢复', create: true})
      if (!target) return null
      await Store.restore(source, target, store ? libraryRoot : undefined)
      return await switchLibrary(target, false)
    }
    if (op === 'export' || op === 'markdown' || op === 'json') {
      const extension = op === 'export' ? 'bib' : op === 'markdown' ? 'md' : 'json'
      const names = {export: 'References.bib', markdown: 'Paper.md', json: 'Paper.json'}
      const format = args.format ?? 'bibtex'
      if (op === 'export' && !['bibtex','biblatex'].includes(format)) problem('书目格式无效')
      const labels = {export: `${format === 'biblatex' ? 'BibLaTeX' : 'BibTeX'} 文件 (*.bib)|*.bib`, markdown: 'Markdown 文件 (*.md)|*.md', json: 'JSON 文件 (*.json)|*.json'}
      const target = await shell({action: 'saveFile', title: '导出', filter: labels[op], name: names[op]})
      if (!target || path.extname(target).toLowerCase() !== `.${extension}`) return null
      const resolved = path.resolve(target)
      if (inside(await realpath(libraryRoot), path.dirname(resolved))) problem('不能导出到文献库内部')
      if (op === 'export' && await projectBib.isManaged(resolved)) problem('这个文件由项目自动更新，请选择其他文件名')
      return await store.call(op, {...args, path: resolved})
    }
    problem('操作不可用')
  }

  async function referenceCall(op, args) {
    const current = references
    if (op === 'importReferences' && args.text === undefined) {
      const files = await shell({action: 'openFiles', title: '收录书目',
        filter: 'BibTeX / RIS (*.bib;*.bibtex;*.ris)|*.bib;*.bibtex;*.ris', multiple: true})
      if (!files?.length) return []
      const rows = []
      for (const file of files) {
        const ext = path.extname(file).toLowerCase()
        const info = await stat(file)
        if (!['.bib', '.bibtex', '.ris'].includes(ext) || !info.isFile() || info.size > 16 * 1024 * 1024)
          problem('请选择 16 MB 以内的 BibTeX 或 RIS 文件')
        const text = new TextDecoder('utf-8', {fatal: true}).decode(await readFile(file))
        if (current !== references) problem('文献库已切换')
        const batch = await current.call(op, {text, format: ext === '.ris' ? 'ris' : 'bib', project: args.project})
        rows.push(...batch)
      }
      return rows
    }
    if (op === 'openSource' || op === 'downloadReference') {
      const {papers} = await store.call('snapshot')
      const paper = papers.find(p => p.id === args.id && !p.trashed)
      if (!paper || current !== references) problem('当前库中找不到这篇文献')
      const download = op === 'downloadReference'
      const links = download ? [paper.pdfURL, ...(paper.otherPDFURLs ?? [])] : [paper.url, ...(paper.otherURLs ?? [])]
      if (!args.url || !links.includes(args.url)) problem('来源网址不可用')
      const url = validateSource(args.url)
      if (!download) return await shell({action:'openSource', url})
      if (paper.pages || args.version !== paper.version) problem('条目已更改，请重新打开')
      const pdf = await downloadPDF(url)
      if (current !== references) problem('文献库已切换')
      return pdf.toString('base64')
    }
    return await current.call(op, args)
  }

  async function dispatch(message) {
    const op = string(message.op, '操作', 64)
    const args = {...message}
    delete args.op
    if (!store && !['newLibrary','openLibrary','restore','hasBackup','showBackup','revokeAgents'].includes(op))
      problem('找不到上次打开的文献库，请重新选择')
    if (nativeOps.has(op)) return await nativeCall(op, args)
    for (const forbidden of ['path', 'file', 'folder', 'directory', 'source', 'sourcePath', 'destination', 'target']) {
      if (Object.hasOwn(args, forbidden)) problem('网页不能指定本机路径')
    }
    if (referenceOps.has(op)) return await referenceCall(op, args)
    if (op === 'snapshot') return await references.snapshot(await store.call('snapshot'))
    if (!directOps.has(op)) problem('操作不可用')
    return await store.call(op, args)
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host !== expectedHost) return json(res, 421, {ok: false, error: '无效主机'})
      const requestURL = new URL(req.url, origin)
      if (requestURL.origin !== origin || requestURL.username || requestURL.password) problem('请求地址无效')
      if (requestURL.pathname === '/api') {
        if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type']?.split(';', 1)[0] !== 'application/json')
          return json(res, 403, {ok: false, error: '请求来源无效'})
        if (!equalToken(req.headers['x-refshelf-token'], token)) return json(res, 403, {ok: false, error: '桌面会话无效'})
        const message = await readBody(req)
        const value = await dispatch(message)
        return json(res, 200, {ok: true, value: value === undefined ? null : value})
      }
      if (requestURL.pathname === '/links') {
        if (req.method !== 'GET' || !equalToken(req.headers['x-refshelf-token'], token))
          return json(res, 403, {ok: false, error: '桌面会话无效'})
        const grants = (await activeGrants()).length
        const next = store?.db.prepare('PRAGMA data_version').get().data_version
        const changed = next !== dataVersion
        dataVersion = next
        const links = requestURL.searchParams.has('hold') ? [] : pendingLinks.splice(0,1)
        if (links[0]?.candidate) links[0] = {references:await references.previewWeb(links[0].candidate)}
        return json(res, 200, {links, grants, changed})
      }
      if (!['GET', 'HEAD'].includes(req.method)) return json(res, 405, {ok: false, error: '方法不可用'})
      if (requestURL.pathname === '/bridge.js') return send(res, 200, bridge, 'text/javascript; charset=utf-8', req.method)
      if (requestURL.pathname === '/' || requestURL.pathname === '/index.html') {
        const tag = `<script src="/bridge.js" data-token="${token}"></script>`
        const html = indexTemplate.replace(/<script\b/, `${tag}<script`)
        return send(res, 200, html, 'text/html; charset=utf-8', req.method)
      }
      let decoded
      try { decoded = decodeURIComponent(req.url.split('?', 1)[0]) } catch { problem('资源路径无效', 404) }
      if (decoded.includes('\\') || decoded.includes('\0') || decoded.split('/').includes('..')) problem('资源路径无效', 404)
      const candidate = path.resolve(webRoot, `.${decoded}`)
      if (!inside(webRoot, candidate)) problem('资源路径无效', 404)
      const resolved = await realpath(candidate).catch(() => null)
      if (!resolved || !inside(webRoot, resolved) || !(await stat(resolved)).isFile()) problem('找不到资源', 404)
      const type = MIME.get(path.extname(resolved).toLowerCase())
      if (!type) problem('资源类型不可用', 404)
      const bytes = await readFile(resolved)
      return send(res, 200, bytes, type, req.method)
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : typeof error.code === 'string' ? 400 : 500
      json(res, status, {ok: false, error: status === 500 ? '桌面操作失败' : error.message})
    }
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
  } catch (error) {
    await new Promise(resolve => ipc ? ipc.close(() => resolve()) : resolve())
    store?.close()
    await releaseLock()
    throw error
  }
  const address = server.address()
  expectedHost = `127.0.0.1:${address.port}`
  origin = `http://${expectedHost}`

  async function close() {
    if (closing) return
    closing = true
    picked.clear()
    pendingLinks.length = 0
    await new Promise(resolve => ipc ? ipc.close(() => resolve()) : resolve())
    await new Promise(resolve => server.close(() => resolve()))
    store?.close()
    await releaseLock()
  }
  return {url: origin, close}
}

function edgeExecutable() {
  const candidates = [
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean)
  return candidates.find(existsSync) || 'msedge.exe'
}
async function launchEdge(url, profile) {
  await mkdir(profile, {recursive: true, mode: 0o700})
  return spawn(edgeExecutable(), [`--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-sync'], {
    stdio: 'ignore',
  })
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--link')) problem('启动参数无效')
  const local = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
  const base = path.join(local, 'RefShelf')
  const rawLink = args[0] === '--link' ? args[1] : null
  const initialLink = rawLink ? parseLink(rawLink) : null
  if (initialLink && await forwardLink(base, rawLink)) return
  if (!initialLink && await hostIsRunning(base)) return
  const host = await startHost(base, {initialLink})
  let stopping = false
  const stop = async code => {
    if (stopping) return
    stopping = true
    await host.close()
    process.exit(code ?? 0)
  }
  const edge = await launchEdge(host.url, path.join(base, 'Profile'))
  edge.once('error', error => { console.error(`无法启动 Microsoft Edge: ${error.message}`); stop(1) })
  edge.once('exit', code => stop(code && code !== 0 ? 1 : 0))
  process.once('SIGINT', () => stop(0))
  process.once('SIGTERM', () => stop(0))
  process.once('SIGHUP', () => stop(0))
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message || 'RefShelf 启动失败'); process.exitCode = 1 })
}
