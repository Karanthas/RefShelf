import {useLayoutEffect, useRef, useState} from 'react'
import {Button, Checkbox, Input, Modal, Progress} from 'glisse'
import {Icon} from './Icons'
import {call, type Library} from './native'
import {mergeLibrary, type LibrarySession} from './librarySync'
import {pdfSpace, prepareSync, type TransferProgress} from './transfer'
import {MarkChoices} from './SyncMarks'
import type {DAV, DAVAccount} from './webdav'
import type {Choice} from './sync'

type Review = ReturnType<typeof mergeLibrary> & {session:LibrarySession; choices:Choice[]; setup?:string; webdav:boolean}

function size(bytes:number) {
  if (bytes<1024) return bytes+' B'
  const unit=bytes>=2**30?'GB':bytes>=2**20?'MB':'KB'
  return (bytes/{GB:2**30,MB:2**20,KB:1024}[unit]).toFixed(1)+' '+unit
}

function capacity(need:number, free:number|null) {
  return free===null?'可用空间未知':free<need?'还缺 '+size(need-free):'可用 '+size(free)
}

export default function SyncLibrary({lib,refresh,busy,editing,run,notify,dav}:{
  dav:DAV
  lib:Library; refresh:()=>Promise<Library>; busy:boolean; editing:()=>boolean
  run:(label:string, action:()=>Promise<void>)=>Promise<void>; notify:(message:string)=>void
}) {
  const [cloud,showCloud]=useState(false)
  const [url,setURL]=useState('')
  const [username,setUsername]=useState('')
  const [password,setPassword]=useState('')
  const [pdf,setPDF]=useState(false)
  const [error,setError]=useState('')
  const {account,paused,message}=dav
  const [review,setReview]=useState<Review>()
  const [includePDF,setIncludePDF]=useState(false)
  const [progress,setProgress]=useState<TransferProgress>()
  const task=useRef<ReturnType<typeof prepareSync>|null>(null)
  const opened=useRef<string|undefined>(undefined)
  const active=useRef(true)
  const {libraryID,librarySync:state}=lib
  function release() {
    const ticket=task.current?.ticket ?? opened.current
    if (ticket) void call('syncLibraryClose',{libraryID,ticket}).catch(()=>{})
    opened.current=undefined
  }
  useLayoutEffect(()=>{
    active.current=true
    return ()=>{active.current=false; task.current?.pause(); release()}
  },[])
  function choose(i:number, side:Choice) {
    setReview(current=>{
      if (!current) return
      const choices=[...current.choices]
      choices[i]=side
      return {...current,choices}
    })
  }
  function dismiss() {
    release()
    task.current=null
    setProgress(undefined)
    setReview(undefined)
  }
  function closeCloud() {
    showCloud(false)
    setPassword('')
    setError('')
  }
  function disable() {
    void run('正在停用',async()=>{
      dav.pause(true)
      try {
        await call('syncDavDisable',{libraryID})
        if (!active.current) return
        dav.configure(null)
        closeCloud()
        setPDF(false)
        setURL('')
        setUsername('')
        notify('已停用 WebDAV')
      } catch {setError('凭据未移除，请重试')}
    })
  }
  function sync(mode:'folder'|'test'|'dav'='folder') {
    void run(review||progress?'正在同步':'正在核对',async()=>{
      notify('')
      if (editing()) return (cloud?setError:notify)('请先完成当前编辑')
      let plan=review
      if (!plan && !task.current) {
        let session:LibrarySession|null
        if (mode==='folder') {
          setIncludePDF(false)
          session=await call('syncLibraryOpen',{libraryID,...(includePDF && {pdfs:true})})
        } else {
          setIncludePDF(false)
          setPassword('')
          setError('')
          try {
            session=mode==='test'?await call('syncDavTest',{libraryID,url:url.trim(),username:username.trim(),password,pdfs:pdf}):
              await call('syncDavOpen',{libraryID})
          } catch(e) {
            const text=String(e)
            return setError(text.includes('分块损坏')?'分块损坏，请用可信备份修复':text.includes('账号或密码')?'检查账号或密码':text.includes('HTTPS')?'检查 HTTPS 文件夹地址':
              text.includes('连接')?'连接失败，请检查网络和证书':text.includes('同源')?'请选择同源库或空库':'请检查目录、权限或同步记录')
          }
          closeCloud()
        }
        if (!session) return
        opened.current=session.ticket
        if (!active.current) return release()
        try { plan={session,...mergeLibrary(session),choices:[],webdav:mode!=='folder',setup:mode==='test'?url.trim():undefined} }
        catch(e) { release(); throw e }
        if (plan.setup || session.pdfs || session.first || plan.conflicts.length || plan.upload || plan.download ||
            session.localProjects.length || session.remoteProjects.length) return setReview(plan)
      }
      if (plan) {
        const changes=plan.resolve(plan.choices)
        if (plan.setup) {
          try {
            const saved=await call<DAVAccount>('syncDavEnable',{libraryID,ticket:plan.session.ticket})
            if (!active.current) return release()
            dav.configure(saved)
          } catch(e) { dismiss(); throw e }
        }
        task.current=prepareSync(libraryID,plan.session,changes,call,setProgress)
        opened.current=undefined
        setReview(undefined)
      }
      try {
        const result=await task.current!.resume()
        if (!active.current || !result) return
        if (plan?.webdav) dav.report('')
        const {waiting,blocked}=result
        const changed=result.changed || result.published || plan?.session.first || result.transferred
        const remaining=[waiting && 'PDF 未到 '+waiting,blocked && 'PDF 跳过 '+blocked].filter(Boolean)
        notify(remaining.length?'题录已同步 · '+remaining.join(' · '):changed?'文献库已同步':'文献库已是最新')
        dismiss()
      } catch(e) {
        dismiss()
        throw e
      } finally {if (active.current) await refresh(); else release()}
    })
  }
  const session=review?.session, pdfs=session?.pdfs
  const space=pdfs && pdfSpace(pdfs)
  const counts=state?.paired && [state.pending?'待传 '+state.pending:'已配对', state.missing?'PDF 未到 '+state.missing:''].filter(Boolean).join(' · ')
  const status=paused?'已暂停':message || (account?'自动同步':'')
  return <>
    <div className="sync-entry">
      <Button icon={<Icon name="sync"/>} aria-label="同步文献库" title="选择共享文件夹" disabled={busy} onClick={()=>sync()}>文件夹同步</Button>
      <label><Checkbox aria-label="含 PDF" disabled={busy} checked={includePDF} onCheckedChange={setIncludePDF}/>含 PDF</label>
      <Button icon={<Icon name="cloud"/>} disabled={busy || (account===undefined && !message)}
        onClick={()=>{notify('');showCloud(true)}}>WebDAV</Button>
    </div>
    {(counts || status) && <div className="sync-state"><span>{counts}</span><span>{status}</span></div>}
    {cloud && <Modal open title="WebDAV" className="dav-dialog" dismissible={!busy} closeButton={!busy}
      onOpenChange={v=>{if (!v && !busy) closeCloud()}} footer={account!==null?<>
        <Button disabled={busy} onClick={disable} title="移除本机凭据">停用并移除凭据</Button>
        {account && <Button variant="filled" disabled={busy} icon={<Icon name="sync"/>}
          onClick={()=>sync('dav')}>{message==='待核对'?'核对修改':'立即同步'}</Button>}
      </>:<Button variant="filled" icon={<Icon name="sync"/>} onClick={()=>sync('test')}
        disabled={busy || !url.trim() || !username.trim() || !password}>{busy?'测试中…':'测试连接'}</Button>}>
      <div className="dav-fields" onInput={()=>setError('')}>
        {account===null?<>
          <Input autoFocus disabled={busy} aria-label="HTTPS 专用文件夹" placeholder="https://nas.example/RefShelf/"
            autoComplete="off" value={url} onValueChange={setURL}/>
          <Input disabled={busy} aria-label="账号" placeholder="专用账号" autoComplete="off" value={username} onValueChange={setUsername}/>
          <Input disabled={busy} aria-label="密码" type="password" placeholder="密码" autoComplete="off" value={password} onValueChange={setPassword}/>
          <label><Checkbox aria-label="自动同步 PDF" disabled={busy} checked={pdf} onCheckedChange={setPDF}/>自动同步 PDF</label>
        </>:<>
          {account && <><strong>{account.url}</strong><span>{account.username} · {account.pdfs?'含 PDF':'不含 PDF'}</span></>}
          {message==='PDF 缺块' && <span className="storage-error">请在原件端停用后重新测试并启用「自动同步 PDF」</span>}
          <div className="dav-status"><span>{status}</span>
            {account && <Button disabled={busy} icon={<Icon name={paused?'play':'pause'}/>}
              onClick={()=>dav.pause(!paused)}>{paused?'继续':'暂停'}</Button>}
          </div>
        </>}
        {error && <span role="alert" className="storage-error">{error}</span>}
      </div>
    </Modal>}
    {review && session && <Modal open className="sync-review" closeButton={false} dismissible={!busy}
      title={review.setup?'启用 WebDAV':session.first?(session.creating?'创建同步目录':'配对文献库'):review.conflicts.length?'核对修改':'同步文献库'}
      onOpenChange={v=>{if (!v && !busy) dismiss()}} footer={<>
        <Button disabled={busy} onClick={dismiss}>稍后</Button>
        <Button variant="filled" disabled={busy || space?.insufficient || review.conflicts.some((_,i)=>!review.choices[i])}
          onClick={()=>sync()}>{review.setup?'启用自动同步':session.first?'确认配对':'确认同步'}</Button>
      </>}>
      {review.setup && <div className="sync-counts"><span><Icon name="check" size={16}/>读写通过</span><b>{review.setup}</b></div>}
      {(review.setup || pdfs || session.first) && <p>专用目录明文保存 · 题录、批注、校对{pdfs?'、PDF 原件':''}</p>}
      <div className="sync-counts">
        {pdfs && <b>题录</b>}
        <span><Icon name="export" size={15}/>待传 <b>{review.upload}</b></span>
        <span><Icon name="add" size={15}/>待收 <b>{review.download}</b></span>
        {!!(session.localProjects.length+session.remoteProjects.length) &&
          <span><Icon name="folder" size={15}/>项目 <b>{new Set([...session.localProjects,...session.remoteProjects]).size}</b></span>}
        {!!review.conflicts.length && <span><Icon name="review" size={15}/>待核对 <b>{review.conflicts.filter((_,i)=>!review.choices[i]).length}</b></span>}
      </div>
      {space && pdfs && <div className="pdf-summary">
        <div className="sync-counts">
          <span><Icon name="doc" size={15}/><b>PDF</b></span>
          {!!space.uploads && <span>发送 <b>{space.uploads} 份</b> · {size(space.shared)}</span>}
          {!!space.downloads && <span>接收 <b>{space.downloads} 份</b> · {size(space.received)}</span>}
          {!pdfs.jobs.length && !pdfs.blocked?.length && <span>已是最新</span>}
          {!!space.waiting && <span>未到 <b>{space.waiting}</b></span>}
        </div>
        {!!pdfs.blocked?.length && <p className="storage-error" role="alert">
          已跳过 {pdfs.blocked.length} 份（清单异常或原件超限）· {pdfs.blocked.join('、')}</p>}
        {!!space.verified && <p>已校验 {size(space.verified)}</p>}
        {pdfs.sameVolume && !!(space.shared+space.local) && <p className={space.insufficient?'storage-error':''}>
          同一磁盘需 {size(space.shared+space.local)}（含暂存）· {capacity(space.shared+space.local,space.free)}</p>}
        {!pdfs.sameVolume && !!space.shared && <p className={pdfs.sharedFree!==null && pdfs.sharedFree<space.shared?'storage-error':''}>
          共享目录需 {size(space.shared)} · {capacity(space.shared,pdfs.sharedFree)}</p>}
        {!pdfs.sameVolume && !!space.local && <p className={pdfs.localFree!==null && pdfs.localFree<space.local?'storage-error':''}>
          本机需 {size(space.local)}（含暂存）· {capacity(space.local,pdfs.localFree)}</p>}
      </div>}
      {review.conflicts.map(({key,label,mark,values},i)=><div className="conflict" key={i}>
        <h3>{label}<small>{key}</small></h3>
        {mark && <MarkChoices {...mark} choice={review.choices[i]} choose={side=>choose(i,side)}/>}
        {values && <section>{(['local','remote'] as const).map((side,j)=>
          <button key={side} aria-pressed={review.choices[i]===side} onClick={()=>choose(i,side)}>
            <small>{j?'共享目录':'本机'}</small>{values[j]}
          </button>)}</section>}
      </div>)}
    </Modal>}
    {progress && <Modal open className="sync-review" closeButton={false} dismissible={!busy}
      title={busy?'正在传输 PDF':progress.error?'PDF 传输失败':'PDF 已暂停'}
      onOpenChange={v=>{if (!v && !busy) dismiss()}} footer={busy?
        <Button icon={<Icon name="pause"/>} onClick={()=>task.current?.pause()}>暂停</Button>:<>
        <Button onClick={dismiss}>稍后</Button>
        <Button variant="filled" icon={<Icon name={progress.error?'restore':'play'}/>} onClick={()=>sync()}>
          {progress.error?'重试':'继续'}</Button>
      </>}>
      <div className="sync-counts">
        <span><Icon name={progress.direction==='upload'?'export':'add'} size={15}/>
          {progress.direction==='upload'?'发送':'接收'} {progress.index} / {progress.count}</span>
        <b>{progress.key}</b>
        <span>{size(progress.done)} / {size(progress.size)}</span>
      </div>
      <Progress value={progress.done} max={progress.size} aria-label="PDF 传输进度"/>
      {!busy && <p>{progress.direction==='upload'?'题录尚未提交':'题录已同步'}</p>}
      {progress.error && <div className="storage-error" role="alert">{progress.error}</div>}
    </Modal>}
  </>
}
