import {useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent} from 'react'
import {Button, Switch} from 'glisse'
import {getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy, type PDFPageProxy, type RenderTask} from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import {Icon} from './Icons'
import {call, copy, type Box, type Hit, type IndexedPage, type Mark, type Paper} from './native'
import './reader.css'

GlobalWorkerOptions.workerSrc = worker

type Props = {
  paper: Paper
  hit?: Hit
  onBack: () => void
  onSave: (p: Paper) => Promise<Paper>
  notify: (text: string) => void
}
type Position = {page: number; zoom: number; top: number; left: number}
type Block = IndexedPage['blocks'][number] & {confidence?: number; corrected?: boolean}
type Index = {ocr: boolean; blocks: Block[]; pending?: boolean; error?: string}
const parts = (mark: Mark) => [mark, ...mark.segments ?? []]
const source = (mark: Mark) => parts(mark).map(p => p.text).join('\n')
const bounds = ([x, y, w, h]: Box) => ({
  left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%',
})
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const uncertain = (b: Block) => !b.corrected && (b.confidence ?? 1) < 0.8

export default function Reader(props: Props) {
  const {paper: {id, hash}, onBack, notify} = props
  const [opened, setOpened] = useState<{pdf: PDFDocumentProxy; initial: Position}>()
  const [error, setError] = useState('')
  useEffect(() => {
    let closed = false
    let task: ReturnType<typeof getDocument> | undefined
    async function open() {
      const [data, saved] = await Promise.all([call<string>('pdf', {id}), call<string>('position', {id})])
      if (closed) return
      const initial = {page: 1, zoom: 100, top: 0, left: 0}
      if (saved) {
        try {
          const p = JSON.parse(saved)
          if (p.hash === hash && Number.isInteger(p.page) && p.zoom >= 40 && p.zoom <= 250) {
            Object.assign(initial, {page: p.page, zoom: p.zoom, top: +p.top || 0, left: +p.left || 0})
          }
        } catch { notify('阅读位置已重置') }
      }
      const binary = atob(data), bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      task = getDocument({
        data: bytes,
        cMapUrl: '/cmaps/', cMapPacked: true, standardFontDataUrl: '/standard_fonts/', wasmUrl: '/wasm/',
        useWorkerFetch: false,
      })
      const pdf = await task.promise
      if (!closed) setOpened({pdf, initial})
    }
    open().catch(e => { if (!closed) setError(errorText(e)) })
    return () => { closed = true; void task?.destroy() }
  }, [id, hash])

  if (opened) return <DocumentView {...props} {...opened}/>
  return <div className="reader"><div className="rd-status">
    <p>{error || '打开原文…'}</p>
    <Button size="sm" onClick={onBack}>返回文献库</Button>
    {error && <Button size="sm" onClick={() => call('original', {id}).catch(e => notify(errorText(e)))}>用预览打开</Button>}
  </div></div>
}

