import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store, INDEX_VERSION } from './legacy-windows/store.mjs'
import { WindowsAgent } from './legacy-windows/agent.mjs'

import { pdf, bookmarkedPDF } from './windows-fixture.mjs'

const root = mkdtempSync(path.join(tmpdir(), 'refshelf-agent-windows-')),
  library = path.join(root, 'Library'),
  fresh = path.join(root, 'Fresh.pdf'),
  good = path.join(root, 'Good.pdf'),
  bad = path.join(root, 'Bad.pdf')
let store
try {
  store = new Store(library)
  await store.call('project', { name: 'Review' })
  await store.call('project', { name: 'Outside' })
  async function add(name, title, project = 'Review', pages = 1) {
    return (
      await store.call('importPDF', {
        name,
        bytes: pdf(...Array.from({ length: pages }, (_, i) => name + ' sample page ' + (i + 1))).toString(
          'base64',
        ),
        pages,
        project,
        metadata: { title, authors: 'Ada Doe', doi: '10.1234/fixture' },
      })
    ).paper
  }
  let main = await add('Main.pdf', 'Main', 'Review', 3),
    copy = await add('Copy.pdf', 'Copy'),
    outside = await add('Outside.pdf', 'Outside', 'Outside')
  await store.call('indexPage', {
    id: main.id,
    hash: main.hash,
    page: 1,
    ocr: false,
    blocks: [
      { text: '1. Results', box: [0.1, 0.1, 0.3, 0.04] },
      { text: 'Authorized evidence result.', box: [0.1, 0.2, 0.4, 0.05] },
      { text: '2. Discussion', box: [0.1, 0.5, 0.3, 0.04] },
      { text: 'Discussion evidence should stay out.', box: [0.1, 0.6, 0.5, 0.05] },
    ],
  })
  await store.call('indexError', { id: main.id, hash: main.hash, page: 2, error: 'fixture unavailable' })
  writeFileSync(fresh, pdf('Fresh evidence'))
  writeFileSync(good, pdf('Good evidence'))
  writeFileSync(bad, pdf('Bad evidence'))
  // One v2 page with an edit, and one freshly imported PDF with two bookmarks on one page.
  const old = await add('Archive.pdf', 'Old index', 'Outside', 2)
  await store.call('indexPage', {
    id: old.id,
    hash: old.hash,
    page: 1,
    blocks: [{ text: 'Old extraction', box: [0.1, 0.2, 0.3, 0.04] }],
  })
  await store.call('correct', { id: old.id, page: 1, index: 0, text: 'Reviewed reading' })
  store.db.exec('ALTER TABLE win_pages DROP COLUMN parser')
  store.close()
  store = new Store(library)
  const doc = (
    await store.call('importPDF', {
      name: 'Outline.pdf',
      bytes: bookmarkedPDF().toString('base64'),
      pages: 1,
      project: 'Outside',
    })
  ).paper
  const local = new WindowsAgent(store, { approve: async () => true })
  await local.request({
    op: 'authorize',
    project: 'Outside',
    ids: [old.id, doc.id],
    permissions: ['evidence', 'fulltext'],
  })
  assert.equal((await store.call('page', { id: old.id, page: 2 })).pending, true)
  assert.deepEqual(await store.call('nextPage'), { id: old.id, hash: old.hash, page: 2 })
  assert.equal(
    (await local.request({ op: 'read', id: old.id, page: 1 })).paragraphs[0].text,
    'Reviewed reading',
  )
  assert.equal((await store.call('page', { id: old.id, page: 2 })).pending, true)
  assert.equal(
    (await local.request({ op: 'read', id: old.id, page: 2 })).paragraphs[0].text,
    'Archive.pdf sample page 2',
  )
  await store.call('indexError', { id: old.id, hash: old.hash, page: 1, error: 'late failure' })
  assert.equal((await store.call('page', { id: old.id, page: 1 })).blocks[0].corrected, true)
  const alpha = await local.request({ op: 'read', id: doc.id, section: 'Alpha' })
  assert.deepEqual(
    alpha.paragraphs.map((p) => p.text),
    ['First finding.'],
  )
  const beta = await local.request({ op: 'evidence', id: doc.id, section: 'Beta', query: 'finding' })
  assert.deepEqual(
    beta.hits.map((p) => p.text),
    ['Next finding.'],
  )
  assert.equal((await store.call('page', { id: outside.id, page: 1 })).pending, true)
  writeFileSync(path.join(store.files, doc.id + '.pdf'), pdf('Replaced PDF'))
  const refused = await local.request({ op: 'evidence', id: doc.id, query: 'finding' })
  assert.equal(refused.state, 'unavailable')
  assert.deepEqual(refused.hits, [])
  await local.request({ op: 'end' })
  store.db.prepare('UPDATE win_pages SET parser=? WHERE id=?').run(INDEX_VERSION, main.id)
  let grants = 0,
    session = true
  const agent = new WindowsAgent(store, {
    processID: 4321,
    approve: async (grant) => {
      grants++
      assert.equal(grant.processID, 4321)
      return true
    },
    beginSession: () => '/mock.grant',
    sessionActive: () => session,
    endSession: () => {},
    inspectPDF: async (source) => {
      if (source === bad) throw new Error('fixture inspection failure')
      return { pages: 1, metadata: { title: 'Fresh' }, fieldSources: { title: 'filename' } }
    },
  })
  const auth = await agent.request({
    op: 'authorize',
    client: 'AgentCheck',
    project: 'Review',
    sources: [fresh],
    merges: [{ target: main.id, source: copy.id }],
    permissions: ['metadata', 'evidence', 'fulltext', 'bib', 'year', 'import', 'merge'],
  })
  assert.deepEqual(auth.ids, [copy.id, main.id].sort())
  assert.equal((await agent.request({ op: 'search', query: 'Main' })).items[0].id, main.id)
  assert.equal((await agent.request({ op: 'get', id: main.id })).title, 'Main')
  assert.equal(
    (await agent.request({ op: 'read', id: main.id, page: 1 })).paragraphs[0].text,
    'Authorized evidence result.',
  )
  const sections = await agent.request({ op: 'sections', id: main.id })
  assert.deepEqual(
    sections.sections.map((section) => section.title),
    ['1. Results', '2. Discussion'],
  )
  const results = await agent.request({ op: 'read', id: main.id, section: '1. Results' })
  assert.deepEqual(
    results.paragraphs.map((paragraph) => paragraph.text),
    ['Authorized evidence result.'],
  )
  const evidence = await agent.request({
    op: 'evidence',
    id: main.id,
    query: 'EVIDENCE',
    section: '1. Results',
  })
  assert.deepEqual(
    evidence.hits.map((hit) => hit.text),
    ['Authorized evidence result.'],
  )
  assert.ok(
    (await agent.request({ op: 'fulltext', id: main.id })).markdown.includes('Authorized evidence result.'),
  )
  const incomplete = await agent.request({ op: 'fulltext', id: main.id })
  assert.deepEqual(incomplete.missing, [])
  assert.ok(incomplete.markdown.includes('Main.pdf sample page 3'))
  assert.deepEqual(incomplete.unavailable, [2])
  assert.equal((await agent.request({ op: 'read', id: main.id, page: 2 })).state, 'unavailable')
  assert.equal((await agent.request({ op: 'read', id: main.id, page: 3 })).state, 'ready')
  assert.equal((await agent.request({ op: 'cite', ids: [main.id], style: 'author-year' })).items[0].text, 'Doe')
  assert.ok((await agent.request({ op: 'export', ids: [main.id] })).bib.includes(`{${main.key},`))
  let year = { id: main.id, version: main.version, year: '2026', source: 'fixture' }
  assert.equal(
    (await agent.request({ op: 'plan', operationID: 'year-1', items: [year] })).items[0].status,
    'ready',
  )
  const applied = await agent.request({ op: 'apply', operationID: 'year-1', items: [year] })
  assert.equal(applied.items[0].status, 'applied')
  assert.equal(store.db.prepare('SELECT actor FROM papers WHERE id=?').get(main.id).actor, 'agent:AgentCheck')
  const modern = await agent.request({op: 'cite', ids: [main.id], style: 'biblatex'})
  assert.ok(modern.bib.includes('date = {2026}') && modern.bib.includes('{' + main.key + ','))
  assert.equal(
    (await agent.request({ op: 'apply', operationID: 'year-1', items: [year] })).items[0].version,
    applied.items[0].version,
  )
  assert.equal((await agent.request({ op: 'audit', operationID: 'year-1' })).items[0].status, 'applied')
  assert.equal((await agent.request({ op: 'undo', operationID: 'year-1' })).items[0].status, 'undone')
  assert.equal(store.db.prepare('SELECT actor FROM papers WHERE id=?').get(main.id).actor, 'agent:AgentCheck')
  const repeatedUndo = await agent.request({ op: 'undo', operationID: 'year-1' })
  assert.equal(repeatedUndo.items[0].status, 'already-undone')
  assert.equal(repeatedUndo.items[0].undo.client, 'AgentCheck')
  assert.equal((await store.call('snapshot')).papers.find((p) => p.id === main.id).year, '')
  const importRequest = { op: 'apply', kind: 'import', operationID: 'import-1', items: [{ source: fresh }] }
  const imported = await agent.request(importRequest)
  assert.equal(imported.items[0].status, 'added')
  assert.equal((await agent.request(importRequest)).items[0].id, imported.items[0].id)
  assert.equal(
    (await agent.request({ op: 'audit', operationID: 'import-1' })).items[0].id,
    imported.items[0].id,
  )
  store.db.exec(
    "CREATE TEMP TRIGGER refuse_audit BEFORE UPDATE ON agent_operations BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
  )
  await assert.rejects(agent.request({ op: 'undo', operationID: 'import-1' }), /audit unavailable/)
  assert.equal(store.db.prepare('SELECT trashed FROM papers WHERE id=?').get(imported.items[0].id).trashed, 0)
  store.db.exec('DROP TRIGGER refuse_audit')
  assert.equal((await agent.request({ op: 'undo', operationID: 'import-1' })).items[0].status, 'undone')
  assert.equal((await agent.request({ op: 'undo', operationID: 'import-1' })).items[0].status, 'already-undone')
  main = (await store.call('snapshot')).papers.find((p) => p.id === main.id)
  copy = (await store.call('snapshot')).papers.find((p) => p.id === copy.id)
  const merge = { target: main.id, source: copy.id, targetVersion: main.version, sourceVersion: copy.version }
  assert.equal(
    (await agent.request({ op: 'plan', kind: 'merge', operationID: 'merge-1', items: [merge] })).items[0]
      .status,
    'ready',
  )
  const merged = await agent.request({ op: 'apply', kind: 'merge', operationID: 'merge-1', items: [merge] })
  assert.equal(merged.items[0].status, 'merged')
  assert.deepEqual((await agent.request({ op: 'get', id: main.id })).aliases, [copy.id])
  assert.equal((await agent.request({ op: 'undo', operationID: 'merge-1' })).items[0].status, 'undone')
  assert.equal((await agent.request({ op: 'undo', operationID: 'merge-1' })).items[0].status, 'already-undone')
  await assert.rejects(agent.request({ op: 'get', id: outside.id }), { code: 'FORBIDDEN' })
  const retry = (await store.call('snapshot')).papers
  const version = id => retry.find(p => p.id === id).version
  const save = store.call.bind(store)
  store.call = async (...args) => {
    const value = await save(...args)
    if (args[0] === 'save') session = false
    return value
  }
  await assert.rejects(agent.request({ op: 'apply', kind: 'merge', operationID: 'revoked-1',
    items: [{ ...merge, targetVersion: version(main.id), sourceVersion: version(copy.id) }] }), { code: 'EXPIRED' })
  store.call = save
  assert.equal(store.db.prepare('SELECT version FROM papers WHERE id=?').get(main.id).version, version(main.id))
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM agent_operations WHERE operation_id='revoked-1'").get().n, 0)
  await assert.rejects(agent.request({ op: 'get', id: main.id }), { code: 'UNAUTHORIZED' })
  session = true
  await agent.request({
    op: 'authorize',
    client: 'AgentCheck',
    project: 'Review',
    ids: [main.id, copy.id],
    sources: [good, bad],
    permissions: ['import'],
  })
  await assert.rejects(agent.request({ op: 'audit', operationID: 'import-1' }), /授权原文件/)
  await assert.rejects(agent.request(importRequest), /授权原文件/)
  await assert.rejects(
    agent.request({
      op: 'apply',
      kind: 'import',
      operationID: 'rollback-1',
      items: [{ source: good }, { source: bad }],
    }),
    /inspection failure/,
  )
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM papers WHERE json_extract(data,'$.title')='Fresh'").get().n,
    1,
  )
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM agent_operations WHERE operation_id='rollback-1'").get().n,
    0,
  )
  assert.equal(grants, 2)
  console.log(
    'Windows Agent passed: v2 upgrade, correction retention, scoped grants, actor attribution, revoked transaction rollback, idempotent year/import, merge audit and undo',
  )
} finally {
  store?.close()
  rmSync(root, { recursive: true, force: true })
}
