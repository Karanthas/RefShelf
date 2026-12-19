import {useLayoutEffect, useRef, useState} from 'react'
import {mergeLibrary, type LibrarySession} from './librarySync.ts'
import {pdfSpace, prepareSync} from './transfer.ts'

type Call = <T>(op:string,args:object)=>Promise<T>
export type DAVAccount = {url:string; username:string; pdfs:boolean}

export function autoSync(libraryID:string, call:Call, ready:()=>boolean,
    report:(message:string)=>void, refresh:()=>Promise<unknown>, pending={current:''}) {
  let timer:ReturnType<typeof setTimeout>|undefined, stopped=false, running=false, retry=10000
  let task:ReturnType<typeof prepareSync>|undefined
  const available=()=>!stopped && ready()
  // A commit may already have landed when a later download fails or the user starts editing.
  async function flush() {
    if (pending.current!==libraryID || !available()) return
    await refresh()
    if (!stopped && pending.current===libraryID) pending.current=''
  }
  async function wake() {
    if (running || stopped) return
    clearTimeout(timer)
    running=true
    let session:LibrarySession|undefined, delay=5000, failure=''
    try {
      if (!available()) return
      if (pending.current===libraryID) await flush()
      if (!available()) return
      session=await call<LibrarySession>('syncDavOpen',{libraryID})
      if (!available()) return
      const plan=mergeLibrary(session)
      if (session.first || plan.conflicts.length) {
        report('待核对')
        return stop()
      }
      if (session.pdfs && pdfSpace(session.pdfs).insufficient) {
        report('空间不足')
        return stop()
      }
      if (session.local.length || session.remote.length || session.localProjects.length || session.remoteProjects.length ||
          session.pdfs?.jobs.some(job=>job.direction!=='waiting')) {
        task=prepareSync(libraryID,session,plan.resolve([]),async (op,args)=>{
          if (!available()) {task?.pause(); throw Error()}
          if (op==='syncLibraryCommit') pending.current=libraryID
          try { return await call(op,args) }
          catch (e) {failure=String(e); task?.pause(); throw e}
        },()=>{})
        await task.resume()
        if (!available()) return
        if (failure) throw Error(failure)
      }
      report(session.pdfs?.blocked?.length?'PDF 待检查':'')
      retry=10000
      delay=60000
    } catch(e) {
      if (stopped) return
      if (String(e).includes('请重新同步')) {
        report('正在重试')
      } else if (String(e).includes('连接')) {
        report('离线重试中')
        delay=retry
        retry=Math.min(300000,retry*2)
      } else {
        const text=String(e)
        report(text.includes('账号或密码')?'检查账号或密码':text.includes('缺块')?'PDF 缺块':
          text.includes('分块损坏')?'PDF 损坏':'待核对')
        delay=0
      }
    } finally {
      const ticket=task?task.ticket:session?.ticket
      if (ticket) await call('syncLibraryClose',{libraryID,ticket}).catch(()=>{})
      task=undefined
      if (pending.current===libraryID && !stopped) {
        await flush().catch(()=>{if (!stopped) report('刷新失败')})
        if (pending.current===libraryID) delay=5000
      }
      running=false
      if (!delay) stop()
      if (!stopped) timer=setTimeout(wake,delay)
    }
  }
  function stop() {
    stopped=true
    clearTimeout(timer)
    task?.pause()
  }
  return {wake,stop}
}

export function useWebDAV(libraryID:string, settings:boolean, call:Call, ready:()=>boolean, refresh:()=>Promise<unknown>) {
  const pending=useRef('')
  const [saved,setAccount]=useState<{libraryID:string;value:DAVAccount|null}>()
  const account=saved?.libraryID===libraryID?saved.value:undefined
  const [paused,pause]=useState(false)
  const [message,report]=useState('')
  function configure(value:DAVAccount|null) {
    setAccount({libraryID,value})
    pause(false)
    report('')
  }
  useLayoutEffect(()=>{
    let current=true
    pending.current=''
    setAccount(undefined)
    report('')
    if (libraryID) void call<DAVAccount|null>('syncDavStatus',{libraryID}).then(value=>{
      if (current) configure(value)
    },()=>{if (current) report('凭据不可用')})
    return ()=>{current=false}
  },[libraryID,call])
  useLayoutEffect(()=>{
    if (!libraryID || !account || settings || paused) return
    const job=autoSync(libraryID,call,ready,report,refresh,pending)
    void job.wake()
    window.addEventListener('online',job.wake)
    return ()=>{job.stop();window.removeEventListener('online',job.wake)}
  },[libraryID,account,settings,paused,call,ready,refresh])
  return {account,configure,paused,pause,message,report}
}
export type DAV = ReturnType<typeof useWebDAV>
