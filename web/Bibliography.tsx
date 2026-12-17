import { useState } from 'react'
import { Button, Dialog, SegmentedControl } from 'glisse'
import { Icon } from './Icons'
import { call, copy } from './native'
import './bibliography.css'

export type BibFormat = 'bibtex' | 'biblatex'
export type BibLink = {
  project: string
  format: BibFormat
  file: string
  status: 'ok' | 'conflict' | 'missing' | 'error'
  message?: string
}

const formatName = (format: BibFormat) => (format === 'bibtex' ? 'BibTeX' : 'BibLaTeX')
const example = (format: BibFormat) =>
  format === 'bibtex' ? '\\bibliography{References}' : '\\addbibresource{References.bib}'

export function projectPapers<
  T extends { id: string; key: string; projects: string[]; trashed: boolean; mergedInto?: string },
>(papers: T[], project: string) {
  const rows = papers.filter((paper) => !paper.trashed && paper.projects.includes(project))
  const ids = new Set(rows.map((paper) => paper.id))
  return rows
    .filter((paper) => !paper.mergedInto || !ids.has(paper.mergedInto))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

export function BibliographyButton({ links, open }: { links: BibLink[]; open: () => void }) {
  const problem = links.some((link) => link.status !== 'ok')
  const active = links.length > 0
  const label = problem ? '项目书目需要处理' : active ? '项目书目自动更新中' : '项目书目'
  return (
    <button
      className="plain bib-project-button"
      data-status={problem ? 'problem' : active ? 'ok' : 'idle'}
      aria-label={label}
      title={label}
      onClick={open}
    >
      <Icon name="book" />
      {(active || problem) && <span aria-hidden />}
    </button>
  )
}

export default function Bibliography({
  open,
  project,
  ids,
  links,
  setLinks,
  onOpenChange,
  notify,
}: {
  open: boolean
  project: string
  ids: string[]
  links: BibLink[]
  setLinks: (links: BibLink[]) => void
  onOpenChange: (open: boolean) => void
  notify: (message: string) => void
}) {
  const [format, setFormat] = useState<BibFormat>(() => {
    const linksHere = links.filter((link) => link.project === project)
    return linksHere.find((link) => link.status !== 'ok')?.format ?? linksHere[0]?.format ?? 'bibtex'
  })
  const [busy, setBusy] = useState('')
  const current = links.find((link) => link.project === project && link.format === format)

  async function run(label: string, action: () => Promise<void>) {
    if (busy) return
    setBusy(label)
    try {
      await action()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy('')
    }
  }
  const exportOnce = () =>
    run('正在导出', async () => {
      if (await call<boolean | null>('export', { ids, format }))
        notify(`已导出 ${formatName(format)} · ${ids.length} 篇`)
    })
  const bind = () =>
    run('正在选择文件', async () => {
      const next = await call<BibLink[] | null>('bibBind', { project, format })
      if (next) {
        setLinks(next)
        notify(current ? '已更换自动书目' : '已开启自动书目')
      }
    })
  const unbind = () =>
    run('正在停用', async () => {
      setLinks(await call<BibLink[]>('bibUnbind', { project, format }))
      notify('已停止自动更新，文件已保留')
    })
  const retry = () =>
    run('正在检查', async () => {
      setLinks(await call<BibLink[]>('bibSync'))
      notify('已检查项目书目')
    })
  const copyExample = () =>
    run('', async () => {
      await copy(example(format))
      notify('已复制 LaTeX 设置')
    })

  return (
    <Dialog
      className="bib-dialog"
      open={open}
      title={`项目书目 · ${project}`}
      onOpenChange={onOpenChange}
      actions={<Button onClick={() => onOpenChange(false)}>完成</Button>}
    >
      <div className="bib-panel">
        <SegmentedControl
          size="sm"
          aria-label="书目格式"
          value={format}
          onValueChange={(value) => setFormat(value as BibFormat)}
          items={[
            { value: 'bibtex', label: 'BibTeX' },
            { value: 'biblatex', label: 'BibLaTeX' },
          ]}
        />
        <section className="bib-card">
          <div>
            <strong>单次导出</strong>
            <span>{ids.length} 篇 · References.bib</span>
          </div>
          <Button
            size="sm"
            icon={<Icon name="export" size={15} />}
            disabled={!!busy || !ids.length}
            onClick={exportOnce}
          >
            导出
          </Button>
        </section>
        <section className="bib-card" data-status={current?.status ?? 'idle'}>
          <div>
            <strong>自动更新</strong>
            <span>{current ? current.file : '未设置'}</span>
          </div>
          {current?.status === 'error' && (
            <Button size="sm" disabled={!!busy} onClick={retry}>
              重试
            </Button>
          )}
          <Button size="sm" disabled={!!busy} onClick={bind}>
            {current ? '更换' : '开启'}
          </Button>
          {current && (
            <Button size="sm" disabled={!!busy} onClick={unbind}>
              停用
            </Button>
          )}
          {current?.status !== 'ok' && current && (
            <p role="alert">
              {current.message || (current.status === 'missing' ? '文件已移动或删除' : '文件有外部改动')}
            </p>
          )}
        </section>
        <section className="bib-code">
          <span>Overleaf</span>
          <code>{example(format)}</code>
          <button aria-label="复制 LaTeX 设置" title="复制 LaTeX 设置" disabled={!!busy} onClick={copyExample}>
            <Icon name="copy" size={15} />
          </button>
        </section>
        {busy && <small className="bib-busy">{busy}</small>}
      </div>
    </Dialog>
  )
}
