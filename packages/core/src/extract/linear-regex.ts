// Runs a regular expression in time proportional to its length times the text's, where
// the engine's own backtracking can take a power of the text's length. It reads the
// subset the glob libraries generate (repo-globs.ts): literals, classes, groups,
// alternation, `*` `+` `?`, `^`, `$`, `\b` and lookahead. Anything else is not read at all.
//
// The pattern becomes a state machine, and the text is walked once from its end: at
// each position, which states can reach the end of the pattern from here. A lookahead is
// a machine of its own, answered for the same position before the one that asks.

type RegexNode =
  | { kind: 'char'; source: string }
  | { kind: 'sequence' | 'choice'; of: RegexNode[] }
  | { kind: 'repeat'; of: RegexNode; least: 0 | 1; many: boolean }
  | { kind: 'start' | 'end' }
  | { kind: 'edge'; negative: boolean }
  | { kind: 'look'; of: RegexNode; source: string; negative: boolean }

type Step =
  | { kind: 'char'; test: (c: string) => boolean; next: number }
  | { kind: 'split'; next: number[] }
  | { kind: 'start' | 'end'; next: number }
  | { kind: 'edge'; negative: boolean; next: number }
  | { kind: 'look'; machine: number; negative: boolean; next: number }
  | { kind: 'match' }

interface Machine {
  steps: Step[]
  start: number
}

const isWord = (c: string | undefined): boolean => c !== undefined && /^\w$/.test(c)

class Unreadable extends Error {}

function parse(source: string, unicode: boolean): RegexNode {
  let i = 0
  const choice = (): RegexNode => {
    const of = [sequence()]
    while (source[i] === '|') {
      i++
      of.push(sequence())
    }
    return of.length === 1 ? of[0]! : { kind: 'choice', of }
  }
  const sequence = (): RegexNode => {
    const of: RegexNode[] = []
    while (i < source.length && source[i] !== '|' && source[i] !== ')') of.push(repeated())
    return { kind: 'sequence', of }
  }
  const repeated = (): RegexNode => {
    let node = atom()
    const c = source[i]
    if (c === '*' || c === '+' || c === '?') {
      if (node.kind === 'start' || node.kind === 'end' || node.kind === 'edge' || node.kind === 'look') throw new Unreadable()
      i++
      if (source[i] === '?') i++ // Lazy or greedy, the answer is the same.
      node = { kind: 'repeat', of: node, least: c === '+' ? 1 : 0, many: c !== '?' }
    }
    if (source[i] === '*' || source[i] === '+' || source[i] === '?' || source[i] === '{') throw new Unreadable()
    return node
  }
  const atom = (): RegexNode => {
    const from = i
    const c = source[i++]!
    if (c === '^') return { kind: 'start' }
    if (c === '$') return { kind: 'end' }
    if (c === '(') {
      let look: '=' | '!' | undefined
      if (source[i] === '?') {
        const type = source[i + 1]
        if (type !== ':' && type !== '=' && type !== '!') throw new Unreadable()
        if (type !== ':') look = type
        i += 2
      }
      const inside = i
      const of = choice()
      if (source[i++] !== ')') throw new Unreadable()
      return look ? { kind: 'look', of, source: source.slice(inside, i - 1), negative: look === '!' } : of
    }
    if (c === '[') {
      while (source[i] !== ']') {
        if (i >= source.length) throw new Unreadable()
        i += source[i] === '\\' ? 2 : 1
      }
      i++
    } else if (c === '\\') {
      const e = source[i++]
      if (e === undefined) throw new Unreadable()
      if (unicode && (e === 'p' || e === 'P') && source[i] === '{') i = source.indexOf('}', i) + 1
      else if (e === 'b' || e === 'B') return { kind: 'edge', negative: e === 'B' }
      else if (e === 'x' || e === 'u') i += new RegExp(e === 'x' ? '^[0-9a-f]{2}' : '^[0-9a-f]{4}', 'i').exec(source.slice(i, i + 4))?.[0].length ?? 0
      // A back reference, or a code of more than one character.
      else if (/[ck1-9]/.test(e) || (e === '0' && /[0-7]/.test(source[i] ?? ''))) throw new Unreadable()
    } else if ('*+?{'.includes(c)) throw new Unreadable()
    else if (unicode && c >= '\ud800' && c <= '\udbff' && /[\udc00-\udfff]/.test(source[i] ?? '')) i++
    return { kind: 'char', source: source.slice(from, i) }
  }
  const node = choice()
  if (i < source.length) throw new Unreadable()
  return node
}

