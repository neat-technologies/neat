import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SecurityCard, SecurityScanResult } from '@neat.is/types'
import { normalizeOsv, type OsvRecord } from '../src/advisories/index.js'
import type { FixDiff } from '../src/advisories/fixdiff.js'
import { runSecurityCommand } from '../src/security-cli.js'
import { parseCommitPatch } from '../src/advisories/fixdiff.js'
import { readFixPreconditions } from '../src/advisories/option-guards.js'
import { INPUT_PRECONDITION_UNCHECKED } from '../src/security-card.js'

// ADR-292 tier 1: a call path into the advisory's own change, checked against the
// option guard that change runs under. Modelled on qs GHSA-w7fw: the fix commit
// changes code inside `if (options.comma ...)`, and `comma` defaults to false.

const ADVISORY = 'GHSA-test-prec-0001'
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

const osv: OsvRecord = {
  id: ADVISORY,
  summary: 'Array limit bypass in comma parsing',
  details: 'Parsing with comma enabled ignores arrayLimit.',
  aliases: [],
  modified: '2026-11-30T00:00:00Z',
  published: '2026-11-01T00:00:00Z',
  database_specific: { cwe_ids: ['CWE-20'], severity: 'MODERATE' },
  affected: [
    {
      package: { name: 'qsx', ecosystem: 'npm', purl: 'pkg:npm/qsx' },
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }],
    },
  ],
} as unknown as OsvRecord

const fixDiff: FixDiff = {
  from: '1.0.0',
  to: '1.0.1',
  fixScope: 'fix-commit',
  changed: [{ file: 'lib/parse.js', symbol: 'parseValues', kind: 'function', status: 'modified', namedInAdvisory: false, inFixCommit: true }],
  preconditions: { hunks: [[{ key: 'comma', test: { kind: 'truthy' } }]], defaults: { comma: false } },
}

const parseJs = [
  "'use strict'",
  'var defaults = { comma: false, arrayLimit: 20 }',
  'function parseValues(str, options) {',
  '  var val = str',
  "  if (options.comma && val.indexOf(',') > -1) {",
  "    val = val.split(',')",
  '  }',
  '  return val',
  '}',
  'function parse(str, opts) {',
  '  var options = Object.assign({}, defaults, opts)',
  '  return parseValues(str, options)',
  '}',
  'exports.parse = parse',
  '',
].join('\n')

async function project(app: string): Promise<string> {
  const root = await tmp('neat-1840-')
  const files: Record<string, unknown> = {
    'node_modules/qsx/package.json': { name: 'qsx', version: '1.0.0', main: 'lib/parse.js' },
    'node_modules/qsx/lib/parse.js': parseJs,
    'package.json': { name: 'shop', main: 'index.js', dependencies: { qsx: '1.0.0' } },
    'package-lock.json': {
      name: 'shop',
      lockfileVersion: 3,
      packages: { '': { name: 'shop', dependencies: { qsx: '1.0.0' } }, 'node_modules/qsx': { version: '1.0.0' } },
    },
    'index.js': app,
  }
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel)
    await fs.mkdir(path.dirname(f), { recursive: true })
    await fs.writeFile(f, typeof body === 'string' ? body : JSON.stringify(body))
  }
  return root
}

async function scan(root: string, pre: FixDiff['preconditions'] = fixDiff.preconditions): Promise<SecurityScanResult> {
  const home = await tmp('neat-1840-home-')
  const file = path.join(home, 'advisories', 'npm', 'qsx@1.0.0.json')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify({ fetchedAt: new Date().toISOString(), advisories: [{ ...normalizeOsv(osv), fixDiff: { ...fixDiff, preconditions: pre } }] }))
  const out: string[] = []
  const err: string[] = []
  const code = await runSecurityCommand(['scan', root, '--json'], {
    env: { NEAT_HOME: home },
    fetchImpl: noNetwork,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  })
  if (code !== 0 && code !== 1) throw new Error(`scan exited ${code}: ${err.join('\n')}`)
  return JSON.parse(out.join('\n')) as SecurityScanResult
}

const cardOf = (r: SecurityScanResult): SecurityCard => {
  const c = [...r.findings, ...r.context].find((x) => x.advisory.id === ADVISORY)
  if (!c) throw new Error(`no card: ${JSON.stringify(r)}`)
  return c
}

