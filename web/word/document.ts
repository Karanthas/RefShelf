import { call, type Paper } from '../native.ts'
import { formatWord, type Entry, type Source, type Style } from './styles.ts'

type Field = { index: number; code: string; text: string; start: number; end: number }
type Snapshot = {
  token: string
  name: string
  fields: Field[]
  cursor: number
  selectionEnd: number
  saved: boolean
}
type Citation = { kind: 'cite'; uid: string; style: Style; entries: Entry[] }
type Bibliography = { kind: 'bib'; style: Style }
type Group = Field & Citation
type Edit = { index?: number; entries: Entry[] }
type Options = { edit?: Edit; bibliography?: boolean }
type Output = { code: string; text: string }

export type WordDoc = Omit<Snapshot, 'fields'> & {
  style: Style
  groups: Group[]
  active?: number
  bibliography?: Field
  hasBibliography: boolean
  canInsert: boolean
  missing: string[]
}

function groupID() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('')
}
function encode(data: Citation | Bibliography) {
  const bytes = new TextEncoder().encode(JSON.stringify(data))
  if (bytes.length > 17990) throw new Error('这组引文过长，请分成两组')
  return (
    'RS1_' +
    btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '')
  )
}
function clean(value: string) {
  if (typeof value !== 'string') throw new Error('引文字段无效')
  return value.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ')
}
// Explicit allowlist. Never serialize a Paper object, which can include private notes.
function source(p: Source): Source {
  const { id, key, title, authors, year, journal, doi } = p
  if (!id || !key) throw new Error('缺少文献标识或引用键')
  return {
    id: clean(id),
    key: clean(key),
    title: clean(title),
    authors: clean(authors.replace(/\r?\n/g, '; ')),
    year: clean(year),
    journal: clean(journal),
    doi: clean(doi),
  }
}
export function newEntry(paper: Paper): Entry {
  return { paper: source(paper), prefix: '', suffix: '', locator: '' }
}
function sanitize({ paper, locator, prefix, suffix }: Entry): Entry {
  return { paper: source(paper), locator: clean(locator), prefix: clean(prefix), suffix: clean(suffix) }
}
function decode(code: string): Citation | Bibliography {
  try {
    if (!/^RS1_[a-zA-Z0-9_-]+$/.test(code) || code.length > 24000) throw Error()
    const bytes = atob(code.slice(4).replaceAll('-', '+').replaceAll('_', '/'))
    const data = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0))),
    )
    if (data.style !== 'numeric' && data.style !== 'author-year') throw Error()
    if (data.kind === 'bib') return { kind: 'bib', style: data.style }
    if (
      data.kind !== 'cite' ||
      !Array.isArray(data.entries) ||
      !data.entries.length ||
      !/^[a-f0-9]{32}$/.test(data.uid)
    )
      throw Error()
    return { kind: 'cite', style: data.style, uid: data.uid, entries: data.entries.map(sanitize) }
  } catch {
    throw new Error('发现无法读取的 RefShelf 引文，已保留原文')
  }
}

