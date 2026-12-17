import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ProjectBib } from './legacy-windows/project-bib.mjs'

const root = mkdtempSync(path.join(tmpdir(), 'refshelf-project-bib-'))
const library = path.join(root, 'Library')
const restored = path.join(root, 'Restored')
const output = path.join(root, 'Writing')
const preferences = path.join(root, 'Preferences', 'project-bib.json')
mkdirSync(library)
mkdirSync(restored)
mkdirSync(output)

let generation = 1
let snapshots = 0
let papers = [
  { id: 'source', key: 'Zhu2024', projects: ['Review'], trashed: false, mergedInto: 'target' },
  { id: 'target', key: 'Lee2025', projects: ['Review'], trashed: false },
  { id: 'other', key: 'Wang2023', projects: ['Review'], trashed: false },
  { id: 'trash', key: 'Bad2020', projects: ['Review'], trashed: true },
]
const calls = []
const store = {
  async call(operation, args) {
    if (operation === 'snapshot') {
      snapshots++
      return { projects: ['Review', 'Empty'], papers: structuredClone(papers) }
    }
    assert.equal(operation, 'bib')
    calls.push(structuredClone(args))
    return `${args.format}:${args.ids.join(',')}:generation-${generation}\n`
  },
}

try {
  const manager = new ProjectBib(preferences)
  const firstBibtex = path.join(output, 'Review.bib')
  let bibtex = firstBibtex
  let links = await manager.bind(library, store, 'Review', 'bibtex', bibtex)
  assert.deepEqual(calls[0], { ids: ['target', 'other'], format: 'bibtex' })
  assert.equal(readFileSync(bibtex, 'utf8'), 'bibtex:target,other:generation-1\n')
  assert.deepEqual(links, [{ project: 'Review', format: 'bibtex', file: 'Review.bib', status: 'ok' }])
  assert.equal(await manager.isManaged(bibtex), true)
  bibtex = path.join(output, 'Review-replaced.bib')
  links = await manager.bind(library, store, 'Review', 'bibtex', bibtex)
  assert.equal(links.find((link) => link.format === 'bibtex').file, 'Review-replaced.bib')
  assert.equal(readFileSync(firstBibtex, 'utf8'), 'bibtex:target,other:generation-1\n')
  assert.equal(await manager.isManaged(firstBibtex), false)
  const failedReplacement = path.join(output, 'Failed-replacement.bib')
  await assert.rejects(
    manager.bind(library, store, 'Review', 'bibtex', failedReplacement, () => false),
    /文献库已切换/,
  )
  assert.equal(await manager.isManaged(bibtex), true)
  assert.equal(await manager.isManaged(failedReplacement), false)

  const biblatex = path.join(output, 'Review-biblatex.bib')
  links = await manager.bind(library, store, 'Review', 'biblatex', biblatex)
  assert.equal(links.length, 2)
  assert.equal(readFileSync(biblatex, 'utf8'), 'biblatex:target,other:generation-1\n')
  await assert.rejects(manager.bind(library, store, 'Empty', 'bibtex', biblatex), /已有文件不会被覆盖/)
  await assert.rejects(
    manager.bind(library, store, 'Empty', 'bibtex', path.join(library, 'Inside.bib')),
    /文献库内部/,
  )
  const switched = path.join(output, 'Switched.bib')
  await assert.rejects(
    manager.bind(library, store, 'Empty', 'bibtex', switched, () => false),
    /文献库已切换/,
  )
  assert.equal(await manager.isManaged(switched), false)

  generation = 2
  writeFileSync(bibtex, 'manual edit\n')
  const beforeSync = snapshots
  links = await manager.sync(library, store)
  assert.equal(snapshots, beforeSync + 1)
  assert.equal(links.find((link) => link.format === 'bibtex').status, 'conflict')
  assert.equal(readFileSync(bibtex, 'utf8'), 'manual edit\n')
  assert.equal(readFileSync(biblatex, 'utf8'), 'biblatex:target,other:generation-2\n')

  writeFileSync(bibtex, 'bibtex:target,other:generation-1\n')
  links = await manager.sync(library, store)
  assert.equal(links.find((link) => link.format === 'bibtex').status, 'conflict')
  assert.equal(readFileSync(bibtex, 'utf8'), 'bibtex:target,other:generation-1\n')
  const resumed = path.join(output, 'Review-resumed.bib')
  links = await manager.bind(library, store, 'Review', 'bibtex', resumed)
  assert.equal(readFileSync(resumed, 'utf8'), 'bibtex:target,other:generation-2\n')
  assert.equal(readFileSync(bibtex, 'utf8'), 'bibtex:target,other:generation-1\n')
  bibtex = resumed

  unlinkSync(bibtex)
  links = await manager.sync(library, store)
  assert.equal(links.find((link) => link.format === 'bibtex').status, 'missing')
  writeFileSync(bibtex, 'bibtex:target,other:generation-2\n')
  links = await manager.sync(library, store)
  assert.equal(links.find((link) => link.format === 'bibtex').status, 'missing')
  bibtex = path.join(output, 'Fresh.bib')
  await manager.bind(library, store, 'Review', 'bibtex', bibtex)
  unlinkSync(bibtex)
  const unrelated = path.join(output, 'unrelated.txt')
  writeFileSync(unrelated, 'keep me')
  symlinkSync(unrelated, bibtex)
  links = await manager.sync(library, store)
  assert.equal(links.find((link) => link.format === 'bibtex').status, 'error')
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep me')

  links = await manager.unbind(library, 'Review', 'bibtex')
  assert.equal(links.length, 1)
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep me')
  assert.equal((await new ProjectBib(preferences).sync(library, store)).length, 1)
  assert.deepEqual(await new ProjectBib(preferences).sync(restored, store), [])
  const unusedPreferences = path.join(root, 'Unused', 'project-bib.json')
  assert.deepEqual(await new ProjectBib(unusedPreferences).sync(restored, store), [])
  assert.equal(existsSync(unusedPreferences), false)

  const manuscript = path.join(output, 'Manuscript.bib')
  const actual = { call: (op, args) => op === 'snapshot' ? store.call(op, args) :
    args.ids.map(id => `@article{${papers.find(p => p.id === id).key},\n  title = {{Original}}\n}\n`).join('\n') }
  delete papers[0].mergedInto
  await manager.bind(restored, actual, 'Review', 'biblatex', manuscript)
  const original = readFileSync(manuscript, 'utf8')
  papers[0].mergedInto = 'target'
  const [paused] = await manager.sync(restored, actual)
  assert.equal(paused.status, 'conflict')
  assert.match(paused.message, /Zhu2024 → Lee2025/)
  assert.equal(readFileSync(manuscript, 'utf8'), original)

  papers = []
  const empty = path.join(output, 'Empty.bib')
  links = await manager.bind(library, store, 'Empty', 'bibtex', empty)
  assert.equal(readFileSync(empty, 'utf8'), '')
  assert.equal(links.length, 2)
  assert.equal(calls.at(-1).format, 'biblatex')

  writeFileSync(preferences, '{broken')
  await assert.rejects(new ProjectBib(preferences).sync(library, store), /设置已损坏/)
  console.log(
    'Windows project bibliography passed: complete project scope, merge handling, ASCII key order, two formats, safe rebind, empty project, persistence, library isolation, persistent external-edit conflict, missing and symlink protection, unbind and managed-file detection.',
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
