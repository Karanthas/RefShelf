import type {LibrarySession} from './librarySync'

type Job = {id:string; key:string; direction:'upload'|'download'|'waiting'; size:number; done:number}
export type PDFPlan = {jobs:Job[]; blocked?:string[]; sameVolume?:boolean; localFree:number|null; sharedFree:number|null}
export type TransferProgress = Job & {error?:string; index:number; count:number}
type Result = {changed:number; published:boolean; pdfTicket?:string}

export function pdfSpace({jobs,localFree,sharedFree,sameVolume}:PDFPlan) {
  let local=0, shared=0, uploads=0, downloads=0, received=0, verified=0
  for (const {direction,size,done} of jobs) {
    verified+=done
    if (direction==='upload') {
      uploads++
      shared+=size-done
    } else if (direction==='download') {
      downloads++
      received+=size-done
      local+=size*2-done // Allow for both staged blocks and the final copy.
    }
  }
  const free=localFree===null?sharedFree:sharedFree===null?localFree:Math.min(localFree,sharedFree)
  const insufficient=sameVolume?free!==null && local+shared>free:
    (localFree!==null && local>localFree) || (sharedFree!==null && shared>sharedFree)
  return {local,shared,uploads,downloads,received,verified,waiting:jobs.length-uploads-downloads,free,insufficient}
}

// Each resume continues the same queue. Only the native side persists verified blocks.
export function prepareSync(libraryID:string, {ticket,pdfs}:LibrarySession, changes:object,
    call:<T>(op:string,args:object)=>Promise<T>, progress:(value:TransferProgress)=>void) {
  const jobs=pdfs?.jobs.filter(job=>job.direction!=='waiting')??[]
  const queue=jobs.filter(job=>job.direction==='upload').concat(jobs.filter(job=>job.direction==='download'))
    .map((job,i)=>({...job,index:i+1,count:jobs.length}))
  const failed:TransferProgress[]=[]
  let paused=false, result:Result|undefined
  async function resume() {
    paused=false
    for (;;) {
      const job=queue[0]
      if (failed.length && (!job || job.direction!==failed[0].direction)) {
        const retry=failed.shift()!
        progress(retry)
        queue.unshift(retry)
        return
      }
      if (!job && result) return {...result,waiting:(pdfs?.jobs.length??0)-jobs.length,
        blocked:pdfs?.blocked?.length??0,transferred:jobs.length}
      if (paused) {
        if (result && job) progress(job)
        return
      }
      if (!result && (!job || job.direction==='download')) {
        result=await call<Result>('syncLibraryCommit',{libraryID,ticket,...changes,...(pdfs && {pdfs:true})})
        continue
      }
      const token=job.direction==='upload'?ticket:result?.pdfTicket
      if (!token) throw new Error('同步已过期，请重新选择目录')
      progress({...job,error:undefined})
      try {
        const step=await call<{done:number; complete:boolean}>('syncPDFStep',{libraryID,ticket:token,id:job.id})
        job.done=step.done
        progress({...job,error:undefined})
        if (step.complete) queue.shift()
      } catch(e) {
        queue.shift()
        failed.push({...job,error:e instanceof Error?e.message:String(e)})
      }
    }
  }
  return {resume,pause:()=>{paused=true},get ticket(){return result?result.pdfTicket:ticket}}
}
