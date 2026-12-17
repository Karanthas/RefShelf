import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'

let snapshot = { token: 'fresh', name: 'Synthetic.docx', saved: true, cursor: 3, selectionEnd: 3, fields: [] }
const changes = []
globalThis.window = {
  webkit: {
    messageHandlers: {
      paper: {
        postMessage: async (msg) => {
          if (msg.op === 'wordRead') return structuredClone(snapshot)
          if (msg.op === 'wordApply') changes.push(msg)
          if (msg.op === 'wordCopy') return 'Submission.docx'
        },
      },
    },
  },
}
const { readWord, applyWord, copyWord, newEntry, previewWord } = await import('../web/word/document.ts')
const source = (id, authors, title) => ({
  id,
  key: id + '2025',
  authors,
  title,
  year: '2025',
  journal: 'Journal',
  doi: '',
  marks: [{ note: 'private note' }],
  tags: ['private tag'],
  url: 'private path',
  trashed: false,
})
const a = source('a', 'Ada Lee', 'First study'),
  b = source('b', '张平', '第二篇论文')
const c = source('c', 'K. Sun', 'Other study')
const papers = [a, b, c]
const pair = [{ ...newEntry(a), locator: 'p. 7', prefix: '参见 ', suffix: ' (附录)' }, newEntry(b)]
const start = await readWord(papers)
await applyWord(start, 'numeric', { edit: { entries: pair }, bibliography: true })
const first = changes.at(-1)
assert.equal(first.insert.text, '[参见 1, p. 7 (附录), 2]')
assert.doesNotMatch(Buffer.from(first.insert.code.slice(4), 'base64url').toString(), /private/)
const field = (index, data) => ({ ...data, index, start: index * 10, end: index * 10 + 9 })
snapshot.fields = [field(2, first.insert), field(3, first.bibliography)]
snapshot.cursor = snapshot.selectionEnd = 22
const imported = await readWord(papers)
assert.equal(imported.active, 2)
assert.equal(imported.canInsert, false)
assert.equal(imported.groups[0].entries[0].locator, 'p. 7')
assert.equal(await copyWord(imported), 'Submission.docx')
await assert.rejects(copyWord({ ...imported, saved: false }), /保存/)
await assert.rejects(applyWord(imported, 'numeric', { edit: { entries: pair } }), /光标/)
const edited = [{ ...pair[0], locator: 'pp. 8–9' }, pair[1]]
await applyWord(imported, 'author-year', { edit: { index: 2, entries: edited } })
const second = changes.at(-1)
assert.deepEqual(
  second.updates.map((x) => x.index),
  [2, 3],
)
assert.match(second.updates[0].text, /参见 Lee, 2025, pp. 8–9 \(附录\)/)
assert.equal(second.updates[1].text.split('\r').length, 3)
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify({ first, second }), { flag: 'wx' })
// An earlier citation renumbers the entire document. A pasted group gets its own identifier.
snapshot.cursor = snapshot.selectionEnd = 2
snapshot.fields = [field(2, first.insert), field(3, first.insert), field(4, first.bibliography)]
const copied = await readWord(papers)
assert.notEqual(copied.groups[0].uid, copied.groups[1].uid)
assert.equal(previewWord(copied, 'numeric', { entries: [newEntry(c)] }), '[1]')
await applyWord(copied, 'numeric', { edit: { entries: [newEntry(c)] } })
const earlier = changes.at(-1)
assert.equal(earlier.updates[0].text, '[参见 2, p. 7 (附录), 3]')
assert.equal(earlier.updates[2].text.split('\r').length, 4)
snapshot.fields = [field(1, first.insert), field(2, earlier.insert), field(3, earlier.updates[2])]
await applyWord(await readWord(papers), 'numeric')
assert.equal(changes.at(-1).updates[0].text, '[3]')
snapshot.fields = [field(1, earlier.insert), field(2, earlier.updates[2])]
await applyWord(await readWord(papers), 'numeric')
assert.equal(changes.at(-1).updates.at(-1).text.split('\r').length, 2)
snapshot.fields = [field(1, first.insert)]
const merged = await readWord([{ ...a, mergedInto: c.id }, b, c])
assert.equal(merged.groups[0].entries[0].paper.id, c.id)
await applyWord(start, 'numeric', { edit: { entries: [newEntry(a), newEntry(b), pair[0]] } })
snapshot.fields = [field(1, changes.at(-1).insert)]
await applyWord(await readWord([{ ...a, mergedInto: b.id }, b]), 'numeric')
assert.equal(changes.at(-1).updates[0].text, '[1, 参见 1, p. 7 (附录)]')
snapshot.fields = [field(1, first.insert)]
const lost = await readWord([b, c]),
  count = changes.length
assert.deepEqual(lost.missing, ['a'])
await assert.rejects(applyWord(lost, 'numeric'), /重新关联/)
assert.equal(changes.length, count)
await applyWord(lost, 'numeric', {
  edit: { index: 1, entries: [{ ...pair[0], paper: newEntry(c).paper }, pair[1]] },
})
assert.match(changes.at(-1).updates[0].text, /p\. 7/)
snapshot.fields = [field(1, { code: 'RS1_damaged' })]
await assert.rejects(readWord(papers), /保留原文/)
console.log(
  'Word document passed: metadata privacy, edits, reorder, deletion, pasted identities, merges, relinking, damaged fields and copy guards.',
)