export async function readWord(papers: Paper[]): Promise<WordDoc> {
  const { fields, ...snapshot } = await call<Snapshot>('wordRead')
  const current = new Map(papers.filter((p) => !p.trashed).map((p) => [p.id, p]))
  const missing = new Set<string>(),
    seen = new Set<string>()
  const groups: Group[] = []
  let bibliography: Field | undefined,
    style: Style = 'numeric',
    active: number | undefined
  const { cursor, selectionEnd } = snapshot
  for (const field of fields) {
    const payload = decode(field.code)
    if (payload.kind === 'bib') {
      if (bibliography) throw new Error('文稿中有多份 RefShelf 书目，请只保留一份')
      bibliography = field
      style = payload.style
      continue
    }
    if (!groups.length && !bibliography) style = payload.style
    // Word duplicates field codes on copy/paste. The next refresh gives each copy its own identity.
    if (seen.has(payload.uid)) payload.uid = groupID()
    seen.add(payload.uid)
    for (const entry of payload.entries) {
      let paper = current.get(entry.paper.id)
      const chain = new Set<string>()
      while (paper?.mergedInto && !chain.has(paper.id)) {
        chain.add(paper.id)
        paper = current.get(paper.mergedInto)
      }
      if (paper && !paper.mergedInto) entry.paper = source(paper)
      else missing.add(entry.paper.id)
    }
    const distinct = new Set<string>()
    payload.entries = payload.entries.filter(({ paper, locator, prefix, suffix }) => {
      const key = JSON.stringify([paper.id, locator, prefix, suffix])
      if (distinct.has(key)) return false
      distinct.add(key)
      return true
    })
    groups.push({ ...field, ...payload })
    if (
      (cursor > field.start && cursor < field.end) ||
      (cursor <= field.start && selectionEnd >= field.end && cursor !== selectionEnd)
    )
      active = field.index
  }
  return {
    ...snapshot,
    groups,
    active,
    style,
    bibliography,
    hasBibliography: !!bibliography,
    canInsert: cursor === selectionEnd && !fields.some((f) => cursor > f.start && cursor < f.end),
    missing: [...missing],
  }
}

function compose(doc: WordDoc, style: Style, edit?: Edit) {
  const rows: { field?: Group; entries: Entry[] }[] = doc.groups.map((field) => ({
    field,
    entries: field.entries,
  }))
  let at = -1
  if (edit) {
    if (!edit.entries.length) throw new Error('请先选择文献')
    const entries = edit.entries.map(sanitize)
    if (edit.index !== undefined) {
      at = rows.findIndex((row) => row.field?.index === edit.index)
      if (at < 0) throw new Error('找不到这组引文，请重新读取文稿')
      rows[at].entries = entries
    } else {
      if (!doc.canInsert) throw new Error('请在 Word 正文中放置光标，再重新读取文稿')
      at = doc.groups.filter((f) => f.end <= doc.cursor).length
      rows.splice(at, 0, { entries })
    }
  }
  return {
    rows,
    at,
    ...formatWord(
      rows.map((row) => row.entries),
      style,
    ),
  }
}

export function previewWord(doc: WordDoc, style: Style, edit?: Edit) {
  const { at, citations, bibliography } = compose(doc, style, edit)
  return edit ? citations[at] : bibliography
}

export async function applyWord(doc: WordDoc, style: Style, options: Options = {}) {
  const { rows, at, citations, bibliography } = compose(doc, style, options.edit)
  const unresolved = rows.some((row) => row.entries.some((e) => doc.missing.includes(e.paper.id)))
  // Allow one repaired group to be saved while other groups still need attention.
  if (
    unresolved &&
    (options.edit?.index === undefined ||
      style !== doc.style ||
      rows[at].entries.some((e) => doc.missing.includes(e.paper.id)))
  )
    throw new Error('请先重新关联缺失的文献')
  if (!rows.length && !doc.bibliography) throw new Error('请先插入引文')
  const updates: (Output & { index: number })[] = []
  let insert: Output | undefined, addList: Output | undefined
  function update(field: Field, output: Output) {
    if (field.text !== output.text || field.code !== output.code)
      updates.push({ index: field.index, ...output })
  }
  rows.forEach(({ field, entries }, i) => {
    if (unresolved && i !== at) return
    const output = {
      code: encode({ kind: 'cite', uid: field?.uid ?? groupID(), style, entries }),
      text: citations[i],
    }
    if (field) update(field, output)
    else insert = output
  })
  if (!unresolved && (doc.bibliography || options.bibliography)) {
    const output = { code: encode({ kind: 'bib', style }), text: bibliography || '参考文献' }
    if (doc.bibliography) update(doc.bibliography, output)
    else addList = output
  }
  if (updates.length || insert || addList)
    await call('wordApply', {
      token: doc.token,
      updates,
      ...(insert ? { insert } : {}),
      ...(addList ? { bibliography: addList } : {}),
    })
}
export async function copyWord(doc: WordDoc) {
  if (!doc.saved) throw new Error('请先在 Word 中保存 .docx 原稿')
  return call<string | null>('wordCopy', { token: doc.token })
}
