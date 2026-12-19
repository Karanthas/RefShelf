import { normalizeIdentifier } from '../windows/metadata.js'
import type { Candidate, Field, Paper } from './native'

export const labels = {
  title: '题名', authors: '作者', year: '年份', journal: '期刊 / 会议',
  doi: 'DOI', arxiv: 'arXiv ID', pmid: 'PMID',
}
export const fields = Object.keys(labels) as Field[]
export const sourceName = (value:string) => ({
  manual:'手动', cleared:'手动清空', filename:'文件名', ocr:'OCR', bib:'BibTeX', ris:'RIS', web:'网页',
  'pdf.xmp':'XMP',
} as Record<string,string>)[value] ?? (value.startsWith('pdf.page') ? 'PDF' : value.startsWith('pdf.') ? 'PDF 属性' : value)
const providers = {arxiv:'arXiv', doi:'Crossref', pmid:'PubMed'}
export function identifier(p: Paper) {
  for (const provider of ['arxiv','doi','pmid'] as const) {
    const id: string = normalizeIdentifier(p[provider] ?? '', provider)
    if (id && id.length <= 512) return {provider, identifier:id, source:providers[provider]}
  }
}
export function missing(p: Paper, field: Field) {
  if (p.fieldSources?.[field] === 'cleared' || (field === 'journal' && p.arxiv)) return false
  return isPlaceholder(p,field) || !p[field]?.trim()
}
const isPlaceholder = (p:Paper, field:Field) => field === 'title' && p.fieldSources?.title === 'filename'
export const incomplete = (p:Paper) => (['title','authors','year','journal'] as const).some(key=>missing(p,key))
export const canFill = (p:Paper, field:Field) => !p.confirmed && !['manual','cleared'].includes(p.fieldSources?.[field] || '') &&
  (!p[field]?.trim() || isPlaceholder(p,field))

const comparable = (v = '') => v.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
const surname = (names = '') => comparable(names.split(/[;；]/)[0].split(',')[0].trim().split(/\s+/).at(-1))
export function onlineCandidates(p:Paper, found:Partial<Paper>):Candidate[] {
  const wanted = identifier(p)!
  const returned = normalizeIdentifier(found[wanted.provider] ?? '', wanted.provider)
  const version = wanted.provider === 'arxiv' && !/v\d+$/.test(wanted.identifier)
  if (!returned || (version ? returned.replace(/v\d+$/, '') : returned) !== wanted.identifier)
    throw new Error('返回的标识符不匹配')
  const a = comparable(p.title), b = comparable(found.title)
  const reliable = !!b && (isPlaceholder(p,'title') || !a || a.includes(b) || b.includes(a)) &&
    (!p.authors || !found.authors || surname(p.authors) === surname(found.authors)) &&
    (!p.arxiv || !found.arxiv || !/v\d+$/i.test(p.arxiv) || p.arxiv.toLowerCase() === found.arxiv.toLowerCase())
  return fields.flatMap(field => {
    const value = found[field]?.trim()
    return value ? [{field, value, source:wanted.source, reliable}] : []
  })
}

export type Choice = Candidate & {checked:boolean}
export function choices(p:Paper, candidates:Candidate[]):Choice[] {
  return candidates.filter(c=>c.value.trim() && c.value.trim() !== (p[c.field] ?? '').trim())
    .map(c=>({...c,checked:c.reliable && canFill(p,c.field) && !candidates.some(other=>other.field===c.field && other.value!==c.value)}))
}
export function changes(p:Paper, items:Choice[]) {
  const fields: Partial<Record<Field,string>> = {}, fieldSources:Paper['fieldSources']={}, evidence:Paper['evidence']={}
  for (const item of items) if (item.checked) {
    fields[item.field] = item.value.trim()
    fieldSources[item.field] = item.source
    if (item.evidence) evidence[item.field] = item.evidence
  }
  return {id:p.id,hash:p.hash,version:p.version,fields,fieldSources,evidence}
}
