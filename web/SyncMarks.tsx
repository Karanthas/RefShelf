import {useLayoutEffect, useRef, useState} from 'react'
import {Button, Modal} from 'glisse'
import {Icon} from './Icons'
import {call, type Mark, type Paper} from './native'
import {anchor, mergeMarks, resolveMarks, type Choice, type Merge} from './sync'

type Session = {ticket: string; base: Mark[]; remote: Mark[]}
type Review = Merge & {ticket: string; choices: Choice[]}

function quote(mark: Mark, showPosition = false) {
  return [mark, ...mark.segments ?? []].map(({page, boxes, text}, i) => <span key={i}>
    {showPosition && boxes.length > 0 && <svg className="sync-position" viewBox="0 0 1 1" preserveAspectRatio="none" role="img">
      <title>{`原文位置 · 左 ${(boxes[0][0]*100).toFixed(1)}% · 上 ${(boxes[0][1]*100).toFixed(1)}%`}</title>
      {boxes.map(([x,y,width,height], j) => <rect key={j} x={x} y={y} width={width} height={height}/>)}
    </svg>}
    {page} 页 · {text}
  </span>)
}

export function MarkChoices({local,remote,choice,choose}: {
  local?:Mark; remote?:Mark; choice?:Choice; choose:(side:Choice)=>void
}) {
  const common = local && remote && anchor(local) === anchor(remote)
  return <section>
    {common && <blockquote>{quote(local)}</blockquote>}
    {(['local', 'remote'] as const).map(side => {
      const m = side === 'local' ? local : remote
      return <button key={side} aria-pressed={choice === side} onClick={() => choose(side)}>
        <small>{side === 'local' ? '本机' : '共享目录'}</small>
        {m ? <>
          {!common && quote(m, !!local && !!remote)}
          {(m.translation || local?.translation !== remote?.translation) &&
            <span><Icon name="translate" size={14}/>{m.translation || '无译文'}</span>}
          {(m.note || local?.note !== remote?.note) &&
            <strong><Icon name="note" size={14}/>{m.note || '无笔记'}</strong>}
        </> : '无此批注'}
      </button>
    })}
    {local && remote && <button aria-pressed={choice === 'both'} onClick={() => choose('both')}>保留两份</button>}
  </section>
}

export default function SyncMarks({paper, libraryID, refresh, notify, disabled, syncing, setSyncing}: {
  paper: Paper; libraryID: string; refresh: () => Promise<unknown>; notify: (text: string) => void
  disabled: boolean; syncing: boolean; setSyncing: (value: boolean) => void
}) {
  const [review, setReview] = useState<Review>()
  const active = useRef(true)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  async function sync() {
    if (syncing || disabled) return
    setSyncing(true)
    try {
      let plan = review
      if (!plan) {
        const {id, hash, version, marks} = paper
        const session = await call<Session | null>('syncOpen', {libraryID, id, hash, version})
        if (!session || !active.current) return
        plan = {...mergeMarks(session.base, marks, session.remote), ticket: session.ticket, choices: []}
        if (plan.conflicts.length) return setReview(plan)
      }
      const marks = resolveMarks(plan, plan.choices)
      setReview(undefined)
      const {changed, published} = await call<{changed: boolean; published: boolean}>('syncCommit',
        {libraryID, ticket: plan.ticket, marks})
      if (active.current) notify(changed || published ? '本篇批注已同步' : '批注已是最新')
      await refresh()
    } catch (error) {
      if (active.current) {
        notify(error instanceof Error ? error.message : String(error))
        await refresh().catch(() => {})
      }
    } finally { setSyncing(false) }
  }
  function choose(i: number, choice: Choice) {
    if (!review) return
    const choices = [...review.choices]
    choices[i] = choice
    setReview({...review, choices})
  }
  return <>
    <Button size="sm" title="通过共享文件夹同步本篇批注" aria-label="同步本篇批注" disabled={disabled}
      icon={<Icon name="sync" size={15}/>} loading={syncing} onClick={sync}>同步</Button>
    {review && <Modal open className="sync-review" title="核对批注" closeButton={false}
      onOpenChange={open => { if (!open) setReview(undefined) }} footer={<>
        <Button onClick={() => setReview(undefined)}>稍后</Button>
        <Button variant="filled" disabled={review.conflicts.some((_, i) => !review.choices[i])} onClick={sync}>确认同步</Button>
      </>}>
      <div className="conflict">
        {review.conflicts.map(({local, remote}, i) => {
          return <MarkChoices key={i} local={local} remote={remote} choice={review.choices[i]} choose={side=>choose(i,side)}/>
        })}
      </div>
    </Modal>}
  </>
}
