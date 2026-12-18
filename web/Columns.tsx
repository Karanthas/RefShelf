import { useEffect, useState, type PointerEvent, type ReactNode } from 'react'
import { Menu } from 'glisse'
import { Icon } from './Icons'
import { labels } from './fields'
import type { Hit, Paper } from './native'

const columns = {title:labels.title, authors:labels.authors, year:labels.year, journal:labels.journal, doi:'DOI', key:'引用键', created:'添加时间'}
type Column = keyof typeof columns
const main:Column[]=['title','authors','year','journal']
const optional:Column[]=['doi','key','created']
const widths = {title:180, authors:118, year:72, journal:138, doi:150, key:120, created:106}
const prefKey = 'refshelf.table'
const defaults = {sort:'created' as Column, desc:true, extra:[] as Column[], widths:{} as Partial<typeof widths>}
function preferences() {
  try {
    const data = JSON.parse(localStorage.getItem(prefKey) || 'null')
    if (data && Object.hasOwn(columns,data.sort) && Array.isArray(data.extra) && data.widths) return {...defaults,...data} as typeof defaults
  } catch {}
  return defaults
}
const first = (authors:string) => authors.split(/[;；]/,1)[0].trim()
function compare(a:Paper,b:Paper,key:Column,desc:boolean) {
  const value = (p:Paper) => key==='authors'?first(p.authors):key==='year'?Number(p.year)||0:p[key]
  const left=value(a), right=value(b)
  if (!left || !right) return Number(!left)-Number(!right)
  return (desc?-1:1)*(typeof left==='number'?left-Number(right):left.localeCompare(String(right),'zh-Hans'))
}
function cell(p:Paper,key:Column) {
  if (key==='created') return new Date(p.created*1000).toLocaleDateString('zh-CN')
  if (key==='authors' && /[;；]/.test(p.authors)) {
    const name=first(p.authors)
    return name.split(',')[0].trim().split(/\s+/).at(-1)+' 等'
  }
  return p[key]||'—'
}
export function useColumns() {
  const [prefs,set] = useState(preferences)
  useEffect(()=>{try {localStorage.setItem(prefKey,JSON.stringify(prefs))} catch {}},[prefs])
  const keys = [...main,...optional.filter(key=>prefs.extra.includes(key))]
  const template = ['46px',...keys.map(key=>key==='title' && !prefs.widths.title?'minmax(180px,1fr)':(prefs.widths[key]||widths[key])+'px'),'36px'].join(' ')
  const change = (key:Column,width?:number) => set(old=>({...old,widths:{...old.widths,[key]:width}}))
  function resize(e:PointerEvent<HTMLSpanElement>,key:Column) {
    e.preventDefault()
    const target=e.currentTarget, start=e.clientX, width=target.parentElement!.getBoundingClientRect().width
    target.setPointerCapture(e.pointerId)
    target.onpointermove=event=>change(key,Math.max(64,Math.min(1200,Math.round(width+event.clientX-start))))
    target.onlostpointercapture=()=>{target.onpointermove=null}
  }
  const sort = (key:Column) => set({...prefs,sort:key,desc:prefs.sort===key?!prefs.desc:key==='year'||key==='created'})
  const reset=()=>set({...prefs,sort:'created',desc:true})
  const menu=<Menu aria-label="排序与列" title="排序与列" align="start" icon={<Icon name="columns"/>} items={[
    {label:'最近添加',icon:prefs.sort==='created'&&prefs.desc?<Icon name="check"/>:undefined,onSelect:reset},
    ...main.map(key=>({label:columns[key],icon:prefs.sort===key?<Icon name="sort"/>:undefined,onSelect:()=>sort(key)})),
    'separator',
    ...optional.map(key=>({label:columns[key],icon:prefs.extra.includes(key)?<Icon name="check"/>:undefined,
      onSelect:()=>set({...prefs,extra:prefs.extra.includes(key)?prefs.extra.filter(k=>k!==key):[...prefs.extra,key]})})),
    {label:'还原列宽',onSelect:()=>set({...prefs,widths:{}})}
  ]}/>
  const header=<div className="column-head" role="row" style={{gridTemplateColumns:template}}>
    <span role="columnheader" aria-label="选择与收藏"/>
    {keys.map(key=><div key={key} role="columnheader" aria-sort={prefs.sort!==key?'none':prefs.desc?'descending':'ascending'}>
      <button onClick={()=>sort(key)}>{columns[key]}{prefs.sort===key&&<Icon name="down" size={13}/>}</button>
      <span role="separator" tabIndex={0} aria-orientation="vertical" aria-label={'调整'+columns[key]+'列宽'}
        onPointerDown={e=>resize(e,key)} onDoubleClick={()=>change(key)}
        onKeyDown={e=>{
          if (e.key==='Enter') change(key)
          if (['ArrowLeft','ArrowRight'].includes(e.key)) {
            e.preventDefault()
            change(key,Math.max(64,e.currentTarget.parentElement!.offsetWidth+(e.key==='ArrowLeft'?-12:12)))
          }
        }}/>
    </div>)}
    <span role="columnheader" aria-label="题录状态"/>
  </div>
  function cells(p:Paper,hit:Hit|undefined,locate:()=>void,status:ReactNode) {
    return <>
      {keys.map(key=><div key={key} role="cell" className={'col-'+key} title={key==='created'?cell(p,key):String(p[key]||'')}>
        <span>{cell(p,key)}</span>
        {key==='title' && hit && <button className="excerpt" onClick={locate}><b>{hit.ocr?'OCR · ':''}第 {hit.page} 页</b> {hit.text}</button>}
      </div>)}
      <div className="status-cell" role="cell">{status}</div>
    </>
  }
  return {prefs,menu,header,cells,template,compare:(a:Paper,b:Paper)=>compare(a,b,prefs.sort,prefs.desc)}
}
