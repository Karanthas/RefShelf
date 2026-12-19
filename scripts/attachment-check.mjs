import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,readdirSync,renameSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {mergeLibrary} from '../web/librarySync.ts'
import {pdfSpace, prepareSync} from '../web/transfer.ts'

const block=4*1024*1024
async function checkBridge() {
  const session={ticket:'before'}
  const events=[], steps=[], progress=[]
  const invoke=async (op,args)=>{
    assert.equal(args.libraryID,'lib')
    if (op==='syncLibraryCommit') {
      assert.equal(args.ticket,'before')
      assert.equal(args.pdfs,session.pdfs?true:undefined)
      events.push('commit')
      return {changed:1,published:true,pdfTicket:'after'}
    }
    assert.equal(op,'syncPDFStep')
    assert.deepEqual(Object.keys(args).sort(),['id','libraryID','ticket'])
    assert.equal(args.ticket,args.id==='a'?'before':'after')
    events.push(args.id)
    const response=steps.shift()
    if (response instanceof Error) throw response
    return response
  }
  const prepare=()=>prepareSync('lib',session,{},invoke,state=>progress.push(state))
  const plain=prepare()
  assert.deepEqual(events,[])
  await plain.resume()
  assert.deepEqual(events,['commit'])
  events.length=0
  session.pdfs={localFree:null,sharedFree:1,jobs:[
    {id:'b',key:'B',direction:'download',size:100,done:0},
    {id:'c',key:'C',direction:'waiting',size:0,done:0},
    {id:'a',key:'A',direction:'upload',size:3*block,done:block},
    {id:'d',key:'D',direction:'download',size:100,done:0}
  ]}
  const space=pdfSpace(session.pdfs)
  assert.equal(space.local,400)
  assert.equal(space.shared,2*block)
  assert.equal(space.insufficient,true)
  session.pdfs.sharedFree=space.shared
  assert.equal(pdfSpace(session.pdfs).insufficient,false)
  const combined=pdfSpace({...session.pdfs,sameVolume:true,localFree:space.shared})
  assert.equal(combined.insufficient,true)
  const sync=prepare()
  assert.equal(sync.ticket,'before')
  assert.deepEqual(events,[])
  steps.push({done:2*block,complete:false},{done:3*block,complete:true},new Error('损坏'),
    {done:100,complete:true},{done:100,complete:true})
  const run=sync.resume()
  sync.pause()
  assert.equal(await run,undefined)
  assert.deepEqual(events,['a'])
  assert.equal(progress.at(-1).done,2*block)
  assert.equal(await sync.resume(),undefined)
  assert.deepEqual(events,['a','a','commit','b','d'])
  assert.equal(sync.ticket,'after')
  assert.equal(progress.at(-1).key,'B')
  assert.match(progress.at(-1).error,/损坏/)
  assert.equal((await sync.resume()).published,true)
  assert.deepEqual(events,['a','a','commit','b','d','b'])
  console.log('传输队列通过 · 默认只交题录、空间、暂停、分票、跳过待到、单项重试不重复提交')
}
if (process.argv[2]==='--bridge') await checkBridge()

