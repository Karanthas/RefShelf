import { lazy, Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import {
  Button, Checkbox, ContextMenu, Dialog, Input, Menu, Modal, Progress, SearchField, SegmentedControl, Select,
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel,
  SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem,
  SidebarProvider, SidebarTrigger, Spinner, type MenuEntry,
} from 'glisse'
import { call, copy, isNative, isPreview, isWindows, type Paper, type Hit, type Library, type Reference, type Report, type StorageInfo } from './native'
import Storage, { type StorageAction } from './Storage'
import { Icon, PaperStack, type IconName } from './Icons'
import { Excerpt, excerpts, matchesNote, quoteText } from './Notes'
import Bibliography, { BibliographyButton, projectPapers, type BibFormat, type BibLink } from './Bibliography'
import logo from './refshelf.png'
import './style.css'

const Reader = lazy(() => import('./Reader'))
const WordPanel = lazy(() => import('./word/WordPanel'))
const empty: Library = {name:'我的文献库', projects:[], papers:[], pending:[]}
const sections = [
  ['all','全部文献'], ['inbox','收件箱'], ['star','收藏'], ['note','批注与笔记'], ['review','待核对'], ['trash','回收站']
] as const
function belongs(p: Paper, section: string) {
  if (section === 'trash') return p.trashed
  if (p.trashed) return false
  if (section.startsWith('project:')) return p.projects.includes(section.slice(8))
  if (section.startsWith('tag:')) return p.tags.includes(section.slice(4))
  if (section === 'inbox') return !p.projects.length
  if (section === 'star') return p.favorite
  if (section === 'review') return !!p.needsReview || !!p.drafts?.length || !!p.related?.length || p.marks.some(m=>m.hash !== p.hash)
  return true
}
function withoutMergedSources(papers: Paper[]) {
  const targets = new Set(papers.filter(p=>!p.trashed).map(p=>p.id))
  return papers.filter(p=>p.trashed || p.drafts?.length || !p.mergedInto || !targets.has(p.mergedInto))
}
const describe = (e:unknown) => e instanceof Error ? e.message : String(e)
const splitTags = (text: string) => text.split(/[,，、;；]/).map(s=>s.trim()).filter(Boolean)
const safeHost = (url:string) => { try { return new URL(url).host } catch { return url } }
async function entryFiles(entry:FileSystemEntry):Promise<File[]> {
  if(entry.isFile)return [await new Promise<File>((resolve,reject)=>(entry as FileSystemFileEntry).file(resolve,reject))]
  if(!entry.isDirectory)return []
  const reader=(entry as FileSystemDirectoryEntry).createReader(), children:FileSystemEntry[]=[]
  for(;;) {
    const batch=await new Promise<FileSystemEntry[]>((resolve,reject)=>reader.readEntries(resolve,reject))
    if(!batch.length)break
    children.push(...batch)
  }
  return (await Promise.all(children.map(entryFiles))).flat()
}
async function droppedPDFs(data:DataTransfer) {
  const entries=[...data.items].map(item=>item.webkitGetAsEntry?.()).filter((entry):entry is FileSystemEntry=>!!entry)
  const files=entries.length?(await Promise.all(entries.map(entryFiles))).flat():[...data.files]
  return files.filter(file=>/\.pdf$/i.test(file.name))
}
const windowsImport=()=>import('./WindowsImport')

function App() {
  const [lib, setLib] = useState(empty)
  const [storage, setStorage] = useState<StorageInfo>()
  const [settings, setSettings] = useState(false)
  const saveDraft = useRef<(() => Promise<void>) | undefined>(undefined)
  const [activeGrants, setActiveGrants] = useState(0)
  const [section, setSection] = useState('all')
  const [noteProject, setNoteProject] = useState('')
  const [query, setQuery] = useState('')
  const [{items:hits, truncated}, setHits] = useState<{items: Hit[]; truncated: boolean}>({items:[],truncated:false})
  const [grid, setGrid] = useState(false)
  const [compact, setCompact] = useState(false)
  const [sort, setSort] = useState('最近添加')
  const [selected, setSelected] = useState<string[]>([])
  const [details, setDetails] = useState('')
  const [reader, setReader] = useState<{id:string;hit?:Hit}>()
  const [projectName, setProjectName] = useState<string>()
  const [batchTag, setBatchTag] = useState<string>()
  const [busy, setBusy] = useState('')
  const [notice, notify] = useState('')
  const [errors, setErrors] = useState<Report['errors']>([])
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState<string>()
  const [references, setReferences] = useState<Reference[]>([])
  const [referenceSelection, setReferenceSelection] = useState<string[]>([])
  const [acceptedKeys, setAcceptedKeys] = useState<string[]>([])
  const [webImport, setWebImport] = useState(false)
  const [importProject, setImportProject] = useState('')
  const [drag, setDrag] = useState(false)
  const [progress, setProgress] = useState({done:0,total:0,failed:0,paused:false,error:''})
  const [wordOpen, setWordOpen] = useState(false)
  const [wordSeed, setWordSeed] = useState<string[]>([])
  const [bibOpen, setBibOpen] = useState(false)
  const [bibLinks, setBibLinks] = useState<BibLink[]>([])
  const [bibGeneration, setBibGeneration] = useState(0)
  const [limit, setLimit] = useState(60)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const busyLock = useRef(false)
  const libraryGeneration = useRef(0)
  const pauseLookups = useRef(false)
  const project = section.startsWith('project:') ? section.slice(8) : undefined
  const notes = section === 'note'
  const searchLabel = notes ? '搜索摘录、译文或文献' : '搜索文献或正文'
  const title = project || (section.startsWith('tag:') ? section.slice(4) : sections.find(s=>s[0]===section)?.[1])
  const opened = lib.papers.find(p=>p.id===reader?.id)
  const detail = lib.papers.find(p=>p.id===details)
  const term = query.trim().toLowerCase()
  const active = lib.papers.filter(p=>!p.trashed)
  const tags = [...new Set(active.flatMap(p=>p.tags))].sort()
  const loading = progress.done + progress.failed < progress.total && !progress.error
  const visible = useMemo(()=>{
    if (notes) return []
    const byID = new Map(hits.map(h=>[h.id,h]))
    const matches = lib.papers.filter(p=>belongs(p,section)).flatMap(p=>{
      if (!term) return [{p, hit:undefined as Hit|undefined}]
      const meta = [p.title,p.authors,p.journal,p.year,p.doi,p.key,p.originalKey,p.origin,p.url,...(p.otherURLs??[]),p.arxiv,p.pmid,...p.tags,...p.projects].join(' ').toLowerCase()
      const mark = p.marks.find(m=>matchesNote(m,term))
      const segment=mark?.segments?.find(s=>s.text.toLowerCase().includes(term)) ?? mark
      const hit = mark && segment ? {id:p.id, hash:mark.hash, page:segment.page, text:mark.note||segment.text, box:segment.boxes[0], ocr:false} : byID.get(p.id)
      return meta.includes(term) || hit ? [{p,hit}] : []
    })
    const visibleIDs = new Set(withoutMergedSources(matches.map(({p})=>p)).map(p=>p.id))
    const filtered = matches.filter(({p,hit})=>visibleIDs.has(p.id) || hit || p.key.toLowerCase()===term)
    if (sort === '发表年份') filtered.sort((a,b)=>b.p.year.localeCompare(a.p.year))
    if (sort === '题名') filtered.sort((a,b)=>a.p.title.localeCompare(b.p.title,'zh-Hans'))
    return filtered
  },[lib,section,hits,term,sort])
  const entries = useMemo(()=>notes ? excerpts(lib.papers,noteProject,term) : [],[lib,notes,noteProject,term])
  const chosen = new Set(selected)
  const checked = entries.filter(entry=>chosen.has(entry.id))
  const picked = visible.map(({p})=>p).filter(p=>chosen.has(p.id))
  const targets = notes ? [...new Set((checked.length ? checked : entries).map(entry=>entry.paper))]
                        : picked.length ? picked : visible.map(({p})=>p)
  const count = notes ? entries.length : visible.length
  const mixedReferenceProjects = !webImport && new Set(references.map(item=>item.project??'')).size>1

  useEffect(()=>{if(isWindows)document.documentElement.dataset.platform='windows'},[])

  const syncBibliography = useCallback(async () => {
    if (!isNative || lib === empty || settings) return
    const generation = libraryGeneration.current
    const next = await call<BibLink[]>('bibSync')
    if (generation === libraryGeneration.current) setBibLinks(next)
  }, [lib, settings])
  useEffect(() => {
    void syncBibliography().catch(e => notify(describe(e)))
  }, [syncBibliography])
  useEffect(() => {
    const focus = () => void syncBibliography().catch(e => notify(describe(e)))
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [syncBibliography])
  useEffect(() => setBibOpen(false), [project])

  const refresh = useCallback(async()=>{
    const generation = libraryGeneration.current
    const snapshot = await call<Library>('snapshot')
    if (generation === libraryGeneration.current) setLib(snapshot)
    return snapshot
  },[])
  useEffect(()=>{
    if (!isWindows) return
    const updateGrants=(event:Event)=>setActiveGrants((event as CustomEvent<number>).detail)
    const changed=()=>void refresh().catch(e=>notify(describe(e)))
    window.addEventListener('papergrants',updateGrants)
    window.addEventListener('paperchanged',changed)
    return ()=>{
      window.removeEventListener('papergrants',updateGrants)
      window.removeEventListener('paperchanged',changed)
    }
  },[refresh])
  useEffect(()=>{
    const receive=(event:Event)=>{
      const rows=(event as CustomEvent<Reference[]>).detail||[]
      if (!rows.length) return
      pauseLookups.current=true
      showReferences(rows,true)
    }
    window.addEventListener('paperimport',receive)
    return ()=>window.removeEventListener('paperimport',receive)
  },[project,noteProject])
  useEffect(()=>{
    if (!isNative) return
    const jump = async(event:Event)=>{
      const hit = (event as CustomEvent<Hit>).detail
      const generation = libraryGeneration.current
      try {
        const library = await call<Library>('snapshot')
        if (generation !== libraryGeneration.current) return
        const p = library.papers.find(p=>p.id===hit.id && !p.trashed)
        if (!p || p.hash!==hit.hash || !Number.isInteger(hit.page) || hit.page<1 || hit.page>p.pages) return notify('当前文献库中找不到对应版本或页码')
        if (!hit.box) notify('原文位置待核，已定位到整页')
        setLib(library)
        setReader({id:p.id,hit})
      } catch(e) { notify(describe(e)) }
    }
    window.addEventListener('paperhit',jump)
    const progress = (event:Event) => { if (busyLock.current) setBusy((event as CustomEvent<string>).detail) }
    window.addEventListener('storageprogress',progress)
    window.addEventListener('papersettings',showSettings)
    async function start() {
      let info: StorageInfo | undefined
      try {
        info = await call<StorageInfo>('storageInfo')
        if (info.status === 'ready') {
          await refresh()
          await call('ready')
        }
        setStorage(info)
      } catch(e) {
        const current = await call<StorageInfo>('storageInfo').catch(()=>info)
        setStorage({defaultPath:'',...current,status:'unavailable',error:current?.error || describe(e)})
      }
    }
    void start()
    return ()=>{
      window.removeEventListener('paperhit',jump)
      window.removeEventListener('storageprogress',progress)
      window.removeEventListener('papersettings',showSettings)
    }
  },[refresh])
  useEffect(()=>{
    if (!notice) return
    const t = setTimeout(()=>notify(''),3100)
    return ()=>clearTimeout(t)
  },[notice])
  useEffect(()=>{
    if (settings) return
    if (!isNative || !lib.papers.length) { setProgress(v=>({...v,total:0,done:0,failed:0,error:''})); return }
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      const p = await call<typeof progress>('progress')
      if (!live) return
      setProgress(p)
      if (p.done + p.failed < p.total && !p.paused && !p.error) timer=setTimeout(()=>read().catch(e=>notify(describe(e))),1300)
    }
    read().catch(e=>notify(describe(e)))
    return ()=>{ live=false;clearTimeout(timer) }
  },[lib,settings])
  useEffect(()=>{
    setHits({items:[],truncated:false})
    if (notes || !term || !isNative) return
    let live = true
    const t = setTimeout(()=>call<{items:Hit[];truncated:boolean}>('search',{query:term, project, details:true})
      .then(h=>{if(live)setHits(h)}).catch(e=>{if(live)notify(describe(e))}),160)
    return ()=>{live=false;clearTimeout(t)}
  },[term,lib,progress.done,progress.failed,notes,project])
  useEffect(()=>{
    setSelected([]); setDetails('');setLimit(60)
    list.current?.scrollTo(0,0)
  },[term,section,noteProject])
  function clearErrors(){
    setErrors([])
    if(isWindows)void windowsImport().then(importer=>importer.clearFailedPDFs())
  }
  function go(value:string, scope='') {
    setSection(value); setNoteProject(scope); setQuery(''); setReader(undefined)
    if (!isPreview && value==='review' && lib.pending?.length) showReferences(lib.pending)
  }
  async function run(label:string, action:()=>Promise<void>) {
    if (busyLock.current) return
    busyLock.current=true
    setBusy(label)
    try { await action() } catch(e) { notify(describe(e)) } finally { busyLock.current=false;setBusy('') }
  }
  function showSettings() {
    if (busyLock.current || document.querySelector('dialog[open]')) return
    notify('')
    setSettings(true)
  }
  function storageAction(op: StorageAction, useDefault = false) {
    if (isPreview || !storage) return
    const label = op==='restore'?'正在恢复副本':op==='migrateLibrary'?'正在准备迁移':op==='backup'?'正在备份':'正在打开'
    void run(label, async()=>{
      notify('')
      if (op==='showLibrary' || op==='showBackup' || op==='showPrevious') return call(op)
      if (op==='backup') {
        if (await call<boolean>(op)) {
          setStorage(await call<StorageInfo>('storageInfo'))
          notify('备份已保存')
        }
        return
      }
      if (document.querySelector('.reader[data-editing="true"], .details.conflict')) {
        setSettings(false)
        return notify('请先完成当前编辑')
      }
      await saveDraft.current?.()
      // Flush the reader's position and release its PDF ticket against the old library.
      if (reader) flushSync(()=>setReader(undefined))
      let next: Library | null = null
      let current: StorageInfo
      try {
        next = await call<Library|null>(op,useDefault ? {useDefault:true} : {})
        if (!next) {
          if (reader) setReader({id:reader.id})
          return
        }
        current = await call<StorageInfo>('storageInfo')
      } catch (error) {
        // A long copy may have committed before the host returned its reply.
        const actual = await call<StorageInfo>('storageInfo').catch(()=>undefined)
        if (!next && actual && actual.status === storage.status && actual.path === storage.path) {
          if (reader) setReader({id:reader.id})
          throw error
        }
        current = actual ?? {status:'unavailable',defaultPath:storage.defaultPath,error:describe(error)}
        if (current.status === 'ready' && !next) {
          try { next = await call<Library>('snapshot') }
          catch (e) { current = {...current,status:'unavailable',error:describe(e)} }
        }
      }
      ++libraryGeneration.current
      pauseLookups.current=true
      clearErrors()
      setImportOpen(false);setImportText(undefined);setReferences([]);setReferenceSelection([]);setAcceptedKeys([]);setWebImport(false)
      go('all');setSelected([]);setDetails('');setStorage(current);setSettings(false)
      setBibOpen(false);setBibLinks([]);setWordOpen(false);setWordSeed([]);setActiveGrants(0)
      setHits({items:[],truncated:false});setLimit(60)
      if (!next || current.status !== 'ready') return setLib(empty)
      setLib(next)
      await call('ready')
      if (op==='restore') notify(`已打开恢复副本 · ${next.name}`)
      if (op==='migrateLibrary') notify('已迁移 · 项目书目自动更新需重新绑定')
    })
  }
  function ingest(op='import', token?:string) {
    if(isWindows&&(op==='import'||op==='folder'||op==='retryImport')) {
      void run('正在导入 PDF',async()=>{
        const destination=project||noteProject||undefined
        const importer=await windowsImport()
        const reports=token?[await importer.retryWindowsPDF(token)]:await importer.importPickedPDFs(op==='folder',destination)
        if(!reports.length)return
        await refresh();go(destination?'project:'+destination:'all')
        const added=reports.reduce((sum,result)=>sum+result.added,0),duplicates=reports.reduce((sum,result)=>sum+result.duplicates,0)
        const failures=reports.flatMap(result=>result.errors)
        setErrors(old=>token?old.flatMap(item=>item.token===token?failures:[item]):failures)
        notify([added&&`已导入 ${added} 篇`,duplicates&&`跳过 ${duplicates} 篇重复文献`].filter(Boolean).join(' · ')||'没有新增文献')
      })
      return
    }
    void run('正在导入',async()=>{
      const destination = project || noteProject || undefined
      const result=await call<Report|null>(op,{project:destination,token})
      if (!result) return
      await refresh()
      if(result.added) {go(destination ? 'project:'+destination : 'all');setDetails('');setSelected([])}
      setErrors(old=>token ? old.flatMap(item=>item.token===token ? result.errors : [item]) : result.errors)
      if(result.added || result.duplicates) notify([result.added && `已导入 ${result.added} 篇`,result.duplicates && `跳过 ${result.duplicates} 篇重复文献`].filter(Boolean).join(' · '))
    })
  }
  function showReferences(rows:Reference[], fromWeb=false) {
    setWebImport(fromWeb);setReferences(rows);setAcceptedKeys([]);setImportText(undefined)
    setReferenceSelection(rows.filter(item=>!item.pending&&!item.error&&!item.keyConflict&&!item.duplicate).map(item=>item.token))
    const destinations=[...new Set(rows.map(item=>item.project??''))]
    setImportProject(fromWeb?(project||noteProject||''):destinations.length===1?destinations[0]:'__mixed__')
    setImportOpen(true)
  }
  function replaceReference(updated:Reference, select=true) {
    setReferences(rows=>rows.map(row=>row.token===updated.token?updated:row))
    setAcceptedKeys(rows=>rows.filter(token=>token!==updated.token))
    setReferenceSelection(rows=>{
      const without=rows.filter(token=>token!==updated.token)
      return select&&!updated.pending&&!updated.error&&!updated.duplicate&&!updated.keyConflict?[...without,updated.token]:without
    })
  }
  function collectReferences(text?:string) {
    void run(text===undefined?'读取书目':'查询标识符',async()=>{
      pauseLookups.current=false
      const destination=project||noteProject
      const args:{text?:string;project?:string}={}
      if (text!==undefined) args.text=text
      if (destination!==undefined) args.project=destination
      const rows=await call<Reference[]>('importReferences',args)
      if (!rows.length) return
      if (!pauseLookups.current) showReferences(rows)
      if (rows.some(item=>item.pending)) await refresh()
      for (const item of rows) {
        if (pauseLookups.current) break
        if (!item.pending) continue
        try { replaceReference(await call<Reference>('lookupReference',{token:item.token})) }
        catch(e) { replaceReference({...item,error:describe(e),pending:true},false) }
      }
      await refresh()
    })
  }
  function closeImport() {
    pauseLookups.current=true
    setImportOpen(false);setImportText(undefined)
    if (webImport) {
      const tokens=references.map(item=>item.token)
      setReferences([]);setReferenceSelection([]);setAcceptedKeys([]);setWebImport(false)
      if (tokens.length) void call('discardReferences',{tokens}).catch(e=>notify(describe(e)))
    }
  }
  function retryReference(item:Reference, raw:string, edited:boolean) {
    void run('正在重试',async()=>{
      let updated:Reference
      if (edited || !item.provider) {
        updated=await call<Reference>('retryReference',{token:item.token,text:raw})
        if (updated.pending) updated=await call<Reference>('lookupReference',{token:item.token})
      } else updated=await call<Reference>('lookupReference',{token:item.token})
      replaceReference(updated)
      await refresh()
    })
  }
  function commitReferences() {
    const items=references.filter(item=>referenceSelection.includes(item.token)&&!item.pending&&!item.error&&(!item.keyConflict||acceptedKeys.includes(item.token)))
    if (!items.length) return
    void run('正在收录',async()=>{
      const args:{items:{token:string;acceptKey:boolean}[];project?:string}={items:items.map(item=>({token:item.token,acceptKey:acceptedKeys.includes(item.token)}))}
      if (importProject!=='__mixed__') args.project=importProject
      const result=await call<{added:number;duplicates:number;errors:Reference[]}>('commitReferences',args)
      if (result.errors.length) {
        setReferences(result.errors);setReferenceSelection([]);setAcceptedKeys([])
      } else {setImportOpen(false);setImportText(undefined);setReferences([]);setReferenceSelection([]);setWebImport(false)}
      await refresh()
      if (result.added||result.duplicates) go(importProject&&importProject!=='__mixed__'?'project:'+importProject:'all')
      notify([result.added&&`已收录 ${result.added} 篇`,result.duplicates&&`已关联 ${result.duplicates} 篇已有文献`].filter(Boolean).join(' · ')||'没有新增文献')
    })
  }
  function discardReferences(tokens:string[]) {
    if (!tokens.length) return
    void run('正在移除',async()=>{
      await call('discardReferences',{tokens})
      const left=references.filter(item=>!tokens.includes(item.token))
      setReferences(left);setReferenceSelection(rows=>rows.filter(token=>!tokens.includes(token)));setAcceptedKeys(rows=>rows.filter(token=>!tokens.includes(token)))
      if (!left.length) {setImportOpen(false);setWebImport(false)}
      await refresh()
    })
  }
  useEffect(()=>{
    if (isNative && (storage?.status!=='ready' || settings)) return
    const enter=()=>setDrag(true), leave=()=>setDrag(false), drop=()=>{leave();ingest('drop')}
    const browserEnter=(event:DragEvent)=>{if(!isWindows)return;event.preventDefault();if(!isPreview)setDrag(true)}
    const browserLeave=(event:DragEvent)=>{if(!isWindows)return;if(!event.relatedTarget)setDrag(false)}
    const browserDrop=(event:DragEvent)=>{
      if(!isWindows)return
      event.preventDefault();setDrag(false)
      if(isPreview)return
      const data=event.dataTransfer
      if(!data)return
      void run('正在导入 PDF',async()=>{
        const files=await droppedPDFs(data)
        if(!files.length)throw new Error('未找到 PDF 文件')
        const destination=project||noteProject||undefined
        let added=0,duplicates=0
        const importer=await windowsImport()
        importer.clearFailedPDFs()
        const failures:Report['errors']=[]
        for(const file of files){
          try{const result=await importer.importWindowsFile(file,destination);added+=result.added;duplicates+=result.duplicates;failures.push(...result.errors)}
          catch(error){failures.push({message:`${file.name}：${describe(error)}`})}
        }
        await refresh();go(destination?'project:'+destination:'all')
        setErrors(failures)
        notify([added&&`已导入 ${added} 篇`,duplicates&&`跳过 ${duplicates} 篇重复文献`].filter(Boolean).join(' · ')||'没有新增文献')
      })
    }
    function key(e:KeyboardEvent) {
      if (reader || e.isComposing || document.querySelector('dialog[open], [role=menu]:not([aria-hidden=true])')) return
      if ((e.metaKey||e.ctrlKey) && e.key==='f') {e.preventDefault();input.current?.select()}
      if (!isPreview && (e.metaKey||e.ctrlKey) && e.key==='o') {e.preventDefault();ingest()}
      if ((e.metaKey||e.ctrlKey) && e.shiftKey && e.code==='KeyC' && (checked.length || picked.length) && section!=='trash') {
        e.preventDefault(); copyKeys(targets,true)
      }
      if(e.key==='Escape') {setSelected([]);if (query) setQuery('');else setDetails('')}
    }
    window.addEventListener('paperdrag',enter)
    window.addEventListener('paperleave',leave)
    window.addEventListener('paperdrop',drop)
    window.addEventListener('dragenter',browserEnter)
    window.addEventListener('dragover',browserEnter)
    window.addEventListener('dragleave',browserLeave)
    window.addEventListener('drop',browserDrop)
    window.addEventListener('keydown',key)
    return ()=>{
      window.removeEventListener('paperdrag',enter)
      window.removeEventListener('paperleave',leave)
      window.removeEventListener('paperdrop',drop)
      window.removeEventListener('dragenter',browserEnter)
      window.removeEventListener('dragover',browserEnter)
      window.removeEventListener('dragleave',browserLeave)
      window.removeEventListener('drop',browserDrop)
      window.removeEventListener('keydown',key)
    }
  })
  async function save(paper:Paper) {
    const generation = libraryGeneration.current
    try {
      const updated=await call<Paper>('save',{paper})
      if (generation !== libraryGeneration.current) return updated
      const preserved={...updated,related:paper.related,mergedInto:paper.mergedInto,aliases:paper.aliases,drafts:paper.drafts}
      setLib(l=>({...l,papers:l.papers.map(p=>p.id===paper.id ? preserved:p)}))
      return preserved
    } catch (e) {
      if (generation !== libraryGeneration.current) throw e
      await refresh()
      notify(describe(e));throw e
    }
  }
  function bulk(papers:Paper[], patch:(p:Paper)=>Partial<Paper>) {
    void run('正在保存',async()=>{
      try {
        for (const p of papers) await call('save',{paper:{...p,...patch(p)}})
        setSelected([])
      } finally { await refresh() }
    })
  }
  function copyKeys(papers:Paper[],cite=false) {
    const keys=papers.map(p=>p.key).join(',')
    copy(cite ? `\\cite{${keys}}` : keys).then(()=>notify(cite ? '已复制引用命令' : '已复制引用键')).catch(e=>notify(describe(e)))
  }
  function copyNote(text:string) {
    copy(text).then(()=>notify('已复制')).catch(e=>notify(describe(e)))
  }
  function output(papers:Paper[], format:BibFormat='bibtex') {
    void run('导出书目',async()=>{
      if(await call<boolean>('export',{ids:papers.map(p=>p.id),format})) notify(`已导出 ${papers.length} 篇文献`)
    })
  }
  function nav(value:string,label:string,icon:IconName,count?:number) {
    const bibliographyProblem = value.startsWith('project:') && bibLinks.some(link=>
      link.project===value.slice(8) && link.status!=='ok')
    return <SidebarMenuItem key={value}>
      <SidebarMenuButton value={value} title={label} aria-current={section===value?'page':undefined}>
        <Icon name={icon}/><span>{label}{bibliographyProblem && <i className="bib-nav-dot" aria-label="书目需要处理" title="书目需要处理"/>}</span>
      </SidebarMenuButton>
      {!!count && <SidebarMenuBadge>{count}</SidebarMenuBadge>}
    </SidebarMenuItem>
  }
  function toggle(id:string) {
    setSelected(old=>old.includes(id) ? old.filter(v=>v!==id) : [...old,id])
  }
  function open(p:Paper,hit?:Hit) {
    if (!p.pages) {setDetails(p.id);return}
    if (hit?.hash && (hit.hash!==p.hash || hit.page<1 || hit.page>p.pages)) return notify('原文位置待核')
    if (hit && !hit.box) notify('原文位置待核，已定位到整页')
    setReader({id:p.id,hit})
  }
  function loadMore(el:HTMLDivElement) {
    if(el.scrollHeight-el.scrollTop-el.clientHeight<500 && limit<count)setLimit(limit+60)
  }

  const exportMenu = !isPreview && <Menu aria-label="导出所选书目" title="导出所选书目" icon={<Icon name="export"/>} items={[
    {label:'BibTeX',onSelect:()=>output(targets)},
    {label:'BibLaTeX',onSelect:()=>output(targets,'biblatex')}
  ]}/>
  function paperActions(p:Paper):MenuEntry[] {
    if (p.trashed) return [{label:'恢复',icon:<Icon name="restore"/>,onSelect:()=>bulk([p],()=>({trashed:false}))}]
    return [
      {label:'书目详情',icon:<Icon name="info"/>,onSelect:()=>setDetails(p.id)},
      ...(p.pages && !isPreview ? [
        {label:isWindows?'用系统应用打开':'打开原件',icon:<Icon name="open"/>,onSelect:()=>run('',()=>call('original',{id:p.id}))},
        {label:isWindows?'在文件资源管理器中显示':'在访达中显示',icon:<Icon name="folder"/>,onSelect:()=>run('',()=>call('reveal',{id:p.id}))}
      ] as MenuEntry[] : []),
      'separator',{label:'复制引用键',icon:<Icon name="copy"/>,onSelect:()=>copyKeys([p])},
      {label:'复制引用命令',onSelect:()=>copyKeys([p],true)},
      ...(!isPreview ? [
      {label:'导出 BibTeX',onSelect:()=>output([p])},
      {label:'导出 BibLaTeX',onSelect:()=>output([p],'biblatex')},
      ...(p.pages ? ['markdown','json'].map(op=>({label:op==='markdown'?'导出正文 Markdown':'导出定位 JSON',onSelect:()=>run('导出正文',async()=>{
        if(await call<boolean>(op,{id:p.id}))notify('已导出已识别的正文')
      })})) : []),
      ] : []),
      'separator',...(project?[{label:'移出当前项目',onSelect:()=>bulk([p],()=>({projects:p.projects.filter(n=>n!==project)}))}]:[]),
      {label:'移至回收站',icon:<Icon name="trash"/>,destructive:true,onSelect:()=>bulk([p],()=>({trashed:true}))}
    ]
  }

  const newProject=()=>run('新建项目',async()=>{
    const name=projectName?.trim()
    if (!name) return
    await call('project',{name})
    try {
      for (const p of picked) await call('save',{paper:{...p,projects:[...p.projects,name]}})
    } finally { await refresh() }
    setProjectName(undefined); go('project:'+name)
  })
  if (isNative && !storage) return <main className="library-start"><Spinner/></main>
  const panel = storage && <Storage info={storage} open={settings} busy={busy} notice={notice} notify={notify}
    run={run} editing={()=>!!saveDraft.current || !!document.querySelector('.reader[data-editing="true"], .details.conflict')}
    close={()=>setSettings(false)} act={storageAction}/>
  if (isNative && storage?.status !== 'ready') return <>{panel}</>
  const libraryMenu:MenuEntry[] = [
    {label:'存储管理',icon:<Icon name="database"/>,onSelect:showSettings},
    ...(activeGrants?[{label:'结束所有本机授权',icon:<Icon name="close"/>,onSelect:()=>run('',async()=>{
      await call('revokeAgents');setActiveGrants(0);notify('已结束本机授权')
    })}] as MenuEntry[]:[])
  ]
  return <>
    {panel}
    {opened && <Suspense fallback={<div className="center"><Spinner/></div>}>
      <Reader key={opened.id+JSON.stringify(reader?.hit)} paper={opened} hit={reader?.hit} onBack={()=>setReader(undefined)} onSave={save} notify={notify}/>
    </Suspense>}
    <SidebarProvider className="workspace" hidden={!!opened} breakpoint={820} shortcut={opened?false:'b'}>
      <Sidebar className="library-side" aria-label="文献库导航" value={section} onValueChange={go}>
        <SidebarHeader><div className="logo-row"><img src={logo} alt=""/><strong>RefShelf</strong>{isPreview && <small>临时副本</small>}</div></SidebarHeader>
        <SidebarContent>
          <SidebarGroup><SidebarGroupContent><SidebarMenu>
            {sections.map(([value,label])=>nav(value,label,value,value==='note'?active.reduce((n,p)=>n+p.marks.length,0):withoutMergedSources(lib.papers.filter(p=>belongs(p,value))).length+(value==='review'?(lib.pending?.length||0):0)))}
          </SidebarMenu></SidebarGroupContent></SidebarGroup>
          {(!isPreview || !!lib.projects.length) && <SidebarGroup collapsible={!!lib.projects.length}>
            <SidebarGroupLabel>项目</SidebarGroupLabel>
            {!isPreview && <SidebarGroupAction aria-label="新建项目" title="新建项目" onClick={()=>setProjectName('')}><Icon name="plus" size={16}/></SidebarGroupAction>}
            <SidebarGroupContent><SidebarMenu>
              {lib.projects.map(name=>nav('project:'+name,name,'folder',withoutMergedSources(active.filter(p=>p.projects.includes(name))).length))}
            </SidebarMenu></SidebarGroupContent>
          </SidebarGroup>}
          {!!tags.length && <SidebarGroup collapsible>
            <SidebarGroupLabel>标签</SidebarGroupLabel>
            <SidebarGroupContent><div className="tags">{tags.map(t=><button key={t} aria-pressed={section==='tag:'+t} onClick={()=>go('tag:'+t)}>{t}</button>)}</div></SidebarGroupContent>
          </SidebarGroup>}
        </SidebarContent>
        <SidebarFooter>
        {(loading || progress.failed>0 || progress.error) && <div className="progress">
          {loading && <Progress max={progress.total} value={progress.done+progress.failed} aria-label="全文索引"/>}
          <span title={progress.error}>{progress.error?'索引暂停':progress.failed?`${progress.failed} 页未完成`:`${progress.paused?'已暂停':'已识别'} ${progress.done}/${progress.total}`}</span>
          {loading && <button className="plain" title={progress.paused?'继续':'暂停'} aria-label={progress.paused?'继续':'暂停'} onClick={()=>run('',async()=>{const paused=!progress.paused;await call('pause',{paused});await refresh()})}><Icon name={progress.paused?'play':'pause'}/></button>}
          {(progress.error||progress.failed>0) && <button className="plain" aria-label="重试" title="重试" onClick={()=>run('',async()=>{await call('retry');await refresh()})}><Icon name="restore"/></button>}
        </div>}
          {isNative && <Button icon={<Icon name="settings"/>} onClick={showSettings}>设置</Button>}
          <footer className="switcher"><Icon name="database" size={17}/><span>{lib.name}</span>{!isPreview && isNative && <Menu aria-label="管理文献库" items={libraryMenu}/>}</footer>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
      <div className="collection">
        <header className="toolbar">
          <SidebarTrigger aria-label="切换侧栏" title="切换侧栏"/>
          <h1>{title}</h1>{!!count && <span className="total">{count}</span>}
          {project && <div className="project-tools">
            <button className="plain" aria-label="项目笔记" title="项目笔记" onClick={()=>go('note',project)}><Icon name="note"/></button>
            {!isPreview && <BibliographyButton links={bibLinks.filter(link=>link.project===project)} open={()=>{
              setBibGeneration(libraryGeneration.current);setBibOpen(true)
            }}/>}
          </div>}
          <div className="search"><SearchField ref={input} value={query} aria-label={searchLabel} placeholder={searchLabel} trailing={!query ? <kbd>{isWindows?'Ctrl F':'⌘ F'}</kbd> : undefined} onValueChange={setQuery}/></div>
          {!isPreview && <>
            <div className="import-tools">
              <Button icon={<Icon name="plus"/>} title={`导入 PDF ${isWindows?'Ctrl+O':'⌘O'}`} aria-label="导入 PDF" variant="filled" onClick={()=>ingest()} disabled={!!busy}>PDF</Button>
              <Menu aria-label="更多导入方式" title="更多导入方式" icon={<Icon name="down"/>} items={[
                ...(isWindows?[{label:'PDF 文件夹',icon:<Icon name="folder"/>,onSelect:()=>ingest('folder')},'separator'] as MenuEntry[]:[]),
                {label:'BibTeX / RIS',icon:<Icon name="doc"/>,onSelect:()=>collectReferences()},
                {label:'DOI / arXiv / PMID',icon:<Icon name="link"/>,onSelect:()=>{setImportText('');setImportOpen(true);setWebImport(false)}}
              ]}/>
            </div>
            <Button icon={<Icon name="word"/>} title="Word 引用" aria-label="Word 引用" onClick={()=>{
              setWordSeed((notes ? (checked.length ? targets : []) : picked).map(p=>p.id));setWordOpen(true)
            }}/>
          </>}
          <Menu aria-label="更多操作" title="更多操作" items={[
            ...(!isPreview?[
              {label:'导出 BibTeX',icon:<Icon name="export"/>,disabled:!targets.length||section==='trash',onSelect:()=>output(targets)},
              {label:'导出 BibLaTeX',icon:<Icon name="export"/>,disabled:!targets.length||section==='trash',onSelect:()=>output(targets,'biblatex')},
            ]:[]),
            {label:'复制引用键',icon:<Icon name="copy"/>,disabled:!targets.length||section==='trash',onSelect:()=>copyKeys(targets)},
            ...(!notes && !grid ? [{label:compact?'宽松列表':'紧凑列表',icon:<Icon name="list"/>,onSelect:()=>setCompact(!compact)}] : []),
          ]}/>
        </header>
        {term && truncated && <div className="search-limit" role="status"><Icon name="search" size={14}/>正文前 100 篇 · 还有更多</div>}
        {notes ? <>
          <div className="list-tools note-tools">
            <Checkbox aria-label="选择全部摘录" disabled={!count} checked={!!count && checked.length===count} indeterminate={!!checked.length && checked.length<count}
              onCheckedChange={on=>setSelected(on?entries.map(entry=>entry.id):[])}/>
            <Select aria-label="按项目筛选摘录" size="sm" value={noteProject} onValueChange={setNoteProject}
              items={[{value:'',label:'所有项目'},...lib.projects.map(name=>({value:name,label:name}))]}/>
            {checked.length>0 && <>
              <span>{checked.length} 段 · {targets.length} 篇</span>
              <Button size="sm" icon={<Icon name="copy" size={15}/>} title="复制带出处的摘录" onClick={()=>copyNote(checked.map(quoteText).join('\n\n'))}>复制摘录</Button>
              <Button size="sm" onClick={()=>copyKeys(targets)}>引用键</Button>
              <Button size="sm" title={`复制引用命令  ${isWindows?'Ctrl+Shift+C':'⇧⌘C'}`} onClick={()=>copyKeys(targets,true)}>{'\\cite'}</Button>
              {exportMenu}
              <button className="plain end" aria-label="取消选择" onClick={()=>setSelected([])}><Icon name="close"/></button>
            </>}
          </div>
          {entries.length ? <div ref={list} className="rows notebook" onScroll={e=>loadMore(e.currentTarget)}>
            {entries.slice(0,limit).map((entry,i)=><Excerpt key={entry.id} entry={entry} heading={entry.paper!==entries[i-1]?.paper}
              checked={chosen.has(entry.id)} toggle={()=>toggle(entry.id)} open={open} onCopy={copyNote}/>)}
          </div> : <div className="center empty"><Icon name="note" size={40}/><h2>{term?'没有匹配的摘录':'暂无摘录'}</h2>
            {term && <Button onClick={()=>setQuery('')}>清除搜索</Button>}</div>}
        </> : !visible.length && (!detail || detail.trashed) ? <div className="center empty">
          {term ? <><Icon name="search" size={42}/><h2>没有匹配的文献</h2><Button onClick={()=>setQuery('')}>清除搜索</Button></> :
          (!isPreview && (section==='all' || section==='inbox' || project)) ? <>
            <PaperStack/>
            <Button size="lg" icon={<Icon name="folder"/>} variant="filled" onClick={()=>ingest()}>导入 PDF</Button>
            <span>或拖入 PDF / 文件夹</span>
          </> : <><Icon name={sections.find(s=>s[0]===section)?.[0]||'tag'} size={40}/><h2>{section==='review'?'没有待核对的文献':section==='trash'?'回收站为空':`暂无${title}`}</h2></>}
        </div> : <>
          <div className="list-tools">
            <Checkbox aria-label="选择全部结果" disabled={!count} checked={!!count && picked.length===count} indeterminate={!!picked.length&&picked.length<count} onCheckedChange={on=>setSelected(on?visible.map(({p})=>p.id):[])}/>
            {picked.length ? <>
              <span>已选 {picked.length} 篇</span>
              {section!=='trash' && <>
                <Button size="sm" icon={<Icon name="tag"/>} title="添加标签" aria-label="添加标签" onClick={()=>setBatchTag('')}/>
                {!isPreview && <Menu aria-label="整理到项目" icon={<Icon name="folder"/>} align="start" items={[
                  ...lib.projects.map(name=>({label:`加入「${name}」`,onSelect:()=>bulk(picked,p=>({projects:[...p.projects,name]}))})),
                  ...(project?[{label:'移出当前项目',onSelect:()=>bulk(picked,p=>({projects:p.projects.filter(n=>n!==project)}))}]:[]),
                  {label:'新建项目',onSelect:()=>setProjectName('')}
                ]}/>}
                {exportMenu}
              </>}
              <Button size="sm" icon={<Icon name={section==='trash'?'restore':'trash'}/>} title={section==='trash'?'恢复':'移至回收站'} aria-label={section==='trash'?'恢复':'移至回收站'} onClick={()=>bulk(picked,()=>({trashed:section!=='trash'}))}/>
              <button className="plain end" onClick={()=>setSelected([])} aria-label="取消选择"><Icon name="close"/></button>
            </> : <>
              <Select aria-label="排序" size="sm" value={sort} onValueChange={setSort} items={['最近添加','发表年份','题名'].map(value=>({value,label:value}))}/>
              <div className="end view-options">
                <SegmentedControl size="sm" aria-label="显示方式" value={grid?'grid':'list'} onValueChange={v=>setGrid(v==='grid')}
                items={[{value:'list',label:<span aria-label="列表"><Icon name="list" size={17}/></span>},{value:'grid',label:<span aria-label="封面"><Icon name="grid" size={17}/></span>}]}/></div>
            </>}
          </div>
          <div className="collection-body">
            <div className={grid?'cards':compact?'rows compact':'rows'} ref={list} onScroll={e=>loadMore(e.currentTarget)}>
              {visible.slice(0,limit).map(({p,hit})=>{
                const actions=paperActions(p)
                return <ContextMenu key={p.id} items={actions} aria-label={'操作 '+p.title} role="article" data-active={picked.includes(p)||details===p.id} className="paper-row" onClick={e=>{
                  if (!e.currentTarget.contains(e.target as Node) || (e.target as Element).closest('button,input,label')) return
                  if(e.metaKey||e.ctrlKey) toggle(p.id);else open(p,hit)
                }}>
                  <Checkbox aria-label={'选择 '+p.title} checked={selected.includes(p.id)} onCheckedChange={()=>toggle(p.id)}/>
                  {grid && <Cover paper={p}/>}
                  <div className="paper-content">
                    <button className="paper-title" title={p.title} onClick={e=>e.metaKey||e.ctrlKey?toggle(p.id):open(p,hit)}>{p.title}</button>
                    <div className="byline">{[p.authors,p.year,p.journal].filter(Boolean).join(' · ')||p.key}</div>
                    {hit ? <div className="excerpt"><b>{hit.ocr?'OCR · ':''}第 {hit.page} 页</b> {hit.text}</div> :
                    p.tags.length>0 && <div className="tag-line">{p.tags.slice(0,4).map(t=><span key={t}>{t}</span>)}</div>}
                  </div>
                  <div className="row-actions">
                    {!isPreview && !!p.drafts?.length && <button className="draft" onClick={()=>setDetails(p.id)}>冲突草稿</button>}
                    {p.trashed ? <Button size="sm" onClick={()=>bulk([p],()=>({trashed:false}))}>恢复</Button> : <>
                    {p.marks.length>0 && <small><Icon name="note" size={14}/>{p.marks.length}</small>}
                    <button className="plain" aria-label={p.favorite?'取消收藏':'收藏'} title={p.favorite?'取消收藏':'收藏'} data-fav={p.favorite} onClick={()=>save({...p,favorite:!p.favorite}).catch(()=>{})}><Icon name="star" solid={p.favorite}/></button>
                    <button className="plain" aria-label="书目详情" title="书目详情" onClick={()=>setDetails(details===p.id?'':p.id)}><Icon name="info"/></button>
                    <Menu aria-label="文献操作" items={actions}/></>}
                  </div>
                </ContextMenu>})}
            </div>
            {!isPreview && detail?.drafts?.length ? <Conflict key={detail.drafts[0].token+':'+detail.version} paper={detail} onClose={()=>setDetails('')} resolve={paper=>run('保存核对结果',async()=>{
              try {await call('resolve',{paper,token:detail.drafts![0].token});setDetails('')}
              finally {await refresh()}
            })}/> : detail && !detail.trashed && <Details saveDraft={saveDraft} key={detail.id} paper={detail} lib={lib} onClose={()=>setDetails('')} onCopy={()=>copyKeys([detail])} onRead={id=>open(lib.papers.find(p=>p.id===id)!)} onAction={(op,url='')=>run(op==='undoReference'?'撤销本次收录':op==='attachReference'?'选择本地 PDF':'下载 PDF',async()=>{
              if(isWindows&&(op==='attachReference'||op==='downloadReference')){
                const generation=libraryGeneration.current
                if(await (await windowsImport()).attachWindowsPDF(detail,op==='downloadReference'?url:undefined)){
                  if(generation!==libraryGeneration.current)return
                  await refresh();notify('附件已保存')
                }
                return
              }
              if (await call<boolean>(op,{id:detail.id,version:detail.version,url})) {
                if (op==='undoReference') {setDetails('');notify('已移入回收站')} else notify('附件已保存')
                await refresh()
              }
            })} onSource={url=>run('',()=>call('openSource',{id:detail.id,url}))} onSave={async paper=>{
              try { await call('save',{paper,partial:true});setDetails('');notify('书目已保存') }
              catch (e) { notify(describe(e)); throw e }
              finally { await refresh() }
            }}/>}
          </div>
        </>}
      </div>
      </SidebarInset>
    </SidebarProvider>
    <Modal className="import-dialog" open={importOpen} title={importText!==undefined?'粘贴标识符':'收录核对'} onOpenChange={open=>{if(!open)closeImport()}} footer={importText!==undefined ? <>
      <Button variant="filled" disabled={!importText.trim()||!!busy} onClick={()=>collectReferences(importText)}>开始查询</Button>
    </> : <>
      {!webImport&&!!referenceSelection.length && <Button disabled={!!busy} onClick={()=>discardReferences(referenceSelection)}>移除所选</Button>}
      <Button variant="filled" disabled={!references.some(item=>referenceSelection.includes(item.token)&&!item.pending&&!item.error&&(!item.keyConflict||acceptedKeys.includes(item.token)))||!!busy} onClick={commitReferences}>确认收录</Button>
    </>}>
      {importText!==undefined ? <textarea className="import-paste" autoFocus rows={7} aria-label="DOI、arXiv ID 或 PMID" placeholder={'DOI / arXiv / PMID · 每行一条'} value={importText} onChange={event=>setImportText(event.target.value)}/> :
      <div className="import-preview">
        <label className="import-target">目标项目<Select aria-label="目标项目" size="sm" value={importProject} onValueChange={setImportProject}
          items={[...(mixedReferenceProjects?[{value:'__mixed__',label:'各自原项目'}]:[]),{value:'',label:'收件箱'},...lib.projects.map(name=>({value:name,label:name}))]}/></label>
        <div className="import-summary">
          <strong>{references.length} 条</strong>
          <span>重复 {references.filter(item=>item.duplicate).length}</span>
          <span>缺项 {references.filter(item=>item.missing?.length).length}</span>
          <span>失败 {references.filter(item=>item.error).length}</span>
        </div>
        <div className="reference-list">
          {references.map(item=><ReferenceRow key={item.token} item={item} busy={!!busy} selected={referenceSelection.includes(item.token)}
            acceptKey={acceptedKeys.includes(item.token)} project={importProject==='__mixed__'?(item.project??''):importProject}
            onSelect={selected=>setReferenceSelection(rows=>selected?[...new Set([...rows,item.token])]:rows.filter(token=>token!==item.token))}
            onAcceptKey={accepted=>{setAcceptedKeys(rows=>accepted?[...new Set([...rows,item.token])]:rows.filter(token=>token!==item.token));setReferenceSelection(rows=>accepted?[...new Set([...rows,item.token])]:rows.filter(token=>token!==item.token))}}
            onRetry={(raw,edited)=>retryReference(item,raw,edited)} onRemove={()=>discardReferences([item.token])}/>) }
        </div>
      </div>}
    </Modal>
    {wordOpen && <Suspense fallback={null}><WordPanel open papers={lib.papers} initialIDs={wordSeed} onOpenChange={setWordOpen} notify={notify}/></Suspense>}
    {project && bibOpen && <Bibliography open project={project} ids={projectPapers(lib.papers,project).map(p=>p.id)} links={bibLinks}
      setLinks={links=>{if(bibGeneration===libraryGeneration.current)setBibLinks(links)}} onOpenChange={setBibOpen} notify={notify}/>}
    <Dialog open={projectName!==undefined} title="新建项目" onOpenChange={b=>{if(!b)setProjectName(undefined)}} actions={<>
      <Button onClick={()=>setProjectName(undefined)}>取消</Button>
      <Button variant="filled" disabled={!projectName?.trim()} onClick={newProject}>创建</Button></>}>
      <Input autoFocus aria-label="项目名称" value={projectName||''} placeholder="项目名称" onValueChange={setProjectName} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)newProject()}}/>
    </Dialog>
    <Dialog open={batchTag!==undefined} title="添加标签" onOpenChange={v=>{if(!v)setBatchTag(undefined)}} actions={<>
      <Button onClick={()=>setBatchTag(undefined)}>取消</Button>
      <Button variant="filled" disabled={!batchTag?.trim()} onClick={()=>{bulk(picked,p=>({tags:[...p.tags,...splitTags(batchTag||'')]}));setBatchTag(undefined)}}>添加</Button></>}>
      <Input autoFocus aria-label="标签" placeholder="标签，逗号分隔" value={batchTag||''} onValueChange={setBatchTag}/>
    </Dialog>
    <Dialog open={errors.length>0} title={`${errors.length} 项未导入`} onOpenChange={b=>{if(!b)clearErrors()}} actions={<>
      <Button onClick={clearErrors}>完成</Button><Button variant="filled" onClick={()=>{clearErrors();ingest()}}>重新选择</Button></>}>
      <div className="failures">{errors.map(({message,token},i)=><p key={token??i}>
        <span>{message}</span>
        {token && <Button size="sm" disabled={!!busy} title="重试" aria-label={'重试 '+message} icon={<Icon name="restore" size={16}/>} onClick={()=>ingest('retryImport',token)}/>}
      </p>)}</div>
    </Dialog>
    {drag && <div className="drop"><Icon name="add" size={42}/>{isWindows?'拖放 PDF 或文件夹以导入':project||noteProject||'导入文献'}</div>}
    {!settings && (busy||notice) && <div role="status" className="toast">{busy&&<Spinner size="sm"/>}{busy||notice}</div>}
  </>
}

