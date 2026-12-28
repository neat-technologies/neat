import { describe, expect, it } from 'vitest'
import { templateProducesPath } from '../src/identity/route.js'

// templateProducesPath is held here to the rule stated directly: a rest segment takes any
// run of path segments, an optional one takes one or none, a parameter takes one, and a
// literal takes the one it equals. Every template and path over a small alphabet, then
// generated ones that are longer. A seeded generator, so a failure repeats.

const same = (a: string, b: string): boolean => {
  if (a.toLowerCase() === b.toLowerCase()) return true
  try {
    return decodeURIComponent(a).toLowerCase() === decodeURIComponent(b).toLowerCase()
  } catch {
    return false
  }
}

function produces(tpl: readonly string[], path: readonly string[]): boolean {
  const [seg, ...rest] = tpl
  if (seg === undefined) return path.length === 0
  if (seg === '*') return path.some((_, i) => produces(rest, path.slice(i))) || produces(rest, [])
  if (seg === ':o?' && produces(rest, path)) return true
  return path.length > 0 && (seg.startsWith(':') || same(seg, path[0]!)) && produces(rest, path.slice(1))
}

function words(alphabet: readonly string[], length: number): string[][] {
  return length === 0 ? [[]] : words(alphabet, length - 1).flatMap((w) => alphabet.map((c) => [...w, c]))
}

function check(tpl: string[], path: string[]): boolean {
  const want = produces(tpl, path)
  const got = templateProducesPath(`/${tpl.join('/')}`, `/${path.join('/')}`)
  if (got !== want) expect({ tpl, path, got }).toEqual({ tpl, path, got: want })
  return want
}

describe('a route template produces the paths its segments say', () => {
  it('every template and path of up to five segments', () => {
    const paths = [0, 1, 2, 3, 4, 5].flatMap((n) => words(['a', 'b'], n))
    let produced = 0
    for (const tpl of [0, 1, 2, 3, 4, 5].flatMap((n) => words(['a', 'b', ':p', ':o?', '*'], n))) for (const path of paths) if (check(tpl, path)) produced++
    expect(produced).toBe(85_417)
  })

  it('generated templates, with literals written in other ways', () => {
    let seed = 1
    const rnd = (): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
    }
    const LITERALS = ['a', 'A', '%61', 'b', 'a%2Fb', '%', '%E0%A4%A', '\u03a3', 'a\u03a3', 'a\u03c2', 'K', '%E2%84%AA']
    const some = (from: readonly string[]): string => from[Math.floor(rnd() * from.length)]!
    let produced = 0
    for (let i = 0; i < 30_000; i++) {
      const few = LITERALS.slice(0, 2 + Math.floor(rnd() * (LITERALS.length - 1)))
      const tpl = Array.from({ length: Math.floor(rnd() * 10) }, () => (rnd() < 0.4 ? some([':p', ':o?', '*']) : some(few)))
      const long = i % 10 === 0 ? 70 : 3
      const path = rnd() < 0.7 ? tpl.flatMap((s) => (s === '*' ? Array.from({ length: Math.floor(rnd() * long) }, () => some(few)) : s === ':o?' ? (rnd() < 0.5 ? [some(few)] : []) : [s === ':p' ? some(few) : s])) : Array.from({ length: Math.floor(rnd() * 10) }, () => some(few))
      if (check(tpl, path)) produced++
    }
    expect(produced).toBeGreaterThan(10_000)
    expect(produced).toBeLessThan(28_000)
  })
})
