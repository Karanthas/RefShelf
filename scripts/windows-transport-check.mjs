import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store } from '../windows/store.mjs'
import { pdf } from './windows-fixture.mjs'

const root = mkdtempSync(path.join(tmpdir(), 'refshelf-transport-windows-'))
try {
  const store = new Store(path.join(root, 'RefShelf', 'Library'))
  await store.call('project', { name: 'Review' })
  store.close()

  const entry = new URL('../windows/cli.mjs', import.meta.url)
  function run(mode, input, flags = []) {
    const result = spawnSync(process.execPath, [...flags, fileURLToPath(entry), mode], {
      env: { ...process.env, LOCALAPPDATA: root },
      input: input.join('\n') + '\n',
      encoding: 'utf8',
      timeout: 10000,
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const lines = result.stdout.trim().split('\n')
    return { values: lines.map((line) => JSON.parse(line)), stderr: result.stderr }
  }

  const latest = '2026-07-28'
  const mcp = run('--mcp', [
    '{',
    '[]',
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', method: 'unknown/notification' }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'server/discover' }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': latest } },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'ping',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'other', arguments: {} } }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'paper', arguments: { op: 'search' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'unknown' }),
  ]).values
  assert.equal(mcp.length, 9, 'notifications must not produce responses')
  assert.equal(mcp[0].error.code, -32700)
  assert.equal(mcp[1].error.code, -32600)
  assert.equal(mcp[2].result.protocolVersion, '2025-06-18')
  assert.equal(mcp[2].result.serverInfo.version, '1.0.0')
  assert.deepEqual(mcp[3].result.supportedVersions, [
    latest,
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
  ])
  const toolList = mcp[4].result
  assert.equal(toolList.resultType, 'complete')
  assert.equal(toolList.ttlMs, 0)
  assert.equal(toolList.cacheScope, 'private')
  const schema = toolList.tools[0].inputSchema
  assert.deepEqual(schema.required, ['op'])
  assert.equal(schema.additionalProperties, false)
  assert.ok(schema.properties.op.enum.includes('authorize'))
  assert.deepEqual(schema.properties.style.enum, ['author-year', 'reference', 'latex', 'key', 'bibtex', 'biblatex'])
  assert.equal(schema.properties.items.items.oneOf.length, 3)
  assert.equal(mcp[5].error.code, -32022)
  assert.equal(mcp[5].error.data.requested, '2099-01-01')
  assert.equal(mcp[6].error.code, -32602)
  assert.equal(mcp[7].result.isError, true)
  assert.match(mcp[7].result.content[0].text, /未授权/)
  assert.equal(mcp[8].error.code, -32601)

  const cli = run('--cli', ['{', JSON.stringify({ op: 'search' }), JSON.stringify({ op: 'end' })]).values
  assert.equal(cli.length, 3)
  assert.match(cli[0].error, /JSON/)
  assert.match(cli[1].error, /未授权/)
  assert.equal(cli[2].ended, true)
  // Only the native approval dialog is simulated. Both processes use the real parser, DB and stdio.
  const prompt = path.join(root, 'approval.mjs')
  writeFileSync(
    prompt,
    [
      "import {mock} from 'node:test'",
      'mock.module(' + JSON.stringify(new URL('./system.mjs', entry).href) + ', {namedExports: {',
      "  shell: async request => request.action==='approve' && request.project==='Review',",
      "  recognizePNG: async () => {throw new Error('Unexpected OCR request')}",
      '}})',
    ].join('\n'),
  )
  const flags = ['--experimental-test-module-mocks', '--import', prompt]
  const source = path.join(root, 'Study 2024.pdf')
  writeFileSync(
    source,
    pdf(
      '1. Results\nFresh effect 10.1234/real',
      'Further findings.',
      'Third paragraph.',
      '2. Discussion\nA different effect.',
      'Appendix text.',
    ),
  )
  const [, added] = run(
    '--cli',
    [
      { op: 'authorize', project: 'Review', ids: [], permissions: ['import'], sources: [source] },
      { op: 'apply', kind: 'import', operationID: 'task01', items: [{ source }] },
    ].map((x) => JSON.stringify(x)),
    flags,
  ).values
  assert.equal(added.items?.[0].status, 'added', JSON.stringify(added))
  const { id, fields, key } = added.items[0]
  assert.equal(fields.doi, '10.1234/real')
  assert.equal(fields.year, '2024')
  assert.equal(added.items[0].fieldSources.doi, 'pdf.page1')
  const authorize = { op: 'authorize', project: 'Review', permissions: ['evidence', 'fulltext'], ids: [id] }
  const calls = [
    authorize,
    { op: 'evidence', id, query: 'effect' },
    { op: 'read', id, section: '1. Results' },
    { op: 'read', id, section: '1. Results', cursor: '3' },
    { op: 'read', id, page: 4, paragraph: 1 },
  ]
  const [, found, section, continued, paragraph] = run(
    '--mcp',
    calls.map((args, i) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'tools/call',
        params: { name: 'paper', arguments: args },
      }),
    ),
    flags,
  ).values.map((response) => {
    assert.equal(response.result?.isError, undefined, JSON.stringify(response))
    return JSON.parse(response.result.content[0].text)
  })
  assert.equal(found.hits[0].key, key)
  assert.deepEqual(found.missing, [3, 4, 5])
  assert.equal(found.hits[0].page, 1)
  assert.match(found.hits[0].url, /^refshelf:\/\/open\/.+\/1\?/)
  assert.equal(section.continuation, '3')
  assert.deepEqual(
    section.paragraphs.map((p) => p.page),
    [1, 2],
  )
  assert.deepEqual(
    continued.paragraphs.map((p) => p.text),
    ['Third paragraph.'],
  )
  assert.equal(paragraph.paragraphs[0].text, 'A different effect.')
  assert.equal(paragraph.blocks.length, 0)
  const [, full] = run(
    '--cli',
    [authorize, { op: 'fulltext', id }].map((x) => JSON.stringify(x)),
    flags,
  ).values
  assert.equal(full.indexedPages, 5)
  assert.equal(full.incomplete, false)
  assert.ok(full.markdown.includes('Appendix text.'))
  console.log(
    'No desktop: CLI import and metadata, MCP evidence, two-page limit, chapter continuation and paragraph isolation, CLI full text over all 5 pages (mock approval).',
  )
  console.log(
    'Windows transport passed: JSON-only stdout, notifications, discovery, version negotiation, full tool schema, errors, CLI and MCP denial',
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
