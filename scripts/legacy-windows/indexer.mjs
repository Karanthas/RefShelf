import { existsSync } from 'node:fs'
import path from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { getDocument, OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { describe, extractPage, outline, thumbnail } from '../../windows/pdf.ts'
import { recognizePNG } from './system.mjs'

// Reuse the reader's offline assets in a release and PDF.js assets in a checkout.
const assets = ['../web', '../../node_modules/pdfjs-dist']
  .map((folder) => path.resolve(import.meta.dirname, folder))
  .find((folder) => existsSync(path.join(folder, 'cmaps')))
function open(bytes) {
  return getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: path.join(assets, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(assets, 'standard_fonts') + path.sep,
    wasmUrl: path.join(assets, 'wasm') + path.sep,
    useWorkerFetch: false,
    verbosity: 0,
  })
}

// Inspect the bytes whose hash the caller already checked, never reopen the approved path.
export async function inspectPDF(source, bytes, apply) {
  const task = open(bytes)
  try {
    const pdf = await task.promise.catch((error) => {
      if (['InvalidPDFException', 'PasswordException', 'FormatError'].includes(error.name)) return null
      throw error
    })
    if (!pdf) return null
    return {
      pages: pdf.numPages,
      items: apply ? await outline(pdf).catch(() => []) : [],
      ...(await describe(pdf, path.basename(source))),
      thumbnail: apply ? await thumbnail(pdf, createCanvas).catch(() => undefined) : undefined,
    }
  } finally {
    await task.destroy()
  }
}

async function recognize(page) {
  const base = page.getViewport({ scale: 1 })
  const viewport = page.getViewport({ scale: Math.min(5, 2200 / Math.max(base.width, base.height, 1)) })
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
  await page.render({ canvas, viewport }).promise
  const { blocks } = await recognizePNG(canvas.toBuffer('image/png'))
  return blocks.map((block) => ({ ...block, ocr: true }))
}

export async function indexPages(store, paper, pages, bytes, checkGrant) {
  if (!pages.length) return
  const { id, hash } = paper
  checkGrant()
  const task = open(bytes)
  try {
    const pdf = await task.promise
    if (pdf.numPages !== paper.pages) throw new Error('PDF 页数与文献库不符')
    const items = await outline(pdf).catch(() => [])
    checkGrant()
    if (items.length) await store.call('indexOutline', { id, hash, items })
    for (const page of pages) {
      checkGrant()
      if (!(await store.call('page', { id, page })).pending) continue
      let data
      try {
        data = await extractPage(pdf, page, { Util, OPS }, recognize)
      } catch (error) {
        checkGrant()
        await store.call('indexError', { id, hash, page, error: error.message || '识别失败' })
        continue
      }
      checkGrant()
      await store.call('indexPage', { id, hash, page, ...data })
    }
  } finally {
    await task.destroy()
  }
}
