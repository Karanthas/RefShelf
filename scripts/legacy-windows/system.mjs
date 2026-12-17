import { spawn } from 'node:child_process'
import { readFile, writeFile, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'

// Only bundled source reaches -Command. All data, including document paths, goes to stdin.
export async function shell(request) {
  if (process.platform !== 'win32') throw new Error('此操作只在 Windows 桌面应用中可用')
  const agent = request.action === 'approve'
  const word = ['wordRead', 'wordApply', 'wordCopy'].includes(request.action)
  const script = await readFile(new URL(agent ? '../../windows/approval.ps1' : word ? '../../windows/word.ps1' : '../../windows/shell.ps1', import.meta.url), 'utf8')
  const payload = JSON.stringify(request)
  if (Buffer.byteLength(payload) > (agent ? 256 * 1024 : word ? 8 * 1024 * 1024 : 256 * 1024 * 1024))
    throw new Error(agent ? '授权详情过大' : word ? 'Word 操作过大' : '系统操作过大')
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  return await new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '',
      stderr = '',
      settled = false
    const fail = (error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
    }
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk
      if (stdout.length > 8 * 1024 * 1024) child.kill()
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (code !== 0) return reject(new Error(stderr.trim() || 'Windows 系统操作失败'))
      try {
        resolve(stdout.trim() ? JSON.parse(stdout) : null)
      } catch {
        reject(new Error('Windows 系统操作返回了无效结果'))
      }
    })
    child.stdin.end(payload)
  })
}

export async function recognizePNG(bytes, directory = tmpdir()) {
  const temporary = path.join(directory, 'refshelf-ocr-' + randomUUID() + '.png')
  await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
  try {
    const result = await shell({ action: 'ocrPage', path: temporary })
    return { ocr: true, blocks: Array.isArray(result?.blocks) ? result.blocks : [] }
  } catch (error) {
    if (error.message.includes('No Windows OCR language is installed'))
      throw new Error('请安装 Windows 识别语言后重试', { cause: error })
    throw new Error('Windows OCR 失败 · ' + error.message, { cause: error })
  } finally {
    await rm(temporary, { force: true })
  }
}
