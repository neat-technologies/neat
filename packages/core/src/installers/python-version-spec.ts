/**
 * Enough of PEP 440 to check a locked or pinned version against the ranges in
 * opentelemetry-bootstrap's table (`>= 1.26.0, < 3`, `~= 3.0`, `< 2`), the way
 * bootstrap checks an installed one. Returns undefined for anything it can't
 * read, and the caller then keeps today's behaviour.
 */

interface Parsed {
  release: number[]
  // Pre-release rank: a=0, b=1, rc=2; final releases rank above all of them.
  pre: [number, number] | null
}

function parse(v: string): Parsed | null {
  const m = v.trim().toLowerCase().match(/^v?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|rc|c|pre|preview)[-_.]?(\d*))?(?:[-_.]?(?:post|rev|r)[-_.]?\d*)?(?:[-_.]?dev[-_.]?\d*)?(?:\+.*)?$/)
  if (!m) return null
  const release = m[1]!.split('.').map(Number)
  let pre: [number, number] | null = null
  if (m[2]) {
    const tag = m[2]
    const rank = tag.startsWith('a') ? 0 : tag.startsWith('b') ? 1 : 2
    pre = [rank, Number(m[3] || 0)]
  }
  return { release, pre }
}

function compare(a: Parsed, b: Parsed): number {
  const n = Math.max(a.release.length, b.release.length)
  for (let i = 0; i < n; i++) {
    const d = (a.release[i] ?? 0) - (b.release[i] ?? 0)
    if (d !== 0) return d
  }
  if (a.pre && !b.pre) return -1
  if (!a.pre && b.pre) return 1
  if (a.pre && b.pre) return a.pre[0] - b.pre[0] || a.pre[1] - b.pre[1]
  return 0
}

function one(v: Parsed, clause: string): boolean | undefined {
  const m = clause.trim().match(/^(~=|===|==|!=|<=|>=|<|>)\s*(.+)$/)
  if (!m) return undefined
  const op = m[1]!
  const raw = m[2]!.trim()
  if (raw.endsWith('.*')) {
    if (op !== '==' && op !== '!=') return undefined
    const prefix = raw.slice(0, -2).split('.').map(Number)
    const match = prefix.every((p, i) => (v.release[i] ?? 0) === p)
    return op === '==' ? match : !match
  }
  const w = parse(raw)
  if (!w) return undefined
  const c = compare(v, w)
  switch (op) {
    case '>=':
      return c >= 0
    case '>':
      return c > 0
    case '<=':
      return c <= 0
    case '<':
      return c < 0
    case '==':
    case '===':
      return c === 0
    case '!=':
      return c !== 0
    case '~=': {
      // ~= X.Y means >= X.Y, == X.*; ~= X.Y.Z means >= X.Y.Z, == X.Y.*.
      if (w.release.length < 2) return undefined
      const head = w.release.slice(0, -1)
      return c >= 0 && head.every((p, i) => (v.release[i] ?? 0) === p)
    }
  }
  return undefined
}

// True or false when every clause of `spec` (comma-separated) can be judged.
export function satisfies(version: string, spec: string): boolean | undefined {
  const v = parse(version)
  if (!v) return undefined
  const clauses = spec.split(',').map((c) => c.trim()).filter(Boolean)
  if (clauses.length === 0) return true
  let all = true
  for (const clause of clauses) {
    const r = one(v, clause)
    if (r === undefined) return undefined
    if (!r) all = false
  }
  return all
}
