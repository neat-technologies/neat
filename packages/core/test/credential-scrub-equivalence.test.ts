import { describe, expect, it } from 'vitest'
import { redactEmails, redactSecretValues, relativizeHomePaths } from '../src/credential-scrub.js'
import { maskCredentialUrls, redactText } from '../src/connectors/kubernetes/process-context.js'
import { columnsFromSqlStatement } from '../src/identity/sql-table.js'
import { deepestApplicationFrame } from '../src/stacktrace.js'

// Some of these rules are functions, or patterns that find their match from another
// side. Each is held here to the single pattern that states its rule, over generated
// strings: the result must be the same, character for character. A seeded generator, so
// a failure repeats.

const R = '[REDACTED]'
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g
const PROVIDER =
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{20,}|xox[a-eprs]-[A-Za-z0-9-]{10,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:hf_|api_org_)[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}|do[opr]_v1_[a-f0-9]{64}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}|(?:ya29\.|GOCSPX-)[A-Za-z0-9_-]{20,}|xapp-[0-9]-[A-Z0-9]+-[0-9]+-[a-f0-9]{32,})\b/g
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/?#"'<>]+:)[^\s@/?#"'<>]+@/gi
const ENV_NAME =
  /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)[A-Z0-9_]*)(\s*=\s*)(["']?)[^\s"'([{]+\3(?![\w$.([{"'])/g
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
const SEGMENT = '[^\\s\\/\\\\"\'`)\\]},;]+'
const BOUNDARY = '[\\s\\/\\\\"\'`)\\]},;]'
const URL_HOME = new RegExp(`(?<=[A-Za-z][A-Za-z0-9+.-]*:\\/\\/[^\\s\\/]*)\\/(?:Users|home)\\/${SEGMENT}`, 'gi')
const URL_ROOT = new RegExp(`(?<=[A-Za-z][A-Za-z0-9+.-]*:\\/\\/[^\\s\\/]*)\\/root(?=${BOUNDARY}|$)`, 'gi')

function generator(seed: number) {
  const rnd = (): number => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!
  const run = (chars: string, lo: number, hi: number): string => Array.from({ length: lo + Math.floor(rnd() * (hi - lo + 1)) }, () => chars[Math.floor(rnd() * chars.length)]).join('')
  return { rnd, pick, run }
}

/** Strings of `count` pieces from `pieces`, some with a piece repeated. */
function strings(seed: number, count: number, pieces: (g: ReturnType<typeof generator>) => string[]): string[] {
  const g = generator(seed)
  return Array.from({ length: count }, () => {
    let s = ''
    for (let n = 1 + Math.floor(g.rnd() * 8); n > 0; n--) s += g.pick(pieces(g)).repeat(g.rnd() < 0.1 ? 1 + Math.floor(g.rnd() * 5) : 1)
    return s
  })
}

/** Every string scrubbed both ways, with how many the pattern changed. */
function sameAs(inputs: string[], pattern: (s: string) => string, scrub: (s: string) => string): number {
  let changed = 0
  for (const s of inputs) {
    const want = pattern(s)
    if (want !== s) changed++
    if (scrub(s) !== want) expect({ input: s, scrubbed: scrub(s) }).toEqual({ input: s, scrubbed: want })
  }
  return changed
}

const GLUE = [' ', '\n', '.', '-', '_', '/', ':', '@', '"', "'", '(', ',', '=', 'a', 'Z', '0', '\u00e9', '\u212a']