// One character's test is the engine's own, so a class or a letter's case means what it does
// there. Patterns share them: a file's lines are made of the same few characters.
const TESTS = new Map<string, (c: string) => boolean>()
const MAX_TESTS = 5_000
const MAX_KNOWN = 1_000

function characterTest(source: string, flags: string): (c: string) => boolean {
  const key = `${flags}/${source}`
  let test = TESTS.get(key)
  if (!test) {
    const re = new RegExp(`^${source}$`, flags)
    const known = new Map<string, boolean>()
    // 0 for a character not asked about yet, 1 for no, 2 for yes.
    const ascii = new Uint8Array(128)
    test = (c) => {
      const code = c.charCodeAt(0)
      if (code < 128) return (ascii[code] ||= re.test(c) ? 2 : 1) === 2
      let hit = known.get(c)
      if (hit === undefined) {
        if (known.size >= MAX_KNOWN) known.clear()
        known.set(c, (hit = re.test(c)))
      }
      return hit
    }
    if (TESTS.size >= MAX_TESTS) TESTS.clear()
    TESTS.set(key, test)
  }
  return test
}

/** The text as an expression with the `i` flag compares it: each character in upper case, when that is one character and doesn't turn it into ASCII. */
export function foldCase(text: string): string {
  if (/^[\x00-\x7f]*$/.test(text)) return text.toUpperCase()
  return text.split('').map((c) => {
    const up = c.toUpperCase()
    return up.length !== 1 || (c.charCodeAt(0) >= 128 && up.charCodeAt(0) < 128) ? c : up
  }).join('')
}

