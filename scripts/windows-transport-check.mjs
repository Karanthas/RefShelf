import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { Store } from './legacy-windows/store.mjs'

const root = mkdtempSync(path.join(tmpdir(), 'refshelf-transport-windows-'))
try {
  const store = new Store(path.join(root, 'RefShelf', 'Library'))
  await store.call('project', { name: 'Review' })
  store.close()

  const entry = path.resolve('windows/rust/target/debug/refshelf-agent' + (process.platform === 'win32' ? '.exe' : ''))
  function run(mode, input) {
    const result = spawnSync(entry, [mode], {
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
  assert.equal(mcp[2].result.serverInfo.version, pkg.version)
  assert.equal(mcp[3].result._meta['io.modelcontextprotocol/serverInfo'].version, pkg.version)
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
  console.log(
    'Windows transport passed: JSON-only stdout, notifications, discovery, version negotiation, full tool schema, errors, CLI and MCP denial',
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
