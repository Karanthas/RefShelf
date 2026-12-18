import { useRef, useState } from 'react'
import { Button, Checkbox, Spinner } from 'glisse'
import { call, type Candidate, type Evidence, type Library, type Paper } from './native'
import { changes, choices, identifier, incomplete, labels, onlineCandidates, type Choice } from './fields'
import { Icon } from './Icons'

type Job = {
  base:Paper; batch:number; online:boolean; pending?:boolean; retry?:boolean; message?:string
  items:Choice[]
}
type Result = {id:string;status:'saved'|'unchanged'|'conflict'|'failed';message?:string}
type Response = {batch?:string;results:Result[]}
type Mode = 'edit'|'confirm'|'auto'|'apply'
type Item = Pick<Paper,'id'|'version'|'hash'> & {fields:Partial<Paper>}
const describe = (e:unknown) => e instanceof Error ? e.message : String(e)
const changed = (p:Paper, base:Paper) => p.version!==base.version || p.hash!==base.hash
const conflict = '条目已变化，请重新核对'
const failed = (r:Result) => r.status==='failed' || r.status==='conflict'
const sourceName = (value:string) => ({
  manual:'手动', cleared:'手动清空', filename:'文件名', ocr:'OCR', bib:'BibTeX', ris:'RIS', web:'网页',
  'pdf.xmp':'XMP',
} as Record<string,string>)[value] ?? (value.startsWith('pdf.page') ? 'PDF' : value.startsWith('pdf.') ? 'PDF 属性' : value)
export {sourceName}

export function useMetadata(lib:Library, refresh:()=>Promise<Library>, notify:(s:string)=>void) {
  const [jobs,setJobs] = useState<Record<string,Job>>({})
  const running = useRef(new Map<string,AbortController>())
  const serial = useRef({local:Promise.resolve(), online:Promise.resolve(), next:0})
  const current = useRef(lib)
  current.current = lib
  function dismiss(ids:string[]) {
    for (const id of ids) {
      running.current.get(id)?.abort()
      running.current.delete(id)
    }
    setJobs(old=>{const next={...old};for (const id of ids) delete next[id];return next})
  }
  function reset() {
    for (const ctrl of running.current.values()) ctrl.abort()
    running.current.clear()
    setJobs({})
  }
  async function save(mode:Mode,items:Item[],libraryID=lib.libraryID) {
    const result = await call<Response>('saveMetadata',{libraryID,mode,items})
    const snapshot = await refresh()
    if (snapshot.libraryID!==libraryID) throw new Error('文献库已切换')
    return {...result,snapshot}
  }
  async function edit(p:Paper,fields:Partial<Paper>,confirm=false) {
    const {results,snapshot} = await save(confirm?'confirm':'edit',[{id:p.id,version:p.version,hash:p.hash,fields}])
    if (failed(results[0])) throw new Error(results[0].message || conflict)
    if (running.current.has(p.id) || jobs[p.id]?.message) dismiss([p.id])
    return snapshot.papers.find(item=>item.id===p.id)
  }
  function start(papers:Paper[],kind:'local'|'online'|'auto',libraryID=lib.libraryID) {
    const online = kind==='online', lane = online?'online':'local'
    const batch = ++serial.current.next
    const cache = new Map<string,Promise<Partial<Paper>>>()
    const additions:Record<string,Job>={}
    for (const base of papers) {
      const {id,hash} = base
      if (base.trashed || running.current.has(id) || (online ? !identifier(base) : !base.pages)) continue
      const controller = new AbortController()
      const {signal} = controller
      running.current.set(id,controller)
      const job:Job = {base,batch,online,pending:true,items:[]}
      additions[id] = job
      function finish(update:Partial<Job>) {
        if (signal.aborted) return
        running.current.delete(id)
        setJobs(old=>({...old,[id]:{...job,pending:false,...update}}))
      }
      async function work() {
        if (signal.aborted) return
        try {
          let candidates:Candidate[]
          if (online) {
            const {provider,identifier:code} = identifier(base)!
            const key = provider+':'+code
            if (!cache.has(key)) cache.set(key,call<Partial<Paper>>('lookupFields',{provider,identifier:code}))
            candidates = onlineCandidates(base,await cache.get(key)!)
          } else {
            const {recognizePaper} = await import('./WindowsImport')
            candidates = await recognizePaper(base,signal)
          }
          if (signal.aborted) return
          const now = current.current.papers.find(p=>p.id===id)
          if (!now || now.trashed || now.hash!==hash || changed(now,base)) return finish({message:conflict})
          let items = choices(base,candidates)
          let paper = base
          if (kind==='auto' && items.some(c=>c.checked)) {
            const {results,snapshot} = await save('auto',[changes(base,items)],libraryID)
            if (signal.aborted) return
            if (failed(results[0])) return finish({message:results[0].message || conflict})
            paper = snapshot.papers.find(p=>p.id===id)!
            items = choices(paper,candidates)
          }
          if (kind==='auto' && !items.length) return dismiss([id])
          finish({base:paper,items,message:items.length?undefined:candidates.length?'题录已一致':'未找到可用题录'})
        } catch(e) {
          const message = describe(e)
          const retry = online && !/不匹配|没有找到|未找到|无结果|404|格式不正确|无记录/.test(message)
          finish({message,retry})
        }
      }
      // Each lane runs one request at a time. A slow scanned page never holds a network request.
      serial.current[lane] = serial.current[lane].then(work)
    }
    setJobs(old=>({...old,...additions}))
  }
  function update(job:Job,i:number,patch:Partial<Choice>) {
    const items = job.items.map((c,n)=>n===i ? {...c,...patch} :
      patch.checked && c.field===job.items[i].field ? {...c,checked:false} : c)
    setJobs(old=>({...old,[job.base.id]:{...job,items}}))
  }
  async function apply(group:Job[]) {
    const items = group.map(job=>changes(job.base,job.items)).filter(item=>Object.keys(item.fields).length)
    if (!items.length) return
    const {results} = await save('apply',items)
    const ok = results.filter(r=>!failed(r))
    dismiss(ok.map(r=>r.id))
    const skipped = results.filter(failed)
    if (skipped.length) setJobs(old=>{
      const next={...old}
      for (const r of skipped) if (next[r.id]) next[r.id]={...next[r.id],items:[],message:r.message||conflict}
      return next
    })
    notify(skipped.length ? `已应用 ${ok.length} 篇 · 跳过 ${skipped.length} 篇 · ${skipped[0].message||conflict}` : `已应用 ${ok.length} 篇`)
  }
  async function undo() {
    const {results} = await call<Response>('undoMetadata',{libraryID:lib.libraryID,batch:lib.undoBatch})
    await refresh()
    const issue=results.find(r=>failed(r)||r.message)
    notify(issue?.message || (issue?'部分字段已修改，已保留':'已撤销本次补全'))
  }
  return {jobs,reset,dismiss,edit,start,update,apply,undo}
}
type Manager = ReturnType<typeof useMetadata>

