import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {mergeMarks, resolveMarks} from '../web/sync.ts'

const original = {id:'m',hash:'abc',page:1,text:'A',boxes:[],note:'base',translation:'',
  segments:[{page:2, text:'B', boxes:[[0.1,0.1,0.3,0.2]]}]}
const edited = {...original,note:'edit'}
const translated = {...original,translation:'译文',segments:[{boxes:[[0.1,0.1,0.3,0.2]],text:'B',page:2}]}
const addition = {...original,id:'another'}
const merged = mergeMarks([original],[edited,addition],[translated])
assert.deepEqual(resolveMarks(merged,[]), [{...edited,translation:'译文'},addition])
assert.deepEqual(resolveMarks(mergeMarks([original],[],[original]),[]), [])
const removed = mergeMarks([original],[],[edited])
assert.equal(removed.conflicts.length,1)
assert.throws(()=>resolveMarks(removed,[]))
assert.deepEqual(resolveMarks(removed,['local']),[])
assert.deepEqual(resolveMarks(removed,['remote']),[edited])
assert.throws(()=>resolveMarks(removed,['both']))
assert.equal(mergeMarks([], [edited], [original]).conflicts.length,1)
const conflict = mergeMarks([original],[edited],[{...translated,note:'other'}])
assert.equal(conflict.conflicts.length,1)
assert.deepEqual(resolveMarks(conflict,['local']),[{...edited,translation:'译文'}])
assert.deepEqual(resolveMarks(conflict,['remote']),[{...translated,note:'other'}])
const both = resolveMarks(conflict,['both'])
assert.deepEqual(both.map(m=>m.note),['edit','other'])
assert.notEqual(both[0].id,both[1].id)
console.log('单篇合并通过 · 并行编辑、独立新增、跨页定位、首轮冲突、保留双方和删除冲突')
if (process.argv[2] === '--merge') process.exit(0)

const work = process.argv[2]
const artifacts = readFileSync(join(work,'cargo.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
const test = artifacts.find(row=>row.target?.name==='sync' && row.executable)?.executable
assert.ok(test,'缺少 Rust 同步测试程序')
const shared = join(work,'shared'), response = join(work,'response.json')
function call(host, op, args = {}, expectError = false) {
  rmSync(response,{force:true})
  writeFileSync(join(work,'request.json'), JSON.stringify({op,...args}))
  if (host==='Mac') execFileSync(join(work,'check'),[work])
  else execFileSync(test,['--exact','exchange'],{env:{...process.env,REFSHELF_SYNC_CHECK:work}})
  assert.ok(existsSync(response), host+' 未执行 '+op)
  const result = JSON.parse(readFileSync(response,'utf8'))
  assert.equal(!!result.error,expectError,host+' '+op+' · '+(result.error || '错误未被拒绝'))
  return result
}

if (process.argv[3]==='webdav-sync') {
  const {checkDAV} = await import('./webdav-check.mjs')
  await checkDAV(call,work)
  process.exit(0)
}

if (process.argv[3]==='attachment-sync') {
  const {checkAttachments} = await import('./attachment-check.mjs')
  await checkAttachments(call, shared)
  process.exit(0)
}

if (process.argv[3]==='library-sync') {
  const {checkLibrary} = await import('./library-sync-check.mjs')
  checkLibrary(call, shared)
  process.exit(0)
}

const seed = call('Mac','seed')
const mark = seed.marks[0]
assert.ok(mark.boxes.length && mark.segments[0].page===2 && mark.segments[0].boxes.length)
function sync(host, choices=[]) {
  const {paper,base,remote} = call(host,'sync')
  const merge = mergeMarks(base,paper.marks,remote)
  assert.equal(merge.conflicts.length,choices.length)
  const marks = resolveMarks(merge,choices)
  const result = call(host,'sync',{marks})
  assert.deepEqual(result.paper.marks,marks)
  assert.equal(result.paper.version,paper.version+Number(result.changed))
  return result
}
function checkCopies(notes) {
  for (const host of ['Mac','Windows']) {
    const paper = call(host,'read')
    for (const key of ['id','key','hash','title','pages']) assert.equal(paper[key],seed[key])
    assert.deepEqual(paper.marks.map(m=>m.note),notes)
    for (const m of paper.marks) {
      for (const key of ['hash','page','text','boxes','segments']) assert.deepEqual(m[key],mark[key])
      assert.equal(m.translation,'译文')
    }
  }
}
assert.equal(sync('Mac').published,true)
assert.equal(sync('Windows').published,false)
call('Mac','edit',{note:'offline'})
call('Windows','edit',{translation:'译文'})
sync('Mac')
sync('Windows')
sync('Mac')
checkCopies(['offline'])
call('Mac','edit',{note:'甲'})
call('Windows','edit',{note:'乙'})
sync('Mac')
sync('Windows',['both'])
sync('Mac')
checkCopies(['乙','甲'])
const files = readdirSync(shared).sort()
assert.equal(files.length,5)
const repeat = sync('Windows')
assert.equal(repeat.published || repeat.changed,false)
assert.deepEqual(readdirSync(shared).sort(),files)
const head = join(shared,files.at(-1))
const bytes = readFileSync(head)
const row = JSON.parse(bytes)
assert.deepEqual(Object.keys(row).sort(),['hash','id','key','marks','parent','revision','schema'])
assert.equal(row.revision,5)
assert.equal(row.parent.length,64)
console.log('Swift ↔ Rust · 重开后收到离线修改，原键、译文、两页定位和两份冲突笔记均保留，重试无新增')
call('Windows','stale',{},true)
assert.equal(call('Windows','read').marks[0].note,'newer')
assert.deepEqual(readdirSync(shared).sort(),files)
assert.deepEqual(readFileSync(head),bytes)
const before = call('Mac','read')
writeFileSync(head,Buffer.concat([bytes,Buffer.from(' ')]))
call('Mac','sync',{},true)
assert.deepEqual(call('Mac','read'),before)
console.log('过期写入和已同步历史被修改时均拒绝，工作副本仍可读')
writeFileSync(head,bytes)
const rejected = call('Mac','replacePDF',{marks:[]},true)
assert.match(rejected.error,/附件已被替换/)
assert.deepEqual(readdirSync(shared).sort(),files)
assert.deepEqual(call('Mac','read'),before)
console.log('原件被替换且修改时间不变时拒绝提交')