describe('each rule agrees with the pattern that states it', () => {
  it('tokens: JWTs, then provider tokens', () => {
    const inputs = strings(1, 40_000, (g) => {
      const b = (lo: number, hi: number): string => g.run('abzAZ09_-', lo, hi)
      return [...GLUE, 'eyJ', `eyJ${b(6, 11)}`, `eyJ${b(7, 11)}.eyJ${b(7, 11)}.${b(0, 4)}`, 'sk-', `sk-${b(15, 24)}`, `sk-${g.run('az_-', 15, 24)}`, `glpat-${b(18, 23)}`, `xoxb-${b(8, 12)}`, `ghp_${g.run('aZ09', 34, 38)}`, `github_pat_${g.run('aZ0_', 20, 24)}`, `sk_live_${g.run('aZ0', 15, 17)}`, `AIza${b(34, 36)}`, `npm_${g.run('aZ0', 35, 37)}`, `AKIA${g.run('AZ09', 15, 17)}`, `hf_${g.run('aZ0', 28, 32)}`, `SG.${b(15, 17)}.${b(31, 33)}`, `dop_v1_${g.run('af09', 63, 65)}`, `shpat_${g.run('aF09', 31, 33)}`, `ya29.${b(19, 21)}`, `GOCSPX-${b(19, 21)}`, `xapp-1-${g.run('A0', 1, 3)}-${g.run('09', 1, 3)}-${g.run('af09', 31, 33)}`, `xoxe-${b(8, 12)}`, b(1, 9)]
    })
    expect(sameAs(inputs, (s) => s.replace(JWT, R).replace(PROVIDER, R), redactSecretValues)).toBeGreaterThan(1000)
  })

  it('passwords in URLs', () => {
    const inputs = strings(2, 40_000, (g) => [...GLUE, '://', '?', '#', '<', 'http://', 'A+b.c-d://', '1a://', '_a://', `${g.run('ab1+.-_', 0, 4)}://${g.run('ab.\u00e9', 0, 4)}:${g.run('ab:.!', 0, 4)}@${g.run('h.', 0, 3)}`])
    expect(sameAs(inputs, (s) => s.replace(URL_PASSWORD, `$1${R}@`), redactSecretValues)).toBeGreaterThan(1000)
  })

  it('assigned credential names', () => {
    // Upper-case names with a space by the `=`, so no later rule reads them.
    const names = ['SECRET', 'TOKEN', 'PASSWORD', 'PASSWD', 'API_KEY', 'APIKEY', 'PRIVATE_KEY', 'ACCESS_KEY', 'CREDENTIAL', 'CREDENTIALS']
    const inputs = strings(3, 40_000, (g) => [' ', '\n', '.', '-', '_', ',', 'x', 'A', '0', '$', '(', '[', g.pick(names), `${g.run('AZ0_', 0, 3)}${g.pick(names)}${g.run('AZ0_', 0, 3)}${g.pick([' = ', '\t='])}${g.run('ab.$-,(', 0, 5)}`])
    expect(sameAs(inputs, (s) => s.replace(ENV_NAME, `$1$2$3${R}$3`), redactSecretValues)).toBeGreaterThan(1000)
  })

  it('email addresses', () => {
    const inputs = strings(4, 40_000, (g) => [...GLUE, '%', '+', '.co', '.c', '.1', `${g.run('ab.+_%-', 0, 5)}@${g.run('ab-1', 0, 3)}.${g.run('ab1', 0, 3)}`])
    expect(sameAs(inputs, (s) => s.replace(EMAIL, '[email]'), redactEmails)).toBeGreaterThan(1000)
  })

  it('home paths inside URLs', () => {
    // Each starts inside a URL's path or authority, where only these two rules read.
    const inputs = strings(5, 40_000, (g) => ['a', '-', '1', '.', ' ', '?', '\u00e9', '//', `${g.run('aZ1+.-', 0, 3)}://${g.run('ab.:@', 0, 4)}`, 'x://h/Users/', 'x://h/home/a', 'x://h/HOME/b', 'x://h/root', 'x://h/rootfs', 'a/root', 'a/Users/b'])
    const wanted = (s: string): string => s.replace(URL_HOME, '~').replace(URL_ROOT, '~')
    // The other home rules run first; hold only the strings they leave alone.
    const alone = inputs.filter((s) => !/(?<![A-Za-z0-9._~-])\/(?:(?:Users|home)\/|root)/i.test(s))
    expect(sameAs(alone, wanted, relativizeHomePaths)).toBeGreaterThan(1000)
  })

  it('what a process log is scrubbed of', () => {
    const URL_USER = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@]*)@/g
    const URL_SECRET = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s:/@]+:)([^\s/@]+)(@)/g
    const TOKENS =
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bsk_(?:live|test)_[A-Za-z0-9]{10,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bglpat-[A-Za-z0-9_-]{16,}|\bAIza[0-9A-Za-z_-]{30,}|\bneat_pat_[A-Za-z0-9_-]{16,}/g
    const wanted = (s: string): string =>
      s.replace(URL_USER, (_m, scheme: string, user: string) => (user.indexOf(':') > 0 ? `${scheme}${user.slice(0, user.indexOf(':'))}:<redacted>@` : `${scheme}<redacted>@`)).replace(TOKENS, '<redacted>')
    const mark = redactText('http://key@h').slice('http://'.length, -'@h'.length)
    const inputs = strings(6, 40_000, (g) => {
      const b = (lo: number, hi: number): string => g.run('abAB09_-', lo, hi)
      return [' ', '.', '-', '_', '/', '@', 'x', '9', 'h://', '1h+.-://', `h://${g.run('ab.', 0, 3)}:${g.run('ab:', 0, 3)}@h`, 'eyJ', `eyJ${b(7, 9)}`, `eyJ${b(7, 9)}.${b(7, 9)}.${b(7, 9)}`, `ghp_${g.run('aB9', 18, 22)}`, `glpat-${b(15, 17)}`, `AKIA${g.run('AB09', 15, 17)}`, `neat_pat_${b(15, 17)}`]
    })
    expect(sameAs(inputs, (s) => wanted(s).replaceAll('<redacted>', mark), redactText)).toBeGreaterThan(1000)
    expect(sameAs(inputs, (s) => s.replace(URL_SECRET, (_m, head: string, _s: string, at: string) => `${head}${mark}${at}`), maskCredentialUrls)).toBeGreaterThan(1000)
  })

  it('the frames of a stack trace', () => {
    const CALLS: Array<[RegExp, number, number, number]> = [
      [/\bat\s+(.+?)\s+\((.+?):(\d+):\d+\)/, 2, 3, 1],
      [/\bat\s+(.+?):(\d+):\d+/, 1, 2, 0],
      [/\bat\s+(.+?)\((\S+\.\w+):(\d+)\)/, 2, 3, 1],
      [/^\s+(\S+\.\w+):(\d+)(?: \+0x[0-9a-f]+)?\s*$/, 1, 2, 0],
    ]
    const wanted = (s: string): string => {
      for (const [re, file, line, fn] of CALLS) {
        const m = re.exec(s)
        if (m?.[file]) return JSON.stringify({ file: m[file], line: Number(m[line]), ...(fn ? { fn: m[fn] } : {}) })
      }
      return s
    }
    const inputs = strings(7, 40_000, (g) => ['at ', 'at  ', 'at\t', 'at', '\r', '\r ', '\u2028', '\u2029', 'b', 'x.y', ' ', '  ', '(', ')', ' (', '/b/c.js', ':1', ':12:3', ':1:2)', '.c:4)', '.', ':', `f (/x/${g.run('ab.', 1, 3)}.ts:10:2)`, 'm.B.m(B.java:5)'])
    const got = (s: string): string => {
      const frame = deepestApplicationFrame(s)
      return frame ? JSON.stringify({ file: frame.file, line: frame.line, ...(frame.fn ? { fn: frame.fn } : {}) }) : s
    }
    expect(sameAs(inputs, wanted, got)).toBeGreaterThan(1000)
  })

  it('the columns a predicate names', () => {
    const NAMED = /(?:"?[\w$]+"?\.)?"?([a-z_][\w$]*)"?\s*(?:=|<|>|<=|>=|<>|!=|\bis\b|\bin\b|\blike\b)/gi
    const wanted = (s: string): string => {
      const names = [...s.replace(/\s+/g, ' ').trim().matchAll(NAMED)].map((m) => m[1]!.toLowerCase())
      return [...new Set(names)].filter((n) => !/^(and|or|not|null)$/.test(n)).join() || s
    }
    const inputs = strings(8, 40_000, (g) => ['a', 'b1', '_c', '1', '1a', '$', '$is', 'a$in ', 'is', 'in', 'like', ' ', '  ', '\n', '.', '"', '"."', '(', ',', '=', '<', '>', '<=', '!=', '!', ' and ', 'not ', 'null', `"${g.run('ab1$', 1, 3)}".${g.run('ab1$', 1, 3)} = 1`])
    expect(sameAs(inputs, wanted, (s) => columnsFromSqlStatement(`delete from t where 1 ${s}`).join() || s)).toBeGreaterThan(1000)
  })
})