export function RowStatus({paper:p,job,show,lookup}:{paper:Paper;job?:Job;show:()=>void;lookup:()=>void}) {
  if (p.trashed) return null
  if (job?.pending) return <span role="status" title="处理中" aria-label="处理中"><Spinner size="sm"/></span>
  const request=identifier(p)
  const review=(p.confirmed && p.needsReview) || !!job?.items.length || !!p.drafts?.length || !!(job?.message && !job.retry) || (!request && incomplete(p))
  const query=!!request && (job?.retry || incomplete(p))
  if (!review && !query) return p.confirmed ? <span title="题录已确认" aria-label="题录已确认" role="img"><Icon name="check"/></span> : null
  const title = review ? job?.items.length?'核对建议':job?.message || '核对题录' : (job?.retry?'重试':'查询')+' · '+request!.source
  return <button className="plain status-action" type="button" title={title} aria-label={title}
    onClick={e=>{e.stopPropagation();if (review) show();else lookup()}}>
    <Icon name={review?'review':job?.retry?'restore':'lookup'}/>
  </button>
}

export function Suggestions({paper,manager,jump,locate,run,disabled}:{
  paper:Paper;manager:Manager;jump:(id:string)=>void;locate:(where:Evidence)=>void
  run:(message:string,fn:()=>Promise<void>)=>void;disabled:boolean
}) {
  const job=manager.jobs[paper.id]
  if (!job) return null
  const group=Object.values(manager.jobs).filter(j=>j.batch===job.batch)
  const index=group.indexOf(job)
  const selected=group.filter(j=>j.items.some(c=>c.checked))
  const stale=changed(paper,job.base)
  const dismiss=()=>manager.dismiss(group.map(j=>j.base.id))
  const action=job.pending?'取消':'忽略'
  return <section className="suggestions">
    <div className="suggest-head">
      <strong>{job.pending?(job.online?'查询中':'识别中'):'题录建议'}</strong>
      {group.length>1 && <>
        <button type="button" className="plain prev" title="上一条" aria-label="上一条" onClick={()=>jump(group[(index+group.length-1)%group.length].base.id)}><Icon name="arrow" size={14}/></button>
        <small>{index+1} / {group.length}</small>
        <button type="button" className="plain" title="下一条" aria-label="下一条" onClick={()=>jump(group[(index+1)%group.length].base.id)}><Icon name="arrow" size={14}/></button>
      </>}
      <button type="button" className="plain end" title={action+'本批'} aria-label={action+'本批'} onClick={dismiss}><Icon name="close" size={16}/></button>
    </div>
    {job.pending && <Spinner size="sm"/>}
    {(stale || job.message) && <p role="status">{stale?conflict:job.message}</p>}
    {!stale && job.items.map((item,i)=>{
      const label=labels[item.field]
      return <div className="suggest-field" key={i}>
        <div><Checkbox aria-label={'采用'+label} checked={item.checked} onCheckedChange={checked=>manager.update(job,i,{checked})}/>
          <strong>{label}</strong>
          {item.evidence?<button type="button" className="evidence" title="定位原文" onClick={()=>locate(item.evidence!)}>{sourceName(item.source)} · {item.evidence.page} 页</button>:<small>{sourceName(item.source)}</small>}
        </div>
        <del title="当前值">{paper[item.field]||'—'}</del>
        <textarea rows={item.field==='title'||item.field==='authors'?2:1} aria-label={label+'建议值'} value={item.value} onChange={e=>manager.update(job,i,{value:e.target.value,checked:true,source:'manual',evidence:undefined})}/>
      </div>
    })}
    {!job.pending && <div className="suggest-foot">
      <Button type="button" size="sm" onClick={()=>manager.dismiss([paper.id])}>忽略</Button>
      {job.retry && <Button type="button" size="sm" onClick={()=>manager.start([paper],'online')}>重试</Button>}
      {group.length>1 && <Button type="button" size="sm" disabled={disabled || group.some(j=>j.pending) || !selected.length} onClick={()=>run('正在应用',()=>manager.apply(selected))}>应用整批 {selected.length}</Button>}
      {!!job.items.length && <Button type="button" size="sm" variant="filled" disabled={disabled || stale || !selected.includes(job)} onClick={()=>run('正在应用',()=>manager.apply([job]))}>应用</Button>}
    </div>}
  </section>
}
