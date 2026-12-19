import type {PDFPlan} from './transfer'
import {fields, labels, sourceName} from './fields.ts'
import type {Box, Field, Paper} from './native'
import {mergeMarks, resolveMarks, type Choice, type Merge} from './sync.ts'

type Correction = {page:number; box:Box; raw:string; text:string}
type Item = Omit<Paper, 'version'|'related'|'mergedInto'|'aliases'|'drafts'|'canUndoImport'|'pendingPDF'> & {
  merge?: {target:string; operation:string}
  corrections?: Correction[]
  relatedID?: string
  referenceID?: string
  format?: string
}
export type LibrarySession = {
  ticket:string; first:boolean; creating:boolean; pdfs?:PDFPlan
  base:Item[]; local:Item[]; remote:Item[]
  localProjects:string[]; remoteProjects:string[]
}
type Conflict = {
  key:string; label:string
  values?: [string,string]
  mark?: Merge['conflicts'][number]
}
const byID = (items:Item[]) => new Map(items.map(item=>[item.id,item]))

// JSON object order differs between the two native encoders.
function equal(a:unknown, b:unknown): boolean {
  if (a===b) return true
  if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false
  return Object.keys(a).length===Object.keys(b).length &&
    Object.keys(a).every(k=>Object.hasOwn(b,k) && equal(Reflect.get(a,k),Reflect.get(b,k)))
}
function members(base:string[]=[], local:string[]=[], remote:string[]=[]) {
  const before=new Set(base), here=new Set(local), there=new Set(remote)
  return [...new Set([...remote,...local])].filter(v=>!before.has(v) || (here.has(v)&&there.has(v)))
}
const relatedFields = {
  origin:'收录来源', format:'收录格式', url:'网页', pdfURL:'PDF 链接', originalKey:'原引用键', relatedID:'相关文献', referenceID:'来源记录',
  merge:'合并至', favorite:'收藏', confirmed:'已确认', needsReview:'待核对',
}
const fieldValue = (p:Item|undefined,f:Field) => [p?.[f],p?.fieldSources?.[f],p?.evidence?.[f]] as const
const describe = (v:unknown) => v===true?'是':v===false?'否':!v?'无':typeof v==='object'?String(Reflect.get(v,'target')):String(v)
const corrections = (p?:Item) => new Map(p?.corrections?.map(c=>[JSON.stringify([c.page,c.box,c.raw]),c]))

