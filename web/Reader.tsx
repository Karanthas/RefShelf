import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent} from 'react'
import {Button, Glass, Spinner, Switch, Toolbar} from 'glisse'
import {getDocument, GlobalWorkerOptions, PDFDataRangeTransport, TextLayer, type PDFDocumentProxy, type PDFPageProxy, type RenderTask} from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import {Icon} from './Icons'
import {call, copy, isPreview, isWindows, sourceLink, type Box, type Hit, type IndexedPage, type Mark, type Paper} from './native'
import './reader.css'

GlobalWorkerOptions.workerSrc = worker

type Props = {paper: Paper; hit?: Hit; onBack: () => void; onSave: (p: Paper) => Promise<Paper>; notify: (text: string) => void}
type Position = {page: number; zoom: number; top: number; left: number}
type Block = IndexedPage['blocks'][number] & {
  confidence?: number; corrected?: boolean; ocr?: boolean; words?: {text: string; box: Box}[]
}
type Size = {width: number; height: number}
type Index = {ocr: boolean; blocks: Block[]; pending?: boolean; partial?: boolean; error?: string}
type Focus = {page: number; box: Box}
type OutlineItem = {title: string; dest?: unknown; items?: OutlineItem[]}
const parts = (mark: Mark) => [mark, ...mark.segments ?? []]
const source = (mark: Mark) => parts(mark).map(p => p.text).join('\n')
const bounds = ([x, y, w, h]: Box) => ({left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%'})
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const uncertain = (b: Block) => !b.corrected && (b.confidence ?? 1) < 0.8
const clampZoom = (n: number) => Math.max(40, Math.min(250, Math.round(n)))

export default function Reader(props: Props) {
  const {paper: {id, hash}, onBack, notify} = props
  const [opened, setOpened] = useState<{pdf: PDFDocumentProxy; initial: Position; size: Size}>()
  const [error, setError] = useState('')
  useEffect(() => {
    let closed = false
    let task: ReturnType<typeof getDocument> | undefined
    const controller = new AbortController()
    let ticket: string | undefined
    async function open() {
      const [data, saved] = await Promise.all([isWindows ? call<{token:string;length:number}>('pdfTicket',{id,hash}) : call<string>('pdf', {id}), call<string>('position', {id})])
      if (typeof data !== 'string') {
        ticket=data.token
        if (closed) {void call('closePDF',{token:ticket}).catch(()=>{});return}
      }
      if (closed) return
      const initial = {page: 1, zoom: 100, top: 0, left: 0}
      if (saved) {
        try {
          const p = JSON.parse(saved)
          if (p.hash === hash && Number.isInteger(p.page) && p.zoom >= 40 && p.zoom <= 250) Object.assign(initial, {page: p.page, zoom: p.zoom, top: +p.top || 0, left: +p.left || 0})
        } catch { notify('阅读位置已重置') }
      }
      const options = {cMapUrl: '/cmaps/', cMapPacked: true, standardFontDataUrl: '/standard_fonts/', wasmUrl: '/wasm/', useWorkerFetch: false}
      if (typeof data === 'string') {
        const binary = atob(data), bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        task = getDocument({...options, data: bytes})
      } else {
        const read = async (start:number,end:number) => {
          const response = await fetch(`https://pdf.refshelf.invalid/${data.token}/${start}/${end}`,{signal:controller.signal})
          if (!response.ok) throw new Error('原文读取已过期，请重新打开')
          const bytes = new Uint8Array(await response.arrayBuffer())
          if (bytes.length !== end-start) throw new Error('原文读取不完整')
          return bytes
        }
        const size = 256*1024
        const transport = new PDFDataRangeTransport(data.length,await read(0,Math.min(data.length,size)),true)
        if (closed) return
        transport.requestDataRange = (start,end) => {
          void (async () => {
            const chunk = new Uint8Array(end-start)
            for (let pos=start; pos<end; pos+=size) {
              chunk.set(await read(pos,Math.min(end,pos+size)),pos-start)
            }
            if (!closed) transport.onDataRange(start,chunk)
          })().catch(e => {if(!closed){setError(errorText(e));setOpened(undefined);void task?.destroy()}})
        }
        task = getDocument({...options, range:transport, rangeChunkSize:size, disableStream:true, disableAutoFetch:true})
      }
      const pdf = await task.promise
      if (closed) return
      const {width, height} = (await pdf.getPage(1)).getViewport({scale: 1})
      if (!closed) setOpened({pdf, initial, size: {width, height}})
    }
    open().catch(e => { if (!closed) setError(errorText(e)) })
    return () => {
      closed = true
      controller.abort()
      void task?.destroy()
      if (ticket) void call('closePDF',{token:ticket}).catch(()=>{})
    }
  }, [id, hash])
  if (opened) return <DocumentView {...props} {...opened}/>
  return <div className="reader"><div className="rd-status"><p>{error || '打开原文…'}</p>
    <Button size="sm" onClick={onBack}>返回文献库</Button>
    {error && !isPreview && <Button size="sm" onClick={() => call('original', {id}).catch(e => notify(errorText(e)))}>{isWindows?'用系统应用打开':'用预览打开'}</Button>}
  </div></div>
}

function DocumentView({paper, hit, pdf, initial, size, notify, onSave, onBack}: Props & {pdf: PDFDocumentProxy; initial: Position; size: Size}) {
  const {id, hash, marks} = paper
  const validPage = (n: number) => n >= 1 && n <= pdf.numPages && Number.isInteger(n)
  const valid = (m: Mark) => m.hash === hash && parts(m).every(p => validPage(p.page))
  const target = hit?.id === id && validPage(hit.page) && (!hit.hash || hit.hash === hash) ? hit : undefined
  const [page, setPage] = useState(target?.page ?? (validPage(initial.page) ? initial.page : 1))
  const [zoom, setZoom] = useState(initial.zoom)
  const [fit, setFit] = useState(false)
  const [focus, setFocus] = useState<Focus | undefined>(target?.box ? {page: target.page, box: target.box} : undefined)
  const [region, setRegion] = useState<number>()
  const [regionPending, setRegionPending] = useState(false)
  const [indexes, setIndexes] = useState<Record<number, Index>>({})
  const [reload, setReload] = useState(0)
  const [sidebar, setSidebar] = useState<'notes' | 'ocr' | 'edit' | 'outline'>()
  const [outline, setOutline] = useState<OutlineItem[]>([])
  const [findOpen, setFindOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<Hit[]>([])
  const [hitIndex, setHitIndex] = useState(0)
  const [finding, setFinding] = useState(false)
  const [draft, setDraft] = useState<Mark>()
  const [previous, setPrevious] = useState<Mark>()
  const [popup, setPopup] = useState<{left: number; top?: number; bottom?: number}>()
  const [automatic, setAutomatic] = useState(false)
  const [pack, setPack] = useState(isWindows ? 'checking' : '')
  useEffect(() => {
    if (isWindows) void call<string>('translationStatus').then(setPack).catch(() => setPack('unavailable'))
  }, [])
  const unavailable = pack === 'unavailable'
  const packLabel = ({
    checking: '检测中', timeout: '重试划译', unavailable: '划译不可用',
    downloadable: '下载语言包', downloading: '下载中', available: '离线翻译',
  } as Record<string, string>)[pack] ?? '翻译'
  const [saving, setSaving] = useState(false)
  const [translating, setTranslating] = useState(false)
  const [failure, setFailure] = useState('')
  const request = useRef(0), findRequest = useRef(0), persistTimer = useRef(0), scrollFrame = useRef(0)
  const restored = useRef(false)
  const anchor = useRef<{page: number; fraction: number} | undefined>(undefined)
  const findTimer = useRef(0)
  const stage = useRef<HTMLDivElement>(null), findInput = useRef<HTMLInputElement>(null)
  const position = useRef<Position>(target ? {page, zoom, top: 0, left: 0} : initial)
  const report = useCallback((e: unknown) => notify(errorText(e)), [notify])
  const currentIndex = indexes[page]

  const persist = useCallback(() => {
    clearTimeout(persistTimer.current)
    call('position', {id, value: JSON.stringify({...position.current, hash})}).catch(report)
  }, [id, hash, report])
  const remember = useCallback((currentPage = page) => {
    const el = stage.current
    if (!el) return
    const sheet = el.querySelector<HTMLElement>(`[data-page="${currentPage}"]`)
    position.current = {page: currentPage, zoom, top: el.scrollTop - (sheet?.offsetTop ?? 0), left: el.scrollLeft}
    clearTimeout(persistTimer.current)
    persistTimer.current = window.setTimeout(persist, 300)
  }, [page, zoom, persist])
  useEffect(() => { pdf.getOutline().then(value => setOutline((value ?? []) as OutlineItem[])).catch(report) }, [pdf, report])
  useEffect(() => {
    if (hit && !target) notify('原页位置待核')
    const timer = window.setTimeout(() => {
      const n = target?.page ?? initial.page
      const el = stage.current, sheet = el?.querySelector<HTMLElement>(`[data-page="${n}"]`)
      if (el && sheet) el.scrollTo(initial.left, sheet.offsetTop + (target ? 0 : initial.top))
    })
    window.addEventListener('pagehide', persist)
    return () => {
      clearTimeout(timer); clearTimeout(findTimer.current); cancelAnimationFrame(scrollFrame.current)
      request.current++; findRequest.current++; void call('cancelTranslation').catch(report)
      window.removeEventListener('pagehide', persist); persist()
    }
  }, [])

  function restorePosition() {
    if (restored.current) return
    const n = target?.page ?? initial.page
    const el = stage.current, sheet = el?.querySelector<HTMLElement>(`[data-page="${n}"]`)
    if (!el || !sheet) return
    if (target) locate(n, target.box)
    else el.scrollTo(initial.left, sheet.offsetTop + initial.top)
    restored.current = true
  }

  function locate(n: number, box?: Box, smooth = false) {
    const el = stage.current, sheet = el?.querySelector<HTMLElement>(`[data-page="${n}"]`)
    if (!el || !sheet) return
    const left = box ? sheet.offsetLeft + (box[0] + box[2] / 2) * sheet.offsetWidth - el.clientWidth / 2 : el.scrollLeft
    const top = box ? sheet.offsetTop + (box[1] + box[3] / 2) * sheet.offsetHeight - el.clientHeight / 2 : sheet.offsetTop - 18
    el.scrollTo({left, top, behavior: smooth ? 'smooth' : 'auto'})
    position.current = {page: n, zoom, top: top - sheet.offsetTop, left: Math.max(0, left)}
  }
  function dismiss() {
    request.current++; setRegion(undefined); setRegionPending(false); setFocus(undefined)
    if (translating) void call('cancelTranslation').catch(report)
    setTranslating(false); setFailure(''); setDraft(undefined); setPopup(undefined); setPrevious(undefined)
    if (sidebar === 'edit') setSidebar(undefined)
    window.getSelection()?.removeAllRanges()
  }
  function jump(n: number, box?: Box, smooth = false) {
    if (!validPage(n)) return
    restored.current = true
    dismiss(); setPage(n); setFocus(box ? {page: n, box} : undefined)
    window.setTimeout(() => locate(n, box, smooth))
  }
  function resize(next: number, fitted = false) {
    const value = clampZoom(next)
    setFit(fitted)
    if (value === zoom) return
    const el = stage.current, sheet = el?.children[page - 1] as HTMLElement | undefined
    if (el && sheet) anchor.current = {page, fraction: (el.scrollTop + el.clientHeight / 2 - sheet.offsetTop) / sheet.offsetHeight}
    if (popup) edit()
    setZoom(value)
  }
  useLayoutEffect(() => {
    const el = stage.current, pin = anchor.current
    if (!el || !pin) return
    const sheet = el.children[pin.page - 1] as HTMLElement
    el.scrollTop = sheet.offsetTop + pin.fraction * sheet.offsetHeight - el.clientHeight / 2
    anchor.current = undefined
    remember(pin.page)
  }, [zoom])
  useEffect(() => {
    if (!fit || !stage.current) return
    const el = stage.current, sheet = el.children[page - 1] as HTMLElement
    const observer = new ResizeObserver(() => {
      if (sheet.offsetWidth) resize((el.clientWidth - 48) * zoom / sheet.offsetWidth, true)
    })
    observer.observe(el)
    observer.observe(sheet)
    return () => observer.disconnect()
  }, [fit, page, zoom])

  async function translate(mark: Mark) {
    if (unavailable || pack === 'checking') return
    const token = ++request.current
    setFailure(''); setTranslating(true)
    try {
      const translation = await call<string>('translate', {text: source(mark)})
      if (token !== request.current) return
      if (isWindows) setPack('available')
      setDraft(m => m && {...m, translation})
      if (translation.length > 110) edit()
    } catch (e) { if (token === request.current) setFailure(errorText(e)) }
    finally { if (token === request.current) setTranslating(false) }
  }
  function edit() { setPopup(undefined); setSidebar('edit') }
  function select(event: MouseEvent, selectedPage: number, area: HTMLElement) {
    if (region !== undefined) return
    const selection = window.getSelection()
    if (!selection?.rangeCount || event.button !== 0) return
    const frame = area.getBoundingClientRect(), range = selection.getRangeAt(0)
    if (!area.contains(range.commonAncestorContainer)) return
    const text = selection.toString().trim().replace(/([a-z])-\n(?=[a-z])/gi, '$1').replace(/(?<!\n)\n(?!\n)/g, ' ')
    if (!text) return
    const boxes: Box[] = []
    for (const rect of range.getClientRects()) {
      const x = Math.max(0, rect.left - frame.left), y = Math.max(0, rect.top - frame.top)
      const w = Math.min(frame.width, rect.right - frame.left) - x, h = Math.min(frame.height, rect.bottom - frame.top) - y
      if (w > .5 && h > .5) boxes.push([x / frame.width, y / frame.height, w / frame.width, h / frame.height])
    }
    if (boxes.length) showSelection(text, selectedPage, boxes, range.getBoundingClientRect(), event.clientX)
  }
  function showSelection(text: string, selectedPage: number, boxes: Box[], rect?: DOMRect, x = 0) {
    const piece = {text, page: selectedPage, boxes}
    const mark: Mark = previous ? {...previous, segments: [...previous.segments ?? [], piece]} : {...piece, id: crypto.getRandomValues(new Uint32Array(4)).join('-'), hash, translation: '', note: ''}
    if (translating) void call('cancelTranslation').catch(report)
    request.current++; setPage(selectedPage); setDraft(mark); setFailure(''); setTranslating(false); setPrevious(undefined)
    const unordered = boxes.some((b, i) => i > 0 && b[1] + .04 < boxes[i - 1][1])
    if (!rect || unordered || (rect.bottom > innerHeight - 195 && rect.top <= 240)) edit()
    else {
      const left = Math.max(10, Math.min(innerWidth - 344, x - 165))
      setPopup(innerHeight - rect.bottom < 195 ? {left, bottom: innerHeight - rect.top + 9} : {left, top: Math.max(60, rect.bottom + 9)})
    }
    if (rect) setFocus(undefined)
    if (automatic && !unordered && (!isWindows || pack === 'available')) void translate(mark)
  }
  function selectRegion(selectedPage: number, box: Box) {
    const token = ++request.current
    setRegionPending(true)
    const read=isWindows
      ? import('./WindowsImport').then(({recognizeRegion})=>recognizeRegion(pdf,selectedPage,box,indexes[selectedPage]?.blocks??[]))
      : call<IndexedPage>('region', {id, page: selectedPage, box})
    read.then(({blocks}) => {
      if (token !== request.current) return
      const text = blocks.map(b => b.text).join(' ').trim()
      if (!text) throw new Error('框内未识别到文字')
      setRegion(undefined); setRegionPending(false)
      showSelection(text, selectedPage, blocks.map(b => b.box))
    }).catch(e => { if (token === request.current) { dismiss(); report(e) } })
  }
  async function save(mark: Mark, remove = false) {
    setSaving(true)
    try {
      const others = marks.filter(m => m.id !== mark.id)
      await onSave({...paper, marks: remove ? others : [...others, mark]})
      dismiss()
      if (sidebar === 'edit') setSidebar('notes')
      notify(remove ? '已移除标注' : '已保存标注')
    } catch (e) { report(e) }
    finally { setSaving(false) }
  }
  function copyText(text: string) { copy(text).then(() => notify('已复制')).catch(report) }
  function closeFind() {
    findRequest.current++; clearTimeout(findTimer.current)
    setFindOpen(false); setFocus(undefined); setFinding(false)
  }
  function showFind() {
    setFindOpen(true)
    window.setTimeout(() => findInput.current?.select())
  }
  function searchChanged(text: string) {
    findRequest.current++; clearTimeout(findTimer.current)
    setQuery(text); setHits([]); setFocus(undefined); setFinding(!!text.trim())
    if (text.trim()) findTimer.current = window.setTimeout(() => void find(text), 180)
  }
  async function find(text = query) {
    clearTimeout(findTimer.current)
    const value = text.trim()
    if (!value) { setHits([]); setFinding(false); return }
    const token = ++findRequest.current
    setFinding(true)
    try {
      const found = await call<Hit[]>('search', {id, query: value})
      if (token !== findRequest.current) return
      setHits(found); setHitIndex(0)
      if (found[0]) openHit(found[0])
    } catch (e) { if (token === findRequest.current) report(e) }
    finally { if (token === findRequest.current) setFinding(false) }
  }
  function openHit(result: Hit) {
    if (!result.box) notify('位置待核，已定位到整页')
    jump(result.page, result.box, true)
  }
  function nextHit(step: number) {
    if (!hits.length) return
    const next = (hitIndex + step + hits.length) % hits.length
    setHitIndex(next); openHit(hits[next])
  }
  async function openDestination(dest: unknown) {
    try {
      const value = typeof dest === 'string' ? await pdf.getDestination(dest) : dest
      const ref = Array.isArray(value) ? value[0] : undefined
      const index = typeof ref === 'number' ? ref : ref ? await pdf.getPageIndex(ref) : -1
      if (index >= 0) jump(index + 1, undefined, true)
    } catch (e) { report(e) }
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const command=isWindows?e.ctrlKey:e.metaKey
      if (command && e.key.toLowerCase() === 'f') {
        e.preventDefault(); showFind(); return
      }
      if (findOpen && e.key === 'Escape') { closeFind(); return }
      if (findOpen && command && e.key.toLowerCase() === 'g') { e.preventDefault(); nextHit(e.shiftKey ? -1 : 1); return }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (e.key === 'Escape') { dismiss(); setSidebar(undefined); setFindOpen(false) }
      else if (draft && command && e.key === 'Enter') { e.preventDefault(); void translate(draft) }
      else if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); jump(page + 1, undefined, true) }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); jump(page - 1, undefined, true) }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const lastPage = draft?.segments?.at(-1)?.page ?? draft?.page ?? 0
  const existing = marks.some(m => m.id === draft?.id)
  const actions = draft && <>
    <div className="rd-row">
      <Button size="sm" variant="filled" disabled={unavailable || pack==='checking'} title={pack==='timeout'?'语言包检测超时':isWindows?'英译简中 Ctrl+Enter':'英译简中 ⌘↩'} loading={translating} onClick={() => translate(draft)}>{failure ? '重试' : packLabel}</Button>
      <button title="复制原文" aria-label="复制原文" onClick={() => copyText(source(draft))}><Icon name="copy" size={16}/></button>
      <button title="复制原文回链" aria-label="复制原文回链" onClick={() => copyText(sourceLink(paper, draft))}><Icon name="link" size={15}/></button>
      {popup && <>
        <button disabled={saving || translating} onClick={() => save(draft)}>{draft.translation ? '保存' : '高亮'}</button>
        <button title="笔记" aria-label="笔记" onClick={edit}><Icon name="note" size={16}/></button>
        {lastPage < pdf.numPages && <button title="继续在下一页选择文字" onClick={() => {
          const next = lastPage + 1; jump(next, undefined, true); setPrevious({...draft, translation: ''})
        }}>续选</button>}
        <button aria-label="关闭选区" onClick={dismiss}><Icon name="close" size={15}/></button>
      </>}
    </div>
    {failure && <p role="alert">{failure}</p>}
    {draft.translation && <>
      <textarea rows={popup ? 3 : 6} aria-label="简中译文" lang="zh-Hans" value={draft.translation} onChange={e => setDraft({...draft, translation: e.target.value})}/>
      <div className="rd-row"><button onClick={() => copyText(draft.translation)}>复制译文</button>{popup && <button onClick={edit}>固定到侧栏</button>}</div>
    </>}
  </>
  function panel(kind: 'notes' | 'ocr' | 'outline') { dismiss(); setSidebar(sidebar === kind ? undefined : kind) }
  function openNote(m: Mark) {
    if (!valid(m)) return notify('附件已变化，位置待核')
    if (!m.boxes.length) notify('位置待核，已定位到整页')
    jump(m.page, m.boxes[0], true); setDraft(m); edit()
  }
  const updateIndex = useCallback((n: number, value?: Index) => {
    setIndexes(current => {
      if (current[n] === value) return current
      const next = {...current}
      if (value) next[n] = value
      else delete next[n]
      return next
    })
  }, [])
  function trackPage() {
    if (popup) edit()
    cancelAnimationFrame(scrollFrame.current)
    scrollFrame.current = requestAnimationFrame(() => {
      const el = stage.current
      if (!el) return
      const middle = el.scrollTop + el.clientHeight / 2
      let low = 0, high = el.children.length - 1
      while (low < high) {
        const mid = (low + high) >> 1, sheet = el.children[mid] as HTMLElement
        if (sheet.offsetTop + sheet.offsetHeight < middle) low = mid + 1
        else high = mid
      }
      const next = low + 1
      if (validPage(next) && next !== page) setPage(next)
      remember(next)
    })
  }
  const highlights = useMemo(() => {
    const byPage: Record<number, Box[]> = {}
    for (const part of marks.filter(valid).flatMap(parts)) (byPage[part.page] ??= []).push(...part.boxes)
    return byPage
  }, [marks, hash])
  return <div className="reader">
    <header className="rd-bar">
      <div className="rd-row"><Button aria-label="返回文献库" title="返回文献库" icon={<span className="rd-back"><Icon name="arrow"/></span>} onClick={onBack}/><strong title={paper.title}>{paper.title}</strong></div>
      <Glass className="rd-row rd-pages">
        <button disabled={page <= 1} title="上一页" aria-label="上一页" onClick={() => jump(page - 1, undefined, true)}><span className="rd-back"><Icon name="arrow"/></span></button>
        <input key={page} aria-label="页码" inputMode="numeric" defaultValue={page} onFocus={e => e.target.select()}
          onBlur={e => { const n = Number(e.target.value); e.target.value = String(page); if (n !== page) jump(n, undefined, true) }}
          onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.value = String(page); if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur() }}/>
        <span>/ {pdf.numPages}</span>
        <button disabled={page >= pdf.numPages} title="下一页" aria-label="下一页" onClick={() => jump(page + 1, undefined, true)}><Icon name="arrow"/></button><i/>
        <button title="缩小" aria-label="缩小" disabled={zoom <= 40} onClick={() => resize(zoom - 10)}><Icon name="minus"/></button>
        <button title={fit ? '恢复 100%' : '适合宽度'} aria-pressed={fit} onClick={() => fit ? resize(100) : setFit(true)}>{fit ? '适宽' : zoom + '%'}</button>
        <button title="放大" aria-label="放大" disabled={zoom >= 250} onClick={() => resize(zoom + 10)}><Icon name="plus"/></button>
      </Glass>
      <div className="rd-row rd-tools">
        {currentIndex?.pending && !currentIndex.error && <Spinner aria-label="识别中" size="sm"/>}
        {currentIndex?.error && <Button size="sm" tint="#985617" icon={<Icon name="restore"/>} title={currentIndex.error}
          aria-label={currentIndex.partial?'识别不完整，重试':'重试识别'}
          onClick={() => call('retry').then(() => setReload(n => n + 1)).catch(report)}>
          {currentIndex.partial?'部分未识别':'重试识别'}
        </Button>}
        <Toolbar aria-label="阅读工具" items={[[
          {label:'目录', icon:<Icon name="list"/>, pressed:sidebar==='outline', onSelect:()=>panel('outline')},
          {label:'查找正文', icon:<Icon name="search"/>, pressed:findOpen, onSelect:findOpen ? closeFind : showFind},
          ...(currentIndex?.ocr ? [{label:'OCR 校对', icon:<Icon name="ocr"/>, pressed:sidebar==='ocr', onSelect:()=>panel('ocr')}] : []),
          {label:'框选识别', icon:<Icon name="scan"/>, pressed:region!==undefined, onSelect:()=>{dismiss(); if(region===undefined)setRegion(page)}},
          {label:'高亮与笔记', icon:<Icon name="note"/>, pressed:sidebar==='notes', onSelect:()=>panel('notes')},
        ]]}/>
        {unavailable ? <span>划译不可用</span> : <label className="auto-translate" title={isWindows ? '选中即译 · '+packLabel : '选中即译'}>
          <Icon name="translate"/><Switch aria-label="选中即译" disabled={isWindows && pack!=='available'} checked={automatic} onCheckedChange={setAutomatic}/>
        </label>}
      </div>
    </header>
    {findOpen && <form className="rd-find" onSubmit={e => { e.preventDefault(); if (hits.length) nextHit(1); else void find() }}>
      <Icon name="search" size={15}/><input ref={findInput} aria-label="查找正文" value={query} placeholder="查找正文" onChange={e => searchChanged(e.target.value)}/>
      <span>{finding ? '查找中…' : hits.length ? `${hitIndex + 1} / ${hits.length}${hits.length === 500 ? '+' : ''}` : query ? '无结果' : ''}</span>
      <button type="button" disabled={!hits.length} aria-label="上一个结果" onClick={() => nextHit(-1)}><span className="rd-find-up"><Icon name="arrow" size={15}/></span></button>
      <button type="button" disabled={!hits.length} aria-label="下一个结果" onClick={() => nextHit(1)}><Icon name="arrow" size={15}/></button>
      <button type="button" aria-label="关闭查找" onClick={closeFind}><Icon name="close" size={15}/></button>
    </form>}
    <div className="rd-body">
      <div className="rd-stage" ref={stage} onScroll={trackPage} onMouseDown={() => { if (popup || sidebar === 'edit') dismiss() }}>
        {Array.from({length: pdf.numPages}, (_, i) => {
          const n = i + 1
          return <PageView key={n} pdf={pdf} id={id} page={n} zoom={zoom} stage={stage} index={indexes[n]} reload={reload}
            initialSize={size} highlights={highlights[n] ?? []} focus={focus?.page === n ? focus.box : undefined} region={region === n}
            onIndex={updateIndex} onError={report} onSelect={select} onRegion={selectRegion}
            onReady={() => { if (n === (target?.page ?? initial.page)) restorePosition() }} onDestination={openDestination}/>
        })}
      </div>
      {regionPending && <div className="rd-float" role="status">识别中…</div>}
      {previous && <div className="rd-float">继续选择本页文字 <button onClick={dismiss}>取消</button></div>}
      {sidebar && <aside className="rd-side">
        <div className="rd-row rd-heading"><strong>{sidebar === 'notes' ? '高亮与笔记' : sidebar === 'ocr' ? 'OCR 校对' : sidebar === 'outline' ? '目录' : '摘录笔记'}</strong>
          <button aria-label="关闭侧栏" onClick={() => { dismiss(); setSidebar(undefined) }}><Icon name="close"/></button></div>
        {sidebar === 'outline' && (outline.length ? <Outline nodes={outline} open={openDestination}/> : <p>暂无目录</p>)}
        {sidebar === 'notes' && <>
          {!marks.length && <p>暂无标注</p>}
          {marks.slice().reverse().map(m => <button key={m.id} className="rd-quote" onClick={() => openNote(m)}>
            <small>{valid(m) ? '第 ' + m.page + ' 页' : '原文位置待核'}</small><span>{source(m)}</span>
            {m.translation && <p>{m.translation}</p>}{m.note && <b>{m.note}</b>}
          </button>)}
        </>}
        {sidebar === 'edit' && draft && <>
          <div className="rd-row">{parts(draft).map(part => <button key={part.page} onClick={() => {
            jump(part.page, part.boxes[0], true); setDraft(draft); edit()
          }}>第 {part.page} 页</button>)}</div>
          <blockquote>{source(draft)}</blockquote>{actions}
          <textarea rows={4} aria-label="笔记" placeholder="写下想法…" value={draft.note} onChange={e => setDraft({...draft, note: e.target.value})}/>
          <div className="rd-row"><Button size="sm" variant="filled" loading={saving} disabled={translating} onClick={() => save(draft)}>保存笔记</Button>
            {existing && <button disabled={saving} className="rd-remove" onClick={() => save(draft, true)}>移除标注</button>}</div>
        </>}
        {sidebar === 'ocr' && <>
          <p>第 {page} 页 · {currentIndex?.error || (currentIndex?.ocr ? 'OCR' : currentIndex?.pending ? '识别中…' : '无识别文字')}</p>
          {currentIndex?.ocr && currentIndex.blocks.map((block, i) => block.ocr !== false &&
            <form className="rd-correction" key={page + '-' + i + block.text} onSubmit={async e => {
              e.preventDefault()
              const text = String(new FormData(e.currentTarget).get('text')).trim()
              if (!text || text === block.text) return
              try { await call('correct', {id, page, index: i, text}); setReload(n => n + 1); notify('已校正识别文字') }
              catch (error) { report(error) }
            }}>
              <button type="button" onClick={() => jump(page, block.box, true)}>{uncertain(block) ? '待核 · ' : block.corrected ? '已校正 · ' : ''}第 {i + 1} 段 ↗</button>
              <textarea name="text" rows={2} defaultValue={block.text} aria-label={'识别文字 ' + (i + 1)}/><button type="submit">保存校正</button>
            </form>)}
        </>}
      </aside>}
    </div>
    {popup && draft && <Glass className="rd-popover" style={popup} onMouseDown={e => { if (e.target instanceof Element && e.target.closest('button')) e.preventDefault() }}>{actions}</Glass>}
  </div>
}