describe('option precondition on a reachable fix (#1840, ADR-292)', () => {
  it('grades precondition-unmet when no call site sets the guarded option', async () => {
    const card = cardOf(await scan(await project("const qs = require('qsx')\nfunction handle(q) {\n  return qs.parse(q, { arrayLimit: 5 })\n}\nmodule.exports = { handle }\n")))
    expect(card.reachability.level).toBe('precondition-unmet')
    expect(card.reachability.path?.length).toBeGreaterThan(0)
    expect(card.reachability.precondition?.status).toBe('unmet')
    expect(card.reachability.precondition?.sites[0]?.verdict).toBe('unmet')
    expect(card.reachability.limits.join(' ')).toContain('`comma` is set')
    expect(card.reachability.limits.join(' ')).toContain('Every resolved call site')
    expect(card.headline).toContain('no call site does that')
  })

  it('keeps reachable-static when a call site sets it', async () => {
    const card = cardOf(
      await scan(await project("const qs = require('qsx')\nfunction a(q) { return qs.parse(q) }\nfunction b(q) { return qs.parse(q, { comma: true }) }\nmodule.exports = { a, b }\n")),
    )
    expect(card.reachability.level).toBe('reachable-static')
    expect(card.reachability.precondition?.status).toBe('met')
    // The option guard was checked and met, so only the triggering input is left
    // unchecked; the card never also says the options weren't checked (#1858 review).
    expect(card.reachability.limits).toHaveLength(2)
    expect(card.reachability.limits[0]).toMatch(/^The code the fix changed runs only when .*, and that holds at /)
    expect(card.reachability.limits[1]).toBe(INPUT_PRECONDITION_UNCHECKED)
  })

  it('never reads unmet past the recorded call sites', async () => {
    const calls = Array.from({ length: 24 }, (_, i) => `  qs.parse(q, { arrayLimit: ${i} })`)
    calls.push('  qs.parse(q, { comma: true })')
    const card = cardOf(await scan(await project(`const qs = require('qsx')\nfunction handle(q) {\n${calls.join('\n')}\n}\nmodule.exports = { handle }\n`)))
    expect(card.reachability.level).toBe('reachable-static')
    expect(card.reachability.precondition?.status).toBe('unchecked')
  })

  // #1863 review, point 4: a file that imports the package with no resolved call could set it.
  it('does not claim unmet while a file imports the package with no resolved call', async () => {
    const root = await project("const qs = require('qsx')\nfunction handle(q) {\n  return qs.parse(q)\n}\nmodule.exports = { handle }\n")
    await fs.writeFile(path.join(root, 'other.js'), "const qs = require('qsx')\nmodule.exports = { p: qs.parse }\n")
    const card = cardOf(await scan(root))
    expect(card.reachability.level).toBe('reachable-static')
    expect(card.reachability.precondition?.status).toBe('unchecked')
    expect(card.reachability.limits.join(' ')).toContain('other.js')
  })

  // #1863 delta check: a second, unresolved use in a file that also has a resolved call.
  it('does not claim unmet while the package is used other than as a resolved call', async () => {
    for (const use of [
      'const table = { p: qs.parse }\n  table.p(q, { comma: true })',
      'const p = qs.parse\n  p(q, { comma: true })',
      'qs.parse.call(null, q, { comma: true })',
      'Reflect.apply(qs.parse, null, [q, { comma: true }])',
    ]) {
      const app = `const qs = require('qsx')\nfunction handle(q) {\n  return qs.parse(q)\n}\nfunction other(q) {\n  ${use}\n}\nmodule.exports = { handle, other }\n`
      const card = cardOf(await scan(await project(app)))
      expect(card.reachability.level, use).toBe('reachable-static')
      expect(card.reachability.precondition?.status, use).toBe('unchecked')
      expect(card.reachability.limits.join(' '), use).toContain('index.js')
    }
  })

  // #1863 delta check 2: uses with no binding to follow, in the same file or another.
  it('does not claim unmet past a re-export, an inline require or a dynamic import', async () => {
    const plain = "const qs = require('qsx')\nfunction handle(q) {\n  return qs.parse(q)\n}\nmodule.exports = { handle }\n"
    const cases: { files: Record<string, string>; names: string }[] = [
      { files: { 'other.js': "export { parse } from 'qsx'\n", 'use.js': "import { parse } from './other.js'\nexport const u = (s) => parse(s, { comma: true })\n" }, names: 'other.js' },
      { files: { 'inline.js': "module.exports = (s) => require('qsx').parse(s, { comma: true })\n" }, names: 'inline.js' },
      { files: { 'dyn.js': "module.exports = async (s) => (await import('qsx')).parse(s, { comma: true })\n" }, names: 'dyn.js' },
      { files: { 'index.js': plain.replace('module.exports', "function inl(s) { return require('qsx').parse(s, { comma: true }) }\nmodule.exports") }, names: 'index.js' },
    ]
    for (const c of cases) {
      const root = await project(plain)
      for (const [f, body] of Object.entries(c.files)) await fs.writeFile(path.join(root, f), body)
      const card = cardOf(await scan(root))
      expect(card.reachability.level, c.names).toBe('reachable-static')
      expect(card.reachability.precondition?.status, c.names).toBe('unchecked')
      expect(card.reachability.limits.join(' '), c.names).toContain(c.names)
    }
  })

  it('still grades precondition-unmet through every ESM import form', async () => {
    for (const app of [
      "import { parse } from 'qsx'\nexport function handle(q) {\n  return parse(q, { arrayLimit: 5 })\n}\n",
      "import qs from 'qsx'\nexport function handle(q) {\n  return qs.parse(q, { arrayLimit: 5 })\n}\n",
      "import * as qs from 'qsx'\nexport function handle(q) {\n  return qs.parse(q, { arrayLimit: 5 })\n}\n",
    ]) {
      const card = cardOf(await scan(await project(app)))
      expect(card.reachability.level, app).toBe('precondition-unmet')
    }
  })

  // #1863 delta check 3: a hunk that isn't read never narrows when the fix's code runs.
  describe('hunks that are not read', () => {
    const unmetApp = "const qs = require('qsx')\nfunction handle(q) {\n  return qs.parse(q, { arrayLimit: 5 })\n}\nmodule.exports = { handle }\n"
    const files = new Map([['lib/parse.js', parseJs]])
    const guarded = (n: number) =>
      [`@@ -${n},3 +${n},3 @@`, "   if (options.comma && val.indexOf(',') > -1) {", "-    val = val.split(',')", "+    val = val.split(',').slice(0, 20)", '   }'].join('\n')
    const patchOf = (hunks: string[]) => parseCommitPatch(`diff --git a/lib/parse.js b/lib/parse.js\n--- a/lib/parse.js\n+++ b/lib/parse.js\n${hunks.join('\n')}\n`)

    it('keeps reachable-static for a fix past the hunk cap', async () => {
      const pre = readFixPreconditions(files, files, patchOf(Array.from({ length: 41 }, () => guarded(6))), (f) => f.endsWith('.js'))
      expect(pre?.hunks.slice(0, 40).every((h) => h.length === 1)).toBe(true)
      expect(pre?.hunks.at(-1)).toEqual([])
      const card = cardOf(await scan(await project(unmetApp), pre))
      expect(card.reachability.level).toBe('reachable-static')
    })

    it('keeps reachable-static for a hunk that adds code but cannot be placed', async () => {
      const unplaced = ['@@ -90,2 +90,2 @@', ' function notInEitherRelease() {', '-  return 1', '+  return 2']
      const deletionOnly = ['@@ -95,2 +95,1 @@', ' function alsoNotThere() {', '-  return 3']
      const onlyDeletion = readFixPreconditions(files, files, patchOf([guarded(6), deletionOnly.join('\n')]), (f) => f.endsWith('.js'))
      expect(onlyDeletion?.hunks).toEqual([[{ key: 'comma', test: { kind: 'truthy' } }]])
      const pre = readFixPreconditions(files, files, patchOf([guarded(6), unplaced.join('\n')]), (f) => f.endsWith('.js'))
      expect(pre?.hunks).toContainEqual([])
      const card = cardOf(await scan(await project(unmetApp), pre))
      expect(card.reachability.level).toBe('reachable-static')
    })
  })

  // #1875 review: an exported options object another module writes to.
  it('does not claim unmet for an exported options object another module can write', async () => {
    const root = await project("const qs = require('qsx')\nexport const OPTS = { arrayLimit: 5 }\nexport function handle(q) {\n  return qs.parse(q, OPTS)\n}\n")
    await fs.writeFile(path.join(root, 'setup.js'), "import { OPTS } from './index.js'\nOPTS.comma = true\n")
    const card = cardOf(await scan(root))
    expect(card.reachability.level).toBe('reachable-static')
    expect(card.reachability.precondition?.status).toBe('unchecked')
  })

  it('reads a mutated or passed-through options object as unreadable end to end', async () => {
    for (const app of [
      "const qs = require('qsx')\nfunction handle(q) {\n  const opts = {}\n  opts.comma = true\n  return qs.parse(q, opts)\n}\nmodule.exports = { handle }\n",
      "const qs = require('qsx')\nfunction handle(q, opts) {\n  return qs.parse(q, opts)\n}\nmodule.exports = { handle }\n",
    ]) {
      const card = cardOf(await scan(await project(app)))
      expect(card.reachability.level).toBe('reachable-static')
    }
  })

  it('keeps reachable-static and says so when the options are not readable', async () => {
    const card = cardOf(await scan(await project("const qs = require('qsx')\nfunction handle(q, opts) {\n  return qs.parse(q, opts)\n}\nmodule.exports = { handle }\n")))
    expect(card.reachability.level).toBe('reachable-static')
    expect(card.reachability.precondition?.status).toBe('unchecked')
    expect(card.reachability.limits.join(' ')).toContain('Precondition could not be checked')
  })
})
