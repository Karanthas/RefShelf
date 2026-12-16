export type Box = [number, number, number, number] // x,y,w,h normalized, top left, rotated crop box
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
  related?: string[]
  drafts?: {token:string;paper:Partial<Paper>}[]
  trashed: boolean
  created: number // epoch seconds
  version: number
  pages: number
}
export interface Library {
  name: string
  papers: Paper[]
  projects: string[]
}
export type Hit = {id: string; hash?: string; page: number; text: string; box?: Box; ocr: boolean}
export type IndexedPage = {ocr: boolean; blocks: {text: string; box: Box}[]}
export type Report = {added: number; duplicates: number; errors: {message: string; token?: string}[]}

declare global {
  interface Window {
    webkit?: {messageHandlers: {paper: {postMessage(data: unknown): Promise<unknown>}}}
  }
}
export const isNative = !!window.webkit?.messageHandlers.paper
export async function call<T = void>(op: string, args: object = {}): Promise<T> {
  const bridge = window.webkit?.messageHandlers.paper
  if (!bridge) throw new Error('请在桌面应用中打开')
  return await bridge.postMessage({op, ...args}) as T
}
export function copy(text: string) {
  return isNative ? call('copy', {text}) : navigator.clipboard.writeText(text)
}
