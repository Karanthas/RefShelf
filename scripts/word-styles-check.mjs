import { strict as assert } from 'node:assert'
import { formatWord } from '../web/word/styles.ts'

const paper = (id, authors, year, title, journal = '', doi = '') => ({
  id,
  key: id,
  title,
  authors,
  year,
  journal,
  doi,
})
const a = paper('a', 'Ada Lee; Bo Wu; Cy Park', '2025', 'First result', 'Journal', '10.1/a')
const b = paper('b', 'Ada Lee; Bo Wu; Cy Park', '2025', 'Second result')
const c = paper('c', '王明; 李芳', '', '中文结果')
const d = paper('d', '', '', 'Anonymous study')
const groups = [
  [
    { paper: a, prefix: '参见 ', suffix: '', locator: 'p. 3' },
    { paper: b, prefix: '', suffix: ' 补充', locator: 'ch. 2' },
  ],
  [{ paper: a, prefix: '', suffix: '', locator: '' }],
  [{ paper: c, prefix: '', suffix: '', locator: '第 8 页' }],
  [{ paper: d, prefix: 'see\n', suffix: '\0 note', locator: '' }],
]

const numeric = formatWord(groups, 'numeric')
assert.deepEqual(numeric.citations, ['[参见 1, p. 3, 2, ch. 2 补充]', '[1]', '[3, 第 8 页]', '[see 4  note]'])
assert.equal(numeric.bibliography.split('\r').length, 5)
assert.equal(numeric.bibliography.match(/First result/gu)?.length, 1)
assert.match(numeric.bibliography, /https:\/\/doi.org\/10\.1\/a/)
assert.match(
  numeric.bibliography,
  /\[1\]\. Ada Lee; Bo Wu; Cy Park\. First result\. Journal\. 2025\. https:\/\/doi\.org\/10\.1\/a\./u,
)

const author = formatWord(groups, 'author-year')
assert.equal(author.citations[0], '(参见 Lee et al., 2025a, p. 3; Lee et al., 2025b, ch. 2 补充)')
assert.equal(author.citations[2], '(王明、李芳, 无日期, 第 8 页)')
assert.equal(author.citations[3], '(see Anonymous study, n.d.  note)')
assert.match(author.bibliography, /Ada Lee; Bo Wu; Cy Park\. \(2025a\)\. First result\. Journal/u)
assert.equal(author.bibliography.match(/Anonymous study/gu)?.length, 1)
const undated = formatWord([groups[0].map(entry => ({ ...entry, paper: { ...entry.paper, year: '' } }))], 'author-year')
for (const text of [undated.citations[0], undated.bibliography]) assert.match(text, /n\.d\.a.*n\.d\.b/s)
assert.doesNotMatch(author.bibliography, /[\n\0]/u)
assert.deepEqual(formatWord([], 'numeric'), { citations: [], bibliography: '' })
assert.throws(() => formatWord([], /** @type {never} */ ('external')), /外部 CSL/u)

console.log(
  'Word styles passed: CSL layouts, appearance order, deduplication, numeric and author-year groups, locators, affixes, same-year suffixes, CJK, missing year and DOI.',
)