function ReferenceRow({item,busy,selected,acceptKey,project,onSelect,onAcceptKey,onRetry,onRemove}:{
  item:Reference;busy:boolean;selected:boolean;acceptKey:boolean;project?:string;onSelect:(selected:boolean)=>void;onAcceptKey:(accepted:boolean)=>void;onRetry:(raw:string,edited:boolean)=>void;onRemove:()=>void
}) {
  const [raw,setRaw]=useState(item.raw)
  useEffect(()=>setRaw(item.raw),[item.raw])
  const disabled=!!item.pending||!!item.error||(!!item.keyConflict&&!acceptKey)
  return <article className="reference-row" data-error={!!item.error}>
    <Checkbox aria-label={'选择 '+(item.title||item.raw)} checked={selected} disabled={disabled} onCheckedChange={onSelect}/>
    <div className="reference-body">
      <div className="reference-heading"><strong title={item.title}>{item.title||item.identifier||'未识别题录'}</strong>{item.pending&&busy&&<Spinner size="sm"/>}</div>
      <p>{[item.authors,item.year,item.journal].filter(Boolean).join(' · ')||item.raw}</p>
      <div className="reference-meta"><span>{item.origin||item.provider||item.format.toUpperCase()}</span><span>→ {project||'收件箱'}</span>
        {item.url ? <span title={item.url}>{item.url}</span> : <span>{item.doi||item.arxiv||item.pmid}</span>}</div>
      {item.key&&!item.duplicate&&!item.keyConflict&&<p className="reference-key"><code>{item.key}</code></p>}
      {item.duplicate&&<p className="reference-note">已有 <code>{item.key}</code> · 仅添加来源和项目</p>}
      {item.related&&<p className="reference-note">可能相关 · {item.related}</p>}
      {!!item.missing?.length&&<p className="reference-note">缺少 · {item.missing.join('、')}</p>}
      {!!item.differences?.length&&<p className="reference-note">变化 · {item.differences.join('、')}</p>}
      {item.keyConflict&&<label className="key-approval"><Checkbox checked={acceptKey} onCheckedChange={onAcceptKey}/>
        采用新键 <code>{item.key}</code>{item.originalKey&&<span>（原键 {item.originalKey}）</span>}</label>}
      {item.error&&<div className="reference-error"><span>{item.error}</span><textarea rows={2} aria-label="修正原始记录" value={raw} onChange={event=>setRaw(event.target.value)}/>
        <Button size="sm" icon={<Icon name="restore" size={15}/>} disabled={busy||!raw.trim()} onClick={()=>onRetry(raw,raw!==item.raw)}>重试</Button></div>}
      {item.pending&&!item.error&&!busy&&<Button size="sm" icon={<Icon name="restore" size={15}/>} onClick={()=>onRetry(raw,false)}>查询</Button>}
      {(item.pending||item.error||item.keyConflict)&&!busy&&<button className="reference-remove" onClick={onRemove}>移除</button>}
    </div>
  </article>
}

