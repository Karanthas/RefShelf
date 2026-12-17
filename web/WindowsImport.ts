import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import {
  describe,
  thumbnail as makeThumbnail,
  overlap,
  readingOrder,
  type Block,
} from '../windows/pdf'
import { call, type Box, type Paper, type Report } from './native'

GlobalWorkerOptions.workerSrc = worker

export type PickedPDF = { name: string; token: string }
type Imported = Report & { id?: string; hash?: string }
const MAX_DROPPED_PDF = 190 * 1024 * 1024

const pdfOptions = (data: Uint8Array) => ({
  data,
  cMapUrl: '/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/standard_fonts/',
  wasmUrl: '/wasm/',
  useWorkerFetch: false,
})

function decode(data: string) {
  const binary = atob(data),
    bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}
function encode(bytes: Uint8Array) {
  let result = ''
  for (let start = 0; start < bytes.length; start += 0x8000)
    result += String.fromCharCode(...bytes.subarray(start, start + 0x8000))
  return btoa(result)
}
function thumbnail(pdf: PDFDocumentProxy) {
  return makeThumbnail(pdf, (width, height) =>
    Object.assign(document.createElement('canvas'), { width, height }),
  )
}

async function recognize(page: PDFPageProxy, crop: Box) {
  const [x, y, w, h] = crop,
    base = page.getViewport({ scale: 1 })
  const scale = Math.min(5, 2200 / Math.max(1, base.width * w, base.height * h))
  const viewport = page.getViewport({ scale })
  const canvas = document.createElement('canvas')
  try {
    canvas.width = Math.max(1, Math.ceil(viewport.width * w))
    canvas.height = Math.max(1, Math.ceil(viewport.height * h))
    await page.render({ canvas, viewport, transform: [1, 0, 0, 1, -viewport.width * x, -viewport.height * y] })
      .promise
    const image = canvas.toDataURL('image/png').split(',')[1]
    if (!image) throw new Error('无法生成 OCR 页面图像')
    const result = await call<{ blocks: Block[] }>('ocrPage', { image })
    const project = ([a, b, c, d]: Box): Box => [x + a * w, y + b * h, c * w, d * h]
    return result.blocks.map((block) => ({
      text: block.text,
      ocr: true,
      box: project(block.box),
      words: block.words?.map((word) => ({ text: word.text, box: project(word.box) })),
    }))
  } finally {
    canvas.width = canvas.height = 0
  }
}

export async function recognizeRegion(pdf: PDFDocumentProxy, n: number, box: Box, indexed: Block[]) {
  const existing = indexed.filter((block) => overlap(block.box, box))
  const corrected = existing.filter((block) => block.corrected)
  try {
    const fresh = await recognize(await pdf.getPage(n), box)
    if (fresh.length)
      return {
        ocr: true,
        blocks: readingOrder([
          ...corrected,
          ...fresh.filter((b) => !corrected.some((c) => overlap(c.box, b.box))),
        ]),
      }
  } catch (error) {
    if (!existing.length) throw error
  }
  const blocks = existing.flatMap((b) =>
    b.corrected || !b.words?.length ? [b] : b.words.filter((word) => overlap(word.box, box)),
  )
  return { ocr: existing.some((b) => b.ocr), blocks }
}

export async function importWindowsPDF(name: string, base64: string, project?: string) {
  const bytes = decode(base64),
    task = getDocument(pdfOptions(bytes))
  try {
    const pdf = await task.promise
    const [{ metadata }, cover] = await Promise.all([describe(pdf, name), thumbnail(pdf)])
    return await call<Imported>('importPDF', {
      name,
      bytes: base64,
      pages: pdf.numPages,
      metadata,
      project,
      thumbnail: cover,
    })
  } finally {
    await task.destroy()
  }
}

async function importFile(file: File, project?: string) {
  if (!/\.pdf$/i.test(file.name)) throw new Error(`${file.name} 不是 PDF`)
  if (file.size > MAX_DROPPED_PDF) throw new Error(`${file.name} 超过 190 MiB`)
  return importWindowsPDF(file.name, encode(new Uint8Array(await file.arrayBuffer())), project)
}

export async function attachWindowsPDF(paper: Pick<Paper, 'id' | 'version'>, url?: string) {
  let base64: string
  if (url) base64 = await call<string>('downloadReference', { id: paper.id, version: paper.version, url })
  else {
    const [picked] = await call<PickedPDF[]>('pickPDF', { folder: false, multiple: false })
    if (!picked) return false
    base64 = await call<string>('readPickedPDF', { token: picked.token })
  }
  const task = getDocument(pdfOptions(decode(base64)))
  try {
    const pdf = await task.promise
    const cover = await thumbnail(pdf)
    return await call<boolean>('attachPDF', {
      id: paper.id,
      version: paper.version,
      bytes: base64,
      pages: pdf.numPages,
      thumbnail: cover,
    })
  } finally {
    await task.destroy()
  }
}

const failures = new Map<string, { file: File | PickedPDF; project?: string }>()
export function clearFailedPDFs() {
  failures.clear()
}
export async function importWindowsFile(file: File | PickedPDF, project?: string): Promise<Imported> {
  try {
    return file instanceof File
      ? await importFile(file, project)
      : await importWindowsPDF(file.name, await call<string>('readPickedPDF', { token: file.token }), project)
  } catch (error) {
    const token = crypto.randomUUID()
    failures.set(token, { file, project })
    const message = file.name + ' · ' + (error instanceof Error ? error.message : String(error))
    return { added: 0, duplicates: 0, errors: [{ token, message }] }
  }
}
export async function retryWindowsPDF(token: string) {
  const failed = failures.get(token)
  if (!failed) throw new Error('请重新选择 PDF')
  failures.delete(token)
  return importWindowsFile(failed.file, failed.project)
}
export async function importPickedPDFs(folder: boolean, project?: string) {
  const picked = await call<PickedPDF[]>('pickPDF', { folder, multiple: true })
  clearFailedPDFs()
  const reports: Imported[] = []
  for (const item of picked) reports.push(await importWindowsFile(item, project))
  return reports
}
