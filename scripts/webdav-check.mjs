import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:https'
import {join} from 'node:path'
import {Worker, workerData, parentPort} from 'node:worker_threads'
import {mergeLibrary} from '../web/librarySync.ts'

// Keep the loopback server responsive while each native driver runs in a separate process.
if (workerData) {
  const {work,password}=workerData
  const auth='Basic '+Buffer.from('test:'+password).toString('base64')
  const server=createServer({key:readFileSync(join(work,'key.pem')),cert:readFileSync(join(work,'ca.pem'))},async (req,res)=>{
    const reply=(code,body='')=>{res.writeHead(code,{'content-length':Buffer.byteLength(body),DAV:'1'});res.end(body)}
    if (req.headers.authorization!==auth) return reply(401)
    if (req.url.startsWith('/redirect/')) {
      res.setHeader('Location','/refshelf/')
      return reply(307)
    }
    if (existsSync(join(work,'offline'))) return reply(503)
    if (req.method==='OPTIONS') return reply(200)
    const name=req.url.match(/^\/refshelf\/([.a-zA-Z0-9_-]+)$/)?.[1]
    if (!name || name.startsWith('..')) return reply(403)
    if (name.startsWith('refshelf-pdf-') && existsSync(join(work,'metadata-only'))) writeFileSync(join(work,'unexpected-pdf'),'')
    const path=join(work,'shared',name)
    if (req.method==='PUT') {
      if (req.headers['if-none-match']!=='*') return reply(428)
      const blocks=[]
      for await (const block of req) blocks.push(block)
      if (existsSync(path) || (existsSync(join(work,'race')) && name.startsWith('refshelf-library-'))) return reply(412)
      writeFileSync(path,Buffer.concat(blocks),{flag:'wx'})
      return reply(201)
    }
    if (!existsSync(path)) return reply(404)
    if (['GET','HEAD'].includes(req.method)) return reply(200,readFileSync(path))
    if (req.method==='DELETE' && !/^refshelf-(library|pdf)-/.test(name)) {
      unlinkSync(path)
      return reply(204)
    }
    return reply(405)
  })
  server.listen(0,'127.0.0.1',()=>parentPort.postMessage('https://127.0.0.1:'+server.address().port+'/refshelf/'))
}

