import { createHash, randomUUID } from 'node:crypto'
import { lookupReference as networkLookup, normalizeIdentifier, validateSource } from './lookup.mjs'
import { parseReferences } from '../../windows/parse-bib.js'

export { normalizeIdentifier } from './lookup.mjs'
export { parseReferences } from '../../windows/parse-bib.js'

const bibliography = ['title', 'authors', 'year', 'journal', 'doi']
const labels = ['题名', '作者', '年份', '期刊', 'DOI']
const preserved = [
  'origin',
  'url',
  'pdfURL',
  'otherURLs',
  'otherPDFURLs',
  'arxiv',
  'pmid',
  'originalKey',
  'referenceID',
  'relatedID',
]

function fail(message, code = 'REFERENCE_ERROR') {
  const error = new Error(message)
  error.code = code
  throw error
}
function text(value, limit = 10000) {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > limit)
    fail('书目文本无效')
  return value.replace(/\s+/g, ' ').trim()
}
function value(row, field) {
  return typeof row?.[field] === 'string' ? row[field] : ''
}
function validKey(key) {
  return /^[A-Za-z0-9_.:+/-]{1,200}$/.test(key)
}
function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}
function safeURL(raw) {
  try {
    return validateSource(text(raw, 4096).replace(/^http:/i, 'https:'))
  } catch {
    return ''
  }
}
function identity(row) {
  if (value(row, 'arxiv')) return ['arxiv:' + value(row, 'arxiv').toLowerCase()]
  const result = []
  for (const provider of ['doi', 'pmid']) {
    const id = normalizeIdentifier(value(row, provider), provider)
    if (id) result.push(provider + ':' + id)
  }
  if (!result.length && value(row, 'referenceID')) result.push('record:' + value(row, 'referenceID'))
  return result
}
function titleKey(row) {
  const words = value(row, 'title')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  return (words.length > 3 ? words.filter((word) => !['the', 'a', 'an'].includes(word)) : words).join('')
}
function paper(row) {
  const data = JSON.parse(row.data)
  return {
    ...data,
    id: row.id,
    hash: Number(row.pages) ? row.hash : '',
    key: row.key,
    pages: Number(row.pages),
    created: Number(row.created),
    version: Number(row.version),
    trashed: !!row.trashed,
  }
}
class Catalog {
  constructor(rows) {
    this.keys = new Set()
    this.records = new Map()
    this.versions = new Map()
    this.titles = new Map()
    rows.forEach((row) => this.include(row))
  }
  include(item) {
    this.keys.add(value(item, 'key'))
    if (item.trashed) return
    identity(item).forEach((id) => this.records.set(id, item))
    const title = titleKey(item)
    if (title) this.titles.set(title, item)
    for (const field of ['doi', 'arxiv']) {
      const id = (normalizeIdentifier(value(item, field), field) ?? '').toLowerCase().replace(/v\d+$/, '')
      if (id) this.versions.set(id, item)
    }
  }
  duplicate(item) {
    return identity(item)
      .map((id) => this.records.get(id))
      .find(Boolean)
  }
}

