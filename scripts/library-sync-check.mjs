import assert from 'node:assert/strict'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {mergeLibrary} from '../web/librarySync.ts'

const m={id:'m',page:1,boxes:[],text:'Extract',note:'A',translation:'',hash:'h'}
const b={id:'i',key:'k',created:0,hash:'h',pages:2,title:'Publication',year:'2008',authors:'',journal:'',doi:'',favorite:false,trashed:false,tags:['old'],projects:['P'],versions:['v1'],fieldSources:{year:'pdf.subject'},marks:[m]}
const rev=(x={},y={},base=[b])=>({local:[{...b,...x}],remote:[{...b,...y}],base,localProjects:[],remoteProjects:[],first:!base.length})
const a=mergeLibrary(rev({year:'',fieldSources:{year:'cleared'},tags:['x']},{versions:['v1','v2'],favorite:true,tags:['old','y'],marks:[{...m,translation:'摘录'}]}))
assert.equal(a.conflicts.length,0)
const applied=a.resolve([]).items[0]
assert.equal(applied.year,'')
assert.equal(applied.fieldSources.year,'cleared')
assert.deepEqual(applied.tags.slice().sort(),['x','y'])
assert.deepEqual(applied.versions,['v1','v2'])
assert.equal(applied.marks[0].translation,'摘录')
assert.equal(applied.favorite,true)
const c=mergeLibrary(rev({trashed:true},{title:'Revised'}))
assert.equal(c.conflicts.length,1)
assert.throws(()=>c.resolve([]))
for (const side of ['local','remote']) {
 const result=c.resolve([side]).items[0]
 assert.equal(result.title,'Revised')
 assert.equal(result.trashed,side==='local')
}
const collision=mergeLibrary(rev({marks:[{...m,note:'B'}]},{marks:[{...m,note:'C'}]}))
const pair=collision.resolve(['both']).items[0].marks
assert.deepEqual(pair.map(m=>m.note),['B','C'])
assert.notEqual(pair[0].id,pair[1].id)
const conflict=mergeLibrary(rev({year:'2004',fieldSources:{year:'manual'}},{year:'2003',fieldSources:{year:'web'}}))
assert.equal(conflict.resolve(['remote']).items[0].fieldSources.year,'web')
assert.deepEqual(mergeLibrary(rev()).resolve([]).push,[])
assert.equal(mergeLibrary(rev({}, {year:'2006'},[])).conflicts.length,1)
console.log('合并通过 · 独立编辑、来源与人工清空、版本、删除与修改、同一笔记、首次分歧和重复接收')
const oldCopy=mergeLibrary(rev({marks:[]},{},[]))
assert.equal(oldCopy.conflicts.length,1)
assert.deepEqual(oldCopy.resolve(['local']).items[0].marks,[])
assert.deepEqual(oldCopy.resolve(['remote']).items[0].marks,[m])
const confirmBase={...b,confirmed:false,needsReview:true}
const review=mergeLibrary(rev({confirmed:true,needsReview:false},
  {title:'New evidence',confirmed:false,needsReview:true},[confirmBase])).resolve([]).items[0]
assert.equal(review.confirmed,false,'确认旧题录不能替另一端的新题名背书')
assert.equal(review.needsReview,true)
const corrected={page:1,box:[0,0,0.1,0.2],raw:'R',text:'R1'}
const alias={target:'other',operation:'op'}
const revision=mergeLibrary(rev({merge:alias,corrections:[corrected]},{favorite:true}))
const paper=revision.resolve([]).items[0]
assert.deepEqual(paper.merge,alias)
assert.deepEqual(paper.corrections,[corrected])
const bothEdited=mergeLibrary(rev({corrections:[corrected]},{corrections:[{...corrected,text:'R2'}]}))
assert.equal(bothEdited.resolve(['remote']).items[0].corrections[0].text,'R2')
assert.throws(()=>mergeLibrary(rev({key:'changed'})),/引用键/)
assert.throws(()=>mergeLibrary(rev({id:'other',key:'other'},{},[])),/共同文献/)