export async function checkDAV(call,work) {
  const ca=join(work,'ca.pem'),password=randomUUID()
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',join(work,'key.pem'),'-out',ca],{stdio:'pipe'})
  process.env.REFSHELF_DAV_CA=ca
  const server=new Worker(new URL(import.meta.url),{workerData:{work,password}})
  try {
    const [url]=await once(server,'message')
    const config={url,username:'test',password,pdfs:true}
    const files=()=>readdirSync(join(work,'shared')).sort()
    const resolve=s=>mergeLibrary(s).resolve([])
    function dav(host,args={},error=false) {
      const result=call(host,'dav',{...config,...args},error)
      assert.ok(!JSON.stringify(result).includes(password),'凭据不应返回界面')
      return result
    }
    const seed=call('Mac','seed',{large:true})
    const {id,key,hash}=seed
    dav('Mac',{url:url.replace('https:', 'http:')},true)
    dav('Windows',{url:url.replace('refshelf','redirect')},true)
    dav('Mac',{password:'bad'},true)
    const test=dav('Mac')
    assert.equal(test.status,null)
    assert.deepEqual(files(),[])
    assert.equal(test.open.pdfs.jobs[0].direction,'upload')
    dav('Mac',{up:[id]},true)
    assert.deepEqual(files(),[])
    console.log('HTTPS · 拒绝明文、重定向和错误密码，探针清理，启用前未发布资料')
    const part=dav('Mac',{enable:true,up:[id]})
    assert.equal(part.status.pdfs,true)
    assert.deepEqual(part.steps,[{done:4194304,complete:false}])
    assert.deepEqual(files(),['refshelf-pdf-'+hash+'-0.part'])
    const sent=dav('Mac',{enable:true,up:[id],commit:resolve(test.open)})
    assert.equal(sent.open.pdfs.jobs[0].done,4194304)
    assert.equal(sent.result.published,true)
    const prefix=join(work,'shared','refshelf-pdf-'+hash),manifest=readFileSync(prefix+'.json')
    writeFileSync(prefix+'.json','{')
    assert.deepEqual(dav('Mac').open.pdfs.blocked,[key])
    writeFileSync(prefix+'.json',manifest)
    const tail=readFileSync(prefix+'-1.part')
    unlinkSync(prefix+'-1.part')
    const initial=dav('Windows',{empty:true})
    const missing=dav('Windows',{empty:true,enable:true,commit:resolve(initial.open),down:[id,id]},true)
    assert.match(missing.error,/缺块.*原件端.*测试.*自动同步 PDF/)
    const repaired=dav('Mac',{enable:true,up:[id]})
    assert.equal(repaired.steps[0].complete,true)
    assert.deepEqual(readFileSync(prefix+'-1.part'),tail)
    console.log('WebDAV · 清单损坏单项隔离，重新测试启用后补发缺块')
    const receive=dav('Windows',{empty:true})
    assert.equal(receive.open.pdfs.jobs[0].direction,'download')
    assert.equal(receive.open.pdfs.jobs[0].done,4194304)
    const received=dav('Windows',{empty:true,enable:true,commit:resolve(receive.open),down:[id]})
    assert.equal(received.steps.at(-1).complete,true)
    const paper=received.snapshot.papers[0]
    assert.equal(paper.key,key)
    assert.equal(paper.hash,hash)
    assert.deepEqual(paper.marks,seed.marks)
    assert.equal(received.snapshot.librarySync.pending,0)
    console.log('Swift → Rust · HTTPS 从 4 MiB 续发，PDFium 归档、原键和跨页批注一致')
    const disconnected=join(work,'offline')
    writeFileSync(disconnected,'')
    call('Windows','edit',{empty:true,id,note:'offline from Windows'})
    dav('Windows',{empty:true},true)
    assert.ok(call('Windows','snapshot',{empty:true}).librarySync.pending)
    unlinkSync(disconnected)
    writeFileSync(join(work,'metadata-only'),'')
    const back=dav('Windows',{empty:true,pdfs:false})
    const commit=resolve(back.open)
    const race=join(work,'race')
    writeFileSync(race,'')
    dav('Windows',{empty:true,pdfs:false,enable:true,commit},true)
    assert.ok(call('Windows','snapshot',{empty:true}).librarySync.pending)
    unlinkSync(race)
    const second=dav('Windows',{empty:true,pdfs:false,enable:true,commit,disable:true})
    assert.equal(second.status,null)
    assert.equal(second.result.published,true)
    const inbox=dav('Mac',{pdfs:false})
    assert.equal(inbox.open.pdfs,undefined)
    const done=dav('Mac',{enable:true,disable:true,pdfs:false,commit:resolve(inbox.open)})
    assert.equal(done.status,null)
    assert.equal(done.snapshot.papers[0].marks[0].note,'offline from Windows')
    assert.equal(done.snapshot.librarySync.pending,0)
    assert.equal(files().length,5)
    assert.equal(existsSync(join(work,'unexpected-pdf')),false)
    console.log('Rust → Swift · 503 后编辑保留，412 不清待传，重开回传离线笔记、无重复批次，未授权零 PDF 请求，双方停用')
    for (const host of ['Mac','Windows']) {
      const restored=call(host,'recover',{empty:host==='Windows'})
      assert.equal(restored.status,null)
      assert.ok(!restored.snapshot.librarySync?.paired)
      const row=restored.snapshot.papers[0]
      assert.equal(row.key,key)
      assert.equal(row.hash,hash)
      assert.deepEqual(row.marks,done.snapshot.papers[0].marks)
      assert.equal(call(host,'snapshot',{empty:host==='Windows'}).librarySync.paired,true)
    }
    for (const host of ['Mac','Windows']) {
      const copy=call(host,'crossRecover',{empty:host==='Windows'})
      assert.ok(!copy.librarySync?.paired)
      assert.equal(copy.papers[0].hash,hash)
      assert.deepEqual(copy.papers[0].marks,done.snapshot.papers[0].marks)
    }
    console.log('双端 · 独立快照恢复后原件、原键和批注保留，副本未配对，原库不变，副本再备份可跨端恢复')
  } finally {await server.terminate()}
}

