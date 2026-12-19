import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent} from 'react'
import {Button, Glass, Select, Spinner, Switch, Toolbar} from 'glisse'
import {createPortal} from 'react-dom'
import {AnnotationEditorType, AnnotationMode, getDocument, GlobalWorkerOptions, PDFDataRangeTransport, type PDFDocumentProxy, type PDFPageProxy} from 'pdfjs-dist'
import {EventBus, LinkTarget, PDFLinkService, PDFViewer} from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import {Icon} from './Icons'
import SyncMarks from './SyncMarks'
import {markID} from './sync'
import {call, copy, isNative, isPreview, isWindows, sourceLink, type Box, type Hit, type IndexedPage, type Mark, type Paper} from './native'
import './reader.css'

GlobalWorkerOptions.workerSrc = worker

type Props = {paper: Paper; libraryID: string; refresh: () => Promise<unknown>; hit?: Hit; onBack: () => void; onSave: (p: Paper) => Promise<Paper>; notify: (text: string) => void}
type Fit = 'page-width' | 'page-fit'
type Position = {page: number; zoom: number; fit?: Fit; top: number; left: number}
type Sheet = {page: number; wrapper: HTMLElement}
type Block = IndexedPage['blocks'][number] & {
  confidence?: number; corrected?: boolean; ocr?: boolean; words?: {text: string; box: Box}[]
}
type Index = {ocr: boolean; blocks: Block[]; pending?: boolean; partial?: boolean; error?: string}
type Piece = Pick<Mark, 'text' | 'page' | 'boxes'>
type Focus = {page: number; box: Box}
type OutlineItem = {title: string; dest?: unknown; items?: OutlineItem[]}
const parts = (mark: Mark) => [mark, ...mark.segments ?? []]
const source = (mark: Mark) => parts(mark).map(p => p.text).join('\n')
const bounds = ([x, y, w, h]: Box) => ({left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%'})
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const uncertain = (b: Block) => !b.corrected && (b.confidence ?? 1) < 0.8
const clampZoom = (n: number) => Math.max(10, Math.min(800, Math.round(n)))

export default function Reader(props: Props) {
  const {paper: {id, hash}, onBack, notify} = props
  const [opened, setOpened] = useState<{pdf: PDFDocumentProxy; initial: Position; initialSheet: PDFPageProxy}>()
  const [error, setError] = useState('')
  useEffect(() => {
    let closed = false
    let task: ReturnType<typeof getDocument> | undefined
    const controller = new AbortController()
    let ticket: string | undefined
    async function open() {
      const [data, saved] = await Promise.all([isWindows ? call<{token:string;length:number}>('pdfTicket',{id,hash}) : call<string>('pdf', {id}), call<string>('position', {id}).catch(() => '')])
      if (typeof data !== 'string') {
        ticket=data.token
        if (closed) {void call('closePDF',{token:ticket}).catch(()=>{});return}
      }
      if (closed) return
      const initial: Position = {page: 1, zoom: 100, fit: 'page-width', top: 0, left: 0}
      if (saved) {
        try {
          const p = JSON.parse(saved)
          if (p.hash === hash && Number.isInteger(p.page) && Number.isFinite(p.zoom) && p.zoom > 0) {
            initial.page = p.page
            initial.fit = p.fit === 'page-width' || p.fit === 'page-fit' ? p.fit : undefined
            initial.zoom = clampZoom(p.zoom)
            initial.top = Number.isFinite(p.top) ? p.top : 0
            initial.left = Number.isFinite(p.left) ? p.left : 0
          }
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
      const {hit} = props
      const destination = hit?.id === id && (!hit.hash || hit.hash === hash) && validPage(pdf, hit.page) ? hit.page : initial.page
      const initialSheet = await pdf.getPage(validPage(pdf, destination) ? destination : 1)
      if (!closed) setOpened({pdf, initial, initialSheet})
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

function validPage(pdf: PDFDocumentProxy, n: number) {
  return n >= 1 && n <= pdf.numPages && Number.isInteger(n)
}

function DocumentView({paper, libraryID, refresh, hit, pdf, initial, initialSheet, notify, onSave, onBack}: Props & {pdf: PDFDocumentProxy; initial: Position; initialSheet: PDFPageProxy}) {
  const {id, hash, marks} = paper
  const valid = (m: Mark) => m.hash === hash && parts(m).every(p => validPage(pdf, p.page))
  const target = hit?.id === id && hit.page === initialSheet.pageNumber && (!hit.hash || hit.hash === hash) ? hit : undefined
  const [page, setPage] = useState(initialSheet.pageNumber)
  const [zoom, setZoom] = useState(initial.zoom)
  const [fit, setFit] = useState(initial.fit)
  const [sheets, setSheets] = useState<Sheet[]>([])
  const [canReturn, setCanReturn] = useState(false)
  const history = useRef<Position[]>([])
  const viewer = useRef<PDFViewer | null>(null)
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
  const needsPack = pack === 'unavailable' || pack === 'timeout'
  const blocked = pack === 'checking' || (isPreview && needsPack)
  const canAuto = !isWindows || pack === 'available'
  const packLabel = needsPack ? (isPreview ? '缺少离线包' : '下载离线包') : ({
    checking: '检测中', downloadable: '下载语言包', downloading: '下载中', available: '离线翻译',
  } as Record<string, string>)[pack] ?? '翻译'
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [translating, setTranslating] = useState(false)
  const [failure, setFailure] = useState('')
  const request = useRef(0), findRequest = useRef(0), persistTimer = useRef(0)
  const findTimer = useRef(0)
  const stage = useRef<HTMLDivElement>(null), findInput = useRef<HTMLInputElement>(null)
  const start: Position = target ? {...initial, page, top: 0, left: 0} : {...initial, page}
  const report = useCallback((e: unknown) => notify(errorText(e)), [notify])
  // An incoming library revision can replace OCR text while this document stays open.
  useLayoutEffect(() => setIndexes({}), [paper.version])
  const currentIndex = indexes[page]

  function snapshot(view: PDFViewer): Position {
    const page = view.currentPageNumber, sheet = view.getPageView(page - 1).div
    const mode = view.currentScaleValue
    return {page, zoom: Math.round(view.currentScale * 100), fit: mode === 'page-width' || mode === 'page-fit' ? mode : undefined,
      top: view.container.scrollTop - sheet.offsetTop, left: view.container.scrollLeft}
  }
  function pushLocation() {
    const view = viewer.current
    if (!view?.pagesCount) return
    history.current.push(snapshot(view))
    setCanReturn(true)
  }
  function restore(view: PDFViewer, position: Position, box?: Box) {
    view.currentPageNumber = position.page
    view.currentScaleValue = position.fit ?? String(position.zoom / 100)
    if (box) locate(view, position.page, box)
    else {
      const sheet = view.getPageView(position.page - 1).div
      view.container.scrollTo(position.left, sheet.offsetTop + position.top)
    }
    view.update()
  }
  function goBack() {
    const saved = history.current.pop()
    if (!saved || !viewer.current) return
    dismiss()
    restore(viewer.current, saved)
    setCanReturn(history.current.length > 0)
  }
  useEffect(() => { pdf.getOutline().then(value => setOutline((value ?? []) as OutlineItem[])).catch(report) }, [pdf, report])
  useLayoutEffect(() => {
    const container = stage.current!, controller = new AbortController(), {signal} = controller
    const eventBus = new EventBus()
    const linkService = new class extends PDFLinkService {
      override addLinkAttributes(link: HTMLAnchorElement, url: string) {
        if (!isPreview && /^https?:\/\//i.test(url)) super.addLinkAttributes(link, url)
      }
      override async goToDestination(dest: string | unknown[]) {
        pushLocation()
        setFocus(undefined)
        await super.goToDestination(dest)
      }
    }({eventBus, ignoreDestinationZoom: true, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer'})
    const options = {container, eventBus, linkService, abortSignal: signal, enableAutoLinking: false,
      annotationEditorMode: AnnotationEditorType.DISABLE, annotationMode: AnnotationMode.ENABLE,
      enableDetailCanvas: true, maxCanvasPixels: 12_000_000, maxCanvasDim: 8192}
    const view = viewer.current = new PDFViewer(options)
    linkService.setViewer(view)
    linkService.setDocument(pdf)
    if (hit && !target) notify('原页位置待核')
    let ready = false
    function persist() {
      clearTimeout(persistTimer.current)
      if (ready) void call('position', {id, value: JSON.stringify({...snapshot(view), hash})}).catch(report)
    }
    function syncSheets() {
      // The bounded viewer cache owns these wrappers and removes them on eviction.
      const next: Sheet[] = []
      for (const {id: page, div} of view.getCachedPageViews()) {
        const wrapper = div.querySelector('.canvasWrapper')
        if (wrapper && div.offsetTop < container.scrollTop + container.clientHeight && div.offsetTop + div.clientHeight > container.scrollTop) {
          next.push({page, wrapper})
        }
      }
      next.sort((a, b) => a.page - b.page)
      setSheets(old => old.length === next.length && old.every((sheet, i) => sheet.wrapper === next[i].wrapper) ? old : next)
    }
    eventBus.on('pagesinit', () => {
      const sheet = view.getPageView(start.page - 1)
      if (!sheet.pdfPage) sheet.setPdfPage(initialSheet)
      restore(view, start, target?.box)
      ready = true
    }, {signal})
    eventBus.on('pagerendered', ({pageNumber, error}: {pageNumber: number; error?: unknown}) => {
      if (error) notify('第 ' + pageNumber + ' 页载入失败')
      syncSheets()
    }, {signal})
    eventBus.on('updateviewarea', () => {
      const position = snapshot(view)
      setPage(position.page)
      setZoom(position.zoom)
      setFit(position.fit)
      syncSheets()
      clearTimeout(persistTimer.current)
      persistTimer.current = window.setTimeout(persist, 300)
    }, {signal})
    // Keep internal PDF clicks in the viewer, including modified clicks that would open a new tab.
    container.addEventListener('auxclick', e => {
      if (e.target instanceof Element && e.target.closest('.annotationLayer a[href^="#"]')) e.preventDefault()
    }, {signal})
    window.addEventListener('pagehide', persist, {signal})
    bindZoom(view, signal)
    view.setDocument(pdf)
    return () => {
      persist()
      clearTimeout(findTimer.current)
      request.current++; findRequest.current++; void call('cancelTranslation').catch(report)
      controller.abort()
      // PDF.js accepts null to cancel all pages and detach its document listeners.
      view.setDocument(null!)
      void view.l10n?.destroy()
      linkService.setDocument(null)
      viewer.current = null
    }
  }, [pdf])
  function dismiss() {
    request.current++; setRegion(undefined); setRegionPending(false); setFocus(undefined)
    if (translating) void call('cancelTranslation').catch(report)
    setTranslating(false); setFailure(''); setDraft(undefined); setPopup(undefined); setPrevious(undefined)
    if (sidebar === 'edit') setSidebar(undefined)
    window.getSelection()?.removeAllRanges()
  }
  function jump(n: number, box?: Box, smooth = false) {
    const view = viewer.current
    if (!validPage(pdf, n) || !view?.pagesCount) return
    pushLocation()
    dismiss(); setFocus(box ? {page: n, box} : undefined)
    locate(view, n, box, smooth)
  }
  function resize(next: number | Fit) {
    const view = viewer.current
    if (!view?.pagesCount) return
    if (popup) edit()
    zoomAt(view, next)
  }

  async function translate(mark: Mark, auto = false) {
    if (blocked || (auto ? !canAuto : translating)) return
    const token = ++request.current
    setFailure(''); setTranslating(true)
    try {
      if (needsPack) {
        const installed = await call<boolean>('installLocalTranslation')
        if (!installed || token !== request.current) return
        setPack('available')
      }
      const translation = await call<string>('translate', {text: source(mark), ...(isWindows && {automatic: auto})})
      if (token !== request.current) return
      if (isWindows) setPack('available')
      setDraft(m => m && {...m, translation})
      if (translation.length > 110) edit()
    } catch (e) {
      if (token !== request.current) return
      setFailure(errorText(e))
      if (isWindows && !needsPack) {
        const status = await call<string>('translationStatus').catch(() => 'unavailable')
        if (token === request.current) setPack(status)
      }
    }
    finally { if (token === request.current) setTranslating(false) }
  }
  function edit() { setPopup(undefined); setSidebar('edit') }
  function select(event: MouseEvent) {
    if (region !== undefined || event.button !== 0) return
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!stage.current?.contains(range.commonAncestorContainer)) return
    const pieces: Piece[] = []
    let top = Infinity, bottom = -Infinity
    for (const layer of stage.current.querySelectorAll<HTMLElement>('.textLayer:not([hidden]), .rd-ocr')) {
      if (!range.intersectsNode(layer)) continue
      const sheet = layer.closest<HTMLElement>('.page')!, frame = sheet.getBoundingClientRect()
      const page = Number(sheet.dataset.pageNumber)
      const part = range.cloneRange()
      if (!layer.contains(part.startContainer)) part.setStart(layer, 0)
      if (!layer.contains(part.endContainer)) part.setEnd(layer, layer.childNodes.length)
      const fragment = part.cloneContents()
      fragment.querySelectorAll('br').forEach(br => br.replaceWith('\n'))
      const text = fragment.textContent.trim().replace(/([a-z])-\n(?=[a-z])/gi, '$1').replace(/(?<!\n)\n(?!\n)/g, ' ')
      if (!text) continue
      const boxes: Box[] = []
      // Only text nodes contribute rectangles. The viewer's end-of-page sentinel can span the entire page.
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!part.intersectsNode(node) || !node.textContent?.trim()) continue
        const run = part.cloneRange()
        if (part.startContainer !== node) run.setStart(node, 0)
        if (part.endContainer !== node) run.setEnd(node, node.textContent.length)
        for (const rect of run.getClientRects()) {
          const x = Math.max(0, rect.left - frame.left), y = Math.max(0, rect.top - frame.top)
          const w = Math.min(frame.width, rect.right - frame.left) - x, h = Math.min(frame.height, rect.bottom - frame.top) - y
          if (w <= .5 || h <= .5) continue
          boxes.push([x / frame.width, y / frame.height, w / frame.width, h / frame.height])
          top = Math.min(top, rect.top); bottom = Math.max(bottom, rect.bottom)
        }
      }
      if (!boxes.length) continue
      const last = pieces.at(-1)
      if (last?.page === page) {
        last.text += '\n' + text
        last.boxes.push(...boxes)
      } else pieces.push({text, page, boxes})
    }
    if (pieces.length) showSelection(pieces, {top, bottom, x: event.clientX})
  }
  function showSelection(pieces: Piece[], rect?: {top: number; bottom: number; x: number}) {
    const [first, ...segments] = pieces
    const mark: Mark = previous ? {...previous, segments: [...previous.segments ?? [], ...pieces]}
      : {...first, ...(segments.length ? {segments} : {}), id: markID(), hash, translation: '', note: ''}
    if (translating) void call('cancelTranslation').catch(report)
    request.current++; setDraft(mark); setFailure(''); setTranslating(false); setPrevious(undefined)
    const bar = stage.current?.getBoundingClientRect().top ?? 62
    if (!rect || (rect.bottom > innerHeight - 200 && rect.top < bar + 200)) edit()
    else {
      const left = Math.max(10, Math.min(innerWidth - 344, rect.x - 165))
      setPopup(innerHeight - rect.bottom < 200 ? {left, bottom: innerHeight - rect.top + 9} : {left, top: rect.bottom + 9})
    }
    if (rect) setFocus(undefined)
    if (automatic) void translate(mark, true)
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
      showSelection([{text, page: selectedPage, boxes: blocks.map(b => b.box)}])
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
  function openDestination(dest: unknown) {
    if (typeof dest === 'string' || Array.isArray(dest)) void viewer.current?.linkService.goToDestination(dest).catch(report)
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (syncing || e.defaultPrevented || e.isComposing || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role=menu]:not([aria-hidden=true])')) return
      const command = e.ctrlKey || e.metaKey
      if (command && e.key.toLowerCase() === 'f') {
        e.preventDefault(); showFind(); return
      }
      if (findOpen && e.key === 'Escape') { closeFind(); return }
      if (findOpen && command && e.key.toLowerCase() === 'g') { e.preventDefault(); nextHit(e.shiftKey ? -1 : 1); return }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return
      if (e.key === 'Escape') { dismiss(); setSidebar(undefined); setFindOpen(false) }
      else if (draft && command && e.key === 'Enter') { e.preventDefault(); void translate(draft) }
      else if (command && ['=', '+', '-', '0'].includes(e.key)) {
        e.preventDefault(); resize(e.key === '0' ? 100 : zoom + (e.key === '-' ? -10 : 10))
      } else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBack() }
      else if (e.key === 'PageDown' || e.key === 'PageUp') {
        e.preventDefault()
        const el = stage.current!
        el.scrollBy({top: el.clientHeight * 0.9 * (e.key === 'PageDown' ? 1 : -1)})
      } else if (e.key === 'ArrowRight') { e.preventDefault(); jump(page + 1, undefined, true) }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); jump(page - 1, undefined, true) }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const lastPage = draft?.segments?.at(-1)?.page ?? draft?.page ?? 0
  const existing = marks.some(m => m.id === draft?.id)
  const actions = draft && <>
    <div className="rd-row">
      {needsPack && translating
        ? <Button size="sm" onClick={() => {
            request.current++; setTranslating(false); void call('cancelTranslation').catch(report)
          }}>取消下载</Button>
        : <Button size="sm" variant="filled" disabled={blocked} title={isWindows ? '英译简中 Ctrl+Enter' : '英译简中 ⌘↩'}
            loading={translating} onClick={() => translate(draft)}>{failure && !needsPack ? '重试' : packLabel}</Button>}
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
  useEffect(() => {
    let closed = false, timer = 0
    // Both hosts give priority to the most recent pending page request.
    async function read(pages: number[]) {
      const results = await Promise.all(pages.map(async n => {
        try { return await call<Index>('page', {id, page: n}) }
        catch (e) { return {ocr: false, blocks: [], error: errorText(e)} as Index }
      }))
      if (closed) return
      setIndexes(current => Object.fromEntries(sheets.map(({page}) => [page, results[pages.indexOf(page)] ?? current[page]])))
      const pending = pages.filter((_, i) => results[i].pending && !results[i].error)
      if (pending.length) timer = window.setTimeout(() => void read(pending), 1200)
    }
    const visible = sheets.map(sheet => sheet.page)
    if (visible.length) void read(visible.sort((a, b) => Number(a === page) - Number(b === page)))
    return () => { closed = true; clearTimeout(timer) }
  }, [id, page, sheets, reload, paper.version])
  const highlights = useMemo(() => {
    const byPage: Record<number, Box[]> = {}
    for (const part of marks.filter(valid).flatMap(parts)) (byPage[part.page] ??= []).push(...part.boxes)
    return byPage
  }, [marks, hash])
  return <div className="reader" inert={syncing} data-editing={syncing || !!draft || saving || translating || sidebar === 'edit' || sidebar === 'ocr'}>
    <header className="rd-bar">
      <div className="rd-row"><Button aria-label="返回文献库" title="返回文献库" icon={<span className="rd-back"><Icon name="arrow"/></span>} onClick={onBack}/><strong title={paper.title}>{paper.title}</strong></div>
      <Glass className="rd-row rd-pages">
        <button title="返回上一处" aria-label="返回上一处" disabled={!canReturn} onClick={goBack}><Icon name="restore" size={16}/></button><i/>
        <button disabled={page <= 1} title="上一页" aria-label="上一页" onClick={() => jump(page - 1, undefined, true)}><span className="rd-back"><Icon name="arrow"/></span></button>
        <input key={page} aria-label="页码" inputMode="numeric" defaultValue={page} onFocus={e => e.target.select()}
          onBlur={e => { const n = Number(e.target.value); e.target.value = String(page); if (n !== page) jump(n, undefined, true) }}
          onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.value = String(page); if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur() }}/>
        <span>/ {pdf.numPages}</span>
        <button disabled={page >= pdf.numPages} title="下一页" aria-label="下一页" onClick={() => jump(page + 1, undefined, true)}><Icon name="arrow"/></button><i/>
        <button title="缩小" aria-label="缩小" disabled={zoom <= 10} onClick={() => resize(zoom - 10)}><Icon name="minus"/></button>
        <Select size="sm" aria-label="缩放比例" value={String(zoom)} onValueChange={value => resize(Number(value))}
          items={[...new Set([75, 100, 125, 150, 200, zoom])].sort((a, b) => a - b).map(n => ({value: String(n), label: n + '%'}))}/>
        <button title="放大" aria-label="放大" disabled={zoom >= 800} onClick={() => resize(zoom + 10)}><Icon name="plus"/></button><i/>
        <button title="适合宽度" aria-pressed={fit === 'page-width'} onClick={() => resize('page-width')}>适宽</button>
        <button title="适合整页" aria-pressed={fit === 'page-fit'} onClick={() => resize('page-fit')}>整页</button>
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
        <label className="auto-translate" title={isWindows ? '选中即译 · '+packLabel : '选中即译'}>
          <Icon name="translate"/><Switch aria-label="选中即译" disabled={!canAuto} checked={automatic && canAuto} onCheckedChange={setAutomatic}/>
        </label>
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
      <div className="rd-viewport" onMouseUp={select} onMouseDown={() => { if (popup || sidebar === 'edit') dismiss() }}>
        <div className="rd-stage" ref={stage} onScroll={() => { if (popup) edit() }}>
          <div className="pdfViewer"/>
        </div>
        {sheets.map(({page: n, wrapper}) => createPortal(
          <PageOverlay index={indexes[n]} highlights={highlights[n] ?? []} focus={focus?.page === n ? focus.box : undefined}
            region={region === n} onRegion={box => selectRegion(n, box)}/>, wrapper, n))}
      </div>
      {regionPending && <div className="rd-float" role="status">识别中…</div>}
      {previous && <div className="rd-float">继续选择本页文字 <button onClick={dismiss}>取消</button></div>}
      {sidebar && <aside className="rd-side">
        <div className="rd-row rd-heading"><strong>{sidebar === 'notes' ? '高亮与笔记' : sidebar === 'ocr' ? 'OCR 校对' : sidebar === 'outline' ? '目录' : '摘录笔记'}</strong>
          {sidebar === 'notes' && isNative && !isPreview && <SyncMarks key={libraryID + ':' + paper.version}
            paper={paper} libraryID={libraryID} refresh={refresh} notify={notify} disabled={!!draft || saving || translating || regionPending}
            syncing={syncing} setSyncing={setSyncing}/>}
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

// Keep the same point in the rotated page under the pointer, even when a centered page starts overflowing.
function zoomAt(view: PDFViewer, next: number | Fit, clientX?: number, clientY?: number,
  anchor?: {sheet: HTMLElement; u: number; v: number}) {
  if (!view.pagesCount) return
  const el = view.container, rect = el.getBoundingClientRect()
  const x = clientX ?? rect.left + el.clientWidth / 2, y = clientY ?? rect.top + el.clientHeight / 2
  const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>('.page')
  const sheet: HTMLElement = hit ?? view.getPageView(view.currentPageNumber - 1).div
  const before = sheet.getBoundingClientRect()
  if (typeof next === 'number') {
    view.updateScale({scaleFactor: clampZoom(next) / (view.currentScale * 100), drawingDelay: 120, origin: [x, y]})
  } else view.currentScaleValue = next
  const after = sheet.getBoundingClientRect()
  if (![before.width, before.height, after.width, after.height].every(n => Number.isFinite(n) && n > 0)) {
    view.update()
    return
  }
  const {u, v} = hit && anchor?.sheet === sheet ? anchor :
    {u: (x - before.left) / before.width, v: (y - before.top) / before.height}
  const align = (r: DOMRect) => el.scrollBy(r.left + u * r.width - x, r.top + v * r.height - y)
  if (next === 'page-fit') el.scrollTo(0, sheet.offsetTop - Math.max(0, (el.clientHeight - after.height) / 2))
  else align(after)
  view.update()
  if (hit) return {sheet, u, v, x, y, align, left: el.scrollLeft, top: el.scrollTop, scale: view.currentScale}
}

function bindZoom(view: PDFViewer, signal: AbortSignal) {
  const el = view.container, options = {signal, passive: false}
  const observer = new ResizeObserver(() => {
    if (!view.pagesCount) return
    const mode = view.currentScaleValue
    if (mode === 'page-width' || mode === 'page-fit') zoomAt(view, mode)
    else view.update()
  })
  observer.observe(el)
  signal.addEventListener('abort', () => observer.disconnect(), {once: true})
  function watchResolution() {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => {
      view.refresh()
      watchResolution()
    }, {once: true, signal})
  }
  watchResolution()
  let wheelZoom = 0, lastWheel = -Infinity
  let anchor: ReturnType<typeof zoomAt>
  const unchanged = () => anchor && anchor.left === el.scrollLeft && anchor.top === el.scrollTop && anchor.scale === view.currentScale
  // Canvas rounding can resize this page or shift its top when an earlier page paints.
  view.eventBus.on('pagerendered', ({cssTransform}: {cssTransform: boolean}) => {
    if (cssTransform || !anchor || !unchanged()) return
    anchor.align(anchor.sheet.getBoundingClientRect())
    anchor.left = el.scrollLeft
    anchor.top = el.scrollTop
  }, {signal})
  el.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) { anchor = undefined; return }
    e.preventDefault()
    const delta = e.deltaY * (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1)
    // Compare with the scroll position after compensation, including any clamping by the browser.
    if (!anchor || !unchanged() || e.timeStamp - lastWheel > 160 || anchor.x !== e.clientX || anchor.y !== e.clientY) {
      wheelZoom = view.currentScale * 100
      anchor = undefined
    }
    lastWheel = e.timeStamp
    wheelZoom = Math.min(800, Math.max(10, wheelZoom * Math.exp(-delta / 300)))
    anchor = zoomAt(view, wheelZoom, e.clientX, e.clientY, anchor)
  }, options)
  // WebKit trackpads emit gesture events. Touch screens provide the two contact points directly.
  let base = 0, touchBase = 0
  function gesture(event: Event) {
    anchor = undefined
    const e = event as Event & {scale: number; clientX: number; clientY: number}
    e.preventDefault()
    if (e.type === 'gesturestart') base = view.currentScale * 100
    else zoomAt(view, base * e.scale, e.clientX, e.clientY)
  }
  el.addEventListener('gesturestart', gesture, options)
  el.addEventListener('gesturechange', gesture, options)
  function pinch(e: TouchEvent) {
    anchor = undefined
    if (e.touches.length !== 2) return
    e.preventDefault()
    const [a, b] = e.touches, distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    if (e.type === 'touchstart') touchBase = view.currentScale * 100 / Math.max(1, distance)
    else zoomAt(view, touchBase * distance, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2)
  }
  el.addEventListener('touchstart', pinch, options)
  el.addEventListener('touchmove', pinch, options)
}

function locate(view: PDFViewer, n: number, box?: Box, smooth = false) {
  const el = view.container, sheet = view.getPageView(n - 1).div
  const left = box ? sheet.offsetLeft + (box[0] + box[2] / 2) * sheet.clientWidth - el.clientWidth / 2 : el.scrollLeft
  const top = box ? sheet.offsetTop + (box[1] + box[3] / 2) * sheet.clientHeight - el.clientHeight / 2 : sheet.offsetTop - 10
  el.scrollTo({left, top, behavior: smooth ? 'smooth' : 'auto'})
}

function PageOverlay({index, highlights, focus, region, onRegion}: {
  index?: Index; highlights: Box[]; focus?: Box; region: boolean; onRegion: (box: Box) => void
}) {
  const [rectangle, setRectangle] = useState<Box>()
  const start = useRef<[number, number]>([0, 0])
  function drag(e: PointerEvent<HTMLDivElement>) {
    const el = e.currentTarget, rect = el.getBoundingClientRect()
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)), y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
    if (e.type === 'pointerdown' && e.button === 0) { el.setPointerCapture(e.pointerId); start.current = [x, y] }
    if (!el.hasPointerCapture(e.pointerId)) return
    const [a, b] = start.current, box: Box = [Math.min(a, x), Math.min(b, y), Math.abs(a - x), Math.abs(b - y)]
    if (e.type !== 'pointerup') { setRectangle(box); return }
    setRectangle(undefined)
    if (box[2] * rect.width >= 4 && box[3] * rect.height >= 4) onRegion(box)
  }
  return <>
    {highlights.map((box, i) => <i className="rd-mark" key={i} style={bounds(box)}/>)}{focus && <i className="rd-mark rd-focus" style={bounds(focus)}/>}
    {index?.ocr && <div className="rd-ocr">{index.blocks.filter(b => b.ocr !== false).flatMap(b => {
      const words = b.words
      if (!b.corrected && words?.length && words.map(w => w.text).join(' ') === b.text)
        return words.map((word, i) => ({...word, text: word.text + (i < words.length - 1 ? ' ' : '\n'), unsure: uncertain(b)}))
      return [{text:b.text + '\n', box:b.box, unsure:uncertain(b)}]
    }).map((b, i) => <span key={i} className={b.unsure ? 'rd-unsure' : undefined} style={bounds(b.box)} ref={el => {
      if (!el || !el.offsetHeight) return
      el.style.fontSize = el.offsetHeight + 'px'; const run = el.firstElementChild as HTMLElement
      run.style.transform = 'scaleX(' + el.offsetWidth / Math.max(1, run.offsetWidth) + ')'
    }}><span>{b.text.trimEnd()}</span>{b.text.slice(b.text.trimEnd().length)}</span>)}</div>}
    {region && <div className="rd-region" onPointerDown={drag} onPointerMove={drag} onPointerUp={drag} onPointerCancel={() => setRectangle(undefined)}>
      {rectangle && <i style={bounds(rectangle)}/>}
    </div>}
  </>
}
