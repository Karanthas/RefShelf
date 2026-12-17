import { useEffect, useMemo, useState } from 'react'
import { Button, Checkbox, Dialog, Input, SearchField, SegmentedControl, Spinner } from 'glisse'
import { Icon } from '../Icons'
import type { Paper } from '../native'
import { applyWord, copyWord, newEntry, previewWord, readWord, type WordDoc } from './document'
import type { Entry, Style } from './styles'
import './word.css'

type Props = {
  open: boolean
  papers: Paper[]
  initialIDs: string[]
  onOpenChange: (open: boolean) => void
  notify: (message: string) => void
}

const activeGroup = (doc: WordDoc) => doc.groups.find((group) => group.index === doc.active)?.uid ?? 'new'
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export default function WordPanel({ open, papers, initialIDs, onOpenChange, notify }: Props) {
  const [doc, setDoc] = useState<WordDoc>()
  const [style, setStyle] = useState<Style>('numeric')
  const [choice, setChoice] = useState('new')
  const [drafts, setDrafts] = useState<Record<string, Entry[]>>({})
  const [query, setQuery] = useState('')
  const [replaceAt, setReplaceAt] = useState<number>()
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    let live = true
    setLoading(true)
    setError('')
    setQuery('')
    setReplaceAt(undefined)
    readWord(papers)
      .then((next) => {
        if (!live) return
        const seeded = initialIDs.flatMap((id) => {
          const paper = papers.find((item) => item.id === id && !item.trashed && !item.mergedInto)
          return paper ? [newEntry(paper)] : []
        })
        setDoc(next)
        setStyle(next.style)
        setDrafts(seeded.length ? { new: seeded } : {})
        setChoice(seeded.length ? 'new' : activeGroup(next))
      })
      .catch((failure) => live && setError(message(failure)))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [open, attempt]) // Opening starts a new Word session; in-panel refreshes preserve drafts.

  const group = choice === 'new' ? undefined : doc?.groups.find((item) => item.uid === choice)
  const entries = drafts[choice] ?? group?.entries ?? []
  const selected = useMemo(() => new Set(entries.map((entry) => entry.paper.id)), [entries])
  const available = useMemo(() => {
    const term = query.trim().toLowerCase()
    return papers
      .filter(
        (paper) =>
          !paper.trashed &&
          !paper.mergedInto &&
          (!term ||
            [paper.title, paper.authors, paper.year, paper.journal, paper.doi, paper.key]
              .join(' ')
              .toLowerCase()
              .includes(term)),
      )
      .slice(0, 100)
  }, [papers, query])
  const preview = useMemo(() => {
    if (!doc) return ''
    try {
      return previewWord(doc, style, { index: group?.index, entries })
    } catch (failure) {
      return message(failure)
    }
  }, [doc, style, group?.index, entries])

  const update = (next: Entry[]) => setDrafts((values) => ({ ...values, [choice]: next }))
  const patchEntry = (at: number, patch: Partial<Entry>) =>
    update(entries.map((entry, index) => (index === at ? { ...entry, ...patch } : entry)))
  function choosePaper(paper: Paper) {
    if (replaceAt !== undefined) {
      update(
        entries.map((entry, index) =>
          index === replaceAt ? { ...entry, paper: newEntry(paper).paper } : entry,
        ),
      )
      setReplaceAt(undefined)
      setQuery('')
      return
    }
    update(
      selected.has(paper.id)
        ? entries.filter((entry) => entry.paper.id !== paper.id)
        : [...entries, newEntry(paper)],
    )
  }
  function move(at: number, step: number) {
    const to = at + step
    if (to < 0 || to >= entries.length) return
    const next = [...entries]
    ;[next[at], next[to]] = [next[to], next[at]]
    update(next)
  }
  async function run(label: string, action: () => Promise<void>) {
    if (busy || !doc) return
    setBusy(label)
    setError('')
    try {
      await action()
    } catch (failure) {
      setError(message(failure))
    } finally {
      setBusy('')
    }
  }
  async function reload(clear?: string, followActive = false) {
    const next = await readWord(papers)
    setDoc(next)
    setStyle(next.style)
    const switched = next.name !== doc?.name
    if (switched) setDrafts({})
    else if (clear)
      setDrafts((values) => {
        const copy = { ...values }
        delete copy[clear]
        return copy
      })
    if (followActive || switched || (choice !== 'new' && !next.groups.some((item) => item.uid === choice)))
      setChoice(activeGroup(next))
    setReplaceAt(undefined)
    return next
  }
  const apply = () =>
    run(group ? '正在应用' : '正在插入', async () => {
      await applyWord(doc!, style, { edit: { index: group?.index, entries } })
      await reload(choice, true)
      notify(group ? '引文已更新' : '引文已插入')
    })
  const reread = () =>
    run('正在读取', async () => {
      await reload(undefined, true)
    })
  const refresh = () =>
    run('正在刷新', async () => {
      const current = await reload()
      if (current.name !== doc!.name) return
      if (!current.groups.length && !current.bibliography) return
      const requested = style === doc!.style ? current.style : style
      await applyWord(current, requested)
      await reload()
      notify('引文已刷新')
    })
  const bibliography = () =>
    run('正在更新书目', async () => {
      await applyWord(doc!, style, { bibliography: true })
      await reload()
      notify(doc!.hasBibliography ? '书目已更新' : '书目已插入')
    })
  const makeCopy = () =>
    run('正在生成副本', async () => {
      const current = await reload()
      if (current.name !== doc!.name) throw new Error('已切换文稿，请核对后再生成副本')
      if (!current.groups.length) throw new Error('请先插入引文')
      const name = await copyWord(current)
      if (name) notify(`已生成 ${name}`)
    })

  const editing = !!group
  const canApply = !!entries.length && (choice === 'new' || editing) && !busy && (editing || !!doc?.canInsert)
  return (
    <Dialog
      className="word-dialog"
      open={open}
      title="Word 引用"
      onOpenChange={onOpenChange}
      actions={
        <>
          <Button onClick={() => onOpenChange(false)}>关闭</Button>
          <Button disabled={!doc || !!busy} onClick={refresh}>
            刷新全部
          </Button>
          <Button variant="filled" disabled={!canApply} onClick={apply}>
            {editing ? '应用' : '插入'}
          </Button>
        </>
      }
    >
      <div className="word-panel">
        {loading ? (
          <div className="word-loading">
            <Spinner />
            <span>正在连接 Word</span>
          </div>
        ) : error && !doc ? (
          <div className="word-empty">
            <Icon name="word" size={34} />
            <strong>无法读取文稿</strong>
            <span>{error}</span>
            <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>
              重试
            </Button>
          </div>
        ) : (
          doc && (
            <>
              <header className="word-head">
                <div className="word-document">
                  <Icon name="word" size={22} />
                  <div>
                    <strong title={doc.name}>{doc.name}</strong>
                    <span>
                      {doc.groups.length} 组引文{doc.saved ? '' : ' · 未保存'}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    title="重新读取文稿和光标"
                    aria-label="重新读取文稿和光标"
                    disabled={!!busy}
                    icon={<Icon name="restore" size={15} />}
                    onClick={reread}
                  />
                </div>
                <SegmentedControl
                  size="sm"
                  aria-label="引用样式"
                  value={style}
                  onValueChange={(value) => setStyle(value as Style)}
                  items={[
                    { value: 'numeric', label: '顺序编码' },
                    { value: 'author-year', label: '作者-年份' },
                  ]}
                />
                {style !== doc.style && <span className="word-pending">待应用</span>}
                <div className="word-head-actions">
                  <Button size="sm" disabled={!!busy} onClick={bibliography}>
                    {doc.hasBibliography ? '更新书目' : '插入书目'}
                  </Button>
                  <Button size="sm" icon={<Icon name="copy" size={15} />} disabled={!!busy} onClick={makeCopy}>
                    投稿副本
                  </Button>
                </div>
              </header>
              {error && (
                <div className="word-error" role="alert">
                  <Icon name="review" size={16} />
                  <span>{error}</span>
                  <button aria-label="关闭错误" onClick={() => setError('')}>
                    <Icon name="close" size={15} />
                  </button>
                </div>
              )}
              <div className="word-workspace">
                <section className="word-source">
                  <div className="word-section-title">
                    <strong>{replaceAt === undefined ? '文献' : '重新关联'}</strong>
                    {replaceAt !== undefined && <button onClick={() => setReplaceAt(undefined)}>取消</button>}
                  </div>
                  {replaceAt !== undefined && <p className="word-relink">选择替代文献，页码与前后缀将保留</p>}
                  <SearchField
                    value={query}
                    aria-label="搜索文献"
                    placeholder="搜索文献"
                    onValueChange={setQuery}
                  />
                  <div className="word-paper-list">
                    {available.map((paper) => (
                      <div className="word-paper" data-selected={selected.has(paper.id)} key={paper.id}>
                        <Checkbox
                          aria-label={(replaceAt === undefined ? '选择 ' : '关联 ') + paper.title}
                          checked={replaceAt === undefined && selected.has(paper.id)}
                          onCheckedChange={() => choosePaper(paper)}
                        />
                        <button onClick={() => choosePaper(paper)}>
                          <strong>{paper.title}</strong>
                          <span>{[paper.authors, paper.year].filter(Boolean).join(' · ') || paper.key}</span>
                        </button>
                      </div>
                    ))}
                    {!available.length && <div className="word-list-empty">没有匹配的文献</div>}
                  </div>
                </section>
                <section className="word-citation">
                  <div className="word-groups" aria-label="文稿引文组">
                    <button
                      className="word-new"
                      aria-pressed={choice === 'new'}
                      onClick={() => {
                        setChoice('new')
                        setReplaceAt(undefined)
                      }}
                    >
                      <Icon name="plus" size={15} />
                      新引文
                    </button>
                    {doc.groups.map((item) => (
                      <button
                        key={item.uid}
                        aria-pressed={choice === item.uid}
                        title={item.text}
                        onClick={() => {
                          setChoice(item.uid)
                          setReplaceAt(undefined)
                        }}
                      >
                        <span>{item.index}</span>
                        {item.text || '空引文'}
                      </button>
                    ))}
                  </div>
                  <div className="word-citation-head">
                    <strong>{editing ? `引文 ${group.index}` : '光标处插入'}</strong>
                    <span>{entries.length} 篇</span>
                  </div>
                  <div className="word-entry-list">
                    {entries.map((entry, index) => {
                      const missing = doc.missing.includes(entry.paper.id)
                      return (
                        <article
                          className="word-entry"
                          data-missing={missing}
                          key={`${entry.paper.id}-${index}`}
                        >
                          <div className="word-entry-title">
                            <span>{index + 1}</span>
                            <div>
                              <strong>{entry.paper.title || entry.paper.key}</strong>
                              <small>
                                {[entry.paper.authors, entry.paper.year].filter(Boolean).join(' · ')}
                              </small>
                            </div>
                            <div className="word-entry-actions">
                              <button
                                data-dir="up"
                                disabled={!index}
                                title="上移"
                                aria-label="上移"
                                onClick={() => move(index, -1)}
                              >
                                <Icon name="arrow" size={15} />
                              </button>
                              <button
                                data-dir="down"
                                disabled={index === entries.length - 1}
                                title="下移"
                                aria-label="下移"
                                onClick={() => move(index, 1)}
                              >
                                <Icon name="arrow" size={15} />
                              </button>
                              <button
                                title="移除"
                                aria-label="移除"
                                onClick={() => update(entries.filter((_, at) => at !== index))}
                              >
                                <Icon name="close" size={15} />
                              </button>
                            </div>
                          </div>
                          {missing && (
                            <div className="word-missing">
                              <span>未找到原条目，已保留快照</span>
                              <button onClick={() => setReplaceAt(index)}>重新关联</button>
                            </div>
                          )}
                          <label className="word-locator">
                            <span>页码</span>
                            <Input
                              aria-label={`${entry.paper.title} 页码`}
                              value={entry.locator}
                              placeholder="例如 12–14"
                              onValueChange={(locator) => patchEntry(index, { locator })}
                            />
                          </label>
                          <details className="word-affixes">
                            <summary>前后缀</summary>
                            <div>
                              <label>
                                <span>前缀</span>
                                <Input
                                  aria-label={`${entry.paper.title} 前缀`}
                                  value={entry.prefix}
                                  onValueChange={(prefix) => patchEntry(index, { prefix })}
                                />
                              </label>
                              <label>
                                <span>后缀</span>
                                <Input
                                  aria-label={`${entry.paper.title} 后缀`}
                                  value={entry.suffix}
                                  onValueChange={(suffix) => patchEntry(index, { suffix })}
                                />
                              </label>
                            </div>
                          </details>
                        </article>
                      )
                    })}
                    {!entries.length && (
                      <div className="word-empty-selection">
                        <Icon name="doc" size={30} />
                        <strong>选择左侧文献</strong>
                        <span>{doc.canInsert || editing ? '可一次插入多篇' : '请先在 Word 中放置光标'}</span>
                      </div>
                    )}
                  </div>
                  {!!entries.length && (
                    <div className="word-preview">
                      <span>预览</span>
                      <p>{preview}</p>
                    </div>
                  )}
                </section>
              </div>
              {busy && (
                <div className="word-busy">
                  <Spinner size="sm" />
                  {busy}
                </div>
              )}
            </>
          )
        )}
      </div>
    </Dialog>
  )
}
