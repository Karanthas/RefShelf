import { INDEX_VERSION } from './store.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'

const PERMISSIONS = new Set(['metadata', 'evidence', 'fulltext', 'bib', 'year', 'import', 'merge'])
const META = ['id', 'key', 'title', 'authors', 'year', 'doi', 'journal', 'version', 'pages']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DOI = /^10\.[0-9]{4,9}\/\S+$/i

function problem(message, code = 'AGENT_ERROR') {
  const error = new Error(message)
  error.code = code
  throw error
}
function object(value, message = '参数无效') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) problem(message)
  return value
}
function text(value, name, limit = 10000) {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > limit)
    problem(`${name}无效`)
  return value.trim()
}
function identifier(value, name = '文献标识') {
  const id = text(value, name, 128)
  if (!UUID.test(id)) problem(`${name}无效`)
  return id
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stable(value[key])]),
    )
  return value
}
function digest(value) {
  return createHash('sha256')
    .update(JSON.stringify(stable(value)))
    .digest('hex')
}
function metadata(paper) {
  return Object.fromEntries(
    META.flatMap((field) => (paper[field] === undefined ? [] : [[field, paper[field]]])),
  )
}
function link(paper, page, box) {
  return `refshelf://open/${paper.id}/${paper.hash}/${page}` + (box ? `?${box.join(',')}` : '')
}
function citation(paper, style) {
  const authors = String(paper.authors || '').trim(),
    year = String(paper.year || '').trim()
  if (style === 'author-year') {
    const names = authors
      .split(/[;；\n]/)
      .map((value) => value.trim())
      .filter(Boolean)
    let lead = names[0] || ''
    lead = lead.includes(',') ? lead.split(',')[0] : lead.split(/\s+/).at(-1) || ''
    return [lead + (names.length > 1 && lead ? ' et al.' : ''), year].filter(Boolean).join(', ')
  }
  if (style === 'reference')
    return [
      authors,
      year && `(${year})`,
      paper.title,
      paper.journal,
      paper.doi && `https://doi.org/${paper.doi}`,
    ]
      .filter(Boolean)
      .join('. ')
  if (style === 'latex') return `\\cite{${paper.key}}`
  problem('不支持的引用格式')
}