export class References {
  constructor(store, options = {}) {
    this.store = store
    this.db = store.db
    this.lookup = options.lookup ?? networkLookup
    this.web = new Map()
  }
  #papers() {
    return this.db.prepare('SELECT * FROM papers ORDER BY created,id').all().map(paper)
  }
  #catalog() {
    return new Catalog(this.#papers())
  }
  #pending(token) {
    const rows =
      token === undefined
        ? this.db.prepare('SELECT payload FROM reference_queue ORDER BY rowid').all()
        : this.db.prepare('SELECT payload FROM reference_queue WHERE token=?').all(token)
    return rows.map((row) => JSON.parse(row.payload))
  }
  #queued(token) {
    const row = this.#pending(token)[0]
    if (!row) fail('待收录条目已变化', 'NOT_FOUND')
    return row
  }
  #project(name) {
    if (name && !this.db.prepare('SELECT 1 FROM projects WHERE name=?').get(name)) fail('目标项目已不存在')
  }
  #savePreview(row) {
    if (row.format === 'web') this.web.set(row.token, row)
    else
      this.db
        .prepare(
          'INSERT INTO reference_queue(token,payload) VALUES(?,?) ON CONFLICT(token) DO UPDATE SET payload=excluded.payload',
        )
        .run(row.token, JSON.stringify(row))
  }
  #preview(row, catalog) {
    if (row.error || row.pending) return row
    if (!value(row, 'title')) return { ...row, error: '缺少题名' }
    const original = value(row, 'key')
    if (original) row.originalKey = original
    row.missing = bibliography
      .slice(1, 4)
      .flatMap((field, index) => (value(row, field) ? [] : [labels[index + 1]]))
    const duplicate = catalog.duplicate(row)
    if (duplicate) {
      row.duplicate = duplicate.id
      row.expectedVersion = duplicate.version
      row.key = duplicate.key
      row.differences = bibliography.flatMap((field, index) =>
        value(row, field) && value(row, field) !== value(duplicate, field)
          ? [`${labels[index]} · 保留 ${value(duplicate, field) || '空值'}`]
          : [],
      )
      if (original && original !== duplicate.key) row.differences.push('保留原库引用键')
      return row
    }
    const preprint = value(row, 'arxiv').toLowerCase().replace(/v\d+$/, '')
    const related =
      catalog.versions.get(value(row, 'doi').toLowerCase()) ??
      catalog.versions.get(preprint) ??
      catalog.titles.get(titleKey(row))
    if (related) {
      row.related = related.title
      row.relatedID = related.id
    }
    const author = value(row, 'authors').split(';')[0].split(',')[0].trim().split(/\s+/).at(-1) ?? ''
    const prefix = [...(author || value(row, 'title'))]
      .filter((c) => /[A-Za-z]/.test(c))
      .join('')
      .slice(0, 22)
    const year = value(row, 'year').replace(/\D/g, '').slice(0, 4)
    const generated = (prefix || 'ref' + value(row, 'referenceID').slice(0, 8)) + year
    const base = validKey(original) ? original : generated
    let key = base,
      count = 1
    while (catalog.keys.has(key)) key = base.slice(0, 180) + '-' + ++count
    row.key = key
    row.keyConflict = !!original && key !== original
    catalog.include({ ...row, id: row.token, version: 1 })
    return row
  }
  #stage(input, project, replacing) {
    if (!Array.isArray(input) || !input.length || input.length > 2000) fail('请选择 1 至 2000 条书目')
    this.#project(project ?? '')
    const catalog = this.#catalog(),
      web = input.length === 1 && input[0].format === 'web'
    let batch = randomUUID()
    if (web) this.web.clear()
    if (replacing) {
      if (input.length !== 1) fail('每次仅重试一条记录')
      const current = this.#queued(replacing)
      batch = current.batch
      for (const prior of this.#pending())
        if (prior.batch === batch && prior.token !== replacing && prior.key && !prior.error && !prior.duplicate)
          catalog.include({ ...prior, id: prior.token, version: 1 })
    }
    if (!web) this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows = input.map((inputRow) => {
        const row = {
          ...inputRow,
          token: replacing ?? randomUUID().toUpperCase(),
          project: project ?? '',
          batch,
          revision: randomUUID(),
        }
        if (row.provider && row.title === undefined && !row.error) row.pending = true
        for (const field of ['url', 'pdfURL']) if (row[field]) row[field] = safeURL(row[field])
        row.referenceID = hash([...bibliography, 'url', 'key'].map((field) => value(row, field)).join('\n'))
        const preview = this.#preview(row, catalog)
        this.#savePreview(preview)
        return preview
      })
      if (!web) this.db.exec('COMMIT')
      return rows
    } catch (error) {
      if (!web)
        try {
          this.db.exec('ROLLBACK')
        } catch {}
      throw error
    }
  }
  async previewWeb(candidate) {
    return this.#stage([{ ...candidate, format: 'web', raw: '' }], '', undefined)
  }
  snapshot(snapshot) {
    const result = structuredClone(snapshot),
      active = new Map(result.papers.filter((p) => !p.trashed).map((p) => [p.id, p]))
    const reversible = new Set(
      this.db
        .prepare(
          'SELECT k.id FROM reference_keys k JOIN papers p ON p.id=k.id AND p.version=k.version WHERE k.undone IS NULL AND p.trashed=0',
        )
        .all()
        .map((row) => row.id),
    )
    for (const item of result.papers) if (reversible.has(item.id)) item.canUndoImport = true
    const groups = new Map()
    for (const item of active.values()) {
      const keys = [titleKey(item)]
      const doi = normalizeIdentifier(value(item, 'doi'), 'doi')
      if (doi) keys.push('doi:' + doi.toLowerCase())
      for (const key of keys)
        if (key) groups.set(key, [...(groups.get(key) ?? []), item.id])
    }
    for (const ids of groups.values())
      if (ids.length > 1)
        for (const id of ids) {
          const paper = active.get(id)
          const peers = ids.filter(peer => (active.get(peer).mergedInto ?? peer) !== (paper.mergedInto ?? id))
          paper.related = [...new Set([...(paper.related ?? []), ...peers])].slice(0, 10)
        }
    for (const item of active.values())
      if (item.relatedID && active.has(item.relatedID)) {
        item.related = [...new Set([...(item.related ?? []), item.relatedID])]
        const peer = active.get(item.relatedID)
        peer.related = [...new Set([...(peer.related ?? []), item.id])]
      }
    result.pending = this.#pending()
    return result
  }
  async #lookup(args) {
    const current = this.#queued(value(args, 'token')),
      revision = current.revision
    let fields, error
    try {
      fields = await this.lookup(current)
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    if (this.#queued(current.token).revision !== revision) fail('本条查询已更新', 'VERSION_CONFLICT')
    const row = {
      format: 'ids',
      origin: current.origin,
      identifier: current.identifier,
      provider: current.provider,
      raw: current.raw,
      [current.provider]: current[current.provider],
    }
    if (error) row.error = error
    else Object.assign(row, fields)
    return this.#stage([row], current.project, current.token)[0]
  }
  #retry(args) {
    const row = this.#queued(value(args, 'token')),
      parsed = parseReferences(value(args, 'text'), row.format)
    if (row.format !== 'ids' && parsed.length === 1) parsed[0].origin = row.origin
    return this.#stage(parsed, row.project, row.token)[0]
  }
  #commit(args) {
    const items = Array.isArray(args.items) ? args.items : [],
      catalog = this.#catalog(),
      errors = []
    let added = 0,
      duplicates = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const choice of items) {
        const token = value(choice, 'token'),
          row = this.web.get(token) ?? this.#pending(token)[0]
        if (!row) continue
        const destination = args.project === undefined ? value(row, 'project') : value(args, 'project')
        this.#project(destination)
        if (row.error || row.pending) {
          errors.push(row)
          continue
        }
        if (row.keyConflict && choice.acceptKey !== true) {
          errors.push({ ...row, error: '请确认建议引用键' })
          continue
        }
        const match = catalog.duplicate(row)
        if (
          match?.id !== row.duplicate ||
          match?.version !== row.expectedVersion ||
          (!match && catalog.keys.has(row.key))
        ) {
          const updated = { ...row, key: row.originalKey ?? '' }
          for (const field of [
            'duplicate',
            'expectedVersion',
            'related',
            'relatedID',
            'differences',
            'keyConflict',
          ])
            delete updated[field]
          const preview = this.#preview(updated, this.#catalog())
          this.#savePreview(preview)
          errors.push(preview)
          continue
        }
        if (match) {
          const saved = this.db.prepare('SELECT * FROM papers WHERE id=?').get(match.id),
            data = JSON.parse(saved.data)
          let changed = false
          const projects = Array.isArray(data.projects) ? data.projects : []
          if (destination && !projects.includes(destination)) {
            data.projects = [...projects, destination]
            changed = true
          }
          if (row.differences?.length && !data.needsReview) {
            data.needsReview = true
            changed = true
          }
          for (const [field, others] of [
            ['url', 'otherURLs'],
            ['pdfURL', 'otherPDFURLs'],
          ]) {
            const incoming = value(row, field),
              links = data[others] ?? []
            if (!incoming || incoming === value(data, field) || links.includes(incoming)) continue
            if (!value(data, field)) data[field] = incoming
            else data[others] = [...links, incoming]
            changed = true
          }
          for (const field of ['pmid', 'origin'])
            if (!value(data, field) && value(row, field)) {
              data[field] = row[field]
              changed = true
            }
          if (changed) {
            const updated = this.db
              .prepare(
                "UPDATE papers SET data=?,actor='desktop:import',version=version+1 WHERE id=? AND version=? RETURNING *",
              )
              .get(JSON.stringify(data), match.id, match.version)
            if (!updated) fail('文献版本已变化', 'VERSION_CONFLICT')
            catalog.include(paper(updated))
          }
          duplicates++
        } else {
          if (!validKey(row.key) || !/^[0-9a-f-]{36}$/i.test(token)) fail('无效引用键')
          const data = Object.fromEntries(
            preserved.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]),
          )
          for (const field of bibliography) data[field] = value(row, field)
          Object.assign(data, {
            favorite: false,
            needsReview: !!row.missing?.length || !!row.related,
            projects: destination ? [destination] : [],
            marks: [],
            tags: [],
          })
          const now = Date.now() / 1000
          this.db
            .prepare(
              "INSERT INTO papers(id,hash,key,pages,created,version,trashed,data,source,actor) VALUES(?,?,?,0,?,1,0,?,?,'desktop:import')",
            )
            .run(token, 'ref:' + token, row.key, now, JSON.stringify(data), value(row, 'origin'))
          if (row.keyConflict)
            this.db
              .prepare(
                "INSERT INTO reference_keys(id,original,proposed,actor,created,version) VALUES(?,?,?,'desktop:import',?,1)",
              )
              .run(token, value(row, 'originalKey'), row.key, now)
          catalog.include({ ...data, id: token, key: row.key, version: 1 })
          added++
        }
        this.db.prepare('DELETE FROM reference_queue WHERE token=?').run(token)
        this.web.delete(token)
      }
      this.db.exec('COMMIT')
      return { added, duplicates, errors }
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw error
    }
  }
  #discard(args) {
    for (const token of Array.isArray(args.tokens) ? args.tokens : []) {
      this.web.delete(token)
      this.db.prepare('DELETE FROM reference_queue WHERE token=?').run(token)
    }
    return null
  }
  #undo(args) {
    const id = value(args, 'id'),
      version = Number(args.version)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const key = this.db
        .prepare('SELECT * FROM reference_keys WHERE id=? AND version=? AND undone IS NULL')
        .get(id, version)
      const row = this.db.prepare('SELECT * FROM papers WHERE id=?').get(id)
      if (
        !key ||
        !row ||
        Number(row.version) !== version ||
        this.db.prepare('SELECT 1 FROM drafts WHERE id=?').get(id)
      )
        fail('条目有新修订，已保留', 'VERSION_CONFLICT')
      const updated = this.db
        .prepare(
          "UPDATE papers SET trashed=1,actor='desktop:undoImport',version=version+1 WHERE id=? AND version=?",
        )
        .run(id, version)
      if (!updated.changes) fail('文献版本已变化', 'VERSION_CONFLICT')
      this.db
        .prepare('UPDATE reference_keys SET undone=?,undo_version=? WHERE id=?')
        .run(Date.now() / 1000, version + 1, id)
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw error
    }
  }
  async call(op, args = {}) {
    if (op === 'importReferences')
      return this.#stage(parseReferences(value(args, 'text'), args.format ?? 'auto'), args.project, undefined)
    if (op === 'lookupReference') return await this.#lookup(args)
    if (op === 'retryReference') return this.#retry(args)
    if (op === 'commitReferences') return this.#commit(args)
    if (op === 'discardReferences') return this.#discard(args)
    if (op === 'undoReference') return this.#undo(args)
    fail('题录操作不可用', 'UNSUPPORTED_OPERATION')
  }
}
