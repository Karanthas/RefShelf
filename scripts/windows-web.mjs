import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function windowsWeb(destination) {
  cpSync('dist', destination, { recursive: true })
  for (const dir of ['cmaps', 'standard_fonts', 'wasm'])
    cpSync('node_modules/pdfjs-dist/' + dir, join(destination, dir), { recursive: true })
  for (const name of ['bridge.js', 'metadata.js', 'parse-bib.js'])
    cpSync('windows/' + name, join(destination, name))
  const path = join(destination, 'index.html')
  const html = readFileSync(path, 'utf8')
    .replace(/ paper:/g, '')
    .replace("connect-src 'self'", "connect-src 'self' https://pdf.refshelf.invalid")
    .replace('<script ', '<script src="/bridge.js"></script>\n    <script ')
  if (!html.includes('src="/bridge.js"') || !html.includes('https://pdf.refshelf.invalid'))
    throw new Error('Missing desktop bridge or PDF origin')
  writeFileSync(path, html)
}
