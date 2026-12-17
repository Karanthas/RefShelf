import { DatabaseSync, backup as backupDatabase } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// v3 did not distinguish a mixed page with failed OCR from a fully indexed page.
export const INDEX_VERSION = 4
const MAX_PDF_BYTES = 192 * 1024 * 1024
function fail(message, code = 'STORE_ERROR') {
  const error = new Error(message)
  error.code = code
  throw error
}
function object(value, message = '参数无效') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(message, 'INVALID_ARGUMENT')
  return value
}
function clean(value, maximum = 10000) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > maximum)
    fail('文本字段无效', 'INVALID_ARGUMENT')
  return value.trim()
}
function parse(value, fallback) {
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}
function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
function isInside(root, path) {
  const rel = relative(root, resolve(path))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
function uuid(value) {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
    fail('条目标识无效', 'INVALID_ARGUMENT')
  return value
}
function strings(value, field, maximum = 1000) {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    value.some((v) => typeof v !== 'string' || v.includes('\0'))
  )
    fail(`${field} 字段无效`, 'INVALID_ARGUMENT')
  return [...new Set(value.map((v) => v.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b))
}
function validBox(box) {
  return (
    Array.isArray(box) &&
    box.length === 4 &&
    box.every(Number.isFinite) &&
    box[0] >= 0 &&
    box[1] >= 0 &&
    box[2] > 0 &&
    box[3] > 0 &&
    box[0] + box[2] <= 1.0001 &&
    box[1] + box[3] <= 1.0001
  )
}
// Keep both exports and the local evidence API on the same corrected reading order.
function structuredElements(blocks) {
  const result = []
  let bottom
  for (const { text, box } of blocks) {
    const caption = /^(?:fig(?:ure)?\.?|table|图|表)\s*\d/i.test(text)
    const heading =
      text.length <= 120 &&
      (/^(?:\d+(?:\.\d+)*[.)]?\s+|[一二三四五六七八九十]+[、.]\s*)\S/.test(text) ||
        (/^[^a-z]+$/.test(text) && text.replace(/[^A-Z]/g, '').length >= 4))
    const kind = caption ? 'caption' : heading ? 'section' : 'paragraph'
    const previous = result.at(-1)
    if (kind === 'paragraph' && previous?.kind === kind && Math.abs(box[1] - bottom) <= 0.035) {
      previous.text += ' ' + text
      previous.boxes.push(box)
    } else {
      result.push({ kind, text, boxes: [box] })
    }
    bottom = box[1] + box[3]
  }
  return result
}
function pdfBytes(value) {
  if (
    typeof value !== 'string' ||
    value.length > Math.ceil(MAX_PDF_BYTES / 3) * 4 + 8 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  )
    fail('PDF 数据无效', 'INVALID_PDF')
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.length > MAX_PDF_BYTES || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')))
    fail('这不是有效的 PDF', 'INVALID_PDF')
  return bytes
}
function validateMarks(value, hash, pages) {
  if (!Array.isArray(value) || value.length > 100000) fail('批注字段无效', 'INVALID_ARGUMENT')
  const ids = new Set(),
    segment = (s) =>
      s &&
      Number.isInteger(s.page) &&
      s.page > 0 &&
      s.page <= pages &&
      typeof s.text === 'string' &&
      Array.isArray(s.boxes) &&
      s.boxes.every(validBox)
  for (const mark of value) {
    if (
      !mark ||
      typeof mark.id !== 'string' ||
      !mark.id ||
      ids.has(mark.id) ||
      mark.hash !== hash ||
      typeof mark.note !== 'string' ||
      typeof mark.translation !== 'string' ||
      !segment(mark) ||
      (mark.segments !== undefined && (!Array.isArray(mark.segments) || !mark.segments.every(segment)))
    )
      fail('批注与附件或页码不匹配', 'INVALID_MARK')
    ids.add(mark.id)
  }
  return value
}
function asciiLetters(value) {
  return [...String(value ?? '')]
    .filter((character) => /[A-Za-z]/.test(character))
    .join('')
    .slice(0, 20)
}
function baseKey(metadata, hash = '') {
  const author =
    String(metadata.authors ?? '')
      .split(';')[0]
      .split(',')[0]
      .trim()
      .split(/\s+/)
      .at(-1) || ''
  const stem = asciiLetters(author) || asciiLetters(metadata.title)
  return (stem || `ref${hash.slice(0, 8)}`) + String(metadata.year ?? '')
}

