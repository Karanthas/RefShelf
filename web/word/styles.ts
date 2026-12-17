export type Style = 'numeric' | 'author-year'
export type Source = {
  id: string
  key: string
  title: string
  authors: string
  year: string
  journal: string
  doi: string
}
export type Entry = { paper: Source; locator: string; prefix: string; suffix: string }

// A deliberately small, trusted CSL 1.0 subset. Only these bundled templates
// reach the interpreter; formatWord accepts a style key, never arbitrary XML.
const styles: Record<Style, string> = {
  numeric: `<?xml version="1.0" encoding="utf-8"?>
<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text">
<info><title>RefShelf Numeric</title><id>https://local.refshelf/styles/numeric</id><link href="https://local.refshelf/styles/numeric" rel="self"/><updated>2026-12-17T00:00:00+00:00</updated><category citation-format="numeric"/></info>
<citation><layout prefix="[" suffix="]" delimiter=", "><group delimiter=", "><text variable="citation-number"/><text variable="locator"/></group></layout></citation>
<bibliography><layout suffix="."><group delimiter=". "><text variable="citation-number" prefix="[" suffix="]"/><names variable="author"><name delimiter="; "/><substitute><text variable="title"/></substitute></names><text variable="title"/><text variable="container-title"/><date variable="issued"><date-part name="year"/></date><text variable="DOI" prefix="https://doi.org/"/></group></layout></bibliography>
</style>`,
  'author-year': `<?xml version="1.0" encoding="utf-8"?>
<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text">
<info><title>RefShelf Author–Year</title><id>https://local.refshelf/styles/author-year</id><link href="https://local.refshelf/styles/author-year" rel="self"/><updated>2026-12-17T00:00:00+00:00</updated><category citation-format="author-date"/></info>
<citation disambiguate-add-year-suffix="true"><layout prefix="(" suffix=")" delimiter="; "><group delimiter=", "><names variable="author"><name form="short" delimiter="、" and="symbol" et-al-min="3" et-al-use-first="1"/><substitute><text variable="title"/></substitute></names><date variable="issued"><date-part name="year"/></date><text variable="locator"/></group></layout></citation>
<bibliography><layout suffix="."><group delimiter=". "><names variable="author"><name delimiter="; "/><substitute><text variable="title"/></substitute></names><date variable="issued" prefix="(" suffix=")"><date-part name="year"/></date><text variable="title"/><text variable="container-title"/><text variable="DOI" prefix="https://doi.org/"/></group></layout></bibliography>
</style>`,
}

type Node = { name: string; attributes: Record<string, string>; children: Node[] }
type Context = { source: Source; number: number; locator: string; yearSuffix: string }

function parseXml(xml: string): Node {
  const root: Node = { name: 'document', attributes: {}, children: [] }
  const stack = [root]
  for (const match of xml.matchAll(/<([^>]+)>/gu)) {
    const token = match[1].trim()
    if (!token || token.startsWith('?') || token.startsWith('!')) continue
    if (token.startsWith('/')) {
      if (stack.pop()?.name !== token.slice(1).trim()) throw new Error('内置 CSL 样式无效')
      continue
    }
    const selfClosing = token.endsWith('/')
    const content = selfClosing ? token.slice(0, -1).trim() : token
    const name = content.match(/^\S+/u)?.[0]
    if (!name) throw new Error('内置 CSL 样式无效')
    const attributes: Record<string, string> = {}
    const source = content.slice(name.length)
    for (const item of source.matchAll(/([\w:-]+)="([^"]*)"/gu)) attributes[item[1]] = item[2]
    if (source.replace(/([\w:-]+)="([^"]*)"/gu, '').trim()) throw new Error('内置 CSL 样式无效')
    const node: Node = { name, attributes, children: [] }
    stack.at(-1)?.children.push(node)
    if (!selfClosing) stack.push(node)
  }
  if (stack.length !== 1 || root.children.length !== 1) throw new Error('内置 CSL 样式无效')
  return root.children[0]
}

function child(node: Node, name: string) {
  const result = node.children.find((item) => item.name === name)
  if (!result) throw new Error('内置 CSL 样式无效')
  return result
}

const parsed = Object.fromEntries(
  Object.entries(styles).map(([kind, xml]) => {
    const root = parseXml(xml)
    if (
      root.name !== 'style' ||
      root.attributes.xmlns !== 'http://purl.org/net/xbiblio/csl' ||
      root.attributes.version !== '1.0' ||
      root.attributes.class !== 'in-text'
    )
      throw new Error(`内置 CSL 样式无效: ${kind}`)
    child(root, 'info')
    child(child(root, 'citation'), 'layout')
    child(child(root, 'bibliography'), 'layout')
    return [kind, root]
  }),
) as Record<Style, Node>

const clean = (value: string) => value.replace(/[\r\n\0]+/gu, ' ').trim()
const affix = (value: string) => value.replace(/[\r\n\0]+/gu, ' ')
const cjk = (value: string) => /[\u3400-\u9fff]/u.test(value)
const people = (value: string) =>
  value
    .split(/[;；\n]/u)
    .map(clean)
    .filter(Boolean)