export function mergeLibrary(session:LibrarySession) {
  const base=byID(session.base), local=byID(session.local), remote=byID(session.remote)
  const ids = [...new Set([...remote.keys(),...local.keys()])]
  const keys = new Map<string,string>()
  for (const item of [...session.local,...session.remote]) {
    if (keys.has(item.key) && keys.get(item.key)!==item.id) throw new Error('引用键冲突 · '+item.key)
    keys.set(item.key,item.id)
  }
  if (session.first && local.size && remote.size && !session.local.some(p=>remote.has(p.id)))
    throw new Error('没有共同文献，请选择同源库或空库')
  const projects=[...new Set([...session.remoteProjects,...session.localProjects])]
  const incoming=new Set(session.remoteProjects)
  const pushProjects=session.localProjects.filter(p=>!incoming.has(p))
  const conflicts:Conflict[]=[]
  const upload=session.local.filter(p=>!equal(base.get(p.id),p) && !equal(remote.get(p.id),p)).length
  const download=session.remote.filter(p=>!equal(base.get(p.id),p) && !equal(local.get(p.id),p)).length

  function combine(choices?:Choice[]) {
    let n=0
    const items=ids.map(id=>{
      const l=local.get(id), r=remote.get(id), b=base.get(id)
      if (b && (!l || !r)) throw new Error('同步基线与本机记录不一致')
      if (!l) return r!
      if (!r) return l
      if (l.key!==r.key || (l.hash && r.hash && (l.hash!==r.hash || l.pages!==r.pages)) ||
        (b?.hash && (b.hash!==l.hash || b.hash!==r.hash))) throw new Error('引用键或附件版本不一致 · '+l.key)
      if (equal(l,r) || equal(b,l)) return r
      if (equal(b,r)) return l
      function select(conflict:Omit<Conflict,'key'>):Choice {
        if (!choices) { conflicts.push({key:l!.key,...conflict}); return 'local' }
        const side=choices[n++]
        if (side==='local' || side==='remote' || (side==='both' && conflict.mark?.local && conflict.mark.remote)) return side
        throw new Error('请先核对所有冲突')
      }
      function choose<T>(label:string, before:T, left:T, right:T, display:(x:T)=>string=describe):T {
        if (equal(left,right) || (b && equal(left,before))) return right
        if (b && equal(right,before)) return left
        return select({label,values:[display(left),display(right)]})==='local'?left:right
      }
      // Start with the remote representation, so unchanged optional fields stay absent.
      const out={...r}
      if (!r.hash && l.hash) {out.hash=l.hash; out.pages=l.pages}
      for (const f of fields) {
        const [value,source,evidence]=choose(labels[f],fieldValue(b,f),fieldValue(l,f),fieldValue(r,f),
          ([value,source,e])=>[value||'空值',source && sourceName(source),e && [e.page+' 页',e.box?.join(', ')].filter(Boolean).join(' · ')].filter(Boolean).join('\n'))
        if (value===undefined) delete out[f]
        else out[f]=value
        for (const [name,v] of [['fieldSources',source],['evidence',evidence]] as const) {
          if (equal(out[name]?.[f],v)) continue
          const map:Partial<Record<Field,unknown>>={...out[name]}
          if (v===undefined) delete map[f]
          else Object.assign(map,{[f]:v})
          Object.assign(out,{[name]:map})
        }
      }
      for (const f of Object.keys(relatedFields) as (keyof typeof relatedFields)[]) {
        const value=choose(relatedFields[f],b?.[f],l[f],r[f])
        if (value===undefined) delete out[f]
        else Object.assign(out,{[f]:value})
      }
      // Confirmation only covers the exact metadata that was reviewed on one device.
      if (out.confirmed && ![l,r].some(p=>p.confirmed && fields.every(f=>equal(fieldValue(p,f),fieldValue(out,f))))) {
        out.confirmed=false
        out.needsReview=true
      }
      for (const f of ['tags','projects','versions','otherURLs','otherPDFURLs'] as const) {
        if (l[f] || r[f] || b?.[f]) out[f]=members(b?.[f],l[f],r[f])
      }
      const marks=mergeMarks(b?.marks??[],l.marks,r.marks,!b)
      out.marks=resolveMarks(marks,marks.conflicts.map(mark=>select({label:'批注',mark})))
      const old=corrections(b), here=corrections(l), there=corrections(r)
      const edits:Correction[]=[]
      for (const key of new Set([...there.keys(),...here.keys()])) {
        const c=here.get(key)??there.get(key)!
        const edit=choose('校对 · 第 '+c.page+' 页 · '+c.raw,old.get(key),here.get(key),there.get(key),v=>v?.text??'已移除')
        if (edit) edits.push(edit)
      }
      if (edits.length) out.corrections=edits
      else delete out.corrections
      // A delete raced with an edit. Whichever location wins, retain the edited content.
      if (l.trashed!==r.trashed) {
        const location=(p:Item)=>[p.trashed?'回收站':'文献库',out.title].join('\n')
        out.trashed=select({label:'文献位置 · 保留修改',values:[location(l),location(r)]})==='local'?l.trashed:r.trashed
      }
      return out
    })
    const push=items.filter(p=>!equal(p,remote.get(p.id))).map(p=>p.id)
    return {items,projects,push,pushProjects}
  }
  const initial=combine()
  return {conflicts,upload,download,resolve:(choices:Choice[])=>conflicts.length?combine(choices):initial}
}