export function checkLibrary(call,shared) {
  const seed=call('Mac','seed')
  const {id,key}=seed
  const files=()=>readdirSync(shared).filter(f=>f.startsWith('refshelf-library-')).sort()
  const latest=()=>join(shared,'refshelf-library-'+files().length+'.json')
  const batch=()=>JSON.parse(readFileSync(latest(),'utf8'))
  const find=(snapshot,uid=id)=>snapshot.papers.find(p=>p.id===uid)
  function sync(host,choices=[],args={}) {
    const session=call(host,'library',args)
    const plan=mergeLibrary(session)
    assert.equal(plan.conflicts.length,choices.length,JSON.stringify(plan.conflicts))
    const commit=plan.resolve(choices)
    const before=files().length
    const result=call(host,'library',{...args,commit})
    assert.equal(files().length,before+Number(result.published))
    assert.equal(result.snapshot.librarySync.pending,0)
    assert.equal(result.snapshot.librarySync.paired,true)
    return result
  }
  assert.equal(sync('Mac').published,true)
  const initial=batch()
  assert.equal(initial.items.length,1)
  assert.equal(initial.items[0].key,key)
  assert.equal(initial.items[0].id,id)
  for (const k of ['fieldRevisions','source','version','drafts','libraryID']) assert.ok(!(k in initial.items[0]))
  assert.equal(sync('Windows').published,false)
  const {batch:undo,results}=call('Mac','metadata',{id})
  assert.ok(undo,JSON.stringify(results))
  const next=call('Mac','version',{id})
  assert.notEqual(next.key,key)
  call('Windows','change',{id,project:'阅读',patch:{tags:['离线'],projects:['阅读'],favorite:true}})
  assert.ok(call('Windows','snapshot').librarySync.pending)
  sync('Mac')
  const windows=sync('Windows').snapshot
  const original=find(windows)
  assert.equal(original.journal,'Mac Journal')
  assert.equal(original.fieldSources.journal,'Crossref')
  assert.ok(original.versions.includes(next.id))
  assert.equal(original.key,key)
  assert.equal(find(windows,next.id).key,next.key)
  assert.equal(find(windows,next.id).pendingPDF,true)
  assert.equal(find(windows,next.id).pages,0)
  assert.equal(windows.librarySync.missing,1)
  assert.deepEqual(batch().items.map(p=>p.id),[id])
  const mac=sync('Mac').snapshot
  assert.equal(find(mac).favorite,true)
  assert.deepEqual(find(mac).projects,['阅读'])
  assert.deepEqual(find(mac).tags,['离线'])
  assert.deepEqual(find(mac).marks,seed.marks)
  assert.equal(find(mac,next.id).hash,next.hash)
  const undone=call('Mac','undo',{id,batch:undo})
  assert.equal(undone.results[0].status,'saved',JSON.stringify(undone))
  sync('Mac')
  const received=sync('Windows')
  assert.equal(find(received.snapshot).journal,seed.journal)
  assert.equal(received.published,false)
  console.log('Swift ↔ Rust · 首次配对、离线项目与收藏、两把键、版本关系、字段来源与真实批次撤销通过')
  call('Windows','change',{id,patch:{trashed:true}})
  call('Mac','change',{id,patch:{title:'修改后标题'}})
  sync('Windows')
  const kept=sync('Mac',['remote']).snapshot
  assert.equal(find(kept).trashed,true)
  assert.equal(find(kept).title,'修改后标题')
  const inTrash=find(sync('Windows').snapshot)
  assert.equal(inTrash.trashed,true)
  assert.equal(inTrash.title,'修改后标题')
  call('Windows','change',{id,patch:{trashed:false}})
  sync('Windows')
  const restored=find(sync('Mac').snapshot)
  assert.equal(restored.trashed,false)
  assert.equal(restored.title,'修改后标题')
  const again=sync('Mac')
  assert.equal(again.published,false)
  assert.equal(again.changed,0)
  assert.equal(find(again.snapshot).version,restored.version)
  console.log('删除与修改冲突保留新内容，恢复回传、无变更重试与仅传单项通过')

  const alias={id:next.id,target:id}
  call('Mac','alias',alias)
  sync('Mac')
  const linked=sync('Windows').snapshot
  assert.deepEqual(find(linked).aliases,[next.id])
  assert.equal(find(linked,next.id).mergedInto,id)
  call('Mac','alias',{...alias,remove:true})
  sync('Mac')
  const unlinked=sync('Windows').snapshot
  assert.equal(find(unlinked,next.id).mergedInto,undefined)
  assert.equal(find(unlinked,next.id).key,next.key)
  console.log('双端键别名建立和撤销后，原版本各自保留引用键')

  const empty={empty:true}
  call('Mac','empty')
  const copy=sync('Mac',[],empty)
  assert.equal(copy.published,false)
  assert.equal(copy.snapshot.librarySync.missing,2)
  assert.equal(find(copy.snapshot).pendingPDF,true)
  call('Mac','change',{...empty,id,patch:{tags:['未到附件']}})
  sync('Mac',[],empty)
  assert.deepEqual(batch().items[0].marks,seed.marks)
  assert.equal(batch().items[0].hash,seed.hash)
  call('Mac','attach',{...empty,id,revised:true},true)
  assert.equal(call('Mac','snapshot',empty).librarySync.missing,2)
  const attached=call('Mac','attach',{...empty,id})
  assert.equal(attached.hash,seed.hash)
  assert.deepEqual(attached.marks,seed.marks)
  assert.equal(call('Mac','snapshot',empty).librarySync.missing,1)
  console.log('空库接收、缺件题录编辑、拒绝错误 PDF、匹配原件后恢复跨页批注通过')

  const request=call('Mac','library')
  const commit=mergeLibrary(request).resolve([])
  const count=files().length
  call('Mac','library',{commit,interveningProject:'并发修改'},true)
  assert.equal(files().length,count)
  const pending=call('Mac','snapshot').librarySync.pending
  assert.ok(pending)
  const before=call('Mac','snapshot',empty)
  const path=latest(), bytes=readFileSync(path)
  writeFileSync(path,Buffer.concat([bytes,Buffer.from(' ')]))
  call('Mac','library',empty,true)
  writeFileSync(path,bytes)
  const after=call('Mac','snapshot',empty)
  assert.deepEqual(after.papers,before.papers)
  assert.deepEqual(after.librarySync,before.librarySync)
  assert.equal(call('Mac','snapshot').librarySync.pending,pending)
  assert.equal(find(call('Mac','snapshot')).title,'修改后标题')
  console.log('并发写入使旧票失效，已接收批次被改写时拒绝，待传和工作库仍保留')
  // A local project which the other host cannot read must never enter the shared history.
  const tooLong='项'.repeat(1001)
  call('Mac','change',{id,project:tooLong,patch:{favorite:false}},true)
  assert.equal(call('Mac','snapshot').librarySync.pending,pending)
  assert.equal(files().length,count)
  console.log('超出双端项目名称上限时不发布批次')
}
