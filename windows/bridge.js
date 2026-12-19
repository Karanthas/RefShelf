(() => {
  'use strict'
  const host = window.chrome.webview
  const pending = new Map()
  const links = []
  const referenceModules = Promise.all([import('./parse-bib.js'), import('./metadata.js')])
  let serial = 0, generation = 0, ready = false
  let translation
  function reset() {
    translation?.abort()
    for (const {reject, timer} of pending.values()) {
      clearTimeout(timer)
      reject(new Error('文献库已切换或关闭'))
    }
    pending.clear()
    links.length = 0
    ready = false
  }
  function deliver() {
    if (!ready || !links.length || document.querySelector('dialog[open], [role="dialog"]:not([aria-hidden="true"])')) return
    const {event,detail} = links.shift()
    window.dispatchEvent(new CustomEvent(event, {detail}))
    if (links.length) setTimeout(deliver, 250)
  }
  new MutationObserver(deliver).observe(document.documentElement, {childList:true, subtree:true})
  window.addEventListener('pagehide',reset)
  host.addEventListener('message', ({data}) => {
    if (data.event) {
      if (data.generation !== generation) return
      if (data.event === 'webLink') { void receiveWebLink(data.detail, data.generation); return }
      if (data.event === 'paperhit' || data.event === 'paperimport') {links.push(data);deliver()}
      else if (ready || data.event === 'storageprogress') window.dispatchEvent(new CustomEvent(data.event,{detail:data.detail}))
      return
    }
    const entry = pending.get(data.id)
    if (!entry) return
    clearTimeout(entry.timer)
    pending.delete(data.id)
    if (data.generation !== generation) {
      if ((!entry.switching && entry.op !== 'storageInfo') || data.generation < generation) return entry.reject(new Error('文献库已切换'))
      reset()
      generation = data.generation
    }
    if (data.error) return entry.reject(new Error(data.error))
    if (entry.op === 'ready') {ready=true;deliver()}
    entry.resolve(data.value)
  })

  let localPack = false, retryBrowserAt = 0
  async function localReady(signal) {
    if (localPack) return true
    const ready = await invoke({op:'localTranslationStatus'}).catch(() => false)
    signal.throwIfAborted()
    localPack = ready === true
    return localPack
  }

  async function browserPack(signal) {
    if (Date.now() < retryBrowserAt || !window.Translator?.availability) return { status: 'unavailable' }
    let timer, download
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 5000) })
    try {
      for (const targetLanguage of ['zh-Hans', 'zh']) {
        const languages = {sourceLanguage: 'en', targetLanguage}
        signal.throwIfAborted()
        let status
        try { status = await Promise.race([window.Translator.availability(languages), timeout]) }
        catch { continue }
        signal.throwIfAborted()
        if (status === 'timeout') {
          retryBrowserAt = Date.now() + 30000
          return { status }
        }
        if (status === 'available') return { status, languages }
        if (!window.refshelfPreview && ['downloadable', 'downloading'].includes(status))
          download ??= { status, languages }
      }
      return download ?? { status: 'unavailable' }
    } finally {
      clearTimeout(timer)
    }
  }

  async function translate({op, text, automatic}, signal) {
    if (op === 'installLocalTranslation') {
      if (window.refshelfPreview) throw new Error('预览中不能安装语言包')
      if (automatic === true || await invoke({op}) !== true) return false
      signal.throwIfAborted()
      localPack = false
      if (!await localReady(signal)) throw new Error('未检测到本机英中语言包，请重试')
      return true
    }
    if (op === 'translate' && (typeof text !== 'string' || !text.trim())) throw new Error('请先选择英文')
    const {languages, status} = await browserPack(signal)
    signal.throwIfAborted()
    const local = status !== 'available' && await localReady(signal)
    signal.throwIfAborted()
    if (op === 'translationStatus') return local ? 'available' : status
    if (!local && languages && (status === 'available' || automatic !== true)) {
      let session
      try {
        session = await window.Translator.create({...languages, signal})
        const translated = []
        for (const part of text.match(/[\s\S]{1,900}(?:\s|$)|[\s\S]{1,900}/gu)) {
          signal.throwIfAborted()
          const result = await session.translate(part, {signal})
          if (!result.trim()) throw new Error('划译结果为空')
          translated.push(result)
        }
        signal.throwIfAborted()
        return translated.join('\n')
      } catch {
        signal.throwIfAborted()
        // A failed WebView may keep reporting "available". Let Reader offer local setup.
        if (status === 'available') await localReady(signal)
        signal.throwIfAborted()
        retryBrowserAt = Date.now() + 30000
      } finally {
        session?.destroy?.()
      }
    }
    signal.throwIfAborted()
    if (!localPack) throw new Error(status === 'timeout' ? '语言包检测超时，请重试' : '请先准备本机英中语言包')
    try {
      return await invoke({op:'localTranslation', text})
    } catch (error) {
      if (!signal.aborted) localPack = false
      throw error
    }
  }

  async function translationCall(message) {
    translation?.abort()
    const controller = translation = new AbortController()
    const {signal} = controller
    const cancelled = new Promise((_, reject) => signal.addEventListener('abort', () => {
      reject(new Error('划译已取消'))
      void invoke({op:'stopTranslation'}).catch(()=>{})
    }, {once:true}))
    try {
      return await Promise.race([translate(message, signal), cancelled])
    } finally {
      if (translation === controller) translation = undefined
    }
  }

  function current(expected) {
    if (generation !== expected) throw new Error('文献库已切换')
  }

  async function stage(rows, project, token, expected) {
    current(expected)
    const value = await invoke({op:'stageReferences', rows, project:project ?? '', ...(token ? {token} : {})})
    current(expected)
    return value
  }

  async function referenceCall(message) {
    const expected = generation
    const [{parseReferences}, {metadataRequest, parseMetadata}] = await referenceModules
    current(expected)
    if (message.op === 'lookupFields') {
      const request = metadataRequest({provider:message.provider, identifier:message.identifier})
      const response = await invoke({op:'lookupMetadata', url:request.url})
      current(expected)
      return parseMetadata(request, response)
    }
    if (message.op === 'importReferences') {
      const sources = message.text === undefined
        ? await invoke({op:'readBibliographies'})
        : [{text:message.text, format:message.format ?? 'auto'}]
      current(expected)
      if (!Array.isArray(sources) || !sources.length) return []
      const rows = sources.flatMap(source => parseReferences(source.text, source.format ?? 'auto'))
      return stage(rows, message.project, undefined, expected)
    }
    const row = await invoke({op:'getReference', token:message.token})
    current(expected)
    if (message.op === 'retryReference') {
      const rows = parseReferences(message.text, row.format)
      if (row.format !== 'ids' && rows.length === 1) rows[0].origin = row.origin
      return (await stage(rows, row.project, row.token, expected))[0]
    }
    let fields, error
    try {
      const request = metadataRequest(row)
      fields = parseMetadata(row, await invoke({op:'lookupMetadata', url:request.url}))
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    current(expected)
    const next = {
      format:'ids', origin:row.origin, identifier:row.identifier, provider:row.provider, raw:row.raw,
      [row.provider]:row[row.provider], ...(error ? {error} : fields),
    }
    return (await stage([next], row.project, row.token, expected))[0]
  }

  async function receiveWebLink(raw, expected) {
    try {
      const [, {parseWebLink}] = await referenceModules
      const rows = await stage([parseWebLink(raw)], '', undefined, expected)
      current(expected)
      links.push({event:'paperimport', detail:rows})
      deliver()
    } catch {}
  }

  async function invoke(message) {
    const id = ++serial, op = message.op, before = generation
    const switching = ['openLibrary','newLibrary','restore','retryLibrary','migrateLibrary'].includes(op)
    if (switching) translation?.abort()
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        if (switching) {
          // The worker handles this read after the switch, even if its original reply was lost.
          window.dispatchEvent(new CustomEvent('storageprogress',{detail:'正在核对当前库'}))
          return invoke({op:'storageInfo'}).then(info => {
            if (generation <= before || info.status !== 'ready') throw new Error('未能确认切换，请核对当前库')
            return invoke({op:'snapshot'})
          }).then(resolve,reject)
        }
        reject(new Error('桌面操作超时，请核对结果后重试'))
      }, switching || ['syncOpen','syncLibraryOpen','syncLibraryCommit','syncPDFStep','installLocalTranslation','installUpdate','uninstallApp','uninstallLibraries'].includes(op) || /^(syncDav|word|bib|pick|read|lookup|stage|backup|export|save|import|attach)/.test(op) ? 600000 : 90000)
      pending.set(id,{resolve,reject,timer,switching,op})
      try {host.postMessage({id,generation,message})}
      catch (e) {pending.delete(id);clearTimeout(timer);reject(e)}
    })
  }

  async function postMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.op !== 'string')
      throw new Error('操作无效')
    if (['translationStatus','installLocalTranslation','translate'].includes(message.op)) return translationCall(message)
    if (message.op === 'cancelTranslation') { translation?.abort(); return null }
    if (message.op === 'copy') {
      if (typeof message.text !== 'string') throw new Error('复制内容无效')
      try { await navigator.clipboard.writeText(message.text) }
      catch { await invoke(message) }
      return null
    }
    if (['importReferences','retryReference','lookupReference','lookupFields'].includes(message.op))
      return referenceCall(message)
    return invoke(message)
  }

  Object.defineProperty(window, 'refshelfWindows', {value: true})
  Object.defineProperty(window, 'refshelfPreview', {value: location.search === '?preview'})
  Object.defineProperty(window, 'webkit', {
    value: Object.freeze({messageHandlers: Object.freeze({paper: Object.freeze({postMessage})})}),
  })
})()