export async function checkAttachments(call,shared) {
  await checkBridge()
  const seed=call('Mac','seed',{large:true})
  const {id,key,hash}=seed
  const path=join(shared,'refshelf-pdf-'+hash)
  const first=path+'-0.part', last=path+'-1.part', manifest=path+'.json'
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
  const batches=()=>readdirSync(shared).filter(name=>name.startsWith('refshelf-library-')).length
  const resolve=open=>mergeLibrary(open).resolve([])
  const preview=(host,empty=false)=>call(host,'transfer',{empty}).open
  const progress=(open,direction,done)=>{
    const [job]=open.pdfs.jobs
    assert.equal(open.pdfs.jobs.length,1)
    assert.deepEqual(job,{id,key,direction,size:job.size,done})
    if (direction==='waiting') assert.equal(job.size,0)
    else assert.ok(job.size>block && job.size<2*block)
    return job.size
  }
  const pending=(snapshot,missing)=>{
    assert.equal(snapshot.librarySync.pending,0)
    assert.equal(snapshot.librarySync.missing,missing)
    const [paper]=snapshot.papers
    assert.equal(snapshot.papers.length,1)
    assert.equal(!!paper.pendingPDF,!!missing)
    assert.equal(paper.key,key)
    if (missing) assert.equal(paper.pages,0)
  }
  function complete(paper) {
    for (const k of ['id','key','hash','pages','marks']) assert.deepEqual(paper[k],seed[k],k)
    assert.equal(paper.pages,2)
    assert.equal(paper.marks[0].segments[0].page,2)
  }

  const initial=preview('Mac')
  const size=progress(initial,'upload',0)
  assert.equal(initial.pdfs.sameVolume,true)
  assert.ok(initial.pdfs.localFree>0 && initial.pdfs.sharedFree>0)
  call('Mac','transfer',{commit:resolve(initial)},true)
  assert.deepEqual(readdirSync(shared),[])
  const plain=call('Mac','library')
  assert.equal(plain.pdfs,undefined)
  assert.equal(call('Mac','library',{commit:resolve(plain)}).published,true)
  const waiting=preview('Mac',true)
  progress(waiting,'waiting',0)
  pending(call('Mac','transfer',{empty:true,commit:resolve(waiting)}).snapshot,1)
  assert.equal(batches(),1)
  assert.equal(readdirSync(shared).length,1)
  console.log('隔离库 · 未传完拒绝提交，未勾选只发题录，等待原件不阻塞接收')

  const partial=call('Mac','transfer',{up:[id]})
  assert.deepEqual(partial.steps,[{done:block,complete:false}])
  assert.equal(readdirSync(shared).length,2)
  const saved=statSync(first)
  assert.equal(saved.size,block)
  const restart=preview('Windows')
  assert.equal(restart.pdfs.sameVolume,true)
  progress(restart,'upload',block)
  // The backup predates the Mac correction, so first pairing needs one explicit choice.
  const pair=mergeLibrary(restart)
  assert.equal(pair.conflicts.length,1)
  assert.match(pair.conflicts[0].label,/校对/)
  const uploaded=call('Windows','transfer',{up:[id],commit:pair.resolve(['remote'])})
  assert.deepEqual(uploaded.steps,[{done:size,complete:true}])
  assert.equal(uploaded.result.published,false)
  const bytes=[readFileSync(first),readFileSync(last)]
  assert.equal(sha(Buffer.concat(bytes)),hash)
  assert.deepEqual(JSON.parse(readFileSync(manifest)),{schema:1,hash,size,chunks:bytes.map(sha)})
  assert.deepEqual(preview('Mac').pdfs.jobs,[])
  assert.deepEqual(preview('Windows').pdfs.jobs,[])
  console.log('Swift → Rust · 首块中断，跨进程从 '+block+' 续发至 '+size+'，清单、分块与整件 SHA-256 一致，无重复上传')

  const incoming=preview('Mac',true)
  progress(incoming,'download',0)
  assert.equal(incoming.remote.length,0)
  const args={empty:true,commit:resolve(incoming),down:[id]}
  const one=call('Mac','transfer',args)
  assert.deepEqual(one.steps,[{done:block,complete:false}])
  pending(one.snapshot,1)
  const damaged=Buffer.from(bytes[1])
  damaged[0]^=1
  writeFileSync(last,damaged)
  call('Mac','transfer',args,true)
  pending(call('Mac','snapshot',{empty:true}),1)
  progress(preview('Mac',true),'download',block)
  const repair=call('Windows','transfer',{up:[id]})
  progress(repair.open,'upload',block)
  assert.deepEqual(repair.steps,[{done:size,complete:true}])
  assert.equal(statSync(first).ino,saved.ino)
  assert.equal(statSync(first).mtimeMs,saved.mtimeMs)
  const target=join(shared,'..','Empty','files',id+'.pdf')
  const original=Buffer.concat(bytes)
  writeFileSync(target,Buffer.concat([bytes[0],damaged]),{flag:'wx'})
  call('Mac','transfer',args,true)
  assert.deepEqual(readFileSync(target),Buffer.concat([bytes[0],damaged]))
  pending(call('Mac','snapshot',{empty:true}),1)
  // Reconstruct a crash after exclusive file publication, before the DB commit.
  writeFileSync(target,original)
  const existing=statSync(target)
  const restored=call('Mac','transfer',args)
  progress(restored.open,'download',size)
  assert.equal(statSync(target).ino,existing.ino)
  assert.deepEqual(restored.steps,[{done:size,complete:true}])
  pending(restored.snapshot,0)
  assert.deepEqual(preview('Mac',true).pdfs.jobs,[])
  console.log('Rust → Swift · 零题录变更补件，同长坏块被拒，源端仅修坏块，接收端保留首块并恢复')
  const good=readFileSync(manifest)
  writeFileSync(manifest,'{')
  const bad=preview('Mac')
  assert.deepEqual(bad.pdfs.blocked,[key])
  assert.deepEqual(bad.pdfs.jobs,[])
  assert.equal(readFileSync(manifest,'utf8'),'{')
  writeFileSync(manifest,good)
  console.log('恢复 · 已有异版未覆盖，归档后未提交的同版原件原位恢复，非法清单按引用键隔离')
  const pdfium=!!process.env.REFSHELF_ENGINE_DIR
  if (pdfium) {
    const win=preview('Windows',true)
    progress(win,'download',0)
    const receive=call('Windows','transfer',{empty:true,commit:resolve(win),down:[id,id]})
    assert.deepEqual(receive.steps,[{done:block,complete:false},{done:size,complete:true}])
    pending(receive.snapshot,0)
    assert.deepEqual(preview('Windows',true).pdfs.jobs,[])
  }
  assert.equal(batches(),1)
  // A restored article must be eligible in this very sync, even with a trashed peer baseline.
  const version=call('Mac','version',{id})
  call('Mac','change',{id:version.id,patch:{trashed:true}})
  const trash=call('Mac','library')
  call('Mac','library',{commit:resolve(trash)})
  assert.deepEqual(preview('Mac').pdfs.jobs,[])
  call('Mac','change',{id:version.id,patch:{trashed:false}})
  const recovered=preview('Mac')
  assert.deepEqual(recovered.pdfs.jobs.map(j=>[j.id,j.direction]),[[version.id,'upload']])
  assert.equal(resolve(recovered).items.find(p=>p.id===version.id).trashed,false)
  console.log('回收站 · 已删除项不传，本机恢复后同轮出现原件上传任务')
  renameSync(shared,shared+'-offline')
  const offline=call('Mac','offline',{empty:true,id})
  assert.equal(offline.hash,hash)
  assert.equal(offline.pages,2)
  complete(offline.paper)
  assert.deepEqual(offline.corrections,[{page:1,text:'The effect did not exceed fifteen percent.'}])
  pending(call('Mac','snapshot',{empty:true}),0)
  console.log('离线 · PDFKit 两页可读，原键、摘要、跨页标注、索引重建后人工校对保留，无待传回声')
  if (pdfium) {
    complete(call('Windows','read',{empty:true,id}))
    console.log('Windows Rust 核心 · 宿主 PDFium 解析与归档，离线重开原键和跨页批注一致，无待传回声')
  } else console.log('未设置 REFSHELF_ENGINE_DIR，跳过宿主 PDFium 接收检查')
}
