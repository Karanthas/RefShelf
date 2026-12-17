(() => {
  'use strict'
  const token = document.currentScript?.dataset.token || ''
  let translation, polling = false, ready = false

  async function translate(text) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('请先选择英文')
    if (!window.Translator) throw new Error('当前 Edge 不支持本机划译')
    translation?.abort()
    const controller = new AbortController()
    translation = controller
    const {signal} = controller
    let session
    try {
      for (const targetLanguage of ['zh-Hans', 'zh']) {
        const languages = {sourceLanguage: 'en', targetLanguage}
        if (await window.Translator.availability(languages) === 'unavailable') continue
        signal.throwIfAborted()
        session = await window.Translator.create({...languages, signal})
        break
      }
      if (!session) throw new Error('当前设备无法使用英中语言包')
      const translated = []
      for (const part of text.match(/[\s\S]{1,900}(?:\s|$)|[\s\S]{1,900}/gu)) {
        signal.throwIfAborted()
        translated.push(await session.translate(part, {signal}))
      }
      return translated.join('\n')
    } catch (error) {
      if (signal.aborted) throw new Error('划译已取消')
      if (error.name === 'NotAllowedError') throw new Error('请点击翻译以准备本机语言包')
      if (!session && error.name === 'Error') throw error
      throw new Error('本机划译未完成，请检查 Edge 英中语言包')
    } finally {
      session?.destroy()
      if (translation === controller) translation = undefined
    }
  }

  async function postMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.op !== 'string')
      throw new Error('操作无效')
    if (message.op === 'translate') return translate(message.text)
    if (message.op === 'cancelTranslation') { translation?.abort(); return null }
    if (message.op === 'copy') {
      if (typeof message.text !== 'string') throw new Error('复制内容无效')
      await navigator.clipboard.writeText(message.text)
      return null
    }
    const response = await fetch('/api', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin',
      headers: {'content-type': 'application/json', 'x-refshelf-token': token},
      body: JSON.stringify(message),
    })
    let result
    try { result = await response.json() } catch { throw new Error('桌面服务返回无效结果') }
    if (!response.ok || !result.ok) throw new Error(result.error || '桌面操作失败')
    if (message.op === 'ready' && !ready) {
      ready = true
      void pollLinks()
      setInterval(pollLinks, 1000)
    }
    return result.value
  }

  Object.defineProperty(window, 'refshelfWindows', {value: true, enumerable: true})
  Object.defineProperty(window, 'webkit', {
    value: Object.freeze({messageHandlers: Object.freeze({paper: Object.freeze({postMessage})})}),
    enumerable: true,
  })

  async function pollLinks() {
    if (polling) return
    polling = true
    try {
      const hold = document.querySelector('dialog[open], [role="dialog"]:not([aria-hidden="true"])')
      const response = await fetch(hold ? '/links?hold' : '/links', {cache: 'no-store', headers: {'x-refshelf-token': token}})
      if (!response.ok) return
      const {links, grants, changed} = await response.json()
      if (changed) window.dispatchEvent(new Event('paperchanged'))
      window.dispatchEvent(new CustomEvent('papergrants', {detail: grants}))
      for (const detail of links) {
        if (detail.references) window.dispatchEvent(new CustomEvent('paperimport', {detail: detail.references}))
        else window.dispatchEvent(new CustomEvent('paperhit', {detail}))
      }
    } catch {} finally { polling = false }
  }
})()
