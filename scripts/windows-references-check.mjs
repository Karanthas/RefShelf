import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './legacy-windows/store.mjs'
import { References, parseReferences } from './legacy-windows/references.mjs'

const root = mkdtempSync(join(tmpdir(), 'refshelf-references-'))
let store
try {
  store = new Store(join(root, 'Library'))
  await store.call('project', { name: 'Review' })
  const lookup = async (row) => {
    if (row.identifier === '10.1234/offline') throw new Error('Offline')
    return {
      title: 'Resolved paper',
      authors: 'Ada Lee',
      year: '2025',
      journal: 'Journal',
      doi: row.identifier,
      url: 'https://doi.org/' + row.identifier,
    }
  }
  let refs = new References(store, { lookup })
  const bib =
    '@article{Lee:2025_A, title={Stable {Keys}}, author={Lee, Ada and Doe, Bob}, year={2025}, journal={Example}, doi={10.1234/test}, url={http://example.org/paper}}'
  const staged = await refs.call('importReferences', { text: bib, format: 'bib', project: 'Review' })
  assert.equal(staged[0].authors, 'Lee, Ada; Doe, Bob')
  assert.equal(staged[0].url, 'https://example.org/paper')
  assert.equal(
    (await refs.call('commitReferences', { items: [{ token: staged[0].token }], project: 'Review' })).added,
    1,
  )
  let snapshot = refs.snapshot(await store.call('snapshot'))
  let original = snapshot.papers[0]
  assert.equal(original.key, 'Lee:2025_A')
  assert.deepEqual(original.projects, ['Review'])
  const macro = parseReferences(
    '@string{venue = "Journal" # " of Evidence"}\n@article{Team2025, title={A \\{Grouped\\} Study}, author={{Research and Development Team} and Lee, Ada}, year=2025, journal=venue}',
    'bib',
  )[0]
  assert.equal(macro.journal, 'Journal of Evidence')
  assert.equal(macro.title, 'A {Grouped} Study')
  assert.equal(macro.authors, 'Research and Development Team; Lee, Ada')
  assert.equal(parseReferences('@article{Broken, title="unfinished}', 'bib')[0].error, 'BibTeX 记录括号不完整')
  await store.call('save', { paper: { ...original, authors: 'Manual correction' } })
  original = refs.snapshot(await store.call('snapshot')).papers[0]

  const duplicate = (
    await refs.call('importReferences', {
      text: '@article{Other, title={New title}, doi={10.1234/test}, url={https://second.example/paper}}',
      format: 'bib',
      project: 'Review',
    })
  )[0]
  assert.equal(duplicate.duplicate, original.id)
  assert.equal((await refs.call('commitReferences', { items: [{ token: duplicate.token }] })).duplicates, 1)
  snapshot = refs.snapshot(await store.call('snapshot'))
  assert.equal(snapshot.papers[0].title, 'Stable Keys')
  assert.equal(snapshot.papers[0].authors, 'Manual correction')
  assert.deepEqual(snapshot.papers[0].otherURLs, ['https://second.example/paper'])

  const mixed = parseReferences('doi: 10.1234/offline, arXiv:2401.01234v2\nPMID: 123456', 'ids')
  assert.deepEqual(
    mixed.map((row) => row.provider),
    ['doi', 'arxiv', 'pmid'],
  )
  assert.equal(
    parseReferences('TY  - JOUR\nTI  - Measuring AI Adoption\nAU  - Lee, Ada\nER  - ', 'ris')[0].title,
    'Measuring AI Adoption',
  )
  const pending = (
    await refs.call('importReferences', { text: '10.1234/offline', format: 'ids', project: 'Review' })
  )[0]
  const failed = await refs.call('lookupReference', { token: pending.token })
  assert.equal(failed.error, 'Offline')
  refs = new References(store, { lookup })
  assert.equal(refs.snapshot(await store.call('snapshot')).pending[0].error, 'Offline')
  const retried = await refs.call('retryReference', { token: pending.token, text: '10.1234/test' })
  const resolved = await refs.call('lookupReference', { token: retried.token })
  assert.equal(resolved.title, 'Resolved paper')
  assert.equal((await refs.call('commitReferences', { items: [{ token: resolved.token }] })).duplicates, 1)

  const conflict = (
    await refs.call('importReferences', {
      text: '@article{Lee:2025_A, title={Another}, author={Smith}, year={2025}}',
      format: 'bib',
    })
  )[0]
  assert.equal(conflict.keyConflict, true)
  assert.equal(
    (await refs.call('commitReferences', { items: [{ token: conflict.token }] })).errors[0].error,
    '请确认建议引用键',
  )
  assert.equal(
    (await refs.call('commitReferences', { items: [{ token: conflict.token, acceptKey: true }] })).added,
    1,
  )
  snapshot = refs.snapshot(await store.call('snapshot'))
  const imported = snapshot.papers.find((item) => item.id === conflict.token)
  assert.equal(imported.canUndoImport, true)
  await refs.call('undoReference', { id: imported.id, version: imported.version })
  assert.equal(
    refs.snapshot(await store.call('snapshot')).papers.find((item) => item.id === imported.id).trashed,
    true,
  )

  const web = (
    await refs.previewWeb({
      title: 'Stable Keys',
      doi: '10.1234/test',
      url: 'https://journal.example/article',
      origin: 'journal.example',
    })
  )[0]
  assert.equal(web.duplicate, original.id)
  assert.equal((await refs.call('commitReferences', { items: [{ token: web.token }] })).duplicates, 1)
  assert.equal(refs.snapshot(await store.call('snapshot')).pending.length, 0)
  const localPDF = (
    await store.call('importPDF', {
      name: 'Local.pdf',
      bytes: Buffer.from('%PDF-1.4\nlocal DOI fixture').toString('base64'),
      pages: 1,
      project: 'Review',
      metadata: { title: 'Different local title', doi: 'https://doi.org/10.1234/TEST' },
    })
  ).paper
  snapshot = refs.snapshot(await store.call('snapshot'))
  assert.ok(snapshot.papers.find((item) => item.id === localPDF.id).related.includes(original.id))
  console.log(
    'Windows references passed: BibTeX/RIS/IDs, persisted retry, duplicate preservation, key approval and undo, web preview',
  )
} finally {
  store?.close()
  rmSync(root, { recursive: true, force: true })
}