// Only a first desktop launch can create a new default library.
export function libraryPath(base, firstLaunch = false) {
  let settings
  try {
    settings = JSON.parse(readFileSync(join(base, 'Preferences', 'host.json'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') fail('无法读取上次打开的文献库，请重新打开', 'INVALID_PREFERENCES')
    const fallback = join(base, 'Library')
    if (firstLaunch) return fallback
    settings = { library: fallback }
  }
  const root = settings?.library
  if (typeof root !== 'string' || !isAbsolute(root) || !existsSync(join(root, 'library.sqlite')))
    fail('请先在 RefShelf 中打开文献库', 'MISSING_LIBRARY')
  return root
}

export class Store {
  constructor(root) {
    if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0'))
      fail('文献库路径无效', 'INVALID_ARGUMENT')
    mkdirSync(root, { recursive: true })
    this.root = realpathSync(root)
    this.files = join(this.root, 'files')
    mkdirSync(this.files, { recursive: true })
    if (!statSync(this.root).isDirectory() || realpathSync(this.files) !== this.files)
      fail('文献库目录无效', 'UNSAFE_PATH')
    const dbFile = join(this.root, 'library.sqlite')
    if (existsSync(dbFile) && !lstatSync(dbFile).isFile()) fail('文献库文件无效', 'UNSAFE_PATH')
    this.db = new DatabaseSync(dbFile, { timeout: 3000 })
    this.closed = false
    try {
      this.#prepare()
    } catch (error) {
      this.db.close()
      this.closed = true
      throw error
    }
  }
  #prepare() {
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF')
    const version = Number(this.db.prepare('PRAGMA user_version').get().user_version)
    if (![0, 1].includes(version)) fail('请用兼容此文献库的版本打开', 'INCOMPATIBLE_LIBRARY')
    if (version === 0) {
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get())
        fail('这不是空文献库', 'INCOMPATIBLE_LIBRARY')
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE papers(id TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL,key TEXT UNIQUE NOT NULL,pages INTEGER NOT NULL,created REAL NOT NULL,version INTEGER NOT NULL,trashed INTEGER NOT NULL,data TEXT NOT NULL,source TEXT NOT NULL,actor TEXT NOT NULL DEFAULT 'desktop');
        CREATE TABLE projects(name TEXT PRIMARY KEY,actor TEXT NOT NULL DEFAULT 'desktop'); PRAGMA user_version=1; COMMIT;`)
    }
    const paperColumns = new Set(
      this.db
        .prepare('PRAGMA table_info(papers)')
        .all()
        .map((row) => row.name),
    )
    const projectColumns = new Set(
      this.db
        .prepare('PRAGMA table_info(projects)')
        .all()
        .map((row) => row.name),
    )
    if (
      !['id', 'hash', 'key', 'pages', 'created', 'version', 'trashed', 'data', 'source', 'actor'].every(
        (name) => paperColumns.has(name),
      ) ||
      !['name', 'actor'].every((name) => projectColumns.has(name))
    )
      fail('文献库格式不兼容', 'INCOMPATIBLE_LIBRARY')
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS drafts(token TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES papers(id),proposal TEXT NOT NULL,created REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_merges(source_id TEXT PRIMARY KEY REFERENCES papers(id),target_id TEXT NOT NULL REFERENCES papers(id),source_key TEXT NOT NULL,target_key TEXT NOT NULL,operation_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reference_queue(token TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reference_keys(id TEXT PRIMARY KEY REFERENCES papers(id),original TEXT NOT NULL,proposed TEXT NOT NULL,actor TEXT NOT NULL,created REAL NOT NULL,version INTEGER NOT NULL,undo_version INTEGER,undone REAL);
      CREATE TABLE IF NOT EXISTS positions(id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS win_pages(id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,page INTEGER NOT NULL,hash TEXT NOT NULL,status TEXT NOT NULL,ocr INTEGER NOT NULL,error TEXT,updated REAL NOT NULL,parser INTEGER NOT NULL DEFAULT 2,PRIMARY KEY(id,page));
      CREATE TABLE IF NOT EXISTS win_blocks(block_id INTEGER PRIMARY KEY,id TEXT NOT NULL,page INTEGER NOT NULL,ordinal INTEGER NOT NULL,text TEXT NOT NULL,raw_text TEXT NOT NULL,box TEXT NOT NULL,confidence REAL,words TEXT NOT NULL,ocr INTEGER NOT NULL,corrected INTEGER NOT NULL DEFAULT 0,UNIQUE(id,page,ordinal),FOREIGN KEY(id,page) REFERENCES win_pages(id,page) ON DELETE CASCADE);
      CREATE VIRTUAL TABLE IF NOT EXISTS win_text USING fts5(text,content='win_blocks',content_rowid='block_id',tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS win_insert AFTER INSERT ON win_blocks BEGIN
        INSERT INTO win_text(rowid,text) VALUES(new.block_id,new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS win_delete AFTER DELETE ON win_blocks BEGIN
        INSERT INTO win_text(win_text,rowid,text) VALUES('delete',old.block_id,old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS win_correct AFTER UPDATE OF text ON win_blocks BEGIN
        INSERT INTO win_text(win_text,rowid,text) VALUES('delete',old.block_id,old.text);
        INSERT INTO win_text(rowid,text) VALUES(new.block_id,new.text);
      END;
      CREATE TABLE IF NOT EXISTS thumbnails(id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,hash TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS store_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      INSERT OR IGNORE INTO store_settings(key,value) VALUES('paused','0');`)
    // Older entries stay readable until the same page has been refreshed successfully.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('win_pages') WHERE name='parser'").get()) {
      this.#transaction(() => {
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('win_pages') WHERE name='parser'").get())
          this.db.exec('ALTER TABLE win_pages ADD COLUMN parser INTEGER NOT NULL DEFAULT 2')
      })
    }
  }
  #open() {
    if (this.closed) fail('文献库已关闭', 'STORE_CLOSED')
  }
  #transaction(action) {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT store_write' : 'BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec(nested ? 'RELEASE store_write' : 'COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec(nested ? 'ROLLBACK TO store_write; RELEASE store_write' : 'ROLLBACK')
      } catch {}
      throw error
    }
  }
  #row(id) {
    const row = this.db.prepare('SELECT * FROM papers WHERE id=?').get(uuid(id))
    if (!row) fail('未找到这条文献', 'NOT_FOUND')
    return row
  }
  #paper(row) {
    const data = parse(row.data, null)
    if (!data || typeof data !== 'object') fail('书目数据损坏', 'CORRUPT_LIBRARY')
    return {
      ...data,
      id: row.id,
      hash: row.pages === 0 ? '' : row.hash,
      key: row.key,
      pages: Number(row.pages),
      created: Number(row.created),
      version: Number(row.version),
      trashed: !!row.trashed,
    }
  }
  #snapshot() {
    const papers = this.db
      .prepare('SELECT * FROM papers ORDER BY created DESC,id')
      .all()
      .map((row) => this.#paper(row))
    const drafts = this.db.prepare('SELECT token,id,proposal FROM drafts ORDER BY created').all()
    const merges = this.db.prepare('SELECT source_id,target_id FROM paper_merges').all(),
      aliases = new Map()
    for (const merge of merges) {
      const source = String(merge.source_id),
        target = String(merge.target_id),
        paper = papers.find((p) => p.id === source)
      if (paper) paper.mergedInto = target
      if (!aliases.has(target)) aliases.set(target, [])
      aliases.get(target).push(source)
    }
    for (const paper of papers) {
      const values = drafts
        .filter((d) => d.id === paper.id)
        .map((d) => ({ token: d.token, paper: parse(d.proposal, {}) }))
      if (values.length) paper.drafts = values
      if (aliases.has(paper.id)) paper.aliases = aliases.get(paper.id).sort()
    }
    return {
      name: basename(this.root),
      papers,
      projects: this.db
        .prepare('SELECT name FROM projects ORDER BY name COLLATE NOCASE')
        .all()
        .map((r) => r.name),
      pending: [],
    }
  }
  #data(input, result, pages, hash) {
    // Keep provenance and fields belonging to other platforms when editing a local copy.
    for (const field of ['title', 'authors', 'year', 'doi', 'journal'])
      result[field] = clean(input[field] ?? '', field === 'title' ? 10000 : 4000)
    if (!result.title) fail('请填写题名', 'INVALID_ARGUMENT')
    result.tags = strings(input.tags, '标签')
    result.projects = strings(input.projects, '项目')
    result.favorite = !!input.favorite
    result.needsReview = !!input.needsReview
    result.marks = validateMarks(input.marks, hash, pages)
    return result
  }
  #save(input, actor = 'desktop', keepDraft = true, partial = false) {
    object(input, '书目字段不完整')
    const id = uuid(input.id)
    if (!Number.isInteger(input.version)) fail('书目字段不完整', 'INVALID_ARGUMENT')
    const row = this.#row(id),
      current = this.#paper(row)
    if (input.hash !== current.hash) fail('附件版本已更改，请重新打开', 'HASH_MISMATCH')
    if (partial) input = { ...current, ...input }
    if (typeof input.trashed !== 'boolean') fail('书目字段不完整', 'INVALID_ARGUMENT')
    const data = this.#data(input, JSON.parse(row.data), current.pages, current.hash)
    for (const project of data.projects)
      if (!this.db.prepare('SELECT 1 FROM projects WHERE name=?').get(project))
        fail(`未找到项目 · ${project}`, 'INVALID_ARGUMENT')
    const changed = this.db
      .prepare(
        'UPDATE papers SET data=?,trashed=?,actor=?,version=version+1 WHERE id=? AND version=? AND hash=? RETURNING *',
      )
      .get(JSON.stringify(data), input.trashed ? 1 : 0, actor, id, input.version, row.hash)
    if (!changed) {
      if (keepDraft && actor === 'desktop') {
        const proposal = {
          ...data,
          id,
          hash: current.hash,
          key: current.key,
          pages: current.pages,
          created: current.created,
          version: input.version,
          trashed: input.trashed,
        }
        this.db
          .prepare('INSERT INTO drafts(token,id,proposal,created) VALUES(?,?,?,?)')
          .run(randomUUID().toUpperCase(), id, JSON.stringify(proposal), Date.now() / 1000)
      }
      fail(keepDraft ? '文献已被修改，草稿已存入待核对' : '文献已被修改', 'VERSION_CONFLICT')
    }
    return this.#paper(changed)
  }
  citationKey(metadata, hash, reserved = new Set()) {
    const base = baseKey(metadata, hash)
    if (!reserved.has(base) && !this.db.prepare('SELECT 1 FROM papers WHERE key=?').get(base)) return base
    for (let length = 12; length <= hash.length; length++) {
      const candidate = `${base}-${hash.slice(0, length)}`
      if (!reserved.has(candidate) && !this.db.prepare('SELECT 1 FROM papers WHERE key=?').get(candidate))
        return candidate
    }
    fail('无法生成唯一引用键', 'STORE_ERROR')
  }
  #import(args, actor = 'desktop:import') {
    const bytes = pdfBytes(args.bytes)
    if (!Number.isInteger(args.pages) || args.pages < 1 || args.pages > 100000)
      fail('PDF 页数无效', 'INVALID_ARGUMENT')
    const hash = digest(bytes),
      duplicate = this.db.prepare('SELECT id FROM papers WHERE hash=?').get(hash)
    const meta = object(args.metadata ?? {}, '书目数据无效'),
      title = clean(meta.title || String(args.name || '').replace(/\.pdf$/i, '') || '未命名文献')
    const project = args.project === undefined ? undefined : clean(args.project, 1000)
    if (project && !this.db.prepare('SELECT 1 FROM projects WHERE name=?').get(project))
      fail(`未找到项目 · ${project}`, 'INVALID_ARGUMENT')
    if (duplicate) {
      if (project) {
        const current = this.#paper(this.#row(duplicate.id))
        if (!current.trashed && !current.projects.includes(project))
          this.#save({ ...current, projects: [...current.projects, project] }, 'desktop:import', false)
      }
      return { added: 0, duplicates: 1, errors: [], id: duplicate.id }
    }
    const id = randomUUID().toUpperCase(),
      key = this.citationKey({ ...meta, title }, hash),
      data = {
        title,
        authors: clean(meta.authors ?? '', 4000),
        year: clean(meta.year ?? '', 100),
        doi: clean(meta.doi ?? '', 1000),
        journal: clean(meta.journal ?? '', 4000),
        tags: strings(meta.tags ?? [], '标签'),
        projects: project ? [project] : strings(meta.projects ?? [], '项目'),
        marks: [],
        favorite: !!meta.favorite,
        needsReview: !!meta.needsReview,
      }
    for (const field of ['origin', 'referenceID', 'relatedID', 'url', 'pdfURL', 'arxiv', 'pmid', 'originalKey'])
      if (typeof meta[field] === 'string' && meta[field]) data[field] = clean(meta[field])
    for (const field of ['otherURLs', 'otherPDFURLs'])
      if (meta[field] !== undefined) data[field] = strings(meta[field], field)
    const target = join(this.files, `${id}.pdf`),
      temporary = join(this.files, `.${id}.tmp`)
    let descriptor,
      created = false
    try {
      if (existsSync(target)) fail('附件目标已存在', 'UNSAFE_PATH')
      descriptor = openSync(temporary, 'wx', 0o600)
      writeFileSync(descriptor, bytes)
      closeSync(descriptor)
      descriptor = undefined
      renameSync(temporary, target)
      created = true
      this.#transaction(() => {
        this.db
          .prepare(
            'INSERT INTO papers(id,hash,key,pages,created,version,trashed,data,source,actor) VALUES(?,?,?,?,?,1,0,?,?,?)',
          )
          .run(
            id,
            hash,
            key,
            args.pages,
            Date.now() / 1000,
            JSON.stringify(data),
            basename(String(args.name || `${id}.pdf`)),
            actor,
          )
        if (typeof args.thumbnail === 'string') this.#thumbnailWrite(id, hash, args.thumbnail)
      })
      return { added: 1, duplicates: 0, errors: [], id, paper: this.#paper(this.#row(id)) }
    } catch (error) {
      if (descriptor !== undefined)
        try {
          closeSync(descriptor)
        } catch {}
      rmSync(temporary, { force: true })
      if (created) rmSync(target, { force: true })
      throw error
    }
  }
  #attach(args) {
    const id = uuid(args.id),
      row = this.#row(id),
      paper = this.#paper(row)
    if (paper.pages !== 0 || paper.hash) fail('这条文献已有附件', 'INVALID_ARGUMENT')
    if (
      !Number.isInteger(args.version) ||
      args.version !== paper.version ||
      !Number.isInteger(args.pages) ||
      args.pages < 1 ||
      args.pages > 100000
    )
      fail('文献已被修改', 'VERSION_CONFLICT')
    const bytes = pdfBytes(args.bytes),
      hash = digest(bytes)
    if (this.db.prepare('SELECT 1 FROM papers WHERE hash=?').get(hash))
      fail('这篇文献已在文献库中', 'DUPLICATE')
    const target = join(this.files, `${id}.pdf`),
      temporary = join(this.files, `.${id}.tmp`)
    let descriptor,
      created = false
    try {
      if (existsSync(target)) fail('附件目标已存在', 'UNSAFE_PATH')
      descriptor = openSync(temporary, 'wx', 0o600)
      writeFileSync(descriptor, bytes)
      closeSync(descriptor)
      descriptor = undefined
      renameSync(temporary, target)
      created = true
      this.#transaction(() => {
        const changed = this.db
          .prepare(
            "UPDATE papers SET hash=?,pages=?,version=version+1,actor='desktop:attach' WHERE id=? AND version=? AND pages=0 RETURNING id",
          )
          .get(hash, args.pages, id, args.version)
        if (!changed) fail('文献已被修改', 'VERSION_CONFLICT')
        if (typeof args.thumbnail === 'string') this.#thumbnailWrite(id, hash, args.thumbnail)
      })
      return true
    } catch (error) {
      if (descriptor !== undefined)
        try {
          closeSync(descriptor)
        } catch {}
      rmSync(temporary, { force: true })
      if (created) rmSync(target, { force: true })
      throw error
    }
  }
  #blocks(value) {
    if (!Array.isArray(value) || value.length > 100000) fail('页面文本无效', 'INVALID_ARGUMENT')
    return value.map((block) => {
      object(block, '页面文本无效')
      if (typeof block.text !== 'string' || block.text.length > 100000 || !validBox(block.box))
        fail('页面文本无效', 'INVALID_ARGUMENT')
      const words = block.words ?? []
      if (
        !Array.isArray(words) ||
        words.some((word) => !word || typeof word.text !== 'string' || !validBox(word.box))
      )
        fail('文字位置无效', 'INVALID_ARGUMENT')
      return {
        text: block.text,
        box: block.box,
        confidence: Number.isFinite(block.confidence) ? block.confidence : null,
        words,
        ocr: !!block.ocr,
      }
    })
  }
  #index(args) {
    const id = uuid(args.id),
      paper = this.#paper(this.#row(id))
    if (args.hash !== paper.hash) fail('附件版本已更改', 'HASH_MISMATCH')
    if (!Number.isInteger(args.page) || args.page < 1 || args.page > paper.pages)
      fail('页码无效', 'INVALID_ARGUMENT')
    const blocks = this.#blocks(args.blocks)
    this.#transaction(() => {
      // A reader and an authorized task can finish the same page concurrently.
      if (
        this.db
          .prepare("SELECT 1 FROM win_pages WHERE id=? AND page=? AND hash=? AND status='done' AND parser>=?")
          .get(id, args.page, paper.hash, INDEX_VERSION)
      )
        return
      const corrections = this.db
        .prepare('SELECT text,raw_text,box FROM win_blocks WHERE id=? AND page=? AND corrected=1')
        .all(id, args.page)
      const corrected = new Map()
      for (const row of corrections) {
        const box = JSON.parse(row.box)
        const match = blocks.find(
          (block) =>
            !corrected.has(block) &&
            block.text === row.raw_text &&
            block.box.every((n, i) => Math.abs(n - box[i]) < 0.002),
        )
        if (!match) {
          // Never discard a correction or apply it to another paragraph when segmentation changes.
          this.db
            .prepare("UPDATE win_pages SET parser=?,status='partial',error=? WHERE id=? AND page=? AND hash=?")
            .run(INDEX_VERSION, args.error || '文字位置已变化，已保留原校正', id, args.page, paper.hash)
          return
        }
        corrected.set(match, row.text)
      }
      this.db
        .prepare(
          `INSERT INTO win_pages(id,page,hash,status,ocr,error,updated,parser) VALUES(?,?,?,?,?,?,?,${INDEX_VERSION}) ON CONFLICT(id,page) DO UPDATE SET hash=excluded.hash,status=excluded.status,ocr=excluded.ocr,error=excluded.error,updated=excluded.updated,parser=excluded.parser`,
        )
        .run(id, args.page, paper.hash, args.error ? 'partial' : 'done',
          args.ocr || blocks.some((b) => b.ocr) ? 1 : 0, args.error || null, Date.now() / 1000)
      this.db.prepare('DELETE FROM win_blocks WHERE id=? AND page=?').run(id, args.page)
      const insert = this.db.prepare(
        'INSERT INTO win_blocks(id,page,ordinal,text,raw_text,box,confidence,words,ocr,corrected) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      blocks.forEach((block, index) => {
        const saved = corrected.get(block)
        insert.run(
          id,
          args.page,
          index,
          saved ?? block.text,
          block.text,
          JSON.stringify(block.box),
          block.confidence,
          JSON.stringify(block.words),
          block.ocr ? 1 : 0,
          saved !== undefined ? 1 : 0,
        )
      })
    })
    return true
  }
  #page(args) {
    const id = uuid(args.id),
      paper = this.#paper(this.#row(id))
    if (!Number.isInteger(args.page) || args.page < 1 || args.page > paper.pages)
      fail('页码无效', 'INVALID_ARGUMENT')
    const indexed = this.db
      .prepare('SELECT * FROM win_pages WHERE id=? AND page=? AND hash=?')
      .get(id, args.page, paper.hash)
    if (!indexed) return { ocr: false, blocks: [], pending: true }
    if (indexed.parser < INDEX_VERSION) return { ocr: false, blocks: [], pending: true }
    if (indexed.status === 'error') return { ocr: false, blocks: [], error: indexed.error || '索引失败' }
    if (!['done', 'partial'].includes(indexed.status)) return { ocr: false, blocks: [], pending: true }
    return {
      ocr: !!indexed.ocr,
      ...(indexed.status === 'partial' ? { partial: true, error: indexed.error || 'OCR 未完成' } : {}),
      blocks: this.db
        .prepare('SELECT * FROM win_blocks WHERE id=? AND page=? ORDER BY ordinal')
        .all(id, args.page)
        .map((row) => ({
          text: row.text,
          raw: row.raw_text,
          box: parse(row.box, []),
          confidence: row.confidence ?? undefined,
          words: parse(row.words, []),
          ocr: !!row.ocr,
          corrected: !!row.corrected,
        })),
    }
  }
  #nextPage(args) {
    if (this.db.prepare("SELECT value FROM store_settings WHERE key='paused'").get().value === '1') return null
    const scoped = args.id === undefined ? null : uuid(args.id)
    if (!scoped && this.preferred) {
      const { id, page } = this.preferred
      this.preferred = null
      const row = this.db.prepare('SELECT hash FROM papers WHERE id=? AND trashed=0 AND pages>=?').get(id, page)
      if (row && this.#page({ id, page }).pending) return { id, page, hash: row.hash }
    }
    const paper = this.db
      .prepare(
        `
      SELECT id, hash, pages FROM papers AS p
      WHERE trashed=0 AND pages>0 AND (? IS NULL OR id=?)
        AND pages>(SELECT count(*) FROM win_pages WHERE id=p.id AND hash=p.hash AND parser>=${INDEX_VERSION} AND status IN ('done','partial','error'))
      ORDER BY created, id LIMIT 1`,
      )
      .get(scoped, scoped)
    if (!paper) return null
    // A failed page stays out of the queue until the user chooses Retry.
    const indexed = this.db.prepare(
      "SELECT page FROM win_pages WHERE id=? AND hash=? AND parser>=? AND status IN ('done','partial','error') ORDER BY page",
    )
    let page = 1
    for (const row of indexed.iterate(paper.id, paper.hash, INDEX_VERSION)) {
      if (row.page !== page) break
      page++
    }
    return { id: paper.id, hash: paper.hash, page }
  }
  #search(args) {
    const query = clean(args.query ?? '', 512).trim()
    if (!query) return args.details ? { items: [], truncated: false } : []
    const scoped = args.id === undefined ? null : uuid(args.id)
    const project = args.project === undefined ? null : clean(args.project, 1000).trim()
    const firstPage = args.firstPage === undefined ? null : Number(args.firstPage)
    const lastPage = args.lastPage === undefined ? null : Number(args.lastPage)
    if ((firstPage !== null || lastPage !== null) &&
        (!Number.isInteger(firstPage) || !Number.isInteger(lastPage) || firstPage < 1 || lastPage < firstPage))
      fail('页码范围无效', 'INVALID_ARGUMENT')
    // FTS5 trigrams need at least three characters. Short Chinese queries still match literally.
    const useIndex = Array.from(query).length >= 3
    const lookup = useIndex
      ? 'b.block_id IN (SELECT rowid FROM win_text WHERE win_text MATCH ?)'
      : 'instr(lower(b.text),lower(?))>0'
    const value = useIndex ? '"' + query.replaceAll('"', '""') + '"' : query
    const rows = this.db
      .prepare(
        `
      SELECT b.id,p.hash,b.page,b.text,b.box,b.ocr,b.corrected,b.confidence,b.words
      FROM win_blocks b
      JOIN win_pages i ON i.id=b.id AND i.page=b.page
      JOIN papers p ON p.id=b.id AND p.hash=i.hash
      WHERE i.status IN ('done','partial') AND i.parser>=${INDEX_VERSION} AND p.trashed=0 AND ${lookup}
        ${project ? "AND EXISTS(SELECT 1 FROM json_each(p.data,'$.projects') WHERE value=?)" : ''}
        ${firstPage !== null ? 'AND b.page BETWEEN ? AND ?' : ''} ${scoped ? 'AND b.id=?' : ''}
      ORDER BY p.created DESC,b.id,b.page,b.ordinal`,
      )
      .iterate(value, ...(project ? [project] : []), ...(firstPage !== null ? [firstPage, lastPage] : []), ...(scoped ? [scoped] : []))
    const hits = []
    const maximum = scoped ? 500 : 100
    const collect = args.details ? maximum + 1 : maximum
    for (const row of rows) {
      if (!scoped && hits.at(-1)?.id === row.id) continue
      let box = parse(row.box, undefined)
      if (!row.corrected && (row.confidence ?? (row.ocr ? 0 : 1)) < 0.8) box = undefined
      else if (!row.corrected) {
        const word = parse(row.words, []).find((item) => item.text.toLowerCase().includes(query.toLowerCase()))
        if (word) box = word.box
      }
      hits.push({ id: row.id, hash: row.hash, page: row.page, text: row.text, box, ocr: !!row.ocr })
      if (hits.length >= collect) break
    }
    if (!args.details) return hits
    return { items: hits.slice(0, maximum), truncated: hits.length > maximum }
  }
  #verified = new Map()
  attachment(id, verifyOnly = false) {
    const paper = this.#paper(this.#row(id))
    if (!paper.hash || paper.pages < 1) fail('原件不可用', 'NOT_FOUND')
    const path = join(this.files, `${paper.id}.pdf`)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > MAX_PDF_BYTES || realpathSync(this.files) !== this.files)
      fail('原件不可用', 'NOT_FOUND')
    const identity = [paper.hash, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
    if (verifyOnly && this.#verified.get(id) === identity) return { path }
    const bytes = readFileSync(path)
    if (digest(bytes) !== paper.hash) fail('附件已损坏或被替换', 'HASH_MISMATCH')
    this.#verified.set(id, identity)
    return { bytes, path }
  }
  #thumbnailWrite(id, hash, value) {
    if (
      typeof value !== 'string' ||
      value.length > 10 * 1024 * 1024 ||
      value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
    )
      fail('封面数据无效', 'INVALID_ARGUMENT')
    this.db
      .prepare(
        'INSERT INTO thumbnails(id,hash,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,data=excluded.data',
      )
      .run(id, hash, value)
  }
  #bib(ids, format = 'bibtex') {
    if (!Array.isArray(ids) || !ids.length) fail('请先选择文献', 'INVALID_ARGUMENT')
    if (format !== 'bibtex' && format !== 'biblatex') fail('不支持的书目格式', 'INVALID_ARGUMENT')
    const modern = format === 'biblatex'
    const macros = {
      '\\': '\\textbackslash{}',
      '~': '\\textasciitilde{}',
      '^': '\\textasciicircum{}',
      '{': '\\textbraceleft{}',
      '}': '\\textbraceright{}',
    }
    const escape = (value) => value.replace(/[\\~^#$%&_{}]/g, (c) => macros[c] ?? '\\' + c)
    // URL and identifier fields are verbatim, not LaTeX prose.
    const identifier = (value) => value.replace(/[\\{} ]/g, encodeURIComponent)
    const entries = []
    for (const id of new Set(ids)) {
      const paper = this.#paper(this.#row(id))
      if (paper.trashed || !/^[A-Za-z0-9_.:+/-]{1,200}$/.test(paper.key))
        fail('所选文献不可导出，请刷新列表。', 'INVALID_ARGUMENT')
      const value = (field) => String(paper[field] ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim()
      const title = value('title'), journal = value('journal'), year = value('year'), url = value('url')
      if (!title) fail('书目缺少题名', 'INVALID_ARGUMENT')
      const type = journal ? 'article' : modern && url ? 'online' : 'misc'
      const fields = ['  title = {{' + escape(title) + '}}']
      const add = (name, text) => {
        if (text) fields.push('  ' + name + ' = {' + text + '}')
      }
      const authors = String(paper.authors ?? '')
        .split(/[;；\r\n]/)
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => /\s+and\s+|\p{Script=Han}/iu.test(name) ? '{' + escape(name) + '}' : escape(name))
      add('author', authors.join(' and '))
      add(modern ? 'journaltitle' : 'journal', escape(journal))
      add(modern && /^[0-9]{4}$/.test(year) ? 'date' : 'year', escape(year))
      add('doi', identifier(value('doi').replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '')))
      add('url', identifier(url))
      const arxiv = value('arxiv'), pmid = value('pmid')
      if (arxiv) {
        add(modern ? 'eprinttype' : 'archivePrefix', 'arXiv')
        add('eprint', identifier(arxiv))
      } else if (modern && pmid) {
        add('eprinttype', 'pubmed')
        add('eprint', identifier(pmid))
      }
      if (!modern || arxiv) add('pmid', escape(pmid))
      entries.push('@' + type + '{' + paper.key + ',\n' + fields.join(',\n') + '\n}\n')
    }
    return entries.join('\n')
  }
  document(id) {
    const paper = this.#paper(this.#row(id))
    if (paper.trashed || !paper.pages) fail('正文不可用', 'NOT_FOUND')
    const pages = [],
      missing = [],
      unavailable = []
    const markdown = ['# ' + paper.key, 'SHA-256 `' + paper.hash + '`']
    for (let page = 1; page <= paper.pages; page++) {
      const indexed = this.#page({ id, page })
      if (indexed.pending || (indexed.error && !indexed.partial)) {
        if (indexed.error) unavailable.push(page)
        else missing.push(page)
        markdown.push('## Page ' + page + ' · 未识别')
        continue
      }
      const elements = structuredElements(indexed.blocks)
      if (indexed.partial) unavailable.push(page)
      pages.push({ page, ...indexed, elements })
      markdown.push('## Page ' + page + (indexed.partial ? ' · OCR 未完成' : ''))
      for (const { kind, text } of elements)
        markdown.push((kind === 'section' ? '### ' : kind === 'caption' ? '> ' : '') + text)
    }
    return {
      id,
      key: paper.key,
      hash: paper.hash,
      parser: 'windows-pdfjs-' + INDEX_VERSION,
      pages,
      missing,
      unavailable,
      incomplete: !!(missing.length || unavailable.length),
      markdown: markdown.join('\n\n'),
    }
  }
  #export(op, args) {
    const document = op === 'export' ? null : this.document(args.id)
    const output =
      op === 'export'
        ? this.#bib(args.ids, args.format)
        : op === 'json'
          ? JSON.stringify(document, null, 2)
          : document.markdown
    if (args.path === undefined) return output
    const extension = { export: '.bib', markdown: '.md', json: '.json' }[op]
    if (typeof args.path !== 'string' || !isAbsolute(args.path) || !args.path.toLowerCase().endsWith(extension))
      fail('导出路径无效', 'UNSAFE_PATH')
    const parent = realpathSync(dirname(args.path))
    const file = join(parent, basename(args.path))
    if (isInside(this.root, file) || (existsSync(file) && !lstatSync(file).isFile()))
      fail('请选择文献库以外的文件', 'UNSAFE_PATH')
    // The native save dialog asks for confirmation when the selected file already exists.
    const temp = join(parent, '.' + randomUUID() + '.tmp')
    try {
      writeFileSync(temp, output, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      renameSync(temp, file)
    } finally {
      rmSync(temp, { force: true })
    }
    return true
  }
  async #backup(destination) {
    if (typeof destination !== 'string' || !isAbsolute(destination)) fail('备份目录无效', 'INVALID_ARGUMENT')
    let target = resolve(destination)
    const exists = existsSync(target)
    if (exists) target = realpathSync(target)
    const parent = realpathSync(dirname(target))
    target = join(parent, basename(target))
    if (
      isInside(this.root, target) ||
      (exists && (!lstatSync(target).isDirectory() || readdirSync(target).length))
    )
      fail('请选择文献库以外的空目录', 'UNSAFE_PATH')
    const stage = join(parent, `.${randomUUID()}.refshelf-backup`)
    mkdirSync(join(stage, 'files'), { recursive: true })
    try {
      await backupDatabase(this.db, join(stage, 'library.sqlite'))
      const snapshot = new DatabaseSync(join(stage, 'library.sqlite'), { readOnly: true })
      try {
        for (const row of snapshot.prepare('SELECT id,hash FROM papers WHERE pages>0').all()) {
          uuid(row.id)
          const source = join(this.files, `${row.id}.pdf`)
          if (!existsSync(source) || !lstatSync(source).isFile() || digest(readFileSync(source)) !== row.hash)
            fail('附件已损坏或被替换', 'HASH_MISMATCH')
          copyFileSync(source, join(stage, 'files', `${row.id}.pdf`))
        }
      } finally {
        snapshot.close()
      }
      Store.#validateBackup(stage)
      if (exists) rmdirSync(target)
      renameSync(stage, target)
      return true
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
  }
  static #validateBackup(source) {
    const root = realpathSync(source)
    if (!statSync(root).isDirectory()) fail('备份目录无效', 'INVALID_ARGUMENT')
    const path = join(root, 'library.sqlite')
    if (!existsSync(path) || !lstatSync(path).isFile()) fail('备份中缺少文献库', 'CORRUPT_LIBRARY')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      const files = join(root, 'files')
      if (!existsSync(files) || !lstatSync(files).isDirectory())
        fail('备份附件目录无效', 'CORRUPT_LIBRARY')
      const check = db.prepare('PRAGMA integrity_check').get()
      if (!check || Object.values(check)[0] !== 'ok') fail('备份数据库校验失败', 'CORRUPT_LIBRARY')
      if (db.prepare('PRAGMA foreign_key_check').get()) fail('备份引用关系校验失败', 'CORRUPT_LIBRARY')
      const version = Number(db.prepare('PRAGMA user_version').get().user_version)
      if (
        version !== 1 ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='papers'").get() ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get()
      )
        fail('备份格式不兼容', 'INCOMPATIBLE_LIBRARY')
      const columns = new Set(db.prepare('PRAGMA table_info(papers)').all().map((row) => row.name))
      if (!['id', 'hash', 'pages', 'data'].every((name) => columns.has(name)))
        fail('备份格式不兼容', 'INCOMPATIBLE_LIBRARY')
      const expected = new Set()
      for (const row of db.prepare('SELECT id,hash,pages,data FROM papers').all()) {
        uuid(row.id)
        if (!Number.isInteger(row.pages) || row.pages < 0 || typeof row.hash !== 'string')
          fail('备份书目数据无效', 'CORRUPT_LIBRARY')
        const data = parse(row.data, null)
        if (!data || typeof data !== 'object' || Array.isArray(data))
          fail('备份书目数据无效', 'CORRUPT_LIBRARY')
        if (row.pages === 0) {
          if (row.hash !== 'ref:' + row.id) fail('备份书目数据无效', 'CORRUPT_LIBRARY')
          continue
        }
        if (!/^[a-f\d]{64}$/i.test(row.hash)) fail('备份附件摘要无效', 'CORRUPT_LIBRARY')
        const name = `${row.id}.pdf`,
          file = join(root, 'files', name)
        expected.add(name)
        if (!existsSync(file) || !lstatSync(file).isFile() || digest(readFileSync(file)) !== row.hash)
          fail('备份附件校验失败', 'CORRUPT_LIBRARY')
      }
      for (const name of readdirSync(files))
        if (name !== '.DS_Store' && !expected.has(name)) fail('备份包含未知附件', 'CORRUPT_LIBRARY')
    } finally {
      db.close()
    }
    return root
  }
  static async restore(source, destination, activeRoot) {
    if (
      typeof source !== 'string' ||
      typeof destination !== 'string' ||
      !isAbsolute(source) ||
      !isAbsolute(destination)
    )
      fail('恢复路径无效', 'INVALID_ARGUMENT')
    const from = Store.#validateBackup(source)
    let target = resolve(destination)
    const existed = existsSync(target)
    if (existed) target = realpathSync(target)
    const parent = realpathSync(dirname(target))
    target = join(parent, basename(target))
    const active = activeRoot ? realpathSync(activeRoot) : null
    if (isInside(from, target) || (active && isInside(active, target)))
      fail('恢复目录不能位于备份或当前文献库内', 'UNSAFE_PATH')
    if (existed && (!lstatSync(target).isDirectory() || readdirSync(target).length))
      fail('请选择空目录', 'INVALID_ARGUMENT')
    const stage = join(parent, `.${randomUUID()}.refshelf-restore`)
    mkdirSync(join(stage, 'files'), { recursive: true })
    try {
      const sourceDB = new DatabaseSync(join(from, 'library.sqlite'), { readOnly: true })
      try {
        await backupDatabase(sourceDB, join(stage, 'library.sqlite'))
      } finally {
        sourceDB.close()
      }
      const files = join(from, 'files')
      if (existsSync(files))
        for (const name of readdirSync(files)) {
          if (name === '.DS_Store') continue
          const file = join(files, name)
          if (!/^[0-9a-f-]{36}\.pdf$/i.test(name) || !lstatSync(file).isFile())
            fail('备份附件无效', 'CORRUPT_LIBRARY')
          copyFileSync(file, join(stage, 'files', name))
        }
      Store.#validateBackup(stage)
      const opened = new Store(stage)
      let snapshot
      try {
        snapshot = opened.#snapshot()
      } finally {
        opened.close()
      }
      if (existed) rmdirSync(target)
      renameSync(stage, target)
      return { ...snapshot, name: basename(target) }
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
  }
  async call(op, args = {}, actor) {
    this.#open()
    object(args)
    switch (op) {
      case 'ready':
        return true
      case 'snapshot':
        return this.#snapshot()
      case 'project': {
        const name = clean(args.name ?? '', 1000)
        if (!name) fail('请填写项目名称', 'INVALID_ARGUMENT')
        this.db.prepare('INSERT OR IGNORE INTO projects(name) VALUES(?)').run(name)
        return true
      }
      case 'save':
        return this.#save(args.paper, actor ?? 'desktop', actor === undefined, args.partial === true)
      case 'resolve':
        return this.#transaction(() => {
          const token = clean(args.token ?? '', 1000),
            paper = object(args.paper)
          const removed = this.db
            .prepare('DELETE FROM drafts WHERE token=? AND id=?')
            .run(token, uuid(paper.id))
          if (!removed.changes) fail('草稿已处理', 'NOT_FOUND')
          return this.#save(paper, 'desktop', false)
        })
      case 'importPDF':
        return this.#import(args, actor)
      case 'attachPDF':
        return this.#attach(args)
      case 'pdf': {
        return this.attachment(args.id).bytes.toString('base64')
      }
      case 'original':
      case 'reveal':
        return this.attachment(args.id).path
      case 'position': {
        const id = uuid(args.id)
        this.#row(id)
        if (args.value === undefined)
          return this.db.prepare('SELECT value FROM positions WHERE id=?').get(id)?.value ?? ''
        const value = clean(args.value, 100000)
        this.db
          .prepare(
            'INSERT INTO positions(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
          )
          .run(id, value)
        return true
      }
      case 'indexPage':
        return this.#index(args)
      case 'outline':
      case 'indexOutline': {
        const paper = this.#paper(this.#row(args.id))
        const key = 'outline:' + paper.hash
        if (op === 'outline')
          return parse(this.db.prepare('SELECT value FROM store_settings WHERE key=?').get(key)?.value, [])
        if (args.hash !== paper.hash || !Array.isArray(args.items) || args.items.length > 5000)
          fail('目录无效', 'INVALID_ARGUMENT')
        const entries = args.items.map(({ title, path, page, startY }) => {
          if (!Number.isInteger(page) || page < 1 || page > paper.pages)
            fail('目录页码无效', 'INVALID_ARGUMENT')
          return {
            title: clean(title, 512),
            path: clean(path, 4096),
            page,
            ...(Number.isFinite(startY) && startY >= 0 && startY <= 1 ? { startY } : {}),
          }
        })
        this.db
          .prepare('INSERT OR REPLACE INTO store_settings(key,value) VALUES(?,?)')
          .run(key, JSON.stringify(entries))
        return true
      }
      case 'page': {
        const result = this.#page(args)
        if (result.pending) this.preferred = { id: args.id, page: args.page }
        return result
      }
      case 'nextPage':
        return this.#nextPage(args)
      case 'search':
        return this.#search(args)
      case 'correct': {
        const id = uuid(args.id),
          page = Number(args.page),
          index = Number(args.index),
          text = clean(args.text ?? '', 100000),
          paper = this.#paper(this.#row(id))
        if (!Number.isInteger(page) || !Number.isInteger(index) || index < 0)
          fail('校正位置无效', 'INVALID_ARGUMENT')
        const changed = this.db
          .prepare(
            'UPDATE win_blocks SET text=?,corrected=1 WHERE id=? AND page=? AND ordinal=? AND EXISTS(SELECT 1 FROM win_pages WHERE id=? AND page=? AND hash=?)',
          )
          .run(text, id, page, index, id, page, paper.hash)
        if (!changed.changes) fail('未找到这行文字', 'NOT_FOUND')
        return true
      }
      case 'indexError': {
        const id = uuid(args.id),
          paper = this.#paper(this.#row(id)),
          page = Number(args.page)
        if (args.hash !== paper.hash || !Number.isInteger(page) || page < 1 || page > paper.pages)
          fail('索引目标无效', 'INVALID_ARGUMENT')
        this.db
          .prepare(
            `INSERT INTO win_pages(id,page,hash,status,ocr,error,updated,parser) VALUES(?,?,?,'error',0,?,?,${INDEX_VERSION})
             ON CONFLICT(id,page) DO UPDATE SET parser=excluded.parser,
             hash=excluded.hash,status=CASE WHEN win_pages.hash=excluded.hash AND win_pages.status IN ('done','partial') THEN 'partial' ELSE 'error' END,
             error=excluded.error,
             updated=excluded.updated WHERE win_pages.hash<>excluded.hash OR win_pages.status NOT IN ('done','partial') OR win_pages.parser<excluded.parser`,
          )
          .run(id, page, paper.hash, clean(args.error ?? '索引失败', 10000), Date.now() / 1000)
        return true
      }
      case 'indexThumbnail': {
        const id = uuid(args.id),
          paper = this.#paper(this.#row(id))
        if (args.hash !== paper.hash) fail('附件版本已更改', 'HASH_MISMATCH')
        this.#thumbnailWrite(id, paper.hash, args.data)
        return true
      }
      case 'thumbnail': {
        const id = uuid(args.id),
          paper = this.#paper(this.#row(id))
        return (
          this.db.prepare('SELECT data FROM thumbnails WHERE id=? AND hash=?').get(id, paper.hash)?.data ?? ''
        )
      }
      case 'progress': {
        const total = Number(
            this.db.prepare('SELECT COALESCE(sum(pages),0) AS n FROM papers WHERE trashed=0').get().n,
          ),
          done = Number(
            this.db
              .prepare(
                "SELECT count(*) AS n FROM win_pages i JOIN papers p ON p.id=i.id AND p.hash=i.hash WHERE p.trashed=0 AND i.status='done' AND i.parser>=?",
              )
              .get(INDEX_VERSION).n,
          ),
          failed = Number(
            this.db
              .prepare(
                "SELECT count(*) AS n FROM win_pages i JOIN papers p ON p.id=i.id AND p.hash=i.hash WHERE p.trashed=0 AND i.status IN ('partial','error') AND i.parser>=?",
              )
              .get(INDEX_VERSION).n,
          )
        return {
          done,
          total,
          failed,
          paused: this.db.prepare("SELECT value FROM store_settings WHERE key='paused'").get()?.value === '1',
          error: '',
        }
      }
      case 'pause':
        this.db.prepare("UPDATE store_settings SET value=? WHERE key='paused'").run(args.paused ? '1' : '0')
        return true
      case 'retry':
        this.db.prepare("UPDATE win_pages SET status='pending',error=NULL WHERE status IN ('partial','error')").run()
        return true
      case 'bib':
        return this.#bib(args.ids, args.format)
      case 'export':
      case 'markdown':
      case 'json':
        return this.#export(op, args)
      case 'backup':
        return await this.#backup(args.destination)
      case 'restore':
        return await Store.restore(args.source, args.destination, this.root)
      default:
        fail(`操作不可用 · ${String(op)}`, 'UNSUPPORTED_OPERATION')
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

export default Store
