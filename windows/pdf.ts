// Node 24 and the desktop bundle share the text, coordinates and reading order.
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { Box, Candidate, Evidence, Field } from '../web/native'
import { normalizeIdentifier } from './metadata.js'

const badValue = /^(?:untitled\b|unknown$|none$|anonymous$|default$|admin(?:istrator)?$|user$|document\d*$|无标题|未命名|(?:microsoft(?:®)? (?:word|powerpoint|office)|adobe (?:pdf|acrobat|distiller)|libreoffice|openoffice|pdfcreator|pdftex|pdflatex|latex|ghostscript|quartz|scanner|acrobat|word document)\b|file:|https?:|~?\/|[a-z]:[\\/])|\\|\.(?:pdf|docx?|tex|pptx?)$/i
const affiliation = /@|https?:|www\.|\b(?:university|college|laboratory|department|institute|school|faculty|hospital|research cent(?:er|re)|correspondence|e-?mail|orcid)\b|大学|学院|研究所|通讯作者|电子邮箱/i
const watermark = /^(?:cover(?: page| sheet)?|draft|confidential|preprint|accepted manuscript|for (?:review|personal use)|downloaded (?:by|from)|open access|research article|original article|watermark|uncorrected proof)\b|封面|仅供|禁止转载|水印|下载自/i
const bodyStart = /^(?:abstract\b|key\s*words?\b|(?:1\.?\s*)?introduction\b|摘\s*要|关键词|引言)/i
const references = /^(?:\d+\.?\s*)?(?:references\b|bibliography\b|works cited\b|参考文献)|^\[\d+\]\s+/i
const byline = /^(?:\p{Lu}[\p{L}'’.-]*\s+){1,4}\p{Lu}[\p{L}'’.-]*$|^\p{Script=Han}{2,4}$/u
const yearPattern = /\b(?:18|19|20)\d{2}\b/

function clean(value: unknown) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function joinBlocks(a: Block, b: Block, separator: string): Block {
  const [x, y, w, h] = a.box, [u, v, s, t] = b.box
  const left = Math.min(x, u), top = Math.min(y, v)
  return {
    text: a.text + separator + b.text,
    box: [left, top, Math.max(x + w, u + s) - left, Math.max(y + h, v + t) - top],
    ocr: a.ocr || b.ocr,
  }
}

// PDF.js can return a separate block per word or glyph. Merge close fragments
// on the same baseline before looking at font size and vertical separation.
function lines(blocks: Block[]) {
  const result: Block[] = []
  for (const block of blocks.slice(0, 4096)) {
    const text = clean(block.text)
    if (!text) continue
    const prev = result.at(-1)
    if (prev) {
      const [x, y, w, h] = prev.box, [u, v, , t] = block.box
      const gap = u - x - w
      if (Math.abs(y + h - v - t) < .35 * Math.min(h, t) && gap >= -.003 && gap < .04) {
        result[result.length - 1] = joinBlocks(prev, { ...block, text }, gap < .001 ? '' : ' ')
        continue
      }
    }
    result.push({ ...block, text })
  }
  return result
}

function authors(value: string) {
  const names = value.replace(/^(?:authors?|by|作者)\s*[:：]?\s+/i, '')
    .replace(/[¹²³⁴⁵⁶⁷⁸⁹⁰*†‡∗]|\d+(?=[,;，；、\s]|$)/g, '')
    .split(/\s+(?:and|&)\s+|\s*[;；、，]\s*/i)
    .flatMap(name => {
      const names = name.split(/,\s*/).map(clean).filter(Boolean)
      return names.every(part => byline.test(part)) ? names : [name.trim()]
    })
  return names.filter(Boolean).join('; ')
}

export async function metadataCandidates(
  pdf: PDFDocumentProxy,
  filename: string,
  readPage: (page: number) => Promise<Block[] | null>,
): Promise<Candidate[]> {
  const results: Candidate[] = []
  function add(field: Field, raw: unknown, source: string, evidence?: Evidence, reliable = true) {
    let value = clean(raw)
    if (!value || value.length > 2000 || /[�\0]/.test(value) || badValue.test(value)) return
    if (field === 'authors') {
      if (affiliation.test(value)) return
      value = authors(value)
      if (!value || !/[\p{L}]/u.test(value)) return
      if (!/[\s,;，、]|\p{Script=Han}/u.test(value)) reliable = false
    }
    if (field === 'title' && (watermark.test(value) || !/\p{L}/u.test(value) ||
        (source !== 'ocr' && !evidence && value.replace(/^[*∗†]+|[*∗†]+$/g, '').toLowerCase() === filename.toLowerCase()))) return
    const existing = results.find(item => item.field === field && item.value.toLowerCase() === value.toLowerCase())
    if (existing) {
      existing.evidence ??= evidence
      if (reliable && source !== 'ocr') existing.reliable = true
      return
    }
    results.push({ field, value, source, evidence, reliable: reliable && source !== 'ocr' })
  }

  function identifiers(value: string, source: string, evidence?: Evidence) {
    // Bare numbers in prose and citations are never treated as article IDs.
    if (/^(?:\d+[.)]\s+|see\b|cited\b|related\b|参考|参见)/i.test(value)) return
    const text = value.split(/\b(?:references|bibliography|works cited)\b|参考文献|\[\d+\]/i)[0]
    for (const match of text.matchAll(/(?:\bdoi\s*[:：]?\s*|(?:https?:\/\/)?(?:dx\.)?doi\.org\/|^)(10\.\d{4,9}\/[-._;()/:a-z0-9]+)/gi))
      add('doi', normalizeIdentifier(match[1], 'doi'), source, evidence)
    for (const match of text.matchAll(/(?:\barxiv\s*[:：]?\s*|arxiv\.org\/(?:abs|pdf)\/)((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.+-]*\/\d{7})(?:v\d+)?)\b/gi))
      add('arxiv', normalizeIdentifier(match[1], 'arxiv'), source, evidence)
    for (const match of text.matchAll(/(?:\bpmid\s*[:：]?\s*|pubmed\.ncbi\.nlm\.nih\.gov\/|ncbi\.nlm\.nih\.gov\/pubmed\/)([1-9]\d{0,11})\b/gi))
      add('pmid', normalizeIdentifier(match[1], 'pmid'), source, evidence)
  }

  function publication(value: string, source: string, evidence?: Evidence) {
    const citation = value.match(/^(?:doi:\s*\S+\s+)?([^,]+),\s*\d+,\s*[^,]+,\s*(?:\d{1,2}[-/]\d{1,2}[-/])?((?:19|20)\d{2})\b/i)
    const volume = value.match(/^([\p{L}][\p{L} &.'-]{2,100})\s+\d+(?:\(\d+\))?[,:]\s*\d+(?:[-–]\d+)?\s*\(((?:19|20)\d{2})\)/u)
    const venue = value.match(/^(?:journal|conference|published in|期刊|会议)\s*[:：]\s*([^,，;；|]+)/i)
      ?? value.match(/^((?:journal of |proceedings of |international conference on ).+?)(?=,|\s+\d|\s+\(|$)/i)
    const journal = citation?.[1] ?? volume?.[1] ?? venue?.[1]
    add('journal', journal, source, evidence)
    const published = /(?:\bpublished\b|\bpublication (?:year|date)\b|\byear\s*:|出版|发表|在线刊登)/i.test(value)
    const year = citation?.[2] ?? volume?.[2] ?? value.match(yearPattern)?.[0]
    if (published || journal || /©|copyright/i.test(value))
      add('year', year, source, evidence, !!journal || published)
    return !!journal || published
  }

  const data = await pdf.getMetadata().catch(() => null)
  const info = (data?.info ?? {}) as Record<string, unknown>
  for (const [key, raw] of [...Object.entries(info), ...Object.entries(info.Custom ?? {})]) {
    const name = key.toLowerCase(), source = 'pdf.' + name, value = clean(raw)
    if (name === 'title' || name === 'author') add(name === 'title' ? 'title' : 'authors', value, source)
    if (['journal', 'conference', 'publicationname'].includes(name)) add('journal', value, source)
    if (['year', 'publicationdate', 'publicationyear'].includes(name)) add('year', value.match(yearPattern)?.[0], source)
    if (name === 'subject') publication(value, source)
    if (['subject', 'doi', 'arxiv', 'pmid'].includes(name))
      identifiers(name === 'subject' ? value : name + ': ' + value, source)
  }
  const xmp = (key: string) => data?.metadata?.get(key)
  add('title', xmp('dc:title'), 'pdf.xmp')
  const creator = xmp('dc:creator')
  add('authors', Array.isArray(creator) ? creator.join('; ') : creator, 'pdf.xmp')
  for (const key of ['prism:publicationname', 'prism:conferencename', 'pdfx:journal', 'pdfx:conference'])
    add('journal', xmp(key), 'pdf.xmp')
  for (const key of ['prism:publicationdate', 'prism:coverdate', 'pdfx:year', 'dcterms:issued'])
    add('year', clean(xmp(key)).match(yearPattern)?.[0], 'pdf.xmp')
  for (const key of ['prism:doi', 'pdfx:doi', 'dc:identifier', 'pdfx:arxiv', 'pdfx:pmid']) {
    const value = clean(xmp(key))
    if (value) identifiers(key === 'dc:identifier' ? value : key.slice(key.indexOf(':') + 1) + ': ' + value, 'pdf.xmp')
  }

  const first = await readPage(1)
  let page = 1, rows = lines(first ?? [])
  if (first && pdf.numPages > 1 && (!rows.length || rows.some(row => /^(?:cover(?: page| sheet)?$|封面$|article (?:starts|begins) on (?:the )?next page)/i.test(row.text)))) {
    page = 2
    rows = lines(await readPage(page) ?? [])
  }
  const header: Block[] = []
  let inBody = false
  for (const row of rows) {
    const { text, box, ocr } = row
    if (references.test(text)) break
    if (bodyStart.test(text)) inBody = true
    const source = ocr ? 'ocr' : 'pdf.page' + page
    if (watermark.test(text)) continue
    // Journal footers and vertical arXiv stamps may follow a column of body text.
    if (inBody && !((box[1] > .87 || box[0] < .06) && /^(?:doi\s*:|https?:\/\/doi\.org\/|arxiv\s*:|pmid\s*:|published\b|©)/i.test(text))) continue
    identifiers(text, source, { page, box })
    if (publication(text, source, { page, box })) continue
    if (inBody || box[1] > .52 || box[3] > .095 || affiliation.test(text) || badValue.test(text) ||
        /(?:doi\b|arxiv|pmid\b|^10\.\d{4,9}\/|^journal\b|^conference\b|^proceedings\b|^published\b|^received\b|^accepted\b|^vol\.|^copyright|©|^期刊|^会议|^出版|^发表|^收稿)/i.test(text)) continue
    if (/\p{L}/u.test(text)) header.push(row)
  }
  if (header.length) {
    const largest = Math.max(...header.map(row => row.box[3]))
    let i = header.findIndex(row => row.box[3] >= .95 * largest)
    let title = header[i++]
    for (; i < header.length && i < 4; i++) {
      const next = header[i], gap = next.box[1] - title.box[1] - title.box[3]
      if (next.box[3] < .9 * largest || gap > largest || gap < -.25 * largest ||
          (byline.test(next.text) && gap > .45 * largest)) break
      title = joinBlocks(title, next, ' ')
    }
    let author: Block | undefined
    for (const row of header.slice(i, i + 4)) {
      const names = authors(row.text)
      if (!names || !names.split('; ').every(name => byline.test(name) || /^[^,]+,\s*\p{Lu}[\p{L} .-]+$/u.test(name))) break
      if (author && (row.box[1] - author.box[1] - author.box[3] > .03 || row.box[3] < .8 * header[i].box[3])) break
      author = author ? joinBlocks(author, { ...row, text: names }, '; ') : { ...row, text: names }
    }
    const strong = !!author && header[i].box[3] < .9 * largest && author.box[1] - title.box[1] - title.box[3] < .12
    if (title.text.length >= 5)
      add('title', title.text, title.ocr ? 'ocr' : 'pdf.page' + page, { page, box: title.box }, strong)
    if (author)
      add('authors', author.text, author.ocr ? 'ocr' : 'pdf.page' + page, { page, box: author.box }, strong)
  }
  if (!results.some(item => item.field === 'year'))
    add('year', filename.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/)?.[0], 'filename', undefined, false)
  for (const item of results)
    if (results.some(other => other !== item && other.field === item.field)) item.reliable = false
  return results
}

// Keep the offline Node inspector's existing return shape.
export async function describe(pdf: PDFDocumentProxy, name: string) {
  const title = name.replace(/\.pdf$/i, '') || name
  const fieldSources: Partial<Record<Field, string>> = { title: 'filename' }
  const metadata = { title, authors: '', year: '', journal: '', doi: '', arxiv: '', pmid: '', fieldSources, needsReview: true }
  const candidates = await metadataCandidates(pdf, title, async n => {
    const page = await pdf.getPage(n)
    try {
      return await textBlocks(page)
    } finally {
      page.cleanup()
    }
  })
  for (const item of candidates) {
    if (!item.reliable) continue
    metadata[item.field] = item.value
    fieldSources[item.field] = item.source
  }
  metadata.needsReview = fieldSources.title === 'filename' || !metadata.authors || !metadata.year
  return { metadata, fieldSources }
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

async function textBlocks(page: PDFPageProxy): Promise<Block[]> {
  const viewport = page.getViewport({ scale: 1 }),
    content = await page.getTextContent()
  return content.items.flatMap((item) => {
    if (!('str' in item) || !item.str.trim()) return []
    const [left, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
    const height = Math.max(1, Math.hypot(item.transform[2], item.transform[3]) * viewport.scale || item.height)
    const width = Math.max(1, item.width * viewport.scale)
    const x = clamp(left / viewport.width),
      y = clamp((baseline - height) / viewport.height)
    if (x >= 1 || y >= 1) return []
    const box: Box = [
      x,
      y,
      Math.min(1 - x, width / viewport.width),
      Math.min(1 - y, height / viewport.height),
    ]
    return [{ text: item.str, box }]
  })
}

export async function extractPage(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  { OPS }: Pick<typeof import('pdfjs-dist'), 'OPS'>,
  recognize: (page: PDFPageProxy) => Promise<Block[]>,
) {
  const page = await pdf.getPage(pageNumber)
  try {
    const blocks = await textBlocks(page)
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