function family(name: string) {
  if (cjk(name)) return name.replace(/[，,].*$/u, '').trim()
  if (name.includes(',')) return name.split(',')[0].trim()
  return name.split(/\s+/u).at(-1) ?? ''
}
function decorate(value: string, node: Node) {
  return value ? affix(node.attributes.prefix ?? '') + value + affix(node.attributes.suffix ?? '') : ''
}
function variable(name: string, context: Context) {
  const source = context.source
  if (name === 'citation-number') return String(context.number)
  if (name === 'locator') return clean(context.locator)
  if (name === 'title') return clean(source.title)
  if (name === 'container-title') return clean(source.journal)
  if (name === 'DOI') return clean(source.doi).replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, '')
  throw new Error(`内置 CSL 含不支持的变量: ${name}`)
}

function renderNames(node: Node, context: Context, used: Set<string>) {
  const names = people(context.source.authors)
  if (!names.length) {
    const replacement = node.children.find((item) => item.name === 'substitute')?.children[0]
    if (!replacement) return ''
    if (replacement.name === 'text' && replacement.attributes.variable)
      used.add(replacement.attributes.variable)
    return render(replacement, context, new Set())
  }
  const nameNode = node.children.find((item) => item.name === 'name')
  if (!nameNode) throw new Error('内置 CSL 样式无效')
  const short = nameNode.attributes.form === 'short'
  const values = short ? names.map(family) : names
  const etAlMin = Number(nameNode.attributes['et-al-min'])
  let result: string
  if (short && Number.isFinite(etAlMin) && names.length >= etAlMin)
    result = values[0] + (cjk(context.source.authors) ? '等' : ' et al.')
  else if (short && values.length === 2 && nameNode.attributes.and === 'symbol')
    result = values.join(cjk(context.source.authors) ? '、' : ' & ')
  else result = values.join(nameNode.attributes.delimiter ?? ', ')
  return decorate(result, node)
}

function render(node: Node, context: Context, used: Set<string>): string {
  if (node.name === 'text') {
    const name = node.attributes.variable
    return !name || used.has(name) ? '' : decorate(variable(name, context), node)
  }
  if (node.name === 'date') {
    if (
      node.attributes.variable !== 'issued' ||
      !node.children.some((item) => item.name === 'date-part' && item.attributes.name === 'year')
    )
      throw new Error('内置 CSL 日期无效')
    const fallback = cjk(context.source.authors + context.source.title) ? '无日期' : 'n.d.'
    const value = clean(context.source.year)
    return decorate(value ? value + context.yearSuffix : fallback, node)
  }
  if (node.name === 'names') return renderNames(node, context, used)
  if (node.name === 'group' || node.name === 'layout')
    return decorate(
      node.children
        .map((item) => render(item, context, used))
        .filter(Boolean)
        .join(node.attributes.delimiter ?? ''),
      node,
    )
  throw new Error(`内置 CSL 含不支持的元素: ${node.name}`)
}

export function formatWord(groups: Entry[][], style: Style) {
  if (!Object.hasOwn(parsed, style)) throw new Error('不支持此外部 CSL 样式')
  const root = parsed[style]
  const citation = child(root, 'citation')
  const citationLayout = child(citation, 'layout')
  const bibliographyLayout = child(child(root, 'bibliography'), 'layout')
  const sources: Source[] = []
  const numbers = new Map<string, number>()
  for (const group of groups)
    for (const { paper } of group)
      if (!numbers.has(paper.id)) {
        numbers.set(paper.id, sources.length + 1)
        sources.push(paper)
      }
  const yearSuffixes = new Map<string, string>()
  if (citation.attributes['disambiguate-add-year-suffix'] === 'true') {
    const collisions = new Map<string, Source[]>()
    const namesNode = child(child(citationLayout, 'group'), 'names')
    for (const source of sources) {
      const key = `${renderNames(namesNode, { source, number: numbers.get(source.id) ?? 0, locator: '', yearSuffix: '' }, new Set())}\0${clean(source.year)}`
      collisions.set(key, [...(collisions.get(key) ?? []), source])
    }
    for (const values of collisions.values())
      if (values.length > 1)
        values.forEach((source, index) => yearSuffixes.set(source.id, String.fromCharCode(97 + index)))
  }
  const context = (source: Source, locator = ''): Context => ({
    source,
    locator,
    number: numbers.get(source.id) ?? 0,
    yearSuffix: yearSuffixes.get(source.id) ?? '',
  })
  const citations = groups.map((group) => {
    if (!group.length) return ''
    const items = group.map((entry) => {
      const used = new Set<string>()
      const value = citationLayout.children
        .map((node) => render(node, context(entry.paper, entry.locator), used))
        .join('')
      return affix(entry.prefix) + value + affix(entry.suffix)
    })
    return decorate(items.join(citationLayout.attributes.delimiter ?? ''), citationLayout)
  })
  const bibliography = sources.length
    ? ['参考文献', ...sources.map((source) => render(bibliographyLayout, context(source), new Set()))].join(
        '\r',
      )
    : ''
  return { citations, bibliography }
}
