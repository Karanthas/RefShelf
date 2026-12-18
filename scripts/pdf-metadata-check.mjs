import assert from 'node:assert/strict'
import { metadataCandidates } from '../windows/pdf.ts'

// One cover + article. No library, network, PDF rendering or external fixtures.
const pdf = {
  numPages: 2,
  getMetadata: async () => ({
    info: { Title: 'Microsoft Word - draft.doc', CreationDate: 'D:20100101', Author: 'Untitled' },
    metadata: new Map([['dc:creator', ['Jane Smith', 'Tao Li']], ['prism:publicationname', 'Transit Review']]),
  }),
}
const line = (text, y, height = .016) => ({ text, box: [.1, y, .8, height] })
const results = await metadataCandidates(pdf, 'draft_2025', async page => page === 1
  ? [line('Cover page', .1)]
  : [
    line('Urban Heat and', .1, .03), line('Evening Travel', .14, .03),
    line('Jane Smith and Tao Li', .2), line('University of Ontario', .23),
    line('DOI: 10.1234/ONE.', .27), line('DOI: 10.1234/two', .3),
    line('arXiv:2401.12345v2', .33), { ...line('PMID: 12345678', .36), ocr: true },
    line('Abstract', .4), line('References', .7), line('[1] DOI: 10.1234/other', .8),
  ])
const field = key => results.find(item => item.field === key)
assert.equal(field('title').value, 'Urban Heat and Evening Travel')
assert.equal(field('title').reliable, true)
assert.equal(field('title').evidence.page, 2)
assert.ok(field('title').evidence.box[3] > .06)
assert.equal(field('authors').value, 'Jane Smith; Tao Li')
assert.equal(field('journal').value, 'Transit Review')
assert.equal(field('journal').source, 'pdf.xmp')
assert.equal(field('year').value, '2025')
assert.equal(field('year').reliable, false)
assert.equal(field('arxiv').value, '2401.12345v2')
assert.equal(field('pmid').source, 'ocr')
assert.equal(field('pmid').reliable, false)
assert.deepEqual(results.filter(item => item.field === 'doi').map(item => [item.value, item.reliable]),
  [['10.1234/one', false], ['10.1234/two', false]])
