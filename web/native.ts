export type Box = [number, number, number, number] // x,y,w,h normalized, top left, rotated crop box
export type Field = 'title' | 'authors' | 'year' | 'journal' | 'doi' | 'arxiv' | 'pmid'
export type Evidence = {page: number; box?: Box}
export type Candidate = {field: Field; value: string; source: string; reliable: boolean; evidence?: Evidence}
export interface Mark {
  id: string
  page: number
  hash: string
  text: string
  note: string
  translation: string
  boxes: Box[]
  segments?: {page: number; text: string; boxes: Box[]}[]
}
export interface Paper {
  id: string
  hash: string
  key: string
  title: string
  authors: string
  year: string
  doi: string
  journal: string
  tags: string[]
  projects: string[]
  marks: Mark[]
  favorite: boolean
  needsReview?: boolean
  confirmed?: boolean
  fieldSources?: Partial<Record<Field,string>>
  evidence?: Partial<Record<Field,Evidence>>
  versions?: string[]
  related?: string[]
  mergedInto?: string
  aliases?: string[]
  drafts?: {token:string;paper:Partial<Paper>}[]
  trashed: boolean
  created: number // epoch seconds
  version: number
  pages: number
  origin?: string
  url?: string
  pdfURL?: string
  otherURLs?: string[]
  otherPDFURLs?: string[]
  arxiv?: string
  pmid?: string
  originalKey?: string
  canUndoImport?: boolean
  pendingPDF?: boolean
}
export interface Reference {
  token: string
  format: 'ids'|'bib'|'ris'|'web'
  raw: string
  origin: string
  project?: string
  title?: string
  authors?: string
  year?: string
  journal?: string
  doi?: string
  arxiv?: string
  pmid?: string
  url?: string
  pdfURL?: string
  identifier?: string
  provider?: string
  key?: string
  originalKey?: string
  keyConflict?: boolean
  duplicate?: string
  related?: string
  differences?: string[]
  missing?: string[]
  error?: string
  pending?: boolean
}
export interface Library {
  libraryID: string
  librarySync?: {paired:boolean; pending:number; missing:number}
  agentEnabled?: boolean
  undoBatch?: string
  name: string
  papers: Paper[]
  projects: string[]
  pending?: Reference[]
}
export interface StorageInfo {
  status: 'first' | 'ready' | 'unavailable'
  defaultPath: string
  path?: string
  name?: string
  error?: string
  backupPath?: string
  previousPath?: string
}
export type Hit = {id: string; hash?: string; page: number; text: string; box?: Box; ocr: boolean}
export type IndexedPage = {ocr: boolean; blocks: {text: string; box: Box}[]}
export type Report = {added: number; duplicates: number; ids?: string[]; newIDs?: string[]; errors: {message: string; token?: string}[]}

declare global {
  interface Window {
    refshelfWindows?: boolean
    refshelfPreview?: boolean
    webkit?: {messageHandlers: {paper: {postMessage(data: unknown): Promise<unknown>}}}
  }
}
export const isNative = !!window.webkit?.messageHandlers.paper
export const isPreview = window.refshelfPreview === true
export const isWindows = window.refshelfWindows === true
export async function call<T = void>(op: string, args: object = {}): Promise<T> {
  const bridge = window.webkit?.messageHandlers.paper
  if (!bridge) throw new Error('请在桌面应用中打开')
  return await bridge.postMessage({op, ...args}) as T
}
export function copy(text: string) {
  return isNative ? call('copy', {text}) : navigator.clipboard.writeText(text)
}
export function sourceLink(paper: Paper, mark: Mark, part: Pick<Mark, 'page'|'boxes'> = mark) {
  const box = part.boxes[0]
  return `refshelf://open/${paper.id}/${mark.hash}/${part.page}` + (box ? '?' + box.join(',') : '')
}
