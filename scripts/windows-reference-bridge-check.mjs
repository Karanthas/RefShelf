import { strict as assert } from 'node:assert'

class Host extends EventTarget {
  calls = []
  held = []
  postMessage(frame) {
    this.calls.push(frame)
    if (frame.message.op === 'lookupMetadata' && this.holdLookup) return this.held.push(frame)
    if (frame.message.op === 'openLibrary') return this.held.push(frame)
    if (frame.message.op === 'migrateLibrary') return this.held.push(frame)
    if (frame.message.op === 'storageInfo') return queueMicrotask(() => this.reply(frame, {status:'ready'}, 2))
    queueMicrotask(() => this.reply(frame, this.value(frame.message)))
  }
  value(message) {
    if (message.op === 'readBibliographies') return [{format:'bib', text:'@article{Lee2026,title={Bridge},doi={10.1234/bridge}}'}]
    if (message.op === 'getReference') return this.reference
    if (message.op === 'lookupMetadata') return JSON.stringify({status:'ok',message:{DOI:'10.1234/bridge',title:['Bridge'],URL:'https://doi.org/10.1234/bridge'}})
    if (message.op === 'stageReferences') return message.rows.map((row, index) => ({...row, token:message.token ?? `token-${index}`}))
    if (message.op === 'openLibrary') return {name:'Other'}
    if (message.op === 'snapshot') return {name:'Migrated'}
    return null
  }
  reply(frame, value, generation = frame.generation) {
    this.dispatchEvent(new MessageEvent('message', {data:{id:frame.id, generation, value}}))
  }
}

const host = new Host()
const windowTarget = new EventTarget()
Object.assign(globalThis, {
  window: windowTarget,
  document: {documentElement:{}, querySelector:() => null},
  MutationObserver: class { observe() {} },
  location: {search:''},
})
Object.defineProperty(globalThis, 'navigator', {value:{clipboard:{writeText:async() => {}}}, configurable:true})
window.chrome = {webview:host}
await import('../windows/bridge.js?' + Date.now())
const call = window.webkit.messageHandlers.paper.postMessage

const imported = await call({op:'importReferences'})
assert.equal(imported[0].title, 'Bridge')
assert.equal(host.calls.at(-1).message.op, 'stageReferences')
await call({op:'ready'})

const lookupStart = host.calls.length
const fields = await call({op:'lookupFields', provider:'doi', identifier:'10.1234/bridge', title:'private'})
assert.equal(fields.origin, 'Crossref')
assert.equal(fields.title, 'Bridge')
assert.deepEqual(host.calls.slice(lookupStart).map(f=>f.message), [
  {op:'lookupMetadata',url:'https://api.crossref.org/works/10.1234%2Fbridge'},
])

const paperImport = new Promise((resolve) => window.addEventListener('paperimport', (event) => resolve(event.detail), {once:true}))
host.dispatchEvent(new MessageEvent('message', {data:{event:'webLink', generation:0, detail:'refshelf://import?title=Web&url=https%3A%2F%2Fexample.org%2Fpaper'}}))
assert.equal((await paperImport)[0].title, 'Web')

host.reference = {token:'old', project:'', format:'ids', provider:'doi', identifier:'10.1234/bridge', doi:'10.1234/bridge', origin:'Crossref', raw:'10.1234/bridge'}
host.holdLookup = true
const lookup = call({op:'lookupReference', token:'old'})
await new Promise((resolve) => setTimeout(resolve))
const switching = call({op:'openLibrary'})
await new Promise((resolve) => setTimeout(resolve))
const frame = host.calls.findLast(({message}) => message.op === 'openLibrary')
host.reply(frame, {name:'Other'}, 1)
await switching
await assert.rejects(lookup, /切换/)
assert.equal(host.calls.filter(({message}) => message.op === 'stageReferences' && message.token === 'old').length, 0)

// Simulate a committed migration whose WebView reply never arrived.
const schedule = globalThis.setTimeout
let timeout
globalThis.setTimeout = (fn, ms) => { assert.equal(ms,600000); timeout = fn }
const migration = call({op:'migrateLibrary'})
globalThis.setTimeout = schedule
timeout()
assert.equal((await migration).name, 'Migrated')
assert.equal(host.calls.at(-1).generation, 2)
assert.equal(host.calls.filter(({message}) => message.op === 'migrateLibrary').length, 1)
console.log('Windows bridge passed: import, web handoff, cancellation and migration recovery')