function Cover({paper}:{paper:Paper}) {
  const [src,setSrc] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if (!paper.pages) return
    const observer = new IntersectionObserver(([entry])=>{
      if (!entry.isIntersecting) return
      observer.disconnect()
      call<string>('thumbnail',{id:paper.id}).then(setSrc).catch(()=>{})
    })
    observer.observe(ref.current!)
    return ()=>observer.disconnect()
  },[paper.id,paper.pages])
  return <div ref={ref} className="cover" data-metadata={!paper.pages}>{src?<img alt="" src={'data:image/jpeg;base64,'+src}/>:<><Icon name="doc" size={36}/>{!paper.pages&&<small>暂无 PDF</small>}</>}</div>
}

function Details({paper,lib,onClose,onCopy,onSave,onRead,onAction,onSource,saveDraft}:{
  saveDraft: {current: (()=>Promise<void>) | undefined}
  paper:Paper;lib:Library;onClose:()=>void;onCopy:()=>void;onSave:(p:Partial<Paper>)=>Promise<void>;onRead:(id:string)=>void;onAction:(op:'attachReference'|'downloadReference'|'undoReference',url?:string)=>void;onSource:(url:string)=>void
}) {
  const [edit,setEdit]=useState<{base:Paper;draft:Paper;tags:string}>()
  const {base,draft,tags}=edit ?? {base:paper,draft:paper,tags:paper.tags.join('，')}
  const setDraft=(draft:Paper)=>setEdit({base,draft,tags})
  const [saving,setSaving]=useState(false)
  const fields=[['title','题名'],['authors','作者'],['year','年份'],['journal','期刊 / 会议'],['doi','DOI']] as const
  const changes:Partial<Paper>={}
  for(const [key] of fields) if(draft[key]!==base[key]) changes[key]=draft[key]
  if(tags!==base.tags.join('，')) changes.tags=splitTags(tags)
  if(JSON.stringify(draft.projects)!==JSON.stringify(base.projects)) changes.projects=draft.projects
  if(base.needsReview) changes.needsReview=false
  const stale=base.version!==paper.version
  async function submit() {
    if (!draft.title.trim() || saving) throw new Error('请先完成书目编辑')
    setSaving(true)
    try { await onSave({id:base.id,hash:base.hash,version:base.version,...changes}) }
    finally { setSaving(false) }
  }
  useImperativeHandle(saveDraft,()=>edit && Object.keys(changes).length ? submit : undefined)
  return <aside className="details">
    <div><h2>书目详情</h2><button className="plain end" aria-label="关闭详情" onClick={onClose}><Icon name="close"/></button></div>
    <button className="key" title="复制引用键" aria-label={'复制引用键 '+paper.key} onClick={onCopy}><span>{paper.key}</span><Icon name="copy" size={15}/></button>
    {paper.originalKey&&paper.originalKey!==paper.key&&<p className="original-key">原键 · <code>{paper.originalKey}</code></p>}
    {!isPreview && !paper.pages&&<button className="attachment" type="button" onClick={()=>onAction('attachReference')}><Icon name="add" size={15}/><span>选择本地 PDF</span><Icon name="arrow" size={14}/></button>}
    <form onSubmit={e=>{e.preventDefault();void submit().catch(()=>{})}}>
      <div className="metadata">
      {fields.map(([key,label])=><label key={key} className={key}>{label}
        {key==='title'?<textarea required rows={3} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/>:
          <input value={draft[key]} onChange={e=>setDraft({...draft,[key]:e.target.value})} placeholder={key==='authors'?'多位作者用分号分隔':''}/>}
      </label>)}
      <label>标签<input value={tags} placeholder="逗号分隔" onChange={e=>setEdit({base,draft,tags:e.target.value})}/></label>
      </div>
      {lib.projects.length>0 && <fieldset><legend>项目</legend>{lib.projects.map(name=><label key={name}><Checkbox checked={draft.projects.includes(name)}
        onCheckedChange={v=>setDraft({...draft,projects:v?[...draft.projects,name]:draft.projects.filter(n=>n!==name)})}/>{name}</label>)}</fieldset>}
      {!isPreview && [paper.url,...(paper.otherURLs??[])].map(url=>url&&<button key={url} className="attachment" type="button" title={url} onClick={()=>onSource(url)}><Icon name="link" size={15}/><span>{safeHost(url)}</span><Icon name="open" size={14}/></button>)}
      {paper.origin&&!paper.url&&<p className="original-key">{paper.origin}</p>}
      {!isPreview && !paper.pages&&[paper.pdfURL,...(paper.otherPDFURLs??[])].map(url=>url&&<button key={url} className="attachment download" type="button" title={url} onClick={()=>onAction('downloadReference',url)}><Icon name="add" size={15}/><span>下载 PDF · {safeHost(url)}</span><Icon name="arrow" size={14}/></button>)}
      {!isPreview && paper.canUndoImport&&<button className="attachment undo" type="button" title="移入回收站" onClick={()=>onAction('undoReference')}><Icon name="restore" size={15}/><span>撤销本次收录</span></button>}
      {paper.aliases?.map(id=>{
      const alias=lib.papers.find(p=>p.id===id && !p.trashed)
      return alias && <button key={id} className="related attachment" type="button" title={alias.title} onClick={()=>onRead(id)}>
        <Icon name="doc" size={15}/><span>附件 · {alias.key}</span><Icon name="arrow" size={14}/>
      </button>
    })}
      {paper.related?.map(id=><button key={id} className="related" type="button" onClick={()=>onRead(id)}>相似文献 · {lib.papers.find(p=>p.id===id)?.title}</button>)}
      <div className="save">{stale && <span role="status">条目已更新</span>}<Button type="button" onClick={onClose}>取消</Button><Button type="submit" variant="filled" loading={saving} disabled={!draft.title.trim()||!Object.keys(changes).length}>{stale?'核对修改':paper.needsReview?'确认并保存':'保存'}</Button></div>
    </form>
  </aside>
}
function Conflict({paper,onClose,resolve}:{paper:Paper;onClose:()=>void;resolve:(p:Paper)=>void}) {
  const draft=paper.drafts![0].paper
  const [merged,setMerged]=useState(paper)
  const keys=['title','authors','year','journal','doi','tags','projects','favorite','trashed','marks'] as const
  const names=['题名','作者','年份','期刊 / 会议','DOI','标签','项目','收藏','回收站','批注']
  function value(p:Partial<Paper>,field:typeof keys[number]) {
    if (field==='marks') return p.marks?.map(m=>[m.page+' 页',m.text,m.translation,m.note].filter(Boolean).join(' · ')).join('\n') || '空'
    const v=p[field]
    return Array.isArray(v)?v.join('，')||'空':typeof v==='boolean'?(v?'是':'否'):v||'空'
  }
  return <aside className="details conflict">
    <div><h2>核对修改</h2><button className="plain end" aria-label="关闭详情" onClick={onClose}><Icon name="close"/></button></div>
    {keys.map((field,i)=>JSON.stringify(draft[field])!==JSON.stringify(paper[field]) && <section key={field}>
      <h3>{names[i]}</h3>
      {[paper,draft].map((choice,j)=><button key={j} aria-pressed={merged[field]===choice[field]} onClick={()=>setMerged({...merged,[field]:choice[field]})}>
        <small>{j?'草稿':'当前'}</small>{value(choice,field)}
      </button>)}
    </section>)}
    <div className="save"><Button onClick={onClose}>稍后</Button><Button variant="filled" onClick={()=>resolve(merged)}>确认所选</Button></div>
  </aside>
}
createRoot(document.getElementById('root')!).render(<App/>)
