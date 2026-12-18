import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {runInNewContext} from 'node:vm'

// Exercise the reader's wheel handler without loading React or a PDF.
const source = readFileSync(new URL('../web/Reader.tsx', import.meta.url), 'utf8')
const zoom = source.match(/^const clampZoom = .*$/m)[0] + '\n' +
  source.slice(source.indexOf('function zoomAt('), source.indexOf('function locate('))

function check(move) {
  let rendered, rounding = 1, topOffset = 62
  const el = Object.assign(new EventTarget(), {
    clientWidth: 1180, scrollLeft: 0, scrollTop: 0,
    getBoundingClientRect: () => ({left: 0, top: 62}),
    scrollBy(dx, dy) {
      const max = Math.max(0, page.getBoundingClientRect().width - this.clientWidth)
      this.scrollLeft = Math.max(0, Math.min(max, Math.round(this.scrollLeft + dx)))
      this.scrollTop = Math.max(0, Math.round(this.scrollTop + dy))
    },
  })
  const view = {
    container: el, pagesCount: 1, currentScale: 1,
    eventBus: {on(name, fn) { if (name === 'pagerendered') rendered = fn }},
    updateScale({scaleFactor}) { this.currentScale *= scaleFactor },
    update() {},
  }
  const page = {
    closest: () => page,
    getBoundingClientRect() {
      const width = Math.floor(816 * view.currentScale / rounding) * rounding
      return {width, height: Math.floor(1056 * view.currentScale),
        left: Math.max(0, (el.clientWidth - width) / 2) - el.scrollLeft, top: topOffset - el.scrollTop}
    },
  }
  const bindZoom = runInNewContext(stripTypeScriptTypes(zoom) + '\nbindZoom', {
    document: {elementFromPoint: () => page}, WheelEvent: {DOM_DELTA_LINE: 1},
    ResizeObserver: class { observe() {} disconnect() {} },
    matchMedia: () => new EventTarget(), devicePixelRatio: 2,
  })
  bindZoom(view, new AbortController().signal)
  let x = 786, y = 326
  function wheel(timeStamp) {
    const event = Object.assign(new Event('wheel'), {clientX: x, clientY: y, ctrlKey: true, deltaY: -104})
    el.dispatchEvent(Object.defineProperty(event, 'timeStamp', {value: timeStamp}))
    return page.getBoundingClientRect()
  }
  let target = page.getBoundingClientRect()
  const mid = wheel(0)
  assert.equal(mid.width, 1150)
  assert.equal(el.scrollLeft, 0)
  if (move === 'scroll') el.scrollBy(0, 60)
  if (move === 'pointer') x -= 120
  if (move) target = page.getBoundingClientRect()
  let end = wheel(75)
  if (!move) assert.equal(end.width, 1632)
  if (move === 'scroll') {
    rounding = 8
    rendered?.({source: {div: page}})
    topOffset -= 5
    rendered?.({source: {div: {}}})
    end = page.getBoundingClientRect()
  }
  assert.ok(el.scrollLeft > 0)
  const dx = end.left + (x - target.left) * end.width / target.width - x
  const dy = end.top + (y - target.top) * end.height / target.height - y
  assert.ok(Math.abs(dx) <= 1 && Math.abs(dy) <= 1, `${move || 'wheel'} drift: ${dx}, ${dy}`)
  el.scrollBy(0, 50)
  const top = el.scrollTop
  rendered?.({source: {div: page}})
  assert.equal(el.scrollTop, top)
}
check()
check('pointer')
check('scroll')
