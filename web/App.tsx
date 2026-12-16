import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Button, Checkbox, Dialog, Glass, Input, Menu, SearchField, SegmentedControl, Spinner } from 'glisse'
import { call, copy, isNative, type Paper, type Hit, type Library, type Report } from './native'
import { Icon, PaperStack, type IconName } from './Icons'
import logo from './refshelf.png'
import './style.css'

const Reader = lazy(() => import('./Reader'))
const empty: Library = {name:'我的文献库', projects:[], papers:[]}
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
  if (section === 'note') return p.marks.length > 0
  if (section === 'review') return !!p.needsReview || !!p.drafts?.length || !!p.related?.length || p.marks.some(m=>m.hash !== p.hash)
  return true
}
const describe = (e:unknown) => e instanceof Error ? e.message : String(e)
const splitTags = (text: string) => text.split(/[,，、;；]/).map(s=>s.trim()).filter(Boolean)

function App() {
  const [lib, setLib] = useState(empty)
  const [section, setSection] = useState('all')
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<Hit[]>([])
  const [grid, setGrid] = useState(false)
  const [sort, setSort] = useState('最近添加')
  const [side, setSide] = useState(true)
  const [selected, setSelected] = useState<string[]>([])
  const [details, setDetails] = useState('')
  const [reader, setReader] = useState<{id:string;hit?:Hit}>()
  const [projectName, setProjectName] = useState<string>()
  const [batchTag, setBatchTag] = useState<string>()
  const [busy, setBusy] = useState('')
  const [notice, notify] = useState('')
  const [errors, setErrors] = useState<Report['errors']>([])
  const [drag, setDrag] = useState(false)
  const [startupError, setStartupError] = useState('')
  const [progress, setProgress] = useState({done:0,total:0,failed:0,paused:false,error:''})
  const [limit, setLimit] = useState(60)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const project = section.startsWith('project:') ? section.slice(8) : undefined
  const title = project || (section.startsWith('tag:') ? section.slice(4) : sections.find(s=>s[0]===section)?.[1])
  const opened = lib.papers.find(p=>p.id===reader?.id)
  const detail = lib.papers.find(p=>p.id===details)
  const term = query.trim().toLowerCase()
  const active = lib.papers.filter(p=>!p.trashed)
  const tags = [...new Set(active.flatMap(p=>p.tags))].sort()
  const loading = progress.done + progress.failed < progress.total && !progress.error
  const visible = useMemo(()=>{
    const byID = new Map(hits.map(h=>[h.id,h]))
    const filtered = lib.papers.filter(p=>belongs(p,section)).flatMap(p=>{
      if (!term) return [{p, hit:undefined as Hit|undefined}]
      const meta = [p.title,p.authors,p.journal,p.year,p.doi,p.key,...p.tags,...p.projects].join(' ').toLowerCase()
      const mark = p.marks.find(m=>[m.text,m.translation,m.note,...(m.segments||[]).map(s=>s.text)].join(' ').toLowerCase().includes(term))
      const segment=mark?.segments?.find(s=>s.text.toLowerCase().includes(term)) ?? mark
      const hit = mark && segment ? {id:p.id, hash:mark.hash, page:segment.page, text:mark.note||segment.text, box:segment.boxes[0], ocr:false} : byID.get(p.id)
      return meta.includes(term) || hit ? [{p,hit}] : []
    })
    if (sort === '发表年份') filtered.sort((a,b)=>b.p.year.localeCompare(a.p.year))
    if (sort === '题名') filtered.sort((a,b)=>a.p.title.localeCompare(b.p.title,'zh-Hans'))
    return filtered
  },[lib,section,hits,term,sort])
  const picked = visible.map(({p})=>p).filter(p=>selected.includes(p.id))
  const targets = picked.length ? picked : visible.map(({p})=>p)

  const refresh = useCallback(async()=>{
    const snapshot = await call<Library>('snapshot')
    setLib(snapshot)
    setStartupError('')
  },[])
  useEffect(()=>{
    if (!isNative) return
    const jump = async(event:Event)=>{
      const hit = (event as CustomEvent<Hit>).detail
      try {
        const library = await call<Library>('snapshot')
        const p = library.papers.find(p=>p.id===hit.id && !p.trashed)
        if (!p || p.hash!==hit.hash || hit.page>p.pages) return notify('当前文献库中找不到对应版本')
        setLib(library)
        setReader({id:p.id,hit})
      } catch(e) { notify(describe(e)) }
    }
    window.addEventListener('paperhit',jump)
    refresh().then(()=>call('ready')).catch(e=>setStartupError(describe(e)))
    return ()=>window.removeEventListener('paperhit',jump)
  },[refresh])
  useEffect(()=>{
    if (!notice) return
    const t = setTimeout(()=>notify(''),3100)
    return ()=>clearTimeout(t)
  },[notice])
  useEffect(()=>{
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
  },[lib])
  useEffect(()=>{
    setHits([])
    if (!term || !isNative) return
    let live = true
    const t = setTimeout(()=>call<Hit[]>('search',{query:term}).then(h=>{if(live)setHits(h)}).catch(e=>notify(describe(e))),160)
    return ()=>{live=false;clearTimeout(t)}
  },[term,lib,progress.done])
  useEffect(()=>{
    setSelected([]); setDetails('');setLimit(60)
    list.current?.scrollTo(0,0)
  },[term,section])
  function go(value:string) { setSection(value); setQuery(''); setReader(undefined) }
  async function run(label:string, action:()=>Promise<void>) {
    if (busy) return
    setBusy(label)
    try { await action() } catch(e) { notify(describe(e)) } finally { setBusy('') }
  }
  function switchLibrary(op:string) {
    void run('打开文献库',async()=>{
      const next=await call<Library|null>(op)
      if (!next) return
      go('all');setSelected([]);setDetails('');setStartupError('');setLib(next)
    })
  }
  function ingest(op='import', token?:string) {
    void run('正在导入',async()=>{
      const result=await call<Report|null>(op,{project,token})
      if (!result) return
      await refresh()
      if(result.added) {go(project ? section : 'all');setDetails('');setSelected([])}
      setErrors(old=>token ? old.flatMap(item=>item.token===token ? result.errors : [item]) : result.errors)
      if(result.added || result.duplicates) notify([result.added && `已导入 ${result.added} 篇`,result.duplicates && `跳过 ${result.duplicates} 篇重复文献`].filter(Boolean).join(' · '))
    })
  }
  useEffect(()=>{
    const enter=()=>setDrag(true), leave=()=>setDrag(false), drop=()=>{leave();ingest('drop')}
    function key(e:KeyboardEvent) {
      if (reader || document.querySelector('dialog[open]')) return
      if ((e.metaKey||e.ctrlKey) && e.key==='f') {e.preventDefault();input.current?.select()}
      if ((e.metaKey||e.ctrlKey) && e.key==='o') {e.preventDefault();ingest()}
      if(e.key==='Escape') {setSelected([]);if (query) setQuery('');else setDetails('')}
    }
    window.addEventListener('paperdrag',enter)
    window.addEventListener('paperleave',leave)
    window.addEventListener('paperdrop',drop)
    window.addEventListener('keydown',key)
    return ()=>{
      window.removeEventListener('paperdrag',enter)
      window.removeEventListener('paperleave',leave)
      window.removeEventListener('paperdrop',drop)
      window.removeEventListener('keydown',key)
    }
  })
  async function save(paper:Paper) {
    try {
      const updated=await call<Paper>('save',{paper})
      setLib(l=>({...l,papers:l.papers.map(p=>p.id===paper.id ? {...updated,related:p.related,drafts:p.drafts}:p)}))
      return updated
    } catch (e) {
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
  function output(papers:Paper[]) {
    void run('导出书目',async()=>{
      if(await call<boolean>('export',{ids:papers.map(p=>p.id)})) notify(`已导出 ${papers.length} 篇文献`)
    })
  }
  function nav(value:string,label:string,icon:IconName,count?:number) {
    return <button key={value} className="nav-row" aria-current={section===value?'page':undefined} onClick={()=>go(value)}>
      <Icon name={icon}/><span>{label}</span><small>{count||''}</small></button>
  }
  function toggle(id:string) {
    setSelected(old=>old.includes(id) ? old.filter(v=>v!==id) : [...old,id])
  }
  function open(p:Paper,hit?:Hit) { setReader({id:p.id,hit}) }

  const newProject=()=>run('新建项目',async()=>{
    const name=projectName?.trim()
    if (!name) return
    await call('project',{name})
    try {
      for (const p of picked) await call('save',{paper:{...p,projects:[...p.projects,name]}})
    } finally { await refresh() }
    setProjectName(undefined); go('project:'+name)
  })
  const libraryMenu = [
    {label:'新建文献库',icon:<Icon name="plus"/>,onSelect:()=>switchLibrary('newLibrary')},
    {label:'打开文献库',icon:<Icon name="folder"/>,onSelect:()=>switchLibrary('openLibrary')},
    {label:'备份文献库',icon:<Icon name="database"/>,disabled:!!startupError,onSelect:()=>run('正在备份',async()=>{if(await call<boolean>('backup'))notify('备份已保存')})}
  ]
  return <>
    {opened && <Suspense fallback={<div className="center"><Spinner/></div>}>
      <Reader key={opened.id+JSON.stringify(reader?.hit)} paper={opened} hit={reader?.hit} onBack={()=>setReader(undefined)} onSave={save} notify={notify}/>
    </Suspense>}
    <div className={'workspace'+(side?'':' no-side')} hidden={!!opened}>
      {side && <Glass className="library-side">
        <div className="logo-row"><img src={logo} alt=""/><strong>RefShelf</strong></div>
        <nav>
          {sections.map(([value,label])=>nav(value,label,value,lib.papers.filter(p=>belongs(p,value)).length))}
          <div className="group-label">项目<button className="plain" aria-label="新建项目" title="新建项目" onClick={()=>setProjectName('')}><Icon name="plus" size={17}/></button></div>
          {lib.projects.map(name=>nav('project:'+name,name,'folder',active.filter(p=>p.projects.includes(name)).length))}
          {!lib.projects.length && <button className="new-project" onClick={()=>setProjectName('')}><Icon name="folder" size={17}/>新建项目</button>}
          {tags.length>0 && <><div className="group-label">标签</div>
            <div className="tags">{tags.map(t=><button key={t} aria-pressed={section==='tag:'+t} onClick={()=>go('tag:'+t)}>{t}</button>)}</div></>}
        </nav>
        {(loading || progress.failed>0 || progress.error) && <div className="progress">
          <span title={progress.error}>{progress.error?'索引暂停':progress.failed?`${progress.failed} 页失败`:`${progress.paused?'已暂停':'已识别'} ${progress.done}/${progress.total}`}</span>
          {loading && <button className="plain" title={progress.paused?'继续':'暂停'} aria-label={progress.paused?'继续':'暂停'} onClick={()=>run('',async()=>{await call('pause',{paused:!progress.paused});await refresh()})}><Icon name={progress.paused?'play':'pause'}/></button>}
          {(progress.error||progress.failed>0) && <button className="plain" aria-label="重试" title="重试" onClick={()=>run('',async()=>{await call('retry');await refresh()})}><Icon name="restore"/></button>}
        </div>}
        <footer className="switcher"><Icon name="database" size={17}/><span>{lib.name}</span><Menu aria-label="管理文献库" items={libraryMenu}/></footer>
      </Glass>}
      <main className="collection">
        <header className="toolbar">
          <button className="plain" aria-label="切换侧栏" title="切换侧栏" onClick={()=>setSide(!side)}><Icon name="panels" size={21}/></button>
          <h1>{title}</h1>{!!visible.length && <span className="total">{visible.length}</span>}
          <div className="search"><SearchField ref={input} value={query} aria-label="搜索文献或正文" placeholder="搜索文献或正文" onValueChange={setQuery} trailing={!query ? <kbd>⌘ F</kbd> : undefined}/></div>
          <Button icon={<Icon name="plus"/>} title="导入 PDF 或文件夹  ⌘O" aria-label="导入 PDF 或文件夹" variant={lib.papers.length?'filled':'glass'} onClick={()=>ingest()} disabled={!!busy||!!startupError}>{!!lib.papers.length ? '导入' : null}</Button>
          <Menu aria-label="更多操作" items={[
            {label:'导出 BibTeX',icon:<Icon name="export"/>,disabled:!targets.length||section==='trash',onSelect:()=>output(targets)},
            {label:'复制引用键',icon:<Icon name="copy"/>,disabled:!targets.length||section==='trash',onSelect:()=>copyKeys(targets)},
            'separator',...libraryMenu
          ]}/>
        </header>
        {startupError ? <div className="center"><Icon name="review" size={32}/><h2>{startupError}</h2>
          <Button variant="filled" onClick={()=>switchLibrary('openLibrary')}>打开文献库</Button></div> :
        !visible.length ? <div className="center empty">
          {term ? <><Icon name="search" size={42}/><h2>没有匹配的文献</h2><Button onClick={()=>setQuery('')}>清除搜索</Button></> :
          (section==='all' || section==='inbox' || project) ? <>
            <PaperStack/><h2>拖入 PDF 或文件夹</h2>
            <Button size="lg" icon={<Icon name="folder"/>} variant="filled" onClick={()=>ingest()}>选择文件</Button>
          </> : <><Icon name={sections.find(s=>s[0]===section)?.[0]||'tag'} size={40}/><h2>{section==='review'?'没有待核对的文献':section==='trash'?'回收站为空':`暂无${title}`}</h2></>}
        </div> : <>
          <div className="list-tools">
            <Checkbox aria-label="选择全部结果" checked={picked.length===visible.length} indeterminate={!!picked.length&&picked.length<visible.length} onCheckedChange={on=>setSelected(on?visible.map(({p})=>p.id):[])}/>
            {picked.length ? <>
              <span>已选 {picked.length} 篇</span>
              {section!=='trash' && <>
                <Button size="sm" onClick={()=>setBatchTag('')}>添加标签</Button>
                <Menu aria-label="整理到项目" icon={<Icon name="folder"/>} align="start" items={[
                  ...lib.projects.map(name=>({label:`加入「${name}」`,onSelect:()=>bulk(picked,p=>({projects:[...p.projects,name]}))})),
                  ...(project?[{label:'移出当前项目',onSelect:()=>bulk(picked,p=>({projects:p.projects.filter(n=>n!==project)}))}]:[]),
                  {label:'新建项目',onSelect:()=>setProjectName('')}
                ]}/>
                <Button size="sm" icon={<Icon name="export"/>} title="导出所选 .bib" aria-label="导出所选" onClick={()=>output(picked)}/>
              </>}
              <Button size="sm" icon={<Icon name={section==='trash'?'restore':'trash'}/>} title={section==='trash'?'恢复':'移至回收站'} aria-label={section==='trash'?'恢复':'移至回收站'} onClick={()=>bulk(picked,()=>({trashed:section!=='trash'}))}/>
              <button className="plain end" onClick={()=>setSelected([])} aria-label="取消选择"><Icon name="close"/></button>
            </> : <>
              <button className="sort" onClick={e=>e.currentTarget.nextElementSibling?.querySelector('button')?.click()}>{sort}</button>
              <Menu aria-label="排序" align="start" icon={<Icon name="sort"/>} items={['最近添加','发表年份','题名'].map(label=>({label,onSelect:()=>setSort(label)}))}/>
              <div className="end"><SegmentedControl size="sm" aria-label="显示方式" value={grid?'grid':'list'} onValueChange={v=>setGrid(v==='grid')}
                items={[{value:'list',label:<span aria-label="列表"><Icon name="list" size={17}/></span>},{value:'grid',label:<span aria-label="封面"><Icon name="grid" size={17}/></span>}]}/></div>
            </>}
          </div>
          <div className="collection-body">
            <div className={grid?'cards':'rows'} ref={list} onScroll={e=>{
              const el=e.currentTarget
              if(el.scrollHeight-el.scrollTop-el.clientHeight<500 && limit<visible.length)setLimit(limit+60)
            }}>
              {visible.slice(0,limit).map(({p,hit})=>
                <article key={p.id} data-active={picked.includes(p)||details===p.id} className="paper-row" onClick={e=>{
                  if ((e.target as HTMLElement).closest('button,input,label')) return
                  if(e.metaKey||e.ctrlKey) toggle(p.id);else open(p,hit)
                }}>
                  <Checkbox aria-label={'选择 '+p.title} checked={selected.includes(p.id)} onCheckedChange={()=>toggle(p.id)}/>
                  {grid && <Cover paper={p}/>}
                  <div className="paper-content">
                    <button className="paper-title" title={p.title} onClick={e=>e.metaKey||e.ctrlKey?toggle(p.id):open(p,hit)}>{p.title}</button>
                    <div className="byline">{[p.authors,p.year,p.journal].filter(Boolean).join(' · ')||p.key}</div>
                    {hit ? <div className="excerpt"><b>{hit.ocr?'OCR · ':''}第 {hit.page} 页</b> {hit.text}</div> :
                    section==='note' && p.marks.length ? <div className="excerpt">{p.marks.at(-1)?.note || p.marks.at(-1)?.text}</div> :
                    p.tags.length>0 && <div className="tag-line">{p.tags.slice(0,4).map(t=><span key={t}>{t}</span>)}</div>}
                  </div>
                  <div className="row-actions">
                    {!!p.drafts?.length && <button className="draft" onClick={()=>setDetails(p.id)}>冲突草稿</button>}
                    {p.trashed ? <Button size="sm" onClick={()=>bulk([p],()=>({trashed:false}))}>恢复</Button> : <>
                    {p.marks.length>0 && <small><Icon name="note" size={14}/>{p.marks.length}</small>}
                    <button className="plain" aria-label={p.favorite?'取消收藏':'收藏'} title={p.favorite?'取消收藏':'收藏'} data-fav={p.favorite} onClick={()=>save({...p,favorite:!p.favorite}).catch(()=>{})}><Icon name="star" solid={p.favorite}/></button>
                    <button className="plain" aria-label="书目详情" title="书目详情" onClick={()=>setDetails(details===p.id?'':p.id)}><Icon name="info"/></button>
                    <Menu aria-label="文献操作" items={[
                      {label:'打开原件',icon:<Icon name="open"/>,onSelect:()=>run('',()=>call('original',{id:p.id}))},
                      {label:'在访达中显示',icon:<Icon name="folder"/>,onSelect:()=>run('',()=>call('reveal',{id:p.id}))},
                      'separator',{label:'复制引用键',icon:<Icon name="copy"/>,onSelect:()=>copyKeys([p])},
                      {label:'复制引用命令',onSelect:()=>copyKeys([p],true)},
                      {label:'导出 BibTeX',onSelect:()=>output([p])},
                      ...['markdown','json'].map(op=>({label:op==='markdown'?'导出正文 Markdown':'导出定位 JSON',onSelect:()=>run('导出正文',async()=>{
                        if(await call<boolean>(op,{id:p.id}))notify('已导出已识别的正文')
                      })})),
                      'separator',...(project?[{label:'移出当前项目',onSelect:()=>bulk([p],()=>({projects:p.projects.filter(n=>n!==project)}))}]:[]),
                      {label:'移至回收站',icon:<Icon name="trash"/>,destructive:true,onSelect:()=>bulk([p],()=>({trashed:true}))}
                    ]}/></>}
                  </div>
                </article>)}
            </div>
            {detail?.drafts?.length ? <Conflict key={detail.drafts[0].token} paper={detail} onClose={()=>setDetails('')} resolve={paper=>run('保存核对结果',async()=>{
              try {await call('resolve',{paper,token:detail.drafts![0].token});setDetails('')}
              finally {await refresh()}
            })}/> : detail && !detail.trashed && <Details key={detail.id} paper={detail} lib={lib} onClose={()=>setDetails('')} onCopy={()=>copyKeys([detail])} onRead={id=>open(lib.papers.find(p=>p.id===id)!)} onSave={async p=>{
              await save(p); await refresh();setDetails('');notify('书目已保存')
            }}/>}
          </div>
        </>}
      </main>
    </div>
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
    <Dialog open={errors.length>0} title={`${errors.length} 项未导入`} onOpenChange={b=>{if(!b)setErrors([])}} actions={<>
      <Button onClick={()=>setErrors([])}>完成</Button><Button variant="filled" onClick={()=>{setErrors([]);ingest()}}>重新选择</Button></>}>
      <div className="failures">{errors.map(({message,token},i)=><p key={token??i}>
        <span>{message}</span>
        {token && <Button size="sm" disabled={!!busy} title="重试" aria-label={'重试 '+message} icon={<Icon name="restore" size={16}/>} onClick={()=>ingest('retryImport',token)}/>}
      </p>)}</div>
    </Dialog>
    {drag && <div className="drop"><Icon name="add" size={42}/>{project||'导入文献'}</div>}
    {(busy||notice) && <div role="status" className="toast">{busy&&<Spinner size="sm"/>}{busy||notice}</div>}
  </>
}

function Cover({paper}:{paper:Paper}) {
  const [src,setSrc] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const observer = new IntersectionObserver(([entry])=>{
      if (!entry.isIntersecting) return
      observer.disconnect()
      call<string>('thumbnail',{id:paper.id}).then(setSrc).catch(()=>{})
    })
    observer.observe(ref.current!)
    return ()=>observer.disconnect()
  },[paper.id])
  return <div ref={ref} className="cover">{src?<img alt="" src={'data:image/jpeg;base64,'+src}/>:<Icon name="doc" size={36}/>}</div>
}

