import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { resolve } from 'node:path'
import { WindowsAgent } from './legacy-windows/agent.mjs'
import { Store } from './legacy-windows/store.mjs'

const [mode, rawLibrary, expectedID] = process.argv.slice(2)
if (!['create', 'verify'].includes(mode) || !rawLibrary) {
  throw new Error('usage: windows-native-fixture.mjs create|verify <library> [id]')
}

const library = resolve(rawLibrary)
const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF')
const store = new Store(library)

try {
  if (mode === 'create') {
    await store.call('project', { name: 'Review' })
    const imported = await store.call(
      'importPDF',
      {
        name: 'Legacy.pdf',
        bytes: pdf.toString('base64'),
        pages: 1,
        project: 'Review',
        metadata: {
          title: 'Legacy fixture',
          authors: 'Ada Lee',
          doi: '10.1234/legacy',
        },
      },
      'desktop:import',
    )
    const paper = imported.paper
    const saved = await store.call(
      'save',
      {
        paper: {
          ...paper,
          marks: [
            {
              id: 'legacy-note',
              hash: paper.hash,
              page: 1,
              text: 'Evidence',
              note: '旧版批注',
              translation: '',
              boxes: [[0.1, 0.1, 0.4, 0.05]],
            },
          ],
        },
      },
      'desktop',
    )
    const agent = new WindowsAgent(store, { approve: async () => true, clientIdentity: 'Legacy' })
    await agent.request({op:'authorize', project:'Review', ids:[saved.id], permissions:['year']})
    const operation = {op:'apply',operationID:'legacy-year-1',items:[{version:saved.version,id:saved.id,year:'2024',source:'出版商'}]}
    const change = await agent.request(operation)
    assert.equal(change.items[0].status,'applied')
    process.stdout.write(
      JSON.stringify({ operation, id: saved.id, hash: saved.hash, version: saved.version, pdf: pdf.toString('base64') }),
    )
  } else {
    assert.ok(expectedID, 'verify requires the fixture id')
    const snapshot = await store.call('snapshot')
    const paper = snapshot.papers.find((value) => value.id === expectedID)
    assert.ok(paper, 'the Rust-written paper is visible to the v1 store')
    assert.equal(paper.title, 'Rust updated')
    assert.equal(paper.year, '2026')
    assert.equal(paper.version, 5)
    assert.equal(paper.marks.length, 1)
    assert.equal(paper.marks[0].note, '旧版批注')
    assert.equal(Buffer.from(await store.call('pdf', { id: expectedID }), 'base64').compare(pdf), 0)
    assert.ok(paper.drafts.some((draft) => draft.paper.title === 'Stale from Rust'))
    process.stdout.write(JSON.stringify({ ok: true, id: paper.id, version: paper.version }))
  }
} finally {
  store.close()
}
