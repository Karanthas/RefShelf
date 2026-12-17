import { Checkbox } from 'glisse'
import { Icon } from './Icons'
import { sourceLink, type Hit, type Mark, type Paper } from './native'

export function matchesNote(mark: Mark, term: string) {
  return [mark.text, mark.translation, mark.note, ...(mark.segments ?? []).map(s => s.text)]
    .some(value => value.toLowerCase().includes(term))
}

export function excerpts(papers: Paper[], project: string, term: string) {
  return papers.flatMap(paper => {
    if (paper.trashed || !paper.marks.length || (project && !paper.projects.includes(project))) return []
    const whole = !term || [paper.title, paper.authors, paper.key, paper.doi].some(s => s.toLowerCase().includes(term))
    return paper.marks.filter(mark => whole || matchesNote(mark, term)).reverse()
      .map(mark => ({paper, mark, id: paper.id + '/' + mark.id}))
  })
}

type Entry = ReturnType<typeof excerpts>[number]
export function quoteText({paper, mark}: Entry) {
  const original = [mark, ...mark.segments ?? []].map(part => {
    const link = sourceLink(paper, mark, part)
    return '> ' + part.text.replaceAll('\n', '\n> ') + '\n>\n> [@' + paper.key + ', p. ' + part.page + '](' + link + ')'
  })
  return [...original, mark.translation, mark.note].filter(Boolean).join('\n\n')
}

export function Excerpt({entry, heading, checked, toggle, open, onCopy}: {
  entry: Entry
  heading: boolean
  checked: boolean
  toggle: () => void
  open: (paper: Paper, hit?: Hit) => void
  onCopy: (text: string) => void
}) {
  const {paper, mark} = entry
  return <>
    {heading && <header className="note-heading">
      <Icon name="doc" size={17}/>
      <button className="paper-title" title={paper.title} onClick={() => open(paper)}>{paper.title}</button>
      <button className="note-key" title="复制引用键" onClick={() => onCopy(paper.key)}>{paper.key}</button>
    </header>}
    <article className="note-entry" data-active={checked}>
      <Checkbox aria-label={'选择摘录 ' + mark.text.slice(0, 32)} checked={checked} onCheckedChange={toggle}/>
      <div>
        {[mark, ...mark.segments ?? []].map((part, i) => {
          const valid = mark.hash === paper.hash && part.page > 0 && part.page <= paper.pages
          const box = part.boxes[0]
          const label = !valid ? '位置待核' : '第 ' + part.page + ' 页' + (box ? '' : ' · 整页')
          const jump = () => open(paper, {id:paper.id, hash:mark.hash, page:part.page, box, text:part.text, ocr:false})
          return <div className="note-part" key={i}>
            <button className="passage" disabled={!valid} title={valid ? '回到原文' : '附件版本或页码已变化'} onClick={jump}>{part.text}</button>
            <button className="origin" disabled={!valid} onClick={jump}>{label}</button>
            <button className="plain" aria-label="复制原文链接" title="复制原文链接" onClick={() => onCopy(sourceLink(paper, mark, part))}><Icon name="link" size={16}/></button>
          </div>
        })}
        {mark.translation && <p className="translation">{mark.translation}</p>}
        {mark.note && <p className="comment"><Icon name="note" size={15}/>{mark.note}</p>}
      </div>
      <button className="plain" aria-label="复制带出处的摘录" title="复制带出处的摘录" onClick={() => onCopy(quoteText(entry))}><Icon name="copy" size={16}/></button>
    </article>
  </>
}
