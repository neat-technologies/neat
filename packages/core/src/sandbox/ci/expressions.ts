import { isRec, own, type Rec } from './yaml.js'

// GitHub's `${{ }}` expressions, evaluated only as far as the file's own literals go
// (sandbox-qa.md section 3, ADR-326). Everything else is unknown, and unknown is carried, never
// guessed: `false && <unknown>` is false, `<unknown> == 'x'` is unknown.

export type Value = { known: true; value: unknown } | { known: false; secret: boolean }

const UNKNOWN: Value = { known: false, secret: false }
const SECRET: Value = { known: false, secret: true }
const lit = (value: unknown): Value => ({ known: true, value })

export interface Scope {
  matrix: Rec
  /** How many entries the matrix has, for `strategy.job-total`. */
  jobTotal?: number
  /** Literal env values. */
  env: Record<string, string>
  /** Names of env values that were left out because they weren't literal, and whether a secret was why. */
  dropped: ReadonlyMap<string, boolean>
  eventName: 'pull_request' | 'push'
}

const MAX_EXPRESSION = 2000
const MAX_NESTING = 40

type Token = { t: 'op' | 'str' | 'num' | 'id'; v: string }

function tokenize(src: string): Token[] | null {
  const out: Token[] = []
  const re = /\s*(?:('(?:[^']|'')*')|(\d+(?:\.\d+)?)|(&&|\|\||==|!=|<=|>=|[!<>()[\],.*])|([A-Za-z_][\w-]*))/y
  let at = 0
  while (at < src.length) {
    if (src.slice(at).trim() === '') break
    re.lastIndex = at
    const m = re.exec(src)
    if (!m) return null
    if (m[1] !== undefined) out.push({ t: 'str', v: m[1].slice(1, -1).replace(/''/g, "'") })
    else if (m[2] !== undefined) out.push({ t: 'num', v: m[2] })
    else if (m[3] !== undefined) out.push({ t: 'op', v: m[3] })
    else out.push({ t: 'id', v: m[4]! })
    at = re.lastIndex
  }
  return out
}

const truthy = (v: unknown): boolean => !(v === false || v === null || v === undefined || v === '' || v === 0)

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase()
  if (typeof a === typeof b) return a === b
  const n = (v: unknown): number => (v === null || v === undefined || v === '' ? 0 : typeof v === 'boolean' ? Number(v) : Number(v))
  return n(a) === n(b)
}

class Parser {
  private i = 0
  private depth = 0
  constructor(
    private readonly toks: Token[],
    private readonly scope: Scope,
  ) {}

  run(): Value {
    const v = this.or()
    if (this.i !== this.toks.length) throw new Error('trailing')
    return v
  }

  private is(v: string): boolean {
    const t = this.toks[this.i]
    return t !== undefined && t.t === 'op' && t.v === v
  }
  private take(v: string): boolean {
    if (!this.is(v)) return false
    this.i++
    return true
  }
  private need(v: string): void {
    if (!this.take(v)) throw new Error('syntax')
  }

  private or(): Value {
    if (++this.depth > MAX_NESTING) throw new Error('nesting')
    let left = this.and()
    while (this.take('||')) {
      const right = this.and()
      if (left.known) left = truthy(left.value) ? left : right
      else left = { known: false, secret: left.secret || (!right.known && right.secret) }
    }
    this.depth--
    return left
  }

  private and(): Value {
    let left = this.compare()
    while (this.take('&&')) {
      const right = this.compare()
      if (left.known) left = truthy(left.value) ? right : left
      else if (right.known && !truthy(right.value)) left = lit(false)
      else left = { known: false, secret: left.secret || (!right.known && right.secret) }
    }
    return left
  }

  private compare(): Value {
    const left = this.unary()
    for (const op of ['==', '!=', '<=', '>=', '<', '>']) {
      if (!this.take(op)) continue
      const right = this.unary()
      if (!left.known) return left
      if (!right.known) return right
      if (op === '==') return lit(sameValue(left.value, right.value))
      if (op === '!=') return lit(!sameValue(left.value, right.value))
      const [a, b] = [Number(left.value), Number(right.value)]
      return lit(op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b)
    }
    return left
  }

  private unary(): Value {
    let not = 0
    while (this.take('!')) not++
    const v = this.primary()
    if (not === 0 || !v.known) return v
    return lit(not % 2 === 1 ? !truthy(v.value) : truthy(v.value))
  }

  private primary(): Value {
    if (this.take('(')) {
      const v = this.or()
      this.need(')')
      return v
    }
    const t = this.toks[this.i++]
    if (!t) throw new Error('syntax')
    if (t.t === 'str') return lit(t.v)
    if (t.t === 'num') return lit(Number(t.v))
    if (t.t !== 'id') throw new Error('syntax')
    if (t.v === 'true' || t.v === 'false') return lit(t.v === 'true')
    if (t.v === 'null') return lit(null)
    if (this.take('(')) {
      const args: Value[] = []
      if (!this.is(')')) {
        do args.push(this.or())
        while (this.take(','))
      }
      this.need(')')
      return this.after(call(t.v.toLowerCase(), args))
    }
    const path: Array<string | null> = [t.v]
    for (;;) {
      if (this.take('.')) {
        const k = this.toks[this.i++]
        if (!k || !(k.t === 'id' || (k.t === 'op' && k.v === '*'))) throw new Error('syntax')
        path.push(k.t === 'id' ? k.v : null)
      } else if (this.take('[')) {
        const k = this.or()
        this.need(']')
        path.push(k.known ? String(k.value) : null)
      } else break
    }
    return context(path, this.scope)
  }