export class WindowsAgent {
  constructor(
    store,
    {
      approve,
      inspectPDF,
      now = () => Date.now(),
      processID = process.ppid,
      clientIdentity,
      beginSession,
      sessionActive,
      endSession,
    } = {},
  ) {
    this.store = store
    this.approve = approve ?? (async () => false)
    this.inspectPDF = inspectPDF ?? (async (...args) => (await import('./indexer.mjs')).inspectPDF(...args))
    this.now = now
    this.processID = processID
    this.clientIdentity = clientIdentity
    this.beginSession = beginSession ?? (() => '')
    this.sessionActive = sessionActive ?? (() => true)
    this.endSession = endSession ?? (() => {})
    this.grant = null
    this.approvedHashes = new Map()
    this.importedIDs = new Set()
    this.#prepare()
  }
  #prepare() {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_operations(operation_id TEXT PRIMARY KEY,kind TEXT NOT NULL,digest TEXT NOT NULL,response TEXT NOT NULL,created REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_changes(operation_id TEXT NOT NULL,id TEXT NOT NULL,before_year TEXT,after_year TEXT,before_version INTEGER,after_version INTEGER,source TEXT,client TEXT NOT NULL,undone INTEGER NOT NULL DEFAULT 0,undo_version INTEGER,created REAL NOT NULL,PRIMARY KEY(operation_id,id));`)
  }
  revoke() {
    if (this.grant?.session) this.endSession(this.grant.session)
    this.grant = null
    this.approvedHashes.clear()
    this.importedIDs.clear()
  }
  async request(args) {
    object(args)
    const op = text(args.op, 'Agent 操作', 64)
    if (op === 'authorize') return await this.#authorize(args)
    if (op === 'end') {
      this.revoke()
      return { ended: true }
    }
    if (op === 'search') return await this.#search(args)
    if (op === 'get') return await this.#get(args)
    if (['sections', 'read', 'evidence'].includes(op)) return await this.#evidence(op, args)
    if (op === 'fulltext') return await this.#fulltext(args)
    if (op === 'cite' || op === 'export') return await this.#cite(args, op === 'export')
    if (op === 'plan' || op === 'apply') return await this.#change(args, op === 'apply')
    if (op === 'audit' || op === 'undo') return await this.#history(args, op === 'undo')
    problem('不支持的 Agent 操作')
  }
  #members(project) {
    if (!this.store.db.prepare('SELECT 1 FROM projects WHERE name=?').get(project)) problem('授权项目已不存在')
    const members = new Set()
    for (const row of this.store.db.prepare('SELECT id,data FROM papers WHERE trashed=0').iterate()) {
      let data
      try {
        data = JSON.parse(row.data)
      } catch {
        problem('书目数据损坏')
      }
      if (data.projects?.includes(project)) members.add(row.id)
    }
    return members
  }
  async #authorize(args) {
    const project = text(args.project, '项目', 1000),
      declaredClient = typeof args.client === 'string' ? text(args.client, '客户端', 200) : '未声明',
      client = this.clientIdentity ?? declaredClient
    if (!Array.isArray(args.permissions)) problem('授权必须指定客户端、项目和权限')
    const permissions = new Set(args.permissions)
    if (
      !permissions.size ||
      permissions.size !== args.permissions.length ||
      [...permissions].some((value) => !PERMISSIONS.has(value))
    )
      problem('请求包含未知或空的权限')
    const members = this.#members(project)
    if (args.ids !== undefined && !Array.isArray(args.ids)) problem('授权文献标识无效')
    const ids = args.ids === undefined ? members : new Set(args.ids)
    if (
      (args.ids !== undefined && ids.size !== args.ids.length) ||
      (!ids.size && !permissions.has('import')) ||
      [...ids].some((id) => !UUID.test(id) || !members.has(id))
    )
      problem('授权文献不属于指定项目或标识无效')
    const sources = args.sources ?? [],
      pairs = args.merges ?? []
    if (
      !Array.isArray(sources) ||
      sources.length > 100 ||
      sources.reduce((total, value) => total + (typeof value === 'string' ? Buffer.byteLength(value) : 0), 0) >
        65536 ||
      new Set(sources).size !== sources.length ||
      sources.some((value) => !this.#validSource(value)) ||
      (sources.length === 0) === permissions.has('import')
    )
      problem('请明确指定收录文件')
    if (!Array.isArray(pairs) || pairs.length > 100 || (pairs.length === 0) === permissions.has('merge'))
      problem('请明确指定合并范围')
    const merges = pairs.map((value) => {
      object(value)
      const target = identifier(value.target),
        source = identifier(value.source)
      if (target === source || !ids.has(target) || !ids.has(source))
        problem('合并必须指定授权范围内的两条不同文献')
      return { target, source }
    })
    if (new Set(merges.map((value) => `${value.target}:${value.source}`)).size !== merges.length)
      problem('合并范围重复')
    const grant = {
      project,
      client,
      declaredClient,
      processID: this.processID,
      ids: [...ids].sort(),
      permissions: [...permissions].sort(),
      sources,
      merges,
      expires: this.now() + 600000,
      papers: [...ids].sort().map((id) => ({ id, title: this.#paper(id).title })),
    }
    if (!ids.size && !sources.length) problem('没有可授权的文献')
    if (!(await this.approve(structuredClone(grant)))) problem('用户未批准此 Agent 任务', 'DENIED')
    const approved = new Map()
    for (const source of sources) {
      try {
        approved.set(source, this.#source(source).hash)
      } catch {}
    }
    const currentMembers = this.#members(project)
    if (grant.expires <= this.now() || [...ids].some((id) => !currentMembers.has(id)))
      problem('授权范围已变化，请重新授权')
    grant.session = this.beginSession(grant)
    this.revoke()
    this.grant = grant
    this.approvedHashes = approved
    this.importedIDs.clear()
    return { project, ids: grant.ids, permissions: grant.permissions, expires: grant.expires / 1000 }
  }
  #validSource(value) {
    return (
      typeof value === 'string' &&
      path.isAbsolute(value) &&
      Buffer.byteLength(value) <= 4096 &&
      value.toLowerCase().endsWith('.pdf') &&
      !value.includes('\0')
    )
  }
  #source(source) {
    const selected = lstatSync(source)
    if (selected.size > 190 * 1024 * 1024 || !selected.isFile() || selected.isSymbolicLink())
      problem('收录文件不可用')
    const resolved = realpathSync(source),
      info = lstatSync(resolved)
    if (!info.isFile() || info.size > 190 * 1024 * 1024) problem('收录文件不可用')
    const relative = path.relative(this.store.root, resolved)
    if (
      relative === '' ||
      (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
    )
      problem('不能收录当前文献库内的文件')
    const bytes = readFileSync(resolved)
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || bytes.length > 190 * 1024 * 1024)
      problem('收录文件不可用')
    return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
  }
  #checkSession(grant) {
    if (grant !== this.grant) problem('Agent 授权已变化', 'EXPIRED')
    if (grant.expires <= this.now() || !this.sessionActive(grant.session)) {
      this.revoke()
      problem('Agent 授权已过期或已撤销', 'EXPIRED')
    }
  }
  #active(permission, ids = []) {
    const grant = this.grant
    if (!grant) problem('Agent 请求尚未授权', 'UNAUTHORIZED')
    this.#checkSession(grant)
    const members = this.#members(grant.project)
    if (grant.ids.some((id) => !members.has(id))) {
      this.revoke()
      problem('授权范围已变化，请重新授权')
    }
    if (ids.some((id) => !grant.ids.includes(id)) || (permission && !grant.permissions.includes(permission)))
      problem('Agent 请求超出授权范围', 'FORBIDDEN')
    return grant
  }
  #paper(id) {
    const row = this.store.db.prepare('SELECT * FROM papers WHERE id=? AND trashed=0').get(identifier(id))
    if (!row) problem('未找到这条文献')
    let data
    try {
      data = JSON.parse(row.data)
    } catch {
      problem('书目数据损坏')
    }
    return {
      ...data,
      id: row.id,
      hash: row.pages ? row.hash : '',
      key: row.key,
      pages: Number(row.pages),
      created: Number(row.created),
      version: Number(row.version),
      trashed: false,
    }
  }
  async #search(args) {
    const grant = this.#active('metadata'),
      query = String(args.query ?? '')
        .trim()
        .toLocaleLowerCase()
    if (Buffer.byteLength(query) > 512) problem('检索词过长')
    const cursor = Number(args.cursor ?? 0),
      limit = Math.min(100, Math.max(1, Number(args.limit ?? 20)))
    if (!Number.isSafeInteger(cursor) || cursor < 0) problem('检索游标无效')
    let papers = grant.ids
      .map((id) => this.#paper(id))
      .filter((paper) => {
        if (args.author && !paper.authors.toLocaleLowerCase().includes(String(args.author).toLocaleLowerCase()))
          return false
        if (args.year && paper.year !== args.year) return false
        if (args.tag && !paper.tags.includes(args.tag)) return false
        return (
          !query ||
          [paper.title, paper.authors, paper.year, paper.doi, paper.journal, paper.key]
            .join(' ')
            .toLocaleLowerCase()
            .includes(query)
        )
      })
    const matches = new Set(papers.map((paper) => paper.id))
    const links = new Map(
      this.store.db
        .prepare('SELECT source_id,target_id FROM paper_merges')
        .all()
        .map((row) => [row.source_id, row.target_id]),
    )
    papers = papers
      .filter(
        (paper) =>
          !(links.has(paper.id) && matches.has(links.get(paper.id)) && paper.key.toLocaleLowerCase() !== query),
      )
      .sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans') || a.id.localeCompare(b.id))
    const page = papers.slice(cursor, cursor + limit).map(metadata),
      result = { items: page }
    if (cursor + limit < papers.length) result.cursor = String(cursor + limit)
    return result
  }
  async #get(args) {
    const id = identifier(args.id)
    const grant = this.#active('metadata', [id])
    const result = metadata(this.#paper(id))
    const target = this.store.db
      .prepare('SELECT target_id FROM paper_merges WHERE source_id=?')
      .get(id)?.target_id
    if (target && grant.ids.includes(target)) result.mergedInto = target
    const aliases = this.store.db
      .prepare('SELECT source_id FROM paper_merges WHERE target_id=? ORDER BY source_id')
      .all(id)
      .map((value) => value.source_id)
      .filter((value) => grant.ids.includes(value))
    if (aliases.length) result.aliases = aliases
    return result
  }
  async #sections(paper, document) {
    const outline = await this.store.call('outline', { id: paper.id })
    if (!Array.isArray(outline)) problem('PDF 目录数据损坏')
    const source = outline.length ? 'outline' : 'heading'
    const raw = outline.length
      ? outline
      : document.pages.flatMap((page) =>
          (page.elements ?? []).flatMap((element, elementIndex) =>
            element.kind === 'section'
              ? [{ title: element.text, path: element.path ?? element.text, page: page.page, elementIndex }]
              : [],
          ),
        )
    const fold = (value) => String(value).normalize('NFKD').replace(/\p{M}/gu, '').trim().toLocaleLowerCase()
    const located = raw.map((value) => {
      const page = Number(value.page)
      let boundary
      let elementIndex = Number.isInteger(value.elementIndex) ? value.elementIndex : undefined
      if (elementIndex === undefined) {
        const pageData = document.pages.find((entry) => entry.page === page)
        const target = fold(value.title)
        const found = pageData?.elements?.findIndex((element) => fold(element.text) === target)
        if (found >= 0) elementIndex = found
        else if (pageData && value.startY !== undefined) {
          boundary = pageData.elements.findIndex((element) =>
            element.boxes.some((box) => box[1] + box[3] >= value.startY),
          )
          // Bookmarks often have different labels from the printed subsection.
          if (boundary >= 0)
            elementIndex = pageData.elements[boundary].kind === 'section' ? boundary : boundary - 1
        }
      }
      return { ...value, page, elementIndex, boundary: boundary >= 0 ? boundary : undefined }
    })
    located.sort((a, b) => a.page - b.page)
    const sections = located.map((value, index) => {
      const next = located[index + 1]
      const nextLocated = Number.isInteger(next?.elementIndex)
      const samePageUnknownEnd = next && next.page === value.page && !nextLocated
      return {
        title: String(value.title),
        path: Array.isArray(value.path) ? value.path : String(value.path || value.title).split(' > '),
        page: value.page,
        endPage: Math.max(value.page, Number(next ? (nextLocated ? next.page : next.page - 1) : paper.pages)),
        startElement: value.elementIndex,
        endElement: samePageUnknownEnd ? (value.elementIndex ?? 0) : (next?.boundary ?? next?.elementIndex),
        level: Array.isArray(value.path)
          ? value.path.length
          : String(value.path || value.title).split(' > ').length,
        source,
      }
    })
    return sections.filter(
      (value) => value.title && Number.isInteger(value.page) && value.page > 0 && value.page <= paper.pages,
    )
  }
  #coverage(paper, first = 1, last = paper.pages) {
    const rows = new Map(
      this.store.db
        .prepare('SELECT page,status FROM win_pages WHERE id=? AND hash=? AND parser>=?')
        .all(paper.id, paper.hash, INDEX_VERSION)
        .map((row) => [row.page, row.status]),
    )
    const missing = [],
      unavailable = []
    let indexedPages = 0
    for (let page = first; page <= last; page++)
      rows.get(page) === 'done'
        ? indexedPages++
        : ['partial', 'error'].includes(rows.get(page))
          ? unavailable.push(page)
          : missing.push(page)
    return { indexedPages, missing, unavailable, incomplete: !!(missing.length || unavailable.length) }
  }
  async #ensurePages(paper, permission, pages) {
    const check = () => {
      this.#active(permission, [paper.id])
      if (this.store.db.prepare('SELECT hash FROM papers WHERE id=?').get(paper.id)?.hash !== paper.hash)
        problem('附件版本已变化，请重试')
    }
    check()
    let attachment
    try {
      attachment = this.store.attachment(paper.id, !pages.length)
    } catch (error) {
      if (!['HASH_MISMATCH', 'NOT_FOUND', 'ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error
      return {
        state: 'unavailable',
        incomplete: true,
        error: '附件不可用',
        missing: [],
        unavailable: Array.from({ length: paper.pages }, (_, i) => i + 1),
      }
    }
    if (!pages.length) return
    const { indexPages } = await import('./indexer.mjs')
    await indexPages(this.store, paper, pages, attachment.bytes, check)
    check()
  }

  async #evidence(op, args) {
    const id = identifier(args.id)
    this.#active('evidence', [id])
    const paper = this.#paper(id)
    const base = {
      paper: metadata(paper),
      attachment: { id, key: paper.key, hash: paper.hash },
      id,
      key: paper.key,
      hash: paper.hash,
      version: paper.version,
    }
    if (!paper.pages)
      return {
        ...base,
        state: 'unavailable',
        incomplete: true,
        error: '尚未添加 PDF',
        hits: [],
        paragraphs: [],
        sections: [],
        blocks: [],
      }

    const fold = (v) => v.normalize('NFKD').replace(/\p{M}/gu, '').trim().toLocaleLowerCase()
    const query = op === 'evidence' ? text(args.query, '证据检索词', 512) : ''
    if (op === 'evidence' && !query) problem('证据检索词不能为空')
    const requested =
      op !== 'sections' && args.section !== undefined ? fold(text(args.section, '章节', 1000)) : undefined
    const byPage = op === 'read' && requested === undefined
    if (byPage && (!Number.isInteger(args.page) || args.page < 1 || args.page > paper.pages))
      problem('缺少或无法识别页码')
    if (
      op === 'read' &&
      args.paragraph !== undefined &&
      (!Number.isInteger(args.paragraph) || args.paragraph < 1)
    )
      problem('段落编号无效')
    const match = (sections) =>
      sections.find((s) => fold(s.title) === requested || fold(s.path.join(' > ')) === requested)
    const cursor = (section) => {
      const page = args.cursor === undefined ? section.page : Number(args.cursor)
      if (!Number.isInteger(page) || page < section.page || page > section.endPage) problem('章节游标无效')
      return page
    }

    // An explicit page or known section takes priority over the start of the paper.
    let first = byPage ? args.page : 1,
      last = byPage ? args.page : paper.pages
    if (requested !== undefined) {
      const known = match(await this.#sections(paper, this.store.document(id)))
      if (known) {
        first = op === 'read' ? cursor(known) : known.page
        last = op === 'read' ? Math.min(first + 1, known.endPage) : known.endPage
      }
    }
    const failure = await this.#ensurePages(
      paper,
      'evidence',
      this.#coverage(paper, first, last).missing.slice(0, 2),
    )
    if (failure) return { ...base, ...failure, hits: [], sections: [], paragraphs: [], blocks: [] }
    const document = this.store.document(id)
    const sections = await this.#sections(paper, document)
    this.#active('evidence', [id])
    const coverage = this.#coverage(paper)
    const emptyState = (status) =>
      status.missing.length ? 'unrecognized' : status.unavailable.length ? 'unavailable' : 'missing'
    if (op === 'sections')
      return {
        ...base,
        sections: sections.map(({ startElement, endElement, ...value }) => ({
          ...value,
          id,
          key: paper.key,
          hash: paper.hash,
          version: paper.version,
          url: link(paper, value.page),
        })),
        ...coverage,
        state: sections.length ? 'ready' : emptyState(coverage),
      }
    const section = requested === undefined ? undefined : match(sections)
    if (requested !== undefined && !section)
      return {
        ...base,
        query,
        hits: [],
        paragraphs: [],
        blocks: [],
        section: [],
        ...coverage,
        state: emptyState(coverage),
      }

    const sectionAt = (page, index) =>
      sections.findLast((s) => s.page < page || (s.page === page && (s.startElement ?? 0) <= index))?.path ?? []
    const paragraphs = (data) => {
      const { page, elements, blocks } = data
      const start =
        section && page === section.page
          ? section.startElement === undefined
            ? 0
            : section.startElement + 1
          : 0
      const end =
        section && page === section.endPage ? (section.endElement ?? elements.length) : elements.length
      const uncertain = new Set(
        blocks
          .filter((b) => !b.corrected && (b.confidence ?? (b.ocr ? 0 : 1)) < 0.8)
          .map((b) => b.box.join(',')),
      )
      const result = []
      for (let i = start; i < end; i++) {
        const element = elements[i]
        if (section && element.kind === 'section') break
        if (element.kind !== 'paragraph') continue
        const boxes = element.boxes.some((b) => uncertain.has(b.join(','))) ? undefined : element.boxes
        result.push({
          id,
          key: paper.key,
          hash: paper.hash,
          version: paper.version,
          page,
          section: section?.path ?? sectionAt(page, i),
          text: element.text,
          boxes,
          url: link(paper, page, boxes?.[0]),
        })
      }
      return result
    }
    if (op === 'read') {
      const page = section ? cursor(section) : args.page
      const end = section ? Math.min(page + 1, section.endPage) : page
      const window = document.pages.filter((data) => data.page >= page && data.page <= end)
      const status = this.#coverage(paper, section?.page ?? page, section?.endPage ?? page)
      const selected = window
        .flatMap(paragraphs)
        .map((item, i) => ({ ...item, number: i + 1 }))
        .filter((item) => args.paragraph === undefined || args.paragraph === item.number)
      const ready = selected.length || (!section && args.paragraph === undefined && window.length)
      return {
        ...base,
        ...status,
        page,
        section: section?.path ?? selected[0]?.section ?? sectionAt(page, 0),
        url: link(paper, page),
        ocr: window.some((data) => data.ocr),
        blocks: section || args.paragraph !== undefined ? [] : (window[0]?.blocks ?? []),
        paragraphs: selected,
        state: ready ? 'ready' : emptyState(status),
        pending: !!status.missing.length,
        ...(section && end < section.endPage ? { continuation: String(end + 1) } : {}),
      }
    }
    if (!section) {
      const search = await this.store.call('search', { id, query, details: true })
      const rows = search.items
      this.#active('evidence', [id])
      const hits = rows.slice(0, 20).map((row) => {
        const data = document.pages.find((p) => p.page === row.page)
        const index = data?.elements.findIndex((e) =>
          e.boxes.some((b) => row.box && b[1] <= row.box[1] && b[1] + b[3] >= row.box[1]),
        )
        return {
          ...row,
          key: paper.key,
          version: paper.version,
          section: sectionAt(row.page, index >= 0 ? index : 0),
          url: link(paper, row.page, row.box),
        }
      })
      return {
        ...base,
        query,
        hits,
        section: [],
        ...coverage,
        truncated: search.truncated || rows.length > 20,
        state: hits.length ? 'ready' : emptyState(coverage),
      }
    }
    const scoped = this.#coverage(paper, section.page, section.endPage)
    const needle = fold(query)
    const hits = []
    for (const data of document.pages) {
      if (section && (data.page < section.page || data.page > section.endPage)) continue
      for (const item of paragraphs(data)) {
        if (!fold(item.text).includes(needle)) continue
        hits.push({ ...item, box: item.boxes?.[0], ocr: data.ocr })
        if (hits.length === 21) break
      }
      if (hits.length === 21) break
    }
    const truncated = hits.length > 20
    return {
      ...base,
      query,
      hits: hits.slice(0, 20),
      section: section?.path ?? [],
      ...scoped,
      truncated,
      state: hits.length ? 'ready' : emptyState(scoped),
    }
  }
  async #fulltext(args) {
    const id = identifier(args.id)
    this.#active('fulltext', [id])
    const paper = this.#paper(id)
    if (!paper.pages)
      return {
        paper: metadata(paper),
        id,
        key: paper.key,
        hash: '',
        state: 'unavailable',
        incomplete: true,
        error: '尚未添加 PDF',
        markdown: '',
        pages: [],
        missing: [],
      }
    const failure = await this.#ensurePages(paper, 'fulltext', this.#coverage(paper).missing)
    if (failure)
      return {
        ...failure,
        paper: metadata(paper),
        id,
        key: paper.key,
        hash: paper.hash,
        markdown: '',
        pages: [],
      }
    this.#active('fulltext', [id])
    const document = this.store.document(id)
    const coverage = this.#coverage(paper)
    return {
      ...document,
      paper: metadata(paper),
      missing: coverage.missing,
      unavailable: coverage.unavailable,
      indexedPages: coverage.indexedPages,
      state: coverage.missing.length ? 'unrecognized' : coverage.unavailable.length ? 'unavailable' : 'ready',
      incomplete: coverage.incomplete,
    }
  }
  async #cite(args, exported) {
    if (!Array.isArray(args.ids) || !args.ids.length || new Set(args.ids).size !== args.ids.length)
      problem('请先选择文献')
    const ids = args.ids.map(identifier),
      grant = this.#active('', ids),
      style = args.style ?? (grant.permissions.includes('bib') ? 'bibtex' : 'key')
    if (exported || style === 'bibtex' || style === 'biblatex') {
      this.#active('bib', ids)
      return { bib: await this.store.call('bib', { ids, format: style }) }
    }
    this.#active('metadata', ids)
    return {
      items: ids.map((id) => {
        const paper = this.#paper(id)
        return { id, key: paper.key, ...(style === 'key' ? {} : { text: citation(paper, style) }) }
      }),
    }
  }
  #operationID(args) {
    const id = text(args.operationID, '操作编号', 200)
    if (!id) problem('操作编号无效')
    return id
  }
  #items(args) {
    if (!Array.isArray(args.items) || !args.items.length || args.items.length > 100)
      problem('变更清单需包含 1 至 100 项')
    return args.items.map(object)
  }
  async #change(args, apply) {
    const kind = args.kind ?? 'year',
      operationID = this.#operationID(args),
      items = this.#items(args)
    if (!['year', 'import', 'merge'].includes(kind)) problem('缺少变更类型')
    const grant = this.#active(kind)
    this.#checkHistoryScope(kind, items, grant)
    const requestDigest = digest({ kind, project: grant.project, items })
    if (apply) {
      const prior = this.store.db
        .prepare('SELECT digest,response FROM agent_operations WHERE operation_id=?')
        .get(operationID)
      if (prior) {
        if (prior.digest !== requestDigest) problem('操作编号已用于不同内容')
        const response = JSON.parse(prior.response)
        if (kind === 'import')
          for (const item of response.items)
            if (item.id && !this.importedIDs.has(item.id) && !grant.ids.includes(item.id))
              problem('查看历史收录需授权已收录的文献')
        return {
          operationID: response.operationID,
          ...(response.kind ? { kind: response.kind, project: response.project } : {}),
          items: response.items,
        }
      }
    }
    const atomic = apply
    const created = []
    if (atomic) this.store.db.exec('BEGIN IMMEDIATE')
    try {
      if (atomic) this.#active(kind)
      let results
      if (kind === 'year') results = await this.#years(items, apply, operationID, grant)
      else if (kind === 'import') results = await this.#imports(items, apply, grant, created)
      else results = await this.#merges(items, apply, operationID, grant)
      const response = {
        operationID,
        ...(kind === 'year' ? {} : { kind, project: grant.project }),
        items: results,
      }
      if (apply)
        this.store.db
          .prepare('INSERT INTO agent_operations(operation_id,kind,digest,response,created) VALUES(?,?,?,?,?)')
          .run(
            operationID,
            kind,
            requestDigest,
            JSON.stringify({
              ...response,
              project: grant.project,
              request: items,
              client: grant.client,
              processID: grant.processID,
            }),
            this.now() / 1000,
          )
      this.#checkSession(grant)
      if (atomic) this.store.db.exec('COMMIT')
      return response
    } catch (error) {
      if (atomic)
        try {
          this.store.db.exec('ROLLBACK')
        } catch {}
      for (const id of created) {
        this.importedIDs.delete(id)
        rmSync(path.join(this.store.files, id + '.pdf'), { force: true })
      }
      throw error
    }
  }
  async #years(items, apply, operationID, grant) {
    const results = []
    for (const item of items) {
      const id = identifier(item.id),
        version = Number(item.version),
        year = text(item.year, '年份', 20),
        source = text(item.source, '年份来源', 1000)
      this.#active('year', [id])
      if (!/^\d{4}$/.test(year) || !Number.isInteger(version) || version < 1 || !source) problem('年份变更无效')
      const paper = this.#paper(id)
      if (paper.version !== version) {
        results.push({ id, status: 'conflict', expectedVersion: version, currentVersion: paper.version })
        continue
      }
      if (paper.year) {
        results.push({ id, status: 'protected', version })
        continue
      }
      if (!apply) {
        results.push({ id, status: 'ready', version, year, source })
        continue
      }
      const saved = await this.store.call('save', { paper: { ...paper, year } }, 'agent:' + grant.client)
      this.store.db
        .prepare(
          'INSERT INTO agent_changes(operation_id,id,before_year,after_year,before_version,after_version,source,client,undone,created) VALUES(?,?,?,?,?,?,?,?,0,?)',
        )
        .run(operationID, id, '', year, version, saved.version, source, grant.client, this.now() / 1000)
      results.push({ id, status: 'applied', version: saved.version, year, source })
    }
    return results
  }
  async #imports(items, apply, grant, created) {
    const used = new Set(),
      hashes = new Set(),
      keys = new Set(),
      results = []
    for (const item of items) {
      this.#active('import')
      const source = text(item.source, '来源', 4096)
      if (
        used.has(source) ||
        !grant.sources.includes(source) ||
        Object.keys(item).some((key) => !['source', 'hash'].includes(key))
      )
        problem('收录来源未授权或摘要无效')
      used.add(source)
      let entry = { source, status: 'unavailable' },
        file
      try {
        file = this.#source(source)
      } catch {
        results.push(entry)
        continue
      }
      const approved = this.approvedHashes.get(source)
      if (!approved || file.hash !== approved || (item.hash && String(item.hash).toLowerCase() !== approved)) {
        entry.status = 'conflict'
        results.push(entry)
        continue
      }
      entry.hash = approved
      if (hashes.has(approved) || this.store.db.prepare('SELECT 1 FROM papers WHERE hash=?').get(approved)) {
        entry.status = 'duplicate'
        results.push(entry)
        continue
      }
      hashes.add(approved)
      const inspected = await this.inspectPDF(source, file.bytes, apply)
      this.#active('import')
      if (!inspected || !Number.isInteger(inspected.pages) || inspected.pages < 1) {
        results.push(entry)
        continue
      }
      entry = {
        ...entry,
        key: this.store.citationKey(inspected.metadata ?? {}, approved, keys),
        pages: inspected.pages,
        fields: metadata(inspected.metadata ?? {}),
        fieldSources: inspected.fieldSources ?? {},
        status: 'ready',
      }
      keys.add(entry.key)
      if (apply) {
        const report = await this.store.call(
          'importPDF',
          {
            name: path.basename(source),
            bytes: file.bytes.toString('base64'),
            pages: inspected.pages,
            project: grant.project,
            thumbnail: inspected.thumbnail,
            metadata: inspected.metadata ?? {},
          },
          'agent:' + grant.client,
        )
        if (!report.added) entry.status = 'duplicate'
        else {
          entry.id = report.id
          entry.key = report.paper.key
          entry.version = 1
          entry.status = 'added'
          this.importedIDs.add(report.id)
          created.push(report.id)
          if (inspected.items?.length)
            await this.store.call('indexOutline', { id: report.id, hash: approved, items: inspected.items })
        }
      }
      results.push(entry)
    }
    return results
  }
  async #merges(items, apply, operationID, grant) {
    const used = new Set(),
      results = []
    for (const item of items) {
      this.#checkSession(grant)
      const source = identifier(item.source),
        target = identifier(item.target),
        tv = Number(item.targetVersion),
        sv = Number(item.sourceVersion)
      if (
        used.has(source) ||
        used.has(target) ||
        !grant.merges.some((pair) => pair.source === source && pair.target === target) ||
        Object.keys(item).length !== 4
      )
        problem('合并方向未授权、文献重复或预期版本无效')
      used.add(source)
      used.add(target)
      const original = this.#paper(source),
        primary = this.#paper(target)
      const fields = ['title', 'doi', 'authors', 'year', 'journal'].flatMap((field) =>
        primary[field] === original[field]
          ? []
          : [
              {
                field,
                before: primary[field] || '',
                source: original[field] || '',
                action:
                  !primary[field] && original[field] && ['authors', 'year', 'journal'].includes(field)
                    ? 'fill'
                    : 'keep',
              },
            ],
      )
      const result = {
        ...item,
        sourceKey: original.key,
        targetKey: primary.key,
        attachments: [primary, original].map((paper) => ({
          id: paper.id,
          hash: paper.hash,
          pages: paper.pages,
          marks: paper.marks.length,
        })),
        fields,
        currentTargetVersion: primary.version,
        currentSourceVersion: original.version,
      }
      if (
        primary.version !== tv ||
        original.version !== sv ||
        this.store.db
          .prepare('SELECT 1 FROM paper_merges WHERE source_id IN (?,?) OR target_id=?')
          .get(source, target, source) ||
        this.store.db.prepare('SELECT 1 FROM drafts WHERE id IN (?,?)').get(source, target)
      ) {
        result.status = 'conflict'
        results.push(result)
        continue
      }
      if (!DOI.test(primary.doi) || primary.doi.toLowerCase() !== original.doi.toLowerCase()) {
        result.status = 'candidate'
        results.push(result)
        continue
      }
      result.status = 'ready'
      if (apply) {
        let changed = { ...primary }
        for (const field of fields) if (field.action === 'fill') changed[field.field] = field.source
        const actor = 'agent:' + grant.client,
          savedTarget = await this.store.call('save', { paper: changed }, actor)
        this.#checkSession(grant)
        const savedSource = await this.store.call('save', { paper: original }, actor)
        this.store.db
          .prepare(
            'INSERT INTO paper_merges(source_id,target_id,source_key,target_key,operation_id) VALUES(?,?,?,?,?)',
          )
          .run(source, target, original.key, primary.key, operationID)
        result.afterTargetVersion = savedTarget.version
        result.afterSourceVersion = savedSource.version
        result.status = 'merged'
      }
      results.push(result)
    }
    return results
  }
  #checkHistoryScope(kind, items, grant) {
    if (kind === 'year')
      this.#active(
        'year',
        items.map((item) => identifier(item.id)),
      )
    if (
      kind === 'import' &&
      items.some((item) => typeof item.source !== 'string' || !grant.sources.includes(item.source))
    )
      problem('查看历史收录需授权原文件')
    if (
      kind === 'merge' &&
      items.some(
        (item) => !grant.merges.some((pair) => pair.source === item.source && pair.target === item.target),
      )
    )
      problem('查看合并记录需授权原方向')
  }
  async #history(args, undo) {
    const operationID = this.#operationID(args),
      row = this.store.db.prepare('SELECT * FROM agent_operations WHERE operation_id=?').get(operationID)
    if (!row) problem('操作编号不可用')
    const record = JSON.parse(row.response),
      kind = row.kind,
      grant = this.#active(kind)
    if (record.project && record.project !== grant.project) problem('操作编号不可用')
    if (
      !Array.isArray(record.request) ||
      !Array.isArray(record.items) ||
      record.request.length !== record.items.length
    )
      problem('审计记录损坏')
    this.#checkHistoryScope(kind, record.request, grant)
    if (kind === 'import')
      for (const item of record.items)
        if (item.id && !this.importedIDs.has(item.id) && !grant.ids.includes(item.id))
          problem('查看历史收录需授权已收录的文献')
    const atomic = undo
    if (atomic) this.store.db.exec('BEGIN IMMEDIATE')
    try {
      if (atomic) this.#active(kind)
      const output = []
      const reversed = record.reversed ?? {}
      for (const item of record.items) {
        this.#checkSession(grant)
        const result = { ...item }
        const key = kind === 'year' ? item.id : item.source
        if (reversed[key]) result.undo = reversed[key]
        if (undo && reversed[key]) result.status = 'already-undone'
        else if (undo) {
          result.status = await this.#reverse(kind, item, operationID, grant)
          if (result.status === 'undone') reversed[key] = { at: this.now() / 1000, client: grant.client }
        }
        output.push(result)
      }
      if (undo) {
        record.reversed = reversed
        this.store.db
          .prepare('UPDATE agent_operations SET response=? WHERE operation_id=?')
          .run(JSON.stringify(record), operationID)
      }
      this.#checkSession(grant)
      if (atomic) this.store.db.exec('COMMIT')
      return {
        operationID,
        kind,
        project: grant.project,
        items: output,
        created: row.created,
        client: record.client,
      }
    } catch (error) {
      if (atomic)
        try {
          this.store.db.exec('ROLLBACK')
        } catch {}
      throw error
    }
  }
  async #reverse(kind, item, operationID, grant) {
    if (kind === 'year') {
      const change = this.store.db
        .prepare('SELECT * FROM agent_changes WHERE operation_id=? AND id=?')
        .get(operationID, item.id)
      if (!change) return 'skipped'
      if (change.undone) return 'already-undone'
      const paper = this.#paper(item.id)
      if (paper.version !== change.after_version || paper.year !== change.after_year) return 'conflict'
      const saved = await this.store.call(
        'save',
        { paper: { ...paper, year: change.before_year } },
        'agent:' + grant.client,
      )
      this.store.db
        .prepare('UPDATE agent_changes SET undone=1,undo_version=? WHERE operation_id=? AND id=?')
        .run(saved.version, operationID, item.id)
      return 'undone'
    }
    if (kind === 'import' && item.status === 'added') {
      if (!this.importedIDs.has(item.id) && !grant.ids.includes(item.id))
        problem('查看历史收录需授权已收录的文献')
      const row = this.store.db.prepare('SELECT version,hash,trashed FROM papers WHERE id=?').get(item.id)
      if (!row || row.hash !== item.hash) return 'conflict'
      if (row.trashed) return row.version === item.version + 1 ? 'already-undone' : 'conflict'
      const paper = this.#paper(item.id)
      if (paper.version !== item.version) return 'conflict'
      await this.store.call('save', { paper: { ...paper, trashed: true } }, 'agent:' + grant.client)
      return 'undone'
    }
    if (kind === 'merge' && item.status === 'merged') {
      const target = this.#paper(item.target),
        source = this.#paper(item.source)
      if (target.version !== item.afterTargetVersion || source.version !== item.afterSourceVersion)
        return 'conflict'
      const removed = this.store.db
        .prepare('DELETE FROM paper_merges WHERE source_id=? AND target_id=? AND operation_id=?')
        .run(item.source, item.target, operationID)
      if (!removed.changes) return 'conflict'
      const restored = { ...target }
      for (const field of item.fields)
        if (field.action === 'fill' && !field.before && restored[field.field] === field.source)
          restored[field.field] = ''
      const actor = 'agent:' + grant.client
      await this.store.call('save', { paper: restored }, actor)
      this.#checkSession(grant)
      await this.store.call('save', { paper: source }, actor)
      return 'undone'
    }
    return 'skipped'
  }
}

export default WindowsAgent
