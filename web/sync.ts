import type {Mark} from './native'

type Conflict = {local?: Mark; remote?: Mark}
export type Choice = 'local' | 'remote' | 'both'
export type Merge = {marks: Mark[]; conflicts: Conflict[]}

export const markID = () => crypto.getRandomValues(new Uint32Array(4)).join('-')
const index = (marks: Mark[]) => new Map(marks.map(m => [m.id, m]))
// Treat the quote and all of its positions as one edit, regardless of JSON key order.
export const anchor = (m: Mark) => JSON.stringify([m.hash, ...[m, ...m.segments ?? []].map(s => [s.page, s.text, s.boxes])])
const same = (a?: Mark, b?: Mark) => a === b || !!(a && b && a.note === b.note &&
  a.translation === b.translation && anchor(a) === anchor(b))

export function mergeMarks(base: Mark[], local: Mark[], remote: Mark[], reviewMissing = false): Merge {
  const before = index(base), here = index(local), there = index(remote)
  const marks: Mark[] = [], conflicts: Conflict[] = []
  for (const id of new Set([...there.keys(), ...here.keys()])) {
    const b = before.get(id), l = here.get(id), r = there.get(id)
    if (reviewMissing && !b && (!l || !r)) {
      // Pairing two existing libraries cannot distinguish a new note from an old deletion.
      conflicts.push({local:l,remote:r})
    } else if (same(l, r) || same(b, r)) {
      if (l) marks.push(l)
    } else if (same(b, l)) {
      if (r) marks.push(r)
    } else if (!b || !l || !r) {
      conflicts.push({local: l, remote: r})
    } else {
      // Carry independent edits into both choices, including when another field conflicts.
      const original = anchor(b)
      const left = {...(anchor(l) === original ? r : l)}
      const right = {...(anchor(r) === original ? l : r)}
      for (const field of ['note', 'translation'] as const) {
        left[field] = l[field] === b[field] ? r[field] : l[field]
        right[field] = r[field] === b[field] ? l[field] : r[field]
      }
      if (same(left, right)) marks.push(left)
      else conflicts.push({local: left, remote: right})
    }
  }
  return {marks, conflicts}
}

export function resolveMarks(merge: Merge, choices: Choice[]): Mark[] {
  const result = [...merge.marks]
  merge.conflicts.forEach((conflict, i) => {
    const choice = choices[i]
    if (choice === 'both' && conflict.local && conflict.remote) {
      result.push(conflict.local, {...conflict.remote, id: markID()})
    } else if (choice === 'local' || choice === 'remote') {
      const mark = conflict[choice]
      if (mark) result.push(mark)
    } else throw new Error('请先核对冲突的标注')
  })
  return result
}
