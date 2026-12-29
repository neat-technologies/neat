// Readers of a repository's files whose time grows with the file and no faster. A regex
// that looks for an opening text and then runs to its close starts that run again at each
// opening, and one that starts with `^\s*` starts again at each blank line.

/** The first `needle` at or after `from`, for calls whose `from` only grows. The text is read once. */
export function forwardFinder(text: string, needle: string): (from: number) => number {
  let at = 0
  let looked = false
  return (from) => {
    if (at !== -1 && (!looked || at < from)) at = text.indexOf(needle, from)
    looked = true
    return at
  }
}

export interface Span {
  open: RegExpExecArray
  /** What stands between the opening and its close. */
  body: string
  start: number
  /** Just past the close, and past `tail` when one is given. */
  end: number
  tail?: RegExpExecArray
}

/**
 * Every `open … close` in order, as the lazy regex `open[^]*?close(tail)` finds them. `open`
 * is global and holds the opening only. `tail` is sticky, and starts at the close itself: a
 * span whose close it doesn't match is left out, and the search goes on past its opening.
 */
export function* closedSpans(text: string, open: RegExp, close: string, tail?: RegExp): Generator<Span> {
  const nextClose = forwardFinder(text, close)
  let refused = -1
  open.lastIndex = 0
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const from = open.lastIndex
    const at = nextClose(from)
    if (at === -1) return
    if (at === refused) continue
    let t: RegExpExecArray | null = null
    if (tail) {
      tail.lastIndex = at
      t = tail.exec(text)
      if (!t) {
        refused = at
        continue
      }
    }
    const end = t ? tail!.lastIndex : at + close.length
    open.lastIndex = end
    yield { open: m, body: text.slice(from, at), start: m.index, end, ...(t ? { tail: t } : {}) }
    open.lastIndex = end
  }
}

/** What the first `open … close` holds. */
export function firstBlock(text: string, open: RegExp, close: string): string | undefined {
  for (const { body } of closedSpans(text, open, close)) return body
  return undefined
}

/** The text without the spans, or with `by` in the place of each. */
export function replaceSpans(text: string, spans: Iterable<Pick<Span, 'start' | 'end'>>, by = ''): string {
  let out = ''
  let last = 0
  for (const s of spans) {
    out += text.slice(last, s.start) + by
    last = s.end
  }
  return out + text.slice(last)
}

/** `<tag …>…</tag>` blocks of an XML file, each up to the first closing tag. */
export function* xmlBlocks(text: string, tag: string): Generator<Span> {
  const nextEnd = forwardFinder(text, '>')
  const nextClose = forwardFinder(text, `</${tag}>`)
  const open = new RegExp(`<${tag}\\b`, 'g')
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const gt = nextEnd(open.lastIndex)
    const at = gt === -1 ? -1 : nextClose(gt + 1)
    if (at === -1) return
    const end = at + tag.length + 3
    yield { open: m, body: text.slice(gt + 1, at), start: m.index, end }
    open.lastIndex = end
  }
}

/** The trimmed text of the first `<tag>…</tag>` that holds only text. */
export function xmlText(text: string, tag: string): string | undefined {
  for (const m of text.matchAll(new RegExp(`<${tag}>([^<]+)</${tag}>`, 'g'))) {
    const value = m[1]!.trim()
    if (value) return value
  }
  return undefined
}

let lines: { text: string; starts: number[] } = { text: '', starts: [0] }

function lineStarts(text: string): number[] {
  if (lines.text !== text) {
    const starts = [0]
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
    lines = { text, starts }
  }
  return lines.starts
}

/** The line an offset falls on, from 1. The last text's line starts are kept for the next call. */
export function lineAt(text: string, offset: number): number {
  const starts = lineStarts(text)
  let low = 0
  let high = starts.length
  while (high - low > 1) {
    const mid = (low + high) >> 1
    if (starts[mid]! <= offset) low = mid
    else high = mid
  }
  return low + 1
}

/** The text of a line, from 1, without its `\n`; undefined past the last one. */
export function lineText(text: string, line: number): string | undefined {
  const starts = lineStarts(text)
  const from = starts[line - 1]
  return from === undefined ? undefined : text.slice(from, line < starts.length ? starts[line]! - 1 : text.length)
}
