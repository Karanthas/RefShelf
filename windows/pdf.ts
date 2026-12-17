// Node 24 and the desktop bundle share the text, coordinates and reading order.
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { Box } from '../web/native'

function cleanName(name: string) {
  return name
    .replace(/\.pdf$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim()
}
function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

export async function describe(pdf: PDFDocumentProxy, name: string) {
  let info: Record<string, unknown> = {}
  try {
    info = (await pdf.getMetadata()).info as unknown as Record<string, unknown>
  } catch {
    /* Metadata is optional. */
  }
  const filename = name.replace(/\.pdf$/i, '')
  const embedded = text(info.Title)
  const title =
    embedded.replace(/^[*∗†]+|[*∗†]+$/g, '').toLocaleLowerCase() === filename.toLocaleLowerCase()
      ? filename
      : embedded || cleanName(name)
  let authors = text(info.Author)
  const front = await pdf
    .getPage(1)
    .then((page) => page.getTextContent())
    .then((content) =>
      content.items
        .flatMap((item) => ('str' in item ? [item.str + (item.hasEOL ? '\n' : '')] : []))
        .join(' ')
        .slice(0, 20000),
    )
    .catch(() => '')
  // A comma can separate names or split a single surname from a given name.
  const names = authors.split(',').map((name) => name.trim().split(/\s+/))
  if (names.length > 1 && names.every((name) => name.length > 1)) {
    const lines = new Set(
      front
        .split('\n')
        .slice(0, 24)
        .map((line) => line.toLowerCase().trim().replace(/\s+/g, ' ')),
    )
    const bylines = names.map((words) =>
      [words.join(' '), [...words].reverse().join(' ')].find((line) => lines.has(line.toLowerCase())),
    )
    if (bylines.every(Boolean)) authors = bylines.join('; ')
  }
  const subject = text(info.Subject)
  const sourceDOI = text(info.doi) || text((info.Custom as Record<string, unknown> | undefined)?.doi)
  const doi =
    [sourceDOI, subject, front]
      .join(' ')
      .match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+/i)?.[0]
      .replace(/[.;]+$/, '') ?? ''
  const journalInfo = subject.match(
    /^doi:\s*\S+\s+([^,\n]+),\s*\d+,\s*[^,\n]+,\s*(?:\d{1,2}[-/]\d{1,2}[-/])?((?:19|20)\d{2})\b/i,
  )
  const year = journalInfo?.[2] ?? name.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/)?.[0] ?? ''
  const fieldSources = {
    title: embedded ? 'pdf.title' : 'filename',
    ...(authors ? { authors: 'pdf.author' } : {}),
    ...(year ? { year: journalInfo ? 'pdf.subject' : 'filename' } : {}),
    ...(doi
      ? { doi: sourceDOI.includes(doi) ? 'pdf.doi' : subject.includes(doi) ? 'pdf.subject' : 'pdf.page1' }
      : {}),
    ...(journalInfo ? { journal: 'pdf.subject' } : {}),
  }
  return {
    fieldSources,
    metadata: {
      title,
      authors,
      year,
      doi,
      journal: journalInfo?.[1] ?? '',
      needsReview: !text(info.Title) || !authors || !year,
    },
  }
}

export async function thumbnail(
  pdf: PDFDocumentProxy,
  create: (width: number, height: number) => HTMLCanvasElement,
) {
  const page = await pdf.getPage(1),
    base = page.getViewport({ scale: 1 })
  const scale = Math.min(1, 280 / base.width, 560 / base.height),
    viewport = page.getViewport({ scale })
  const canvas = create(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)))
  await page.render({ canvas, viewport }).promise
  const result = canvas.toDataURL('image/jpeg', 0.78).split(',')[1] ?? ''
  page.cleanup()
  canvas.width = canvas.height = 0
  return result
}

function clamp(n: number) {
  return Math.max(0, Math.min(1, n))
}
type Word = { text: string; box: Box }
export type Block = Word & { words?: Word[]; ocr?: boolean; corrected?: boolean }

export function overlap(a: Box, b: Box) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0])
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1])
  return w > 0 && h > 0 && w * h > 0.45 * Math.min(a[2] * a[3], b[2] * b[3])
}

