import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises'
import path from 'node:path'

const FORMATS = new Set(['bibtex', 'biblatex'])
const digest = (value) => createHash('sha256').update(value).digest('hex')
// Only entry headers in the verified RefShelf output start with @.
const keys = (text) => new Set(Array.from(text.matchAll(/^@\w+\{([^,\n]+),/gm), match => match[1]))
const samePath = (left, right) =>
  process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
const inside = (parent, child) => {
  const relative = path.relative(parent, child)
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  )
}

function value(value, label, length = 1000) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > length)
    throw new Error(`${label}无效`)
  return value.trim()
}
function format(value) {
  if (!FORMATS.has(value)) throw new Error('书目格式无效')
  return value
}
function parseSettings(bytes) {
  if (!bytes) return { version: 1, bindings: [] }
  let settings
  try {
    settings = JSON.parse(bytes)
  } catch {
    throw new Error('项目书目设置已损坏')
  }
  if (settings?.version !== 1 || !Array.isArray(settings.bindings)) throw new Error('项目书目设置已损坏')
  for (const binding of settings.bindings) {
    if (
      !binding ||
      typeof binding.library !== 'string' ||
      !path.isAbsolute(binding.library) ||
      typeof binding.target !== 'string' ||
      !path.isAbsolute(binding.target) ||
      path.extname(binding.target).toLowerCase() !== '.bib' ||
      typeof binding.project !== 'string' ||
      !binding.project ||
      !FORMATS.has(binding.format) ||
      !/^[a-f\d]{64}$/.test(binding.expected) ||
      !['ok', 'conflict', 'missing', 'error'].includes(binding.status)
    )
      throw new Error('项目书目设置已损坏')
  }
  return settings
}

export class ProjectBib {
  constructor(file) {
    if (!path.isAbsolute(file)) throw new Error('项目书目设置路径无效')
    this.file = file
    this.queue = Promise.resolve()
  }

