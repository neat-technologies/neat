import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SecurityCard, SecurityScanResult } from '@neat.is/types'
import { normalizeOsv, type OsvRecord } from '../src/advisories/index.js'
import type { FixDiff } from '../src/advisories/fixdiff.js'
import { readFixPreconditions } from '../src/advisories/option-guards.js'
import { runSecurityCommand } from '../src/security-cli.js'
import { sanitizePatch, sanitizeSrc } from './helpers/sanitize-shape.js'

// ADR-292 tier 2 end to end, modelled on sanitize-html GHSA-jxwj: the fix's branch runs
// only when `allowedTags` is false or holds "textarea" or "xmp". The guard is read by
// the real reader from the package source, and checked against each call site's list.

const ADVISORY = 'GHSA-test-prec-0002'
const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})
async function tmp(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}
const noNetwork = (async (url: string) => {
  throw new Error(`unexpected fetch: ${url}`)
}) as typeof fetch

const osv = {
  id: ADVISORY,
  summary: 'Raw text in an allowed textarea',
  details: 'Text inside an allowed textarea is passed through.',
  aliases: [],
  modified: '2026-11-30T00:00:00Z',
  published: '2026-11-01T00:00:00Z',
  database_specific: { cwe_ids: ['CWE-79'], severity: 'MODERATE' },
  affected: [{ package: { name: 'shx', ecosystem: 'npm', purl: 'pkg:npm/shx' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }],
} as unknown as OsvRecord

const fixed = sanitizeSrc.replace('out += html.text;', 'out += escape(html.text);')
const fixDiff: FixDiff = {
  from: '1.0.0',
  to: '1.0.1',
  fixScope: 'fix-commit',
  changed: [{ file: 'index.js', symbol: 'sanitize', kind: 'function', status: 'modified', namedInAdvisory: false, inFixCommit: true }],
  preconditions: readFixPreconditions(new Map([['index.js', sanitizeSrc]]), new Map([['index.js', fixed]]), sanitizePatch(), (f) => f.endsWith('.js')),
}

async function scanApp(app: string): Promise<SecurityCard> {
  const root = await tmp('neat-1840-t2-')
  const files: Record<string, unknown> = {
    'node_modules/shx/package.json': { name: 'shx', version: '1.0.0', main: 'index.js' },
    'node_modules/shx/index.js': sanitizeSrc,
    'package.json': { name: 'site', main: 'index.js', dependencies: { shx: '1.0.0' } },
    'package-lock.json': { name: 'site', lockfileVersion: 3, packages: { '': { name: 'site', dependencies: { shx: '1.0.0' } }, 'node_modules/shx': { version: '1.0.0' } } },
    'index.js': app,
  }
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel)
    await fs.mkdir(path.dirname(f), { recursive: true })
    await fs.writeFile(f, typeof body === 'string' ? body : JSON.stringify(body))
  }
  const home = await tmp('neat-1840-t2-home-')
  const cache = path.join(home, 'advisories', 'npm', 'shx@1.0.0.json')
  await fs.mkdir(path.dirname(cache), { recursive: true })
  await fs.writeFile(cache, JSON.stringify({ fetchedAt: new Date().toISOString(), advisories: [{ ...normalizeOsv(osv), fixDiff }] }))
  const out: string[] = []
  const err: string[] = []
  const code = await runSecurityCommand(['scan', root, '--json'], { env: { NEAT_HOME: home }, fetchImpl: noNetwork, out: (l) => out.push(l), err: (l) => err.push(l) })
  if (code !== 0 && code !== 1) throw new Error(`scan exited ${code}: ${err.join('\n')}`)
  const r = JSON.parse(out.join('\n')) as SecurityScanResult
  const card = [...r.findings, ...r.context].find((c) => c.advisory.id === ADVISORY)
  if (!card) throw new Error(`no card: ${out.join('\n')}`)
  return card
}

const app = (call: string, before = '') => `const sanitize = require('shx')\n${before}function render(h) {\n  return ${call}\n}\nmodule.exports = { render }\n`

describe('list option preconditions (#1840, ADR-292 tier 2)', () => {
  it('grades precondition-unmet when the default list leaves textarea out', async () => {
    const card = await scanApp(app('sanitize(h)'))
    expect(card.reachability.level).toBe('precondition-unmet')
    expect(card.reachability.limits.join(' ')).toContain('`allowedTags` includes "textarea"')
  })

  it('grades precondition-unmet for a literal list or a const list without it', async () => {
    expect((await scanApp(app("sanitize(h, { allowedTags: ['b', 'a'] })"))).reachability.level).toBe('precondition-unmet')
    expect((await scanApp(app('sanitize(h, { allowedTags: TAGS })', "const TAGS = ['b', 'a']\n"))).reachability.level).toBe('precondition-unmet')
  })

  it('keeps reachable-static when a site allows textarea, or every tag', async () => {
    for (const call of ["sanitize(h, { allowedTags: ['b', 'textarea'] })", "sanitize(h, { allowedTags: ['xmp'] })", 'sanitize(h, { allowedTags: false })']) {
      const card = await scanApp(app(call))
      expect(card.reachability.level, call).toBe('reachable-static')
      expect(card.reachability.precondition?.status, call).toBe('met')
    }
  })

  it('keeps reachable-static on a list it cannot read', async () => {
    for (const [call, before] of [
      ["sanitize(h, { allowedTags: [...base, 'b'] })", "const base = ['p']\n"],
      ['sanitize(h, { allowedTags: TAGS })', "const TAGS = ['b']\nTAGS.push('textarea')\n"],
      ['sanitize(h, { allowedTags: TAGS })', "const TAGS = ['b']\naddTags(TAGS)\n"],
      ['sanitize(h, { allowedTags: TAGS })', "const TAGS = ['b']\nconst A = TAGS\nA.push('textarea')\n"],
      ['sanitize(h, { allowedTags: TAGS })', "const TAGS = ['b']\nconst holder = { tags: TAGS }\nholder.tags.push('textarea')\n"],
      ['sanitize(h, { allowedTags: TAGS })', "export const TAGS = ['b']\n"],
      ['sanitize(h, { allowedTags: pick() })', ''],
    ]) {
      const card = await scanApp(app(call!, before))
      expect(card.reachability.level, call).toBe('reachable-static')
      expect(card.reachability.precondition?.status, call).toBe('unchecked')
    }
  })

  it('reads a mode that turns the branch off as unmet even with textarea allowed', async () => {
    const card = await scanApp(app("sanitize(h, { allowedTags: ['textarea'], disallowedTagsMode: 'escape' })"))
    expect(card.reachability.level).toBe('precondition-unmet')
  })
})