function Details({paper,lib,onClose,onCopy,onSave,onRead}:{
  paper:Paper;lib:Library;onClose:()=>void;onCopy:()=>void;onSave:(p:Paper)=>Promise<void>;onRead:(id:string)=>void
}) {
  const [draft,setDraft]=useState(paper)
  const [tags,setTags]=useState(paper.tags.join('，'))
  const [saving,setSaving]=useState(false)
  const fields=[['title','题名'],['authors','作者'],['year','年份'],['journal','期刊 / 会议'],['doi','DOI']] as const
  return <aside className="details">
    <div><h2>书目详情</h2><button className="plain end" aria-label="关闭详情" onClick={onClose}><Icon name="close"/></button></div>
    <button className="key" title="复制引用键" onClick={onCopy}><span>{paper.key}</span><Icon name="copy" size={15}/></button>
    <form onSubmit={e=>{
      e.preventDefault();setSaving(true)
      onSave({...paper,title:draft.title,authors:draft.authors,journal:draft.journal,year:draft.year,doi:draft.doi,projects:draft.projects,tags:splitTags(tags),needsReview:false})
        .catch(()=>setSaving(false))
    }}>
      {fields.map(([key,label])=><label key={key}>{label}
        {key==='title'?<textarea required rows={3} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/>:
          <input value={draft[key]} onChange={e=>setDraft({...draft,[key]:e.target.value})} placeholder={key==='authors'?'多位作者用分号分隔':''}/>}
      </label>)}
      <label>标签<input value={tags} placeholder="逗号分隔" onChange={e=>setTags(e.target.value)}/></label>
      {lib.projects.length>0 && <fieldset><legend>项目</legend>{lib.projects.map(name=><label key={name}><Checkbox checked={draft.projects.includes(name)}
        onCheckedChange={v=>setDraft({...draft,projects:v?[...draft.projects,name]:draft.projects.filter(n=>n!==name)})}/>{name}</label>)}</fieldset>}
      {paper.related?.map(id=><button key={id} className="related" type="button" onClick={()=>onRead(id)}>相似文献 · {lib.papers.find(p=>p.id===id)?.title}</button>)}
      <div className="save"><Button type="button" onClick={onClose}>取消</Button><Button type="submit" variant="filled" disabled={saving||!draft.title.trim()}>{paper.needsReview?'确认并保存':'保存'}</Button></div>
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