  /** A property read off a function's result is never settled. */
  private after(v: Value): Value {
    let read = false
    while (this.is('.') || this.is('[')) {
      read = true
      if (this.take('.')) this.i++
      else {
        this.take('[')
        this.or()
        this.need(']')
      }
    }
    return read ? UNKNOWN : v
  }
}

function call(name: string, args: Value[]): Value {
  // The reader follows a run in which nothing has failed and nobody cancelled.
  if (name === 'success' || name === 'always') return lit(true)
  if (name === 'failure' || name === 'cancelled') return lit(false)
  const missing = args.find((a) => !a.known)
  if (missing) return missing
  const [a, b] = args.map((x) => (x.known ? x.value : undefined))
  if (name === 'contains' && Array.isArray(a)) return lit(a.some((x) => sameValue(x, b)))
  if (!args.every((x) => x.known && (x.value === null || typeof x.value !== 'object'))) return UNKNOWN
  const [s, u] = [String(a ?? '').toLowerCase(), String(b ?? '').toLowerCase()]
  if (name === 'contains') return lit(s.includes(u))
  if (name === 'startswith') return lit(s.startsWith(u))
  if (name === 'endswith') return lit(s.endsWith(u))
  return UNKNOWN
}

function context(path: Array<string | null>, scope: Scope): Value {
  const [root, ...rest] = path
  const at = (rest.every((p) => p !== null) ? rest : null) as string[] | null
  switch (root?.toLowerCase()) {
    case 'secrets':
      return SECRET
    case 'matrix': {
      if (!at) return UNKNOWN
      let v: unknown = scope.matrix
      for (const k of at) v = isRec(v) ? own(v, k) : undefined
      // A value that is an expression itself is only worked out while CI runs.
      if (JSON.stringify(v ?? '').includes('${{')) return UNKNOWN
      return lit(v === undefined ? '' : v)
    }
    case 'strategy':
      return at?.join('.') === 'job-total' && scope.jobTotal !== undefined ? lit(scope.jobTotal) : UNKNOWN
    case 'env': {
      if (!at || at.length !== 1) return UNKNOWN
      const k = at[0]!
      if (scope.dropped.has(k)) return scope.dropped.get(k) ? SECRET : UNKNOWN
      return Object.prototype.hasOwnProperty.call(scope.env, k) ? lit(scope.env[k]) : UNKNOWN
    }
    case 'runner':
      return at?.join('.') === 'os' ? lit('Linux') : UNKNOWN
    case 'github': {
      const k = at?.join('.')
      if (k === 'token') return SECRET
      if (k === 'event_name') return lit(scope.eventName)
      if (k === 'workspace') return lit(WORKSPACE)
      // NEAT checks an open pull request.
      if (k === 'event.pull_request.draft') return lit(false)
      return UNKNOWN
    }
    // The sandbox restores no cache, so a step that asks whether one was found hears that it wasn't.
    case 'steps':
      return at?.length === 3 && at[1] === 'outputs' && at[2] === 'cache-hit' ? lit('') : UNKNOWN
    // A pull request or a push gives a workflow no inputs.
    case 'inputs':
      return lit('')
    default:
      return UNKNOWN
  }
}

/** Where the checkout sits in the sandbox image, for `github.workspace`. */
export const WORKSPACE = '/app'

export function evaluate(expression: string, scope: Scope): Value {
  if (expression.length > MAX_EXPRESSION) return UNKNOWN
  const toks = tokenize(expression)
  if (!toks || toks.length === 0) return UNKNOWN
  try {
    return new Parser(toks, scope).run()
  } catch {
    return /\bsecrets\b/i.test(expression) ? SECRET : UNKNOWN
  }
}

export type Resolved = { ok: true; text: string } | { ok: false; why: 'secret' | 'expression' }

/** Text with every `${{ }}` in it replaced by its literal, or why one has none. */
export function resolveText(text: string, scope: Scope): Resolved {
  let out = ''
  let at = 0
  for (;;) {
    const open = text.indexOf('${{', at)
    if (open < 0) return { ok: true, text: out + text.slice(at) }
    const close = text.indexOf('}}', open)
    if (close < 0) return { ok: false, why: 'expression' }
    const v = evaluate(text.slice(open + 3, close), scope)
    if (!v.known) return { ok: false, why: v.secret ? 'secret' : 'expression' }
    if (v.value !== null && typeof v.value === 'object') return { ok: false, why: 'expression' }
    out += text.slice(at, open) + String(v.value ?? '')
    at = close + 2
  }
}

/** Whether an `if:` lets its job or step run: yes, no, or not settled by the file. */
export function condition(raw: unknown, scope: Scope): 'yes' | 'no' | 'unknown' {
  if (raw === undefined || raw === null) return 'yes'
  if (typeof raw === 'boolean') return raw ? 'yes' : 'no'
  if (typeof raw !== 'string') return 'unknown'
  const inner = raw.trim().match(/^\$\{\{([\s\S]*)\}\}$/)
  const expression = inner && !inner[1]!.includes('${{') ? inner[1]! : raw
  if (expression.includes('${{')) return 'unknown'
  const v = evaluate(expression, scope)
  return !v.known ? 'unknown' : truthy(v.value) ? 'yes' : 'no'
}