/** The longest text every match holds, or an empty one. */
function requiredText(root: RegexNode): string {
  let longest = ''
  let run = ''
  for (const n of root.kind === 'sequence' ? root.of : []) {
    const literal = n.kind !== 'char' ? undefined : /^\\[^A-Za-z0-9]$/.test(n.source) ? n.source[1] : /^[\\[.]/.test(n.source) ? undefined : n.source
    run = literal === undefined ? '' : run + literal
    if (run.length > longest.length) longest = run
  }
  return longest
}

// Every pattern is asked about one path after another, so the last one is kept.
let folded = { text: '', as: '' }

/** The same test, after a look for a text every match holds. Most names don't have it. */
function lookingFirst(root: RegexNode, flags: string, test: (text: string) => boolean): (text: string) => boolean {
  const needed = requiredText(root)
  if (needed === '' || flags === 'iu') return test
  if (flags !== 'i') return (text) => text.includes(needed) && test(text)
  const wanted = foldCase(needed)
  return (text) => {
    if (folded.text !== text) folded = { text, as: foldCase(text) }
    return folded.as.includes(wanted) && test(text)
  }
}

function build(root: RegexNode, testOf: (source: string) => (c: string) => boolean): Machine[] {
  const machines: Machine[] = []
  const machineOf = (node: RegexNode): number => {
    const steps: Step[] = [{ kind: 'match' }]
    const add = (step: Step): number => steps.push(step) - 1
    // The state that reads `n` and goes on to `next`.
    const from = (n: RegexNode, next: number): number => {
      switch (n.kind) {
        case 'char':
          return add({ kind: 'char', test: testOf(n.source), next })
        case 'sequence':
          return n.of.reduceRight((to, part) => from(part, to), next)
        case 'choice':
          return add({ kind: 'split', next: n.of.map((part) => from(part, next)) })
        case 'repeat': {
          if (!n.many) return add({ kind: 'split', next: [from(n.of, next), next] })
          const again: Step = { kind: 'split', next: [next] }
          const loop = add(again)
          const body = from(n.of, loop)
          again.next.push(body)
          return n.least === 1 ? body : loop
        }
        case 'start':
        case 'end':
          return add({ kind: n.kind, next })
        case 'edge':
          return add({ kind: 'edge', negative: n.negative, next })
        case 'look':
          return add({ kind: 'look', machine: machineOf(n.of), negative: n.negative, next })
      }
    }
    const start = from(node, 0)
    return machines.push({ steps, start }) - 1
  }
  machineOf(root)
  return machines
}

/** A test that answers as `re.test` does for a pattern in the subset, or null for one outside it. */
export function linearTest(re: RegExp): ((text: string) => boolean) | null {
  const flags = re.flags
  if (/[^iu]/.test(flags)) return null
  const unicode = flags.includes('u')
  let root: RegexNode
  try {
    root = parse(re.source, unicode)
  } catch (err) {
    if (err instanceof Unreadable) return null
    throw err
  }
  const testOf = (source: string): ((c: string) => boolean) => characterTest(source, flags)
  // Made when a name first gets as far as needing it.
  let test: ((text: string) => boolean) | undefined
  return lookingFirst(root, flags, (text) => (test ??= machineTest(root, unicode, testOf))(text))
}

function machineTest(root: RegexNode, unicode: boolean, testOf: (source: string) => (c: string) => boolean): (text: string) => boolean {
  // A lookahead's machine is built before the one that asks it, so the list is in order.
  const machines = build(root, testOf).map(({ steps, start }) => {
    // For each state, the ones that go to it: by reading a character, and without.
    const reading: number[][] = steps.map(() => [])
    const free: number[][] = steps.map(() => [])
    steps.forEach((s, at) => {
      if (s.kind === 'char') reading[s.next]!.push(at)
      else if (s.kind === 'split') for (const n of s.next) free[n]!.push(at)
      else if (s.kind !== 'match') free[s.next]!.push(at)
    })
    // The states that reach the end from this position, and the round each was last one of them.
    return { steps, start, reading, free, match: steps.findIndex((s) => s.kind === 'match'), here: [] as number[], after: [] as number[], seen: new Float64Array(steps.length) }
  })
  // How a .gitignore line ends: at the end of the path or at its last slash, so nowhere before.
  // Only where that lookahead is the one there is, since the others are asked at every position.
  const last = root.kind === 'sequence' ? root.of.at(-1) : undefined
  const endsLate = machines.length === 2 && last?.kind === 'look' && !last.negative && last.source === '$|\\/$'
  const main = machines.at(-1)!
  let round = 0
  return (text) => {
    const chars = unicode ? Array.from(text) : text
    for (const m of machines) m.here.length = 0
    for (let pos = chars.length; pos >= 0; pos--) {
      const c = chars[pos]
      round++
      const ended = endsLate && pos < chars.length - 1
      if (ended && main.here.length === 0) return false
      for (const m of machines) {
        if (ended && m !== main) continue
        const { steps, reading, free, seen } = m
        const from = m.here
        const here = (m.here = m.after)
        m.after = from
        here.length = 0
        if (!ended) {
          here.push(m.match)
          seen[m.match] = round
        }
        if (c !== undefined) {
          for (const state of from) {
            for (const s of reading[state]!) {
              const step = steps[s]!
              if (seen[s] === round || step.kind !== 'char' || !step.test(c)) continue
              seen[s] = round
              here.push(s)
            }
          }
        }
        // The list grows as it is walked.
        for (let i = 0; i < here.length; i++) {
          for (const s of free[here[i]!]!) {
            if (seen[s] === round) continue
            const step = steps[s]!
            if (step.kind === 'start' && pos !== 0) continue
            if (step.kind === 'end' && pos !== chars.length) continue
            if (step.kind === 'edge' && (isWord(chars[pos - 1]) !== isWord(c)) === step.negative) continue
            if (step.kind === 'look' && (machines[step.machine]!.seen[machines[step.machine]!.start] === round) === step.negative) continue
            seen[s] = round
            here.push(s)
          }
        }
      }
      if (main.seen[main.start] === round) return true
    }
    return false
  }
}