if (!workerData && process.argv.includes('--bridge')) {
  const {autoSync}=await import('../web/webdav.ts')
  const session={ticket:'preview',first:false,creating:false,base:[],local:[],remote:[],localProjects:['one'],remoteProjects:[]}
  const actions=[],states=[],delays=[]
  let editing=false, failure='连接失败', preview=session, refresh=0, onStep
  const call=async (op,args)=>{
    actions.push(op)
    assert.equal(args.libraryID,'one')
    if (op==='syncDavOpen') {
      assert.deepEqual(args,{libraryID:'one'})
      if (failure) throw Error(failure)
      return preview
    }
    if (op==='syncLibraryCommit') return {changed:1,published:false,pdfTicket:preview.pdfs?'receive':undefined}
    if (op==='syncPDFStep') return onStep()
    assert.equal(op,'syncLibraryClose')
    assert.ok([session.ticket,'receive'].includes(args.ticket))
  }
  const start=()=>autoSync('one',call,()=>!editing,s=>states.push(s),async()=>refresh++)
  const schedule=global.setTimeout
  global.setTimeout=(_,ms)=>{delays.push(ms)}
  try {
    const active=start()
    await active.wake()
    await active.wake()
    assert.deepEqual(delays,[10000,20000])
    failure=''
    editing=true
    await active.wake()
    assert.equal(actions.length,2)
    editing=false
    await Promise.all([active.wake(),active.wake()])
    assert.equal(refresh,1)
    assert.equal(delays.at(-1),60000)
    assert.equal(actions.filter(x=>x==='syncLibraryCommit').length,1)
    preview={...session,first:true}
    await active.wake()
    assert.equal(states.at(-1),'待核对')
    active.stop()
    failure='账号或密码错误'
    const auth=start()
    await auth.wake()
    assert.match(states.at(-1),/账号或密码/)
    auth.stop()
    failure=''
    preview=session
    const stale=start()
    const pending=stale.wake()
    stale.stop()
    await pending
    assert.equal(actions.at(-1),'syncLibraryClose')
    const transfer=start()
    preview={...session,pdfs:{localFree:null,sharedFree:null,jobs:[{direction:'upload',id:'a',size:99,done:0}]}}
    onStep=()=>{transfer.stop();return {done:50,complete:false}}
    await transfer.wake()
    await transfer.wake()
    assert.deepEqual(actions.slice(-3),['syncDavOpen','syncPDFStep','syncLibraryClose'])
    assert.equal(actions.filter(x=>x==='syncLibraryCommit').length,1)
    assert.equal(refresh,1)
    const interrupted=start()
    preview={...session,pdfs:{localFree:null,sharedFree:null,jobs:[{direction:'download',id:'b',size:9,done:0}]}}
    onStep=()=>{editing=true; throw Error('连接失败')}
    await interrupted.wake()
    assert.equal(refresh,1)
    preview={...session,localProjects:[]}
    editing=false
    await interrupted.wake()
    assert.equal(refresh,2)
    assert.equal(actions.filter(x=>x==='syncLibraryCommit').length,2)
    interrupted.stop()
    const damaged=start()
    failure='WebDAV 分块损坏，请用可信备份修复。'
    await damaged.wake()
    const before=actions.length
    await damaged.wake()
    assert.equal(actions.length,before)
    assert.equal(states.at(-1),'PDF 损坏')
    console.log('WebDAV 桥 · 退避、重连、并发合并、编辑让路、首次核对、认证、切库和块间停止通过')
  } finally {global.setTimeout=schedule}
}