  #serial(action) {
    const next = this.queue.then(action, action)
    this.queue = next.catch(() => {})
    return next
  }

  async #read() {
    try {
      return parseSettings(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return parseSettings()
      throw error
    }
  }

  async #write(settings) {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    try {
      await handle.writeFile(JSON.stringify(settings))
      await handle.sync()
      await handle.close()
      await rename(temporary, this.file)
    } catch (error) {
      await handle.close().catch(() => {})
      await rm(temporary, { force: true })
      throw error
    }
  }

  async #library(root) {
    return await realpath(path.resolve(root))
  }

  #links(settings, library) {
    return settings.bindings
      .filter((binding) => samePath(binding.library, library))
      .sort((a, b) => a.project.localeCompare(b.project, 'zh-Hans') || a.format.localeCompare(b.format))
      .map(({ project, format, target, status, message }) => ({
        project,
        format,
        file: path.basename(target),
        status,
        ...(message ? { message } : {}),
      }))
  }

  async #output(store, project, selectedFormat, supplied) {
    const snapshot = supplied ?? (await store.call('snapshot', {}))
    if (!snapshot.projects?.includes(project)) throw new Error(`未找到项目 · ${project}`)
    const active = snapshot.papers.filter((paper) => !paper.trashed && paper.projects?.includes(project))
    const activeIDs = new Set(active.map((paper) => paper.id))
    const ids = active
      .filter((paper) => !paper.mergedInto || !activeIDs.has(paper.mergedInto))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
      .map((paper) => paper.id)
    return ids.length ? await store.call('bib', { ids, format: selectedFormat }) : ''
  }

  async #newTarget(library, selected) {
    const requested = path.resolve(value(selected, '书目路径', 32768))
    if (path.extname(requested).toLowerCase() !== '.bib') throw new Error('请选择 .bib 文件')
    const parent = await realpath(path.dirname(requested))
    const target = path.join(parent, path.basename(requested))
    if (inside(library, target)) throw new Error('不能将自动书目保存在文献库内部')
    try {
      await lstat(target)
      throw new Error('请选择新的 .bib 文件名，已有文件不会被覆盖')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return target
  }

  async #stage(target, output) {
    const temporary = path.join(path.dirname(target), `.refshelf-${randomUUID()}.tmp`)
    const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    try {
      await handle.writeFile(output, 'utf8')
      await handle.sync()
      await handle.close()
      if ((await readFile(temporary, 'utf8')) !== output) throw new Error('临时书目校验失败')
      return temporary
    } catch (error) {
      await handle.close().catch(() => {})
      await rm(temporary, { force: true })
      throw error
    }
  }

  async #safeFile(binding) {
    const parent = await realpath(path.dirname(binding.target))
    if (!samePath(parent, path.dirname(binding.target))) throw new Error('书目目录已变化')
    const info = await lstat(binding.target)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('书目文件已被替换')
    return await readFile(binding.target)
  }

  async #update(binding, store, valid, snapshot) {
    if (binding.status === 'conflict' || binding.status === 'missing') return
    try {
      const current = await this.#safeFile(binding)
      if (digest(current) !== binding.expected) {
        binding.status = 'conflict'
        binding.message = '文件已在 RefShelf 外修改，自动更新已暂停'
        return
      }
      const output = await this.#output(store, binding.project, binding.format, snapshot)
      if (!valid()) throw new Error('文献库已切换')
      const bytes = Buffer.from(output)
      if (digest(bytes) === binding.expected) {
        binding.status = 'ok'
        delete binding.message
        return
      }
      const before = keys(current.toString('utf8')), after = keys(output)
      const moves = snapshot.papers
        .filter(p => p.mergedInto && before.has(p.key) && !after.has(p.key))
        .map(p => `${p.key} → ${snapshot.papers.find(target => target.id === p.mergedInto)?.key ?? p.mergedInto}`)
      if (moves.length) {
        binding.status = 'conflict'
        binding.message = '已保留原文件，请迁移引用键 · ' + moves.join('、')
        return
      }
      const temporary = await this.#stage(binding.target, output)
      try {
        const latest = await this.#safeFile(binding)
        if (digest(latest) !== binding.expected) {
          binding.status = 'conflict'
          binding.message = '文件已在 RefShelf 外修改，自动更新已暂停'
          return
        }
        if (!valid()) throw new Error('文献库已切换')
        await rename(temporary, binding.target)
      } finally {
        await rm(temporary, { force: true })
      }
      binding.expected = digest(bytes)
      binding.status = 'ok'
      delete binding.message
    } catch (error) {
      if (error.message === '文献库已切换') throw error
      binding.status = error.code === 'ENOENT' ? 'missing' : 'error'
      binding.message = binding.status === 'missing' ? '书目文件已移走，自动更新已暂停' : error.message
    }
  }

  bind(root, store, project, selectedFormat, selected, valid = () => true) {
    return this.#serial(async () => {
      project = value(project, '项目', 1000)
      selectedFormat = format(selectedFormat)
      const library = await this.#library(root)
      const settings = await this.#read()
      const existing = settings.bindings.findIndex(
        (binding) =>
          samePath(binding.library, library) &&
          binding.project === project &&
          binding.format === selectedFormat,
      )
      const target = await this.#newTarget(library, selected)
      if (settings.bindings.some((binding) => samePath(binding.target, target)))
        throw new Error('这个文件已由 RefShelf 自动管理')
      const output = await this.#output(store, project, selectedFormat)
      if (!valid()) throw new Error('文献库已切换')
      const temporary = await this.#stage(target, output)
      try {
        if (!valid()) throw new Error('文献库已切换')
        try {
          await link(temporary, target)
        } catch (error) {
          if (error.code === 'EEXIST') throw new Error('请选择新的 .bib 文件名，已有文件不会被覆盖')
          throw error
        }
      } finally {
        await rm(temporary, { force: true })
      }
      const binding = {
        library,
        project,
        format: selectedFormat,
        target,
        expected: digest(Buffer.from(output)),
        status: 'ok',
      }
      if (existing < 0) settings.bindings.push(binding)
      else settings.bindings[existing] = binding
      await this.#write(settings)
      return this.#links(settings, library)
    })
  }

  unbind(root, project, selectedFormat) {
    return this.#serial(async () => {
      project = value(project, '项目', 1000)
      selectedFormat = format(selectedFormat)
      const library = await this.#library(root)
      const settings = await this.#read()
      const index = settings.bindings.findIndex(
        (binding) =>
          samePath(binding.library, library) &&
          binding.project === project &&
          binding.format === selectedFormat,
      )
      if (index < 0) throw new Error('找不到项目书目绑定')
      settings.bindings.splice(index, 1)
      await this.#write(settings)
      return this.#links(settings, library)
    })
  }

  sync(root, store, valid = () => true) {
    return this.#serial(async () => {
      const library = await this.#library(root)
      const settings = await this.#read()
      const bindings = settings.bindings.filter((item) => samePath(item.library, library))
      if (!bindings.length) return []
      const before = JSON.stringify(settings)
      const snapshot = await store.call('snapshot', {})
      for (const binding of bindings) {
        if (inside(library, binding.target)) {
          binding.status = 'error'
          binding.message = '自动书目路径不安全'
        } else await this.#update(binding, store, valid, snapshot)
      }
      if (JSON.stringify(settings) !== before) await this.#write(settings)
      return this.#links(settings, library)
    })
  }

  isManaged(selected) {
    return this.#serial(async () => {
      const requested = path.resolve(value(selected, '书目路径', 32768))
      const target = path.join(await realpath(path.dirname(requested)), path.basename(requested))
      const settings = await this.#read()
      return settings.bindings.some((binding) => samePath(binding.target, target))
    })
  }
}
