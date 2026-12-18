import { strict as assert } from 'node:assert'

const text = 'A short selection.'
const calls = []
let host, serial = 0, installed = false, consent = true, hold
function reply({id, generation, message}, value) {
  host.dispatchEvent(new MessageEvent('message', {data:{
    id, generation:message.op === 'openLibrary' ? generation + 1 : generation,
    value, error:value instanceof Error ? value.message : undefined,
  }}))
}
function postMessage(frame) {
  const {message} = frame
  calls.push(message)
  if (hold === message.op) { hold = frame; return }
  const value = {
    localTranslationStatus:installed, installLocalTranslation:consent,
    localTranslation:'模拟译文', stopTranslation:null, openLibrary:{},
  }[message.op]
  if (message.op === 'installLocalTranslation' && consent === true) installed = true
  queueMicrotask(() => reply(frame, value))
}
async function bridge(search = '', Translator) {
  host = Object.assign(new EventTarget(), {postMessage})
  calls.length = 0
  installed = false
  Object.assign(globalThis, {
    window:Object.assign(new EventTarget(), {chrome:{webview:host}, Translator}),
    document:{documentElement:{}}, MutationObserver:class { observe() {} }, location:{search},
  })
  await import('../windows/bridge.js?' + ++serial)
  return window.webkit.messageHandlers.paper.postMessage
}
let call = await bridge()
const status = () => call({op:'translationStatus'})
const install = () => call({op:'installLocalTranslation', text, url:'ignored'})
const translate = (automatic = false) => call({op:'translate', text, automatic})

assert.equal(await status(), 'unavailable')
assert.equal(await call({op:'installLocalTranslation', automatic:true}), false)
assert.equal(await install(), true)
assert.deepEqual(calls, [
  {op:'localTranslationStatus'}, {op:'installLocalTranslation'}, {op:'localTranslationStatus'},
], 'installation must strip selection and recheck the local pack')
assert.equal(await translate(true), '模拟译文')
assert.deepEqual(calls.at(-1), {op:'localTranslation', text})

call = await bridge('', {
  availability:async ({targetLanguage}) => targetLanguage === 'zh' ? 'available' : 'downloadable',
  create:async ({targetLanguage}) => ({translate:async () => targetLanguage}),
})
assert.equal(await status(), 'available')
assert.equal(await translate(true), 'zh')
assert.equal(calls.length, 0)

let created = 0
const browser = {
  availability:async () => 'downloadable',
  create:async () => { created++; throw new Error('unsupported') },
}
call = await bridge('', browser)
assert.equal(await status(), 'downloadable')
await assert.rejects(translate(true))
assert.equal(created, 0)
browser.availability = async () => 'available'
await assert.rejects(translate())
assert.equal(await status(), 'unavailable', 'broken Translator must leave an install path')
assert.equal(created, 1)
assert.ok(calls.every(m => m.op === 'localTranslationStatus'))
consent = false
assert.equal(await install(), false)
consent = new Error('安装失败')
await assert.rejects(install(), /安装失败/)
consent = true
assert.equal(await install(), true)
assert.equal(await translate(), '模拟译文')

call = await bridge('?preview', {availability:async () => 'downloadable'})
await assert.rejects(install(), /预览/)
assert.equal(calls.length, 0)
assert.equal(await status(), 'unavailable')

call = await bridge('', browser)
installed = true
browser.create = async () => ({translate:async () => { throw new Error('failed') }, destroy() {}})
assert.equal(await status(), 'available')
assert.equal(calls.length, 0)
assert.equal(await translate(), '模拟译文')
assert.deepEqual(calls, [{op:'localTranslationStatus'}, {op:'localTranslation', text}])
hold = 'localTranslation'
const pending = translate()
await new Promise(resolve => setImmediate(resolve))
await call({op:'cancelTranslation'})
reply(hold, '迟到的译文')
await assert.rejects(pending, /取消/)

let probes = 0
call = await bridge('', {availability:() => { probes++; return new Promise(() => {}) }})
const schedule = globalThis.setTimeout
globalThis.setTimeout = (fn, ms) => schedule(fn, ms === 5000 ? 0 : ms)
assert.equal(await status(), 'timeout')
globalThis.setTimeout = schedule
installed = true
assert.equal(await translate(), '模拟译文')
assert.equal(probes, 1)

call = await bridge('', {availability:() => { throw new Error('unsupported') }})
hold = 'installLocalTranslation'
const waiting = install()
await call({op:'cancelTranslation'})
reply(hold, true)
await assert.rejects(waiting, /取消/)
assert.deepEqual(calls, [{op:'installLocalTranslation'}, {op:'stopTranslation'}])

hold = 'localTranslationStatus'
const probing = status()
await new Promise(resolve => setImmediate(resolve))
await call({op:'openLibrary'})
reply(hold, true)
await assert.rejects(probing, /取消|切换/)
assert.equal(await status(), 'unavailable')
console.log('Windows translation bridge passed (simulated host and Translator)')