function Outline({nodes, open}: {nodes: OutlineItem[]; open: (dest: unknown) => void}) {
  return <div className="rd-outline">{nodes.map((item, i) => <div key={i}>
    <button disabled={!item.dest} onClick={() => open(item.dest)}>{item.title || '未命名章节'}</button>
    {!!item.items?.length && <Outline nodes={item.items} open={open}/>}
  </div>)}</div>
}

function PageView({pdf, id, page, zoom, stage, index, reload, highlights, focus, region, initialSize,
  onIndex, onError, onSelect, onRegion, onReady, onDestination}: {
  pdf: PDFDocumentProxy; id: string; page: number; zoom: number; stage: React.RefObject<HTMLDivElement | null>
  index?: Index; initialSize: Size; reload: number; highlights: Box[]; focus?: Box; region: boolean
  onIndex: (page: number, index?: Index) => void; onError: (error: unknown) => void
  onSelect: (event: MouseEvent, page: number, area: HTMLElement) => void
  onRegion: (page: number, box: Box) => void; onReady: () => void; onDestination: (dest: unknown) => void
}) {
  const [visible, setVisible] = useState(false), [size, setSize] = useState(initialSize), [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [rectangle, setRectangle] = useState<Box>()
  const [links, setLinks] = useState<{box: Box; url?: string; dest?: unknown}[]>([])
  const start = useRef<[number, number]>([0, 0])
  const sheet = useRef<HTMLDivElement>(null), layer = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const el = sheet.current, root = stage.current
    if (!el || !root) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {root, rootMargin: '240px 0px'})
    observer.observe(el)
    return () => observer.disconnect()
  }, [stage])
  useLayoutEffect(() => {
    if (!visible) return
    const holder = sheet.current!, text = layer.current!, bitmap = canvas.current!
    let closed = false, render: RenderTask | undefined, words: TextLayer | undefined, current: PDFPageProxy | undefined
    setBusy(true); setError('')
    async function draw() {
      current = await pdf.getPage(page)
      if (closed) return
      const viewport = current.getViewport({scale: zoom / 75}), {width, height} = viewport
      const base = current.getViewport({scale: 1})
      setSize({width: base.width, height: base.height})
      const pixelRatio = Math.min(devicePixelRatio, Math.sqrt(12_000_000 / (width * height)), 8192 / Math.max(width, height))
      holder.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit))
      bitmap.width = Math.ceil(width * pixelRatio); bitmap.height = Math.ceil(height * pixelRatio)
      render = current.render({canvas: bitmap, viewport, transform: [pixelRatio, 0, 0, pixelRatio, 0, 0]})
      words = new TextLayer({container: text, textContentSource: current.streamTextContent(), viewport})
      words.render().catch(e => { if (!closed) onError(e) })
      const [annotations] = await Promise.all([current.getAnnotations({intent: 'display'}), render.promise])
      if (!closed) setLinks(annotations.flatMap(annotation => {
        if (annotation.subtype !== 'Link' || !annotation.rect) return []
        const converted = viewport.convertToViewportRectangle(annotation.rect)
        const x = Math.min(converted[0], converted[2]), y = Math.min(converted[1], converted[3])
        const url = typeof annotation.url === 'string' && /^https?:\/\//i.test(annotation.url) ? annotation.url : undefined
        if (!url && !annotation.dest) return []
        return [{box: [x / width, y / height, Math.abs(converted[2] - converted[0]) / width, Math.abs(converted[3] - converted[1]) / height] as Box, url, dest: annotation.dest}]
      }))
      if (!closed) { setBusy(false); onReady() }
    }
    draw().catch(e => { if (!closed) { setError(errorText(e)); setBusy(false) } })
    return () => { closed = true; render?.cancel(); words?.cancel(); current?.cleanup(); text.replaceChildren(); bitmap.width = bitmap.height = 0 }
  }, [visible, page, zoom, pdf])
  useEffect(() => {
    if (!visible) return
    let closed = false, timer = 0
    async function read() {
      try {
        const data = await call<Index>('page', {id, page})
        if (closed) return
        onIndex(page, data)
        if (data.pending && !data.error) timer = window.setTimeout(read, 1200)
      } catch (e) { if (!closed) onIndex(page, {ocr: false, blocks: [], error: errorText(e)}) }
    }
    void read()
    return () => { closed = true; clearTimeout(timer); onIndex(page) }
  }, [id, page, visible, reload, onIndex])
  function drag(e: PointerEvent<HTMLDivElement>) {
    const el = e.currentTarget, rect = el.getBoundingClientRect()
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)), y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
    if (e.type === 'pointerdown' && e.button === 0) { el.setPointerCapture(e.pointerId); start.current = [x, y] }
    if (!el.hasPointerCapture(e.pointerId)) return
    const [a, b] = start.current, box: Box = [Math.min(a, x), Math.min(b, y), Math.abs(a - x), Math.abs(b - y)]
    if (e.type !== 'pointerup') { setRectangle(box); return }
    setRectangle(undefined)
    if (box[2] * rect.width >= 4 && box[3] * rect.height >= 4) onRegion(page, box)
  }
  return <div className="rd-sheet" data-page={page} ref={sheet} style={{width: size.width * zoom / 75, height: size.height * zoom / 75}} onMouseUp={e => onSelect(e, page, e.currentTarget)}>
    <canvas ref={canvas} aria-label={'原文第 ' + page + ' 页'}/>
    {highlights.map((box, i) => <i className="rd-mark" key={i} style={bounds(box)}/>)}{focus && <i className="rd-mark rd-focus" style={bounds(focus)}/>}
    <div ref={layer} className="rd-text" />
    {visible && index?.ocr && <div className="rd-ocr">{index.blocks.filter(b => b.ocr !== false).flatMap(b => {
      const words = b.words
      if (!b.corrected && words?.length && words.map(w => w.text).join(' ') === b.text)
        return words.map((word, i) => ({...word, text: word.text + (i < words.length - 1 ? ' ' : '\n'), unsure: uncertain(b)}))
      return [{text:b.text + '\n', box:b.box, unsure:uncertain(b)}]
    }).map((b, i) => <span key={i} className={b.unsure ? 'rd-unsure' : undefined} style={bounds(b.box)} ref={el => {
      if (!el || !el.offsetHeight) return
      el.style.fontSize = el.offsetHeight + 'px'; const run = el.firstElementChild as HTMLElement
      run.style.transform = 'scaleX(' + el.offsetWidth / Math.max(1, run.offsetWidth) + ')'
    }}><span>{b.text.trimEnd()}</span>{b.text.slice(b.text.trimEnd().length)}</span>)}</div>}
    <div className="rd-links">{links.map((link, i) => link.url
      ? !isPreview && <a key={i} style={bounds(link.box)} href={link.url} target="_blank" rel="noreferrer" aria-label="打开论文链接"/>
      : <button key={i} style={bounds(link.box)} onClick={() => onDestination(link.dest)} aria-label="跳转到文内链接"/>)}</div>
    {region && <div className="rd-region" onPointerDown={drag} onPointerMove={drag} onPointerUp={drag} onPointerCancel={() => setRectangle(undefined)}>
      {rectangle && <i style={bounds(rectangle)}/>}
    </div>}
    {busy && <div className="rd-page-status">载入第 {page} 页…</div>}{error && <div className="rd-page-status" role="alert">第 {page} 页载入失败</div>}
    <small className="rd-page-number">{page}</small>
  </div>
}