function DocumentView({paper, hit, pdf, initial, notify, onSave, onBack}: Props & {
  pdf: PDFDocumentProxy; initial: Position
}) {
  const {id, hash, marks} = paper
  const validPage = (n: number) => n >= 1 && n <= pdf.numPages && Number.isInteger(n)
  const valid = (m: Mark) => m.hash === hash && parts(m).every(p => validPage(p.page) && p.boxes.length)
  const target = hit?.id === id && validPage(hit.page) && (!('hash' in hit) || hit.hash === hash) ? hit : undefined
  const [page, setPage] = useState(target?.page ?? (validPage(initial.page) ? initial.page : 1))
  const [zoom, setZoom] = useState(initial.zoom)
  const [focus, setFocus] = useState(target?.box)
  const [region, setRegion] = useState<'ready' | 'pending'>()
  const start = useRef<[number, number]>([0, 0])
  const [index, setIndex] = useState<Index>()
  const [reload, setReload] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [sidebar, setSidebar] = useState<'notes' | 'ocr' | 'edit'>()
  const [draft, setDraft] = useState<Mark>()
  const [previous, setPrevious] = useState<Mark>()
  const [popup, setPopup] = useState<{left: number; top?: number; bottom?: number}>()
  const [automatic, setAutomatic] = useState(false)
  const [saving, setSaving] = useState(false)
  const [translating, setTranslating] = useState(false)
  const [failure, setFailure] = useState('')
  const request = useRef(0)
  const stage = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const layer = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const position = useRef<Position>(target ? {page, zoom, top: 0, left: 0} : initial)
  const persistTimer = useRef<number>(0)
  const report = (e: unknown) => notify(errorText(e))
  function persist() {
    clearTimeout(persistTimer.current)
    call('position', {id, value: JSON.stringify({...position.current, hash})}).catch(report)
  }
  function remember() {
    const {scrollTop: top, scrollLeft: left} = stage.current!
    position.current = {page, zoom, top, left}
    clearTimeout(persistTimer.current)
    persistTimer.current = window.setTimeout(persist, 300)
  }
  useEffect(() => {
    if (hit && !target) notify('原页位置待核')
    window.addEventListener('pagehide', persist)
    return () => {
      request.current++
      void call('cancelTranslation').catch(report)
      window.removeEventListener('pagehide', persist)
      persist()
    }
  }, [])

  function locate(box?: Box) {
    const el = stage.current!, paper = sheet.current!
    if (box) {
      const [x, y, w, h] = box
      el.scrollTo(paper.offsetLeft + (x + w / 2) * paper.offsetWidth - el.clientWidth / 2,
        paper.offsetTop + (y + h / 2) * paper.offsetHeight - el.clientHeight / 2)
    } else el.scrollTo(position.current.left, position.current.top)
    remember()
  }

  useLayoutEffect(() => {
    const holder = sheet.current!, text = layer.current!, bitmap = canvas.current!
    let closed = false, render: RenderTask | undefined, words: TextLayer | undefined, current: PDFPageProxy | undefined
    setBusy(true)
    setError('')
    async function draw() {
      current = await pdf.getPage(page)
      if (closed) return
      const viewport = current.getViewport({scale: zoom / 75})
      const {width, height} = viewport
      const ratio = Math.min(devicePixelRatio, Math.sqrt(12_000_000 / (width * height)), 8192 / Math.max(width, height))
      holder.style.width = width + 'px'
      holder.style.height = height + 'px'
      holder.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit))
      bitmap.width = Math.ceil(width * ratio)
      bitmap.height = Math.ceil(height * ratio)
      locate(focus)
      render = current.render({canvas: bitmap, viewport, transform: [ratio, 0, 0, ratio, 0, 0]})
      words = new TextLayer({container: text, textContentSource: current.streamTextContent(), viewport})
      words.render().catch(e => { if (!closed) report(e) })
      await render.promise
      if (!closed) setBusy(false)
    }
    draw().catch(e => { if (!closed) { setError(errorText(e)); setBusy(false) } })
    return () => {
      closed = true
      render?.cancel()
      words?.cancel()
      current?.cleanup()
      text.replaceChildren()
      bitmap.width = bitmap.height = 0
    }
  }, [page, zoom, pdf])

  useEffect(() => {
    let closed = false, timer = 0
    setIndex(undefined)
    async function read() {
      try {
        const data = await call<Index>('page', {id, page})
        if (closed) return
        setIndex(data)
        if (data.pending && !data.error) timer = window.setTimeout(read, 1200)
      } catch (e) {
        if (!closed) setIndex({ocr: false, blocks: [], error: errorText(e)})
      }
    }
    void read()
    return () => { closed = true; clearTimeout(timer) }
  }, [id, page, reload])

  function dismiss() {
    request.current++
    setRegion(undefined)
    setFocus(undefined)
    if (translating) void call('cancelTranslation').catch(report)
    setTranslating(false)
    setFailure('')
    setDraft(undefined)
    setPopup(undefined)
    setPrevious(undefined)
    if (sidebar === 'edit') setSidebar(undefined)
    window.getSelection()?.removeAllRanges()
  }
  function jump(n: number, box?: Box) {
    if (!validPage(n)) return
    dismiss()
    setFocus(box)
    position.current = {page: n, zoom, top: 0, left: 0}
    if (n === page) locate(box)
    else setPage(n)
  }
  function resize(next: number) {
    dismiss()
    setFocus(undefined)
    const p = position.current
    const {clientWidth: w, clientHeight: h} = stage.current!
    p.left = Math.max(0, (p.left + w / 2) * next / zoom - w / 2)
    p.top = p.top && Math.max(0, (p.top + h / 2) * next / zoom - h / 2)
    p.zoom = next
    setZoom(next)
  }

  async function translate(mark: Mark) {
    const token = ++request.current
    setFailure('')
    setTranslating(true)
    try {
      const translation = await call<string>('translate', {text: source(mark)})
      if (token !== request.current) return
      setDraft(m => m && {...m, translation})
      if (translation.length > 110) edit()
    } catch (e) {
      if (token === request.current) setFailure(errorText(e))
    } finally {
      if (token === request.current) setTranslating(false)
    }
  }
  function edit() {
    setPopup(undefined)
    setSidebar('edit')
  }
  function select(event: MouseEvent) {
    if (region) return
    const selection = window.getSelection()
    if (!selection?.rangeCount || event.button !== 0) return
    const area = sheet.current!, frame = area.getBoundingClientRect()
    const range = selection.getRangeAt(0)
    if (!area.contains(range.commonAncestorContainer)) return
    const text = selection.toString().trim().replace(/([a-z])-\n(?=[a-z])/gi, '$1').replace(/(?<!\n)\n(?!\n)/g, ' ')
    if (!text) return
    const boxes: Box[] = []
    for (const rect of range.getClientRects()) {
      const x = Math.max(0, rect.left - frame.left), y = Math.max(0, rect.top - frame.top)
      const w = Math.min(frame.width, rect.right - frame.left) - x
      const h = Math.min(frame.height, rect.bottom - frame.top) - y
      if (w > 0.5 && h > 0.5) boxes.push([x / frame.width, y / frame.height, w / frame.width, h / frame.height])
    }
    if (!boxes.length) return
    showSelection(text, boxes, range.getBoundingClientRect(), event.clientX)
  }
  function showSelection(text: string, boxes: Box[], rect?: DOMRect, x = 0) {
    const piece = {text, page, boxes}
    const mark: Mark = previous ? {...previous, segments: [...previous.segments ?? [], piece]} : {
      ...piece, id: crypto.getRandomValues(new Uint32Array(4)).join('-'), hash, translation: '', note: '',
    }
    if (translating) void call('cancelTranslation').catch(report)
    request.current++
    setDraft(mark)
    setFailure('')
    setTranslating(false)
    setPrevious(undefined)
    const unordered = boxes.some((b, i) => i && b[1] + 0.04 < boxes[i - 1][1])
    if (!rect || unordered || (rect.bottom > innerHeight - 195 && rect.top <= 240)) edit()
    else {
      const left = Math.max(10, Math.min(innerWidth - 344, x - 165))
      setPopup(innerHeight - rect.bottom < 195 ? {left, bottom: innerHeight - rect.top + 9} : {left, top: Math.max(60, rect.bottom + 9)})
    }
    if (rect) setFocus(undefined)
    if (automatic && !unordered) void translate(mark)
  }

  function drag(e: PointerEvent<HTMLDivElement>) {
    if (region !== 'ready') return
    const el = e.currentTarget, rect = el.getBoundingClientRect()
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
    if (e.type === 'pointerdown' && e.button === 0) {
      el.setPointerCapture(e.pointerId)
      start.current = [x, y]
    }
    if (!el.hasPointerCapture(e.pointerId)) return
    const [a, b] = start.current
    const box: Box = [Math.min(a, x), Math.min(b, y), Math.abs(a - x), Math.abs(b - y)]
    setFocus(box)
    if (e.type !== 'pointerup') return
    if (box[2] * rect.width < 4 || box[3] * rect.height < 4) return setFocus(undefined)
    const token = ++request.current
    setRegion('pending')
    call<IndexedPage>('region', {id, page, box}).then(({blocks}) => {
      if (token !== request.current) return
      const text = blocks.map(b => b.text).join(' ').trim()
      if (!text) throw new Error('框内未识别到文字')
      setRegion(undefined)
      showSelection(text, blocks.map(b => b.box))
    }).catch(e => {
      if (token === request.current) { dismiss(); report(e) }
    })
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
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (e.key === 'Escape') { dismiss(); setSidebar(undefined) }
      else if (draft && e.metaKey && e.key === 'Enter') { e.preventDefault(); void translate(draft) }
      else if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); jump(page + 1) }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); jump(page - 1) }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const existing = marks.some(m => m.id === draft?.id)
  const actions = draft && <>
    <div className="rd-row">
      <Button size="sm" variant="filled" tint="var(--accent)" title="英译简中 ⌘↩"
        loading={translating} onClick={() => translate(draft)}>{failure ? '重试' : '翻译'}</Button>
      <button onClick={() => copyText(source(draft))}>复制</button>
      {popup && <>
        <button disabled={saving || translating} onClick={() => save(draft)}>{draft.translation ? '保存' : '高亮'}</button>
        <button onClick={edit}>笔记</button>
        {page < pdf.numPages && <button title="继续在下一页选择文字" onClick={() => {
          jump(page + 1)
          setPrevious({...draft, translation: ''})
        }}>续选</button>}
        <button aria-label="关闭选区" onClick={dismiss}><Icon name="close" size={15}/></button>
      </>}
    </div>
    {failure && <p role="alert">{failure}</p>}
    {draft.translation && <>
      <textarea rows={popup ? 3 : 6} aria-label="简中译文" value={draft.translation}
        onChange={e => setDraft({...draft, translation: e.target.value})}/>
      <div className="rd-row"><button onClick={() => copyText(draft.translation)}>复制译文</button>
        {popup && <button onClick={edit}>固定到侧栏</button>}</div>
    </>}
  </>
  function panel(kind: 'notes' | 'ocr') {
    dismiss()
    setSidebar(sidebar === kind ? undefined : kind)
  }
  function openNote(m: Mark) {
    if (!valid(m)) return notify('附件已变化，位置待核')
    jump(m.page, m.boxes[0])
    setDraft(m)
    edit()
  }
  const highlights = marks.filter(valid).flatMap(parts).filter(p => p.page === page).flatMap(p => p.boxes)
  return <div className="reader">
    <header className="rd-bar">
      <div className="rd-row">
        <Button size="sm" icon={<span className="rd-back"><Icon name="arrow" size={15}/></span>}
          onClick={onBack}>文献库</Button>
        <strong title={paper.title}>{paper.title}</strong>
      </div>
      <div className="rd-row rd-pages">
        <button disabled={page <= 1} title="上一页" aria-label="上一页" onClick={() => jump(page - 1)}>
          <span className="rd-back"><Icon name="arrow"/></span>
        </button>
        <input key={page} aria-label="页码" inputMode="numeric" defaultValue={page} onFocus={e => e.target.select()}
          onBlur={e => {
            const n = Number(e.target.value)
            e.target.value = String(page)
            if (n !== page) jump(n)
          }} onKeyDown={e => {
            if (e.key === 'Escape') e.currentTarget.value = String(page)
            if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur()
          }}/>
        <span>/ {pdf.numPages}</span>
        <button disabled={page >= pdf.numPages} title="下一页" aria-label="下一页" onClick={() => jump(page + 1)}>
          <Icon name="arrow"/>
        </button>
        <i/>
        <button title="缩小" aria-label="缩小" disabled={zoom <= 40} onClick={() => resize(zoom - 10)}><Icon name="minus"/></button>
        <button title="恢复原始大小" onClick={() => resize(100)}>{zoom}%</button>
        <button title="放大" aria-label="放大" disabled={zoom >= 250} onClick={() => resize(zoom + 10)}><Icon name="plus"/></button>
      </div>
      <div className="rd-row rd-tools">
        {index?.pending && !index.error && <span>识别中…</span>}
        {index?.error && <button title={index.error} onClick={() => call('retry').then(() => setReload(n => n + 1)).catch(report)}>重试识别</button>}
        {index?.ocr && <button aria-pressed={sidebar === 'ocr'} onClick={() => panel('ocr')}>OCR 校对</button>}
        <button title="框选识别" aria-label="框选识别" aria-pressed={!!region} disabled={busy || !!error}
          onClick={() => { dismiss(); if (!region) setRegion('ready') }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="M3 8V4h5m8 0h5v4m0 8v4h-5m-8 0H3v-4M8 10h8M8 14h6"/>
          </svg>
        </button>
        <span>选中即译</span><Switch aria-label="选中即译" checked={automatic} onCheckedChange={setAutomatic}/>
        <button aria-pressed={sidebar === 'notes'} title="高亮与笔记" onClick={() => panel('notes')}>
          <Icon name="note"/>笔记{marks.length ? ' ' + marks.length : ''}
        </button>
      </div>
    </header>
    <div className="rd-body">
      <div className="rd-stage" ref={stage} onScroll={() => {
        if (!busy) remember()
        if (popup) edit()
      }} onMouseDown={() => { if (popup || sidebar === 'edit') dismiss() }} onMouseUp={select}>
        <div className="rd-sheet" ref={sheet}>
          <canvas ref={canvas} aria-label={'原文第 ' + page + ' 页'}/>
          {highlights.map((box, i) => <i className="rd-mark" key={i} style={bounds(box)}/>)}
          {focus && <i className="rd-mark rd-focus" style={bounds(focus)}/>}
          <div ref={layer} className="rd-text" hidden={index?.ocr}/>
          {index?.ocr && <div className="rd-ocr">
            {index.blocks.map((b, i) => <span key={i} className={uncertain(b) ? 'rd-unsure' : undefined}
              style={bounds(b.box)} ref={el => {
                if (!el || !el.offsetHeight) return
                el.style.fontSize = el.offsetHeight + 'px'
                const run = el.firstElementChild as HTMLElement
                run.style.transform = 'scaleX(' + el.offsetWidth / Math.max(1, run.offsetWidth) + ')'
              }}><span>{b.text}</span>{'\n'}</span>)}
          </div>}
          {region && <div className="rd-region" aria-busy={region === 'pending'}
            onPointerDown={drag} onPointerMove={drag} onPointerUp={drag} onPointerCancel={dismiss}/>}
        </div>
      </div>
      {region === 'pending' && <div className="rd-float" role="status">识别中…</div>}
      {busy && <div className="rd-float" role="status">载入第 {page} 页…</div>}
      {previous && <div className="rd-float">继续选择本页文字 <button onClick={dismiss}>取消</button></div>}
      {error && <div className="rd-float" role="alert">{error} <button onClick={() => call('original', {id}).catch(report)}>用预览打开</button></div>}
      {sidebar && <aside className="rd-side">
        <div className="rd-row rd-heading"><strong>
          {sidebar === 'notes' ? '高亮与笔记' : sidebar === 'ocr' ? 'OCR 校对' : '摘录笔记'}
        </strong><button aria-label="关闭侧栏" onClick={() => { dismiss(); setSidebar(undefined) }}><Icon name="close"/></button></div>
        {sidebar === 'notes' && <>
          {!marks.length && <p>暂无标注</p>}
          {marks.slice().reverse().map(m => <button key={m.id} className="rd-quote" onClick={() => openNote(m)}>
            <small>{valid(m) ? '第 ' + m.page + ' 页' : '原文位置待核'}</small>
            <span>{source(m)}</span>
            {m.translation && <p>{m.translation}</p>}
            {m.note && <b>{m.note}</b>}
          </button>)}
        </>}
        {sidebar === 'edit' && draft && <>
          <div className="rd-row">{parts(draft).map(part => <button key={part.page}
            onClick={() => {
              jump(part.page, part.boxes[0])
              setDraft(draft)
              edit()
            }}>第 {part.page} 页</button>)}</div>
          <blockquote>{source(draft)}</blockquote>
          {actions}
          <textarea rows={4} aria-label="笔记" placeholder="写下想法…" value={draft.note}
            onChange={e => setDraft({...draft, note: e.target.value})}/>
          <div className="rd-row">
            <Button size="sm" variant="filled" loading={saving} disabled={translating} onClick={() => save(draft)}>保存笔记</Button>
            {existing && <button disabled={saving} className="rd-remove" onClick={() => save(draft, true)}>移除标注</button>}
          </div>
        </>}
        {sidebar === 'ocr' && <>
          <p>第 {page} 页 · {index?.error || (index?.ocr ? '橙色下划线待核' : index?.pending ? '识别中…' : '无识别文字')}</p>
          {index?.ocr && index.blocks.map((block, i) =>
            <form className="rd-correction" key={page + '-' + i + block.text} onSubmit={async e => {
              e.preventDefault()
              const text = String(new FormData(e.currentTarget).get('text')).trim()
              if (!text || text === block.text) return
              try {
                await call('correct', {id, page, index: i, text})
                setReload(n => n + 1)
                notify('已校正识别文字')
              } catch (error) { report(error) }
            }}>
              <button type="button" onClick={() => jump(page, block.box)}>
                {uncertain(block) ? '待核 · ' : block.corrected ? '已校正 · ' : ''}第 {i + 1} 段 ↗
              </button>
              <textarea name="text" rows={2} defaultValue={block.text} aria-label={'识别文字 ' + (i + 1)}/>
              <button type="submit">保存校正</button>
            </form>)}
        </>}
      </aside>}
    </div>
    {popup && draft && <div className="rd-popover" style={popup}
      onMouseDown={e => { if (e.target instanceof Element && e.target.closest('button')) e.preventDefault() }}>
      {actions}
    </div>}
  </div>
}