// Match the Mac reading order. Wide headings separate runs of two-column text.
export function readingOrder(blocks: Block[]) {
  const rows: Block[] = [],
    left: Block[] = [],
    right: Block[] = []
  const top = (a: Block, b: Block) => a.box[1] - b.box[1] || a.box[0] - b.box[0]
  function flush() {
    if (left.length >= 2 && right.length >= 2) rows.push(...left, ...right)
    else rows.push(...[...left, ...right].sort(top))
    left.length = right.length = 0
  }
  for (const block of blocks.sort(top)) {
    const [x, , w] = block.box
    if (w > 0.62 || (x < 0.42 && x + w > 0.58)) {
      flush()
      rows.push(block)
    } else if (x + w / 2 <= 0.5) left.push(block)
    else right.push(block)
  }
  flush()
  return rows
}

export async function outline(pdf: PDFDocumentProxy) {
  const items: { title: string; path: string; page: number; startY?: number }[] = []
  const pending = ((await pdf.getOutline()) ?? []).map((item) => ({ item, parent: '' })).reverse()
  while (pending.length && items.length < 5000) {
    const { item, parent } = pending.pop()!
    const title = item.title.trim().slice(0, 512)
    const path = (parent ? parent + ' > ' + title : title).slice(0, 4096)
    for (let i = item.items.length - 1; i >= 0; i--) pending.push({ item: item.items[i], parent: path })
    if (!title || !item.dest) continue
    try {
      const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest
      if (!dest?.length) continue
      const page = 1 + (typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]))
      if (page < 1 || page > pdf.numPages) continue
      const mode = dest[1]?.name
      const top =
        mode === 'XYZ'
          ? dest[3]
          : mode === 'FitR'
            ? dest[5]
            : ['FitH', 'FitBH'].includes(mode)
              ? dest[2]
              : undefined
      let startY
      if (Number.isFinite(top)) {
        const viewport = (await pdf.getPage(page)).getViewport({ scale: 1 })
        const left = ['XYZ', 'FitR'].includes(mode) && Number.isFinite(dest[2]) ? dest[2] : viewport.viewBox[0]
        startY = clamp(viewport.convertToViewportPoint(left, top)[1] / viewport.height)
      }
      items.push({ title, path, page, startY })
    } catch {
      /* Skip broken bookmarks without interrupting text indexing. */
    }
  }
  return items
}

export async function extractPage(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  { Util, OPS }: Pick<typeof import('pdfjs-dist'), 'Util' | 'OPS'>,
  recognize: (page: PDFPageProxy) => Promise<Block[]>,
) {
  const page = await pdf.getPage(pageNumber)
  try {
    const viewport = page.getViewport({ scale: 1 }),
      content = await page.getTextContent()
    const blocks: Block[] = content.items.flatMap((item) => {
      if (!('str' in item) || !item.str.trim()) return []
      const matrix = Util.transform(viewport.transform, item.transform)
      const height = Math.max(1, Math.hypot(matrix[2], matrix[3]) || item.height)
      const width = Math.max(1, item.width * viewport.scale)
      const x = clamp(matrix[4] / viewport.width),
        y = clamp((matrix[5] - height) / viewport.height)
      if (x >= 1 || y >= 1) return []
      const box: Box = [
        x,
        y,
        Math.min(1 - x, width / viewport.width),
        Math.min(1 - y, height / viewport.height),
      ]
      return [{ text: item.str, box }]
    })
    const text = blocks.map((b) => b.text).join('')
    const sparse = text.length < 1200
    const hasImages =
      sparse &&
      !!blocks.length &&
      (await page
        .getOperatorList()
        .then((ops) =>
          ops.fnArray.some((code) => code === OPS.paintImageXObject || code === OPS.paintInlineImageXObject),
        )
        .catch(() => false))
    let ocr = false
    let error: string | undefined
    if (!blocks.length || hasImages || text.includes('�')) {
      try {
        const recognized = await recognize(page)
        for (const line of recognized) {
          if (blocks.some((block) => overlap(block.box, line.box))) continue
          blocks.push(line)
          ocr = true
        }
      } catch (caught) {
        if (!blocks.length) throw caught
        error = (caught instanceof Error ? caught.message : String(caught)) || 'OCR 未完成'
      }
    }
    return { ocr, blocks: readingOrder(blocks), ...(error ? { error } : {}) }
  } finally {
    page.cleanup()
  }
}
