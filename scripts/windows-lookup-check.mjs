import { strict as assert } from 'node:assert'
import {
  downloadPDF,
  lookupReference,
  normalizeIdentifier,
  parseWebLink,
  validateSource,
} from './legacy-windows/lookup.mjs'

assert.equal(normalizeIdentifier('https://doi.org/10.1234/Example.', 'doi'), '10.1234/example')
assert.equal(normalizeIdentifier('arXiv:2401.01234v2', 'arxiv'), '2401.01234v2')
assert.equal(normalizeIdentifier('PMID: 123456', 'pmid'), '123456')
assert.equal(normalizeIdentifier('file:///tmp/a', 'doi'), '')

const imported = parseWebLink(
  'refshelf://import?title=Sample%20Paper&authors=Ada%20Lee&year=2025&doi=10.1234%2Ftest&url=https%3A%2F%2Fjournal.example%2Fpaper%3Futm_source%3Dx%26page%3D1&pdfURL=https%3A%2F%2Fjournal.example%2Fpaper.pdf%3Ftoken%3Dsecret',
)
assert.equal(imported.title, 'Sample Paper')
assert.equal(imported.doi, '10.1234/test')
assert.equal(imported.url, 'https://journal.example/paper?page=1')
assert.equal(imported.pdfURL, 'https://journal.example/paper.pdf')
assert.equal(imported.origin, 'journal.example')
assert.throws(() => parseWebLink('refshelf://import?title=x&url=https%3A%2F%2F127.0.0.1%2Fx'), {
  code: 'UNSAFE_URL',
})
assert.throws(() => parseWebLink('refshelf://import?title=x&title=y&url=https%3A%2F%2Fexample.org'), {
  code: 'INVALID_LINK',
})
assert.throws(() => validateSource('https://name:secret@example.org/paper'), { code: 'UNSAFE_URL' })
assert.throws(() => validateSource('https://[fc00::1]/paper'), { code: 'UNSAFE_URL' })
assert.equal(validateSource('https://[2606:4700:4700::1111]/paper'), 'https://[2606:4700:4700::1111]/paper')

const responses = new Map([
  [
    'api.crossref.org',
    JSON.stringify({
      status: 'ok',
      message: {
        DOI: '10.1234/test',
        title: ['Measured result'],
        author: [{ given: 'Ada', family: 'Lee' }],
        issued: { 'date-parts': [[2025]] },
        'container-title': ['Journal'],
        URL: 'https://doi.org/10.1234/test',
        link: [{ 'content-type': 'application/pdf', URL: 'https://journal.example/a.pdf' }],
      },
    }),
  ],
  [
    'export.arxiv.org',
    '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom"><entry><id>https://arxiv.org/abs/2401.01234v2</id><title> A &amp; B </title><published>2024-01-01T00:00:00Z</published><author><name>Ada Lee</name></author><arxiv:doi>10.1234/test</arxiv:doi></entry></feed>',
  ],
  [
    'eutils.ncbi.nlm.nih.gov',
    JSON.stringify({
      result: {
        uids: ['123456'],
        123456: {
          uid: '123456',
          title: 'PubMed title',
          authors: [{ name: 'A Lee' }],
          pubdate: '2023 Jan',
          fulljournalname: 'Medical Journal',
          articleids: [{ idtype: 'doi', value: '10.1234/pmid' }],
        },
      },
    }),
  ],
])
const transfer = async (url, options) => ({
  body: Buffer.from(responses.get(options.expectedHost)),
  headers: { 'content-type': options.accept },
})
assert.deepEqual(await lookupReference({ provider: 'doi', identifier: '10.1234/test' }, transfer), {
  title: 'Measured result',
  authors: 'Ada Lee',
  year: '2025',
  journal: 'Journal',
  doi: '10.1234/test',
  url: 'https://doi.org/10.1234/test',
  pdfURL: 'https://journal.example/a.pdf',
  origin: 'Crossref',
})
assert.equal(
  (await lookupReference({ provider: 'arxiv', identifier: '2401.01234v2' }, transfer)).title,
  'A & B',
)
assert.equal((await lookupReference({ provider: 'pmid', identifier: '123456' }, transfer)).doi, '10.1234/pmid')
await assert.rejects(lookupReference({ provider: 'doi', identifier: '10.1234/wrong' }, transfer), /不匹配/)
await assert.rejects(downloadPDF('https://127.0.0.1/example.pdf'), { code: 'UNSAFE_URL' })

console.log(
  'Windows lookup passed: identifiers, sanitized web handoff, three provider parsers, mismatch and private-network rejection',
)
