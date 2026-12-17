import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, libraryPath } from './legacy-windows/store.mjs'
import { pdf } from './windows-fixture.mjs'
import { parseReferences } from './legacy-windows/references.mjs'
import { ProjectBib } from './legacy-windows/project-bib.mjs'

// Small, text-only PDF. CI needs neither a personal paper nor a Windows file picker.
const line = 'The effect did not exceed 15 percent.'
const root = mkdtempSync(join(tmpdir(), 'refshelf-windows-'))
const active = join(root, 'Library')
const snapshot = join(root, 'Backup')
const copy = join(root, 'Restored')
let db
try {
  assert.throws(() => libraryPath(root), { code: 'MISSING_LIBRARY' })
  db = new Store(active)
  const prefs = join(root, 'Preferences')
  mkdirSync(prefs)
  const file = join(prefs, 'host.json')
  writeFileSync(file, JSON.stringify({ library: join(root, 'Missing') }))
  assert.throws(() => libraryPath(root), { code: 'MISSING_LIBRARY' })
  writeFileSync(file, JSON.stringify({ library: active }))
  assert.equal(libraryPath(root), active)
  const bytes = pdf(line).toString('base64')
  const project = 'Review'
  await db.call('project', { name: project })
  const { id } = await db.call('importPDF', {
    name: 'Evidence.pdf',
    bytes,
    pages: 1,
    project,
    metadata: {
      title: 'Evidence',
      authors: 'Ada Lee',
      year: '2025',
      url: 'https://example.org/a_b?x=1&y=2',
      pmid: '123456',
    },
  })
  const original = (await db.call('snapshot')).papers[0]
  const { key, hash } = original
  const box = [0.118, 0.1, 0.45, 0.023]
  await db.call('pause', { paused: true })
  assert.equal(await db.call('nextPage'), null)
  await db.call('pause', { paused: false })
  assert.deepEqual(await db.call('nextPage'), { id, hash, page: 1 })
  await db.call('indexPage', { id, hash, page: 1, ocr: false, error: 'OCR unavailable', blocks: [{ text: line, box }] })
  assert.equal(await db.call('nextPage'), null)
  assert.equal((await db.call('page', { id, page: 1 })).partial, true)
  assert.equal((await db.call('progress')).failed, 1)
  assert.deepEqual(await db.call('search', { query: 'Evidence' }), [])
  const hit = (await db.call('search', { query: '15 percent' }))[0]
  assert.equal(hit.id, id)
  assert.equal(hit.page, 1)
  assert.deepEqual(await db.call('search', { query: '15 percent', project: 'Elsewhere', details: true }), {
    items: [], truncated: false,
  })
  assert.equal((await db.call('search', { query: '15 percent', project, details: true })).items[0].id, id)
  assert.equal(await db.call('pdf', { id }), bytes)
  await db.call('correct', { id, page: 1, index: 0, text: line + ' 核对' })
  assert.equal((await db.call('search', { query: '核对', id }))[0].page, 1)
  const document = JSON.parse(await db.call('json', { id }))
  assert.deepEqual(document.unavailable, [1])
  assert.equal(document.incomplete, true)
  assert.deepEqual(document.pages[0].blocks[0].box, box)
  assert.equal(document.pages[0].blocks[0].text, line + ' 核对')
  assert.ok((await db.call('markdown', { id })).includes(line + ' 核对'))
  // v3 stored a mixed page as complete even when OCR failed.
  db.db.prepare("UPDATE win_pages SET parser=3,status='done',error=NULL WHERE id=?").run(id)
  assert.deepEqual(await db.call('nextPage'), { id, hash, page: 1 })
  await db.call('indexPage', { id, hash, page: 1, blocks: [{ text: 'New segmentation', box }] })
  assert.equal((await db.call('page', { id, page: 1 })).partial, true)
  assert.equal(await db.call('nextPage'), null)
  await db.call('retry')
  await db.call('indexPage', { id, hash, page: 1, blocks: [{ text: line, box }] })
  assert.equal((await db.call('page', { id, page: 1 })).blocks[0].text, line + ' 核对')
  assert.equal((await db.call('progress')).failed, 0)
  const mark = {
    id: 'note-1',
    page: hit.page,
    boxes: [box],
    text: line,
    note: '核对否定词',
    translation: '',
    hash,
  }
  await db.call('save', { paper: { ...original, marks: [mark] } })
  await assert.rejects(db.call('save', { partial: true, paper: { id, hash, version: original.version, title: 'Stale edit' } }), {
    code: 'VERSION_CONFLICT',
  })
  db.close()
  db = new Store(active)
  const current = (await db.call('snapshot')).papers[0]
  assert.deepEqual(current.marks, [mark])
  assert.equal(current.drafts[0].paper.title, 'Stale edit')
  assert.deepEqual(current.drafts[0].paper.marks, [mark])
  const bib = join(root, 'Review.bib')
  await db.call('export', { ids: [id], path: bib })
  assert.ok(readFileSync(bib, 'utf8').includes('{' + key + ','))
  const title = '双语 NASA & C_1 {test} 50% #2 $5 ~ ^ \\ }'
  const corrected = {
    ...current,
    title,
    journal: '科学 & Methods',
    year: '2026',
    authors: '王 明； Lee, Ada; Research and Development Team',
    doi: 'https://doi.org/10.1234/test_a',
  }
  const projectBib = new ProjectBib(join(prefs, 'project-bib.json'))
  const autoFile = join(root, 'Linked.bib')
  await projectBib.bind(active, db, project, 'biblatex', autoFile)
  const before = readFileSync(autoFile, 'utf8')
  await db.call('save', { paper: corrected })
  assert.equal((await projectBib.sync(active, db))[0].status, 'ok')
  assert.notEqual(readFileSync(autoFile, 'utf8'), before)
  for (const format of ['bibtex', 'biblatex']) {
    const output = await db.call('export', { ids: [id, id], format })
    assert.ok(output.includes(format === 'bibtex' ? 'journal = ' : 'journaltitle = '))
    assert.ok(output.includes(format === 'bibtex' ? 'year = {2026}' : 'date = {2026}'))
    const entries = parseReferences(output, 'bib')
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.equal(entry.error, undefined)
    assert.equal(entry.key, key)
    assert.equal(entry.title, title)
    assert.equal(entry.authors, '王 明; Lee, Ada; Research and Development Team')
    assert.equal(entry.journal, corrected.journal)
    assert.equal(entry.url, corrected.url)
    assert.equal(entry.doi, '10.1234/test_a')
    assert.equal(entry.pmid, '123456')
    assert.ok(!output.includes(mark.note))
    if (format === 'biblatex') assert.equal(readFileSync(autoFile, 'utf8'), output)
  }
  await assert.rejects(db.call('export', { ids: [id], format: 'bad' }), { code: 'INVALID_ARGUMENT' })
  mkdirSync(snapshot)
  mkdirSync(copy)
  await db.call('backup', { destination: snapshot })
  writeFileSync(join(snapshot, 'files', '.DS_Store'), 'Finder metadata')
  await db.call('restore', { source: snapshot, destination: copy })
  db.close()
  db = new Store(copy)
  const restored = (await db.call('snapshot')).papers[0]
  assert.deepEqual(await projectBib.sync(copy, db), [])
  assert.equal(restored.key, key)
  assert.deepEqual(restored.projects, [project])
  assert.deepEqual(restored.marks, [mark])
  assert.equal(await db.call('pdf', { id }), bytes)
  assert.equal((await db.call('search', { id, query: 'percent. 核对' }))[0].page, 1)
  const nested = join(copy, 'Nested')
  await assert.rejects(db.call('restore', { source: snapshot, destination: nested }), {
    code: 'UNSAFE_PATH',
  })
  const alias = join(root, 'Library alias')
  symlinkSync(copy, alias, 'junction')
  await assert.rejects(db.call('restore', { source: snapshot, destination: join(alias, 'Nested') }), {
    code: 'UNSAFE_PATH',
  })
  const rejected = join(root, 'Rejected')
  mkdirSync(rejected)
  writeFileSync(join(snapshot, 'files', id + '.pdf'), 'incomplete')
  await assert.rejects(db.call('restore', { source: snapshot, destination: rejected }), {
    code: 'CORRUPT_LIBRARY',
  })
  assert.deepEqual(readdirSync(rejected), [])
  console.log(
    'Windows store passed: project, PDF, pause/resume, offline search, corrections, Markdown/JSON, notes, stale draft, BibTeX and BibLaTeX roundtrip, linked project refresh, verified restore and damaged backup rejection',
  )
} finally {
  db?.close()
  rmSync(root, { recursive: true, force: true })
}
