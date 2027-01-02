import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { promises as fs } from 'node:fs'
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import git from 'isomorphic-git'
import type { ReconSuitePreset } from '@neat.is/types'
import type { GateConditionProvider } from '../src/gate-providers.js'
import {
  parseReconSuite,
  readReconSuite,
  resolveReconSuite,
  suiteDenyWords,
  suiteFlowRefs,
  suiteFromUnnamedBase,
  withholdUnnamedSkips,
  RECON_SUITE_PATH,
  type ReconSuiteRead,
} from '../src/sandbox/recon-suite.js'
import { gateSuiteFromBase } from '../src/sandbox/suite-from.js'
import { DESTRUCTIVE_GET_WORDS, isDestructiveGet } from '../src/sandbox/destructive-get.js'
import { routePlan } from '../src/sandbox/routes-provider.js'
import { makeGraph } from '../src/graph.js'
import { NodeType } from '@neat.is/types'

// docs/contracts/recon-suite.md (Recon D8): `.neat/recon.yml` read quietly and strictly, and the
// suite resolved from the preset, base and head, where base governs and head only tightens.

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const PRESET: ReconSuitePreset = { budgets: { minutes: 30, fixAttempts: 3 }, personas: ['idiot', 'expert'], platforms: ['web'] }
const ok = (text: string): ReconSuiteRead => {
  const r = parseReconSuite(text)
  if (!r.ok) throw new Error(r.reason)
  return r
}
const none: ReconSuiteRead = { ok: true, suite: {}, present: false }

// The suite written for the demo two-service shop (demo/: service-a calls service-b, which reads
// Postgres) when the contract's experiment ran, with the D8 keys the contract gained since.
const SHOP_SUITE = `
version: 1
budgets:
  minutes: 20
  fixAttempts: 2
personas: [idiot, expert]
platforms: [web]
flows:
  add: ["flow:3f9a1c0b7d2e"]
  skip: ["step:legacy health probe"]
  deny: [archive]
checks:
  routes: block
  steps: block
  replay: warn
testData:
  seeds: [shop-items]
  database: seeded
autoMerge:
  classes: [advisory-bump]
`

describe('readReconSuite on a real checkout', () => {
  let dir: string
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-suite-'))
    await fs.cp(path.join(REPO_ROOT, 'demo', 'service-a'), path.join(dir, 'service-a'), { recursive: true })
    await fs.cp(path.join(REPO_ROOT, 'demo', 'service-b'), path.join(dir, 'service-b'), { recursive: true })
    await git.init({ fs: nodeFs, dir, defaultBranch: 'main' })
    await fs.mkdir(path.join(dir, '.neat'))
    await fs.writeFile(path.join(dir, RECON_SUITE_PATH), SHOP_SUITE)
  })
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('finds the file at the root of the working tree from a service directory', async () => {
    const r = await readReconSuite(path.join(dir, 'service-b'))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.present).toBe(true)
    expect(r.suite.testData?.database).toBe('seeded')
    expect(r.suite.flows?.deny).toEqual(['archive'])
  })

  it('reads a suite path that is a directory as malformed, never as missing', async () => {
    const odd = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-suite-dir-'))
    try {
      await fs.mkdir(path.join(odd, RECON_SUITE_PATH), { recursive: true })
      expect(await readReconSuite(odd)).toEqual({ ok: false, reason: '.neat/recon.yml: could not be read' })
    } finally {
      await fs.rm(odd, { recursive: true, force: true })
    }
  })

  it.skipIf(process.getuid?.() === 0)('reads a suite it has no permission to open as malformed, never as missing', async () => {
    const locked = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-suite-locked-'))
    const file = path.join(locked, RECON_SUITE_PATH)
    try {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, 'personas: [idiot]')
      await fs.chmod(file, 0o000)
      expect(await readReconSuite(locked)).toEqual({ ok: false, reason: '.neat/recon.yml: could not be read' })
    } finally {
      await fs.chmod(file, 0o600).catch(() => {})
      await fs.rm(locked, { recursive: true, force: true })
    }
  })

  it('reads a checkout with no file as an empty suite, not present', async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-suite-none-'))
    try {
      expect(await readReconSuite(empty)).toEqual({ ok: true, suite: {}, present: false, text: '' })
    } finally {
      await fs.rm(empty, { recursive: true, force: true })
    }
  })
})

describe('parseReconSuite: strict, quiet, never quoting a value', () => {
  const SECRETISH = 'sk_live_51Hxyz'
  const malformed: [string, string, string][] = [
    ['an unknown top-level key', 'retries: 3', '.neat/recon.yml: (top level): unrecognized_keys'],
    ['an unknown nested key', 'budgets:\n  minutes: 20\n  hours: 1', '.neat/recon.yml: budgets: unrecognized_keys'],
    ['a bad enum with a secret-shaped value', `checks:\n  routes: ${SECRETISH}`, '.neat/recon.yml: checks.routes: invalid_enum_value'],
    ['a secret-shaped test-data name', `testData:\n  accounts: ["${SECRETISH}"]`, '.neat/recon.yml: testData.accounts.0: invalid_string'],
    ['an auto-merge class core lacks', 'autoMerge:\n  classes: [docs-only]', '.neat/recon.yml: autoMerge.classes.0: invalid_enum_value'],
    ['a flow reference with no prefix', 'flows:\n  skip: [checkout]', '.neat/recon.yml: flows.skip.0: invalid_string'],
    ['a flow id that is not 12 hex', 'flows:\n  add: ["flow:checkout"]', '.neat/recon.yml: flows.add.0: invalid_string'],
    ['warn on a built-in', 'checks:\n  tests: warn', '.neat/recon.yml: checks.tests: cannot be set to warn'],
    ['warn on a proof condition', 'checks:\n  proven-policies: warn', '.neat/recon.yml: checks.proven-policies: cannot be set to warn'],
    ['text that is not YAML', 'budgets: [unclosed', '.neat/recon.yml: not valid YAML'],
    ['a duplicate key', 'personas: [idiot]\npersonas: [expert]', '.neat/recon.yml: not valid YAML'],
    ['an explicit js tag', 'personas: !!js/function "f"', '.neat/recon.yml: not valid YAML'],
    ['an explicit python tag', 'personas: !!python/object:os.system ls', '.neat/recon.yml: not valid YAML'],
    ['a list at the top', '- idiot', '.neat/recon.yml: (top level): invalid_type'],
  ]
  for (const [label, text, reason] of malformed) {
    it(`rejects ${label}`, () => {
      const r = parseReconSuite(text)
      expect(r).toEqual({ ok: false, reason })
      expect(JSON.stringify(r)).not.toContain(SECRETISH)
    })
  }

  it('rejects an alias bomb without expanding it', () => {
    let bomb = 'a: &a [x,x,x,x,x,x,x,x,x]\n'
    let prev = 'a'
    for (let i = 0; i < 9; i++) {
      bomb += `l${i}: &l${i} [${Array(9).fill(`*${prev}`).join(',')}]\n`
      prev = `l${i}`
    }
    expect(parseReconSuite(bomb)).toEqual({ ok: false, reason: '.neat/recon.yml: not valid YAML' })
  })

  it('prints nothing while parsing a file with a tag', () => {
    const warn = console.warn
    const writes: string[] = []
    const errWrite = process.stderr.write.bind(process.stderr)
    console.warn = (...a: unknown[]) => void writes.push(a.join(' '))
    process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write
    try {
      parseReconSuite('personas: !!js/function "secret line"')
    } finally {
      console.warn = warn
      process.stderr.write = errWrite
    }
    expect(writes.join('')).not.toContain('secret line')
  })

  it('reads an empty file as an empty suite', () => {
    expect(parseReconSuite('')).toEqual({ ok: true, suite: {}, present: true })
  })

  it('takes block on a built-in, which changes nothing', () => {
    expect(parseReconSuite('checks:\n  tests: block').ok).toBe(true)
  })
})

describe('resolveReconSuite: base governs, head only tightens (section 5)', () => {
  const base = ok(SHOP_SUITE)

  it('with no file anywhere, is the preset: every check blocks, no auto-merge, no test data', () => {
    const { suite, malformed } = resolveReconSuite({ preset: PRESET, base: none, head: none })
    expect(malformed).toEqual([])
    expect(suite).toEqual({
      budgets: { minutes: 30, fixAttempts: 3 },
      personas: ['idiot', 'expert'],
      platforms: ['web'],
      flows: { add: [], skip: [], deny: [] },
      checks: {},
      testData: { accounts: [], seeds: [] },
      autoMerge: { classes: [] },
    })
  })

  const cases: [string, ReconSuiteRead, ReconSuiteRead, (s: ReturnType<typeof resolveReconSuite>['suite']) => unknown, unknown][] = [
    ['head lowers minutes', base, ok('budgets:\n  minutes: 10'), (s) => s.budgets.minutes, 10],
    ['head raises minutes', base, ok('budgets:\n  minutes: 25'), (s) => s.budgets.minutes, 20],
    ['a file can never raise past the preset maximum', ok('budgets:\n  minutes: 90'), none, (s) => s.budgets.minutes, 30],
    ['head adds a persona', base, ok('personas: [admin]'), (s) => s.personas, ['idiot', 'expert', 'admin']],
    ['head removes a persona', base, ok('personas: [expert]'), (s) => s.personas, ['idiot', 'expert']],
    ['head adds a flow', base, ok('flows:\n  add: ["flow:0123456789ab"]'), (s) => s.flows.add, ['flow:3f9a1c0b7d2e', 'flow:0123456789ab']],
    ['head adds a skip', base, ok('flows:\n  skip: ["flow:3f9a1c0b7d2e"]'), (s) => s.flows.skip, ['step:legacy health probe']],
    ['head adds a deny word, which applies only once merged', base, ok('flows:\n  deny: [export]'), (s) => s.flows.deny, ['archive']],
    ['head turns warn into block', base, ok('checks:\n  replay: block'), (s) => s.checks.replay, 'block'],
    ['head turns block into warn', base, ok('checks:\n  routes: warn'), (s) => s.checks.routes, 'block'],
    ['head removes an auto-merge class', base, ok('autoMerge:\n  classes: []'), (s) => s.autoMerge.classes, []],
    ['head adds an auto-merge class', none, ok('autoMerge:\n  classes: [advisory-bump]'), (s) => s.autoMerge.classes, []],
    ['head changes test data', base, ok('testData:\n  database: staging'), (s) => s.testData.database, 'seeded'],
  ]
  for (const [label, b, h, read, want] of cases) {
    it(label, () => {
      expect(read(resolveReconSuite({ preset: PRESET, base: b, head: h }).suite)).toEqual(want)
    })
  }

  it("a malformed head loosens nothing and is reported; base and the preset govern", () => {
    const head = parseReconSuite('checks:\n  routes: warn\n  extra: [')
    const r = resolveReconSuite({ preset: PRESET, base, head })
    expect(r.malformed).toEqual([{ side: 'head', reason: '.neat/recon.yml: not valid YAML' }])
    expect(r.suite).toEqual(resolveReconSuite({ preset: PRESET, base, head: none }).suite)
  })

  it('hashes the resolved suite: stable across runs, and changed by any change to the suite', () => {
    const a = resolveReconSuite({ preset: PRESET, base, head: none })
    const b = resolveReconSuite({ preset: PRESET, base: ok(SHOP_SUITE), head: none })
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(b.hash).toBe(a.hash)
    expect(resolveReconSuite({ preset: PRESET, base, head: ok('budgets:\n  minutes: 10') }).hash).not.toBe(a.hash)
  })
})

describe('isDestructiveGet decodes before it judges (recon-flows.md section 5)', () => {
  it('matches a word hidden by percent-encoding, once or twice', () => {
    expect(isDestructiveGet('/re%73et')).toBe(true)
    expect(isDestructiveGet('/log%6Fut')).toBe(true)
    expect(isDestructiveGet('/re%2573et')).toBe(true)
    expect(isDestructiveGet('/a%2Fpurge')).toBe(true)
    expect(isDestructiveGet('/items%2F42', ['archive'])).toBe(false)
    expect(isDestructiveGet('/x/%61rchive', ['archive'])).toBe(true)
  })

  it('reads a path the way a request carries it', () => {
    for (const ch of ['\t', '\r', '\n']) {
      expect(new URL(`http://app/re${ch}set`).pathname).toBe('/reset')
      expect(isDestructiveGet(`/re${ch}set`)).toBe(true)
      expect(isDestructiveGet(`/x/pur${ch}ge`)).toBe(true)
    }
    expect(isDestructiveGet('/log%09out')).toBe(true)
    expect(isDestructiveGet('/log%0D%0Aout')).toBe(true)
    expect(isDestructiveGet('/users/\t:id')).toBe(false)
    expect(isDestructiveGet('/x%0Adelete')).toBe(true)
    expect(isDestructiveGet('/list%0Dreset')).toBe(true)
  })

  it('leaves a clean or harmlessly encoded path alone', () => {
    expect(isDestructiveGet('/users/:id')).toBe(false)
    expect(isDestructiveGet('/caf%C3%A9')).toBe(false)
  })

  it('fails closed on an encoding that will not decode, or keeps changing past the cap', () => {
    expect(isDestructiveGet('/orders/%E0%A4%A')).toBe(true)
    expect(isDestructiveGet('/discount/50%')).toBe(true)
    // An encoded `%` decodes to a bare one the next pass can't read: destructive too.
    expect(isDestructiveGet('/discount/50%25off')).toBe(true)
    expect(isDestructiveGet('/discount/50%25')).toBe(true)
    // Four layers of encoding of `s`: still changing after three passes.
    expect(isDestructiveGet('/re%25252573et')).toBe(true)
  })
})

describe('isDestructiveGet (Recon v0 matchesDeny, ported)', () => {
  it("holds v0's ten words", () => {
    expect(DESTRUCTIVE_GET_WORDS).toEqual(['logout', 'delete', 'remove', 'destroy', 'reset', 'restart', 'shutdown', 'purge', 'revoke', 'unsubscribe'])
  })
  const cases: [string, string[] | undefined, boolean][] = [
    ['/logout', undefined, true],
    ['/users/:id/delete', undefined, true],
    ['/CACHE/PURGE', undefined, true],
    ['/api/v1/sessions/revoke-all', undefined, true],
    ['/deleted-items', undefined, false],
    ['/resetting', undefined, false],
    ['/users/{id}', undefined, false],
    ['/reports/archive', ['archive'], true],
    ['/reports/archived', ['archive'], false],
    ['/a.b', ['a.b'], true],
    ['/axb', ['a.b'], false],
  ]
  for (const [template, extra, want] of cases) {
    it(`${template}${extra ? ` with ${extra.join(',')}` : ''} is ${want ? '' : 'not '}destructive`, () => {
      expect(isDestructiveGet(template, extra)).toBe(want)
    })
  }
})

describe('suiteDenyWords', () => {
  const read = (text: string): ReconSuiteRead => parseReconSuite(text)
  const absent: ReconSuiteRead = { ok: true, suite: {}, present: false }

  it("is base's words only: a change can't add a deny word for itself", () => {
    expect(suiteDenyWords(read('flows:\n  deny: [archive]'))).toEqual(['archive'])
    expect(suiteDenyWords(absent)).toEqual([])
  })

  it('takes no words from a malformed base', () => {
    expect(suiteDenyWords(read('flows: [nope'))).toEqual([])
  })

  it('is what the resolver puts in flows.deny, whatever head adds', () => {
    const preset: ReconSuitePreset = { budgets: { minutes: 30, fixAttempts: 3 }, personas: [], platforms: [] }
    const base = read('flows:\n  deny: [archive]')
    const head = read('flows:\n  deny: [export, archive]')
    expect(resolveReconSuite({ preset, base, head }).suite.flows.deny).toEqual(['archive'])
    expect(resolveReconSuite({ preset, base, head }).suite.flows.deny).toEqual(suiteDenyWords(base))
  })

  it('a change that breaks a route and adds a deny word for it still has that route called', () => {
    // GET /reports/archive is the route the change broke. Head adds `archive` to flows.deny in
    // the same change; the routes check takes base's words only, so the route is still called.
    const graph = makeGraph()
    const route = 'route:shop:GET /reports/archive'
    graph.addNode(route, { id: route, type: NodeType.RouteNode, service: 'shop', method: 'GET', pathTemplate: '/reports/archive' } as never)
    const base = read('personas: [idiot]')
    const head = read('flows:\n  deny: [archive]')
    const plan = routePlan(graph, undefined, suiteDenyWords(base))
    expect(plan.calls.map((c) => c.pathTemplate)).toContain('/reports/archive')
    expect(plan.skipped).toEqual([])
    // Once merged, base carries the word and the route is skipped, counted, and reported.
    const merged = routePlan(graph, undefined, suiteDenyWords(head))
    expect(merged.skipped).toEqual([{ method: 'GET', pathTemplate: '/reports/archive', reason: 'destructive-get' }])
  })
})

describe('suiteFlowRefs', () => {
  const read = (text: string): ReconSuiteRead => parseReconSuite(text)
  const A = '"flow:aaaaaaaaaaaa"'
  const B = '"flow:bbbbbbbbbbbb"'

  it('is base\'s and head\'s accepted flows together, and a malformed side adds none', () => {
    expect(suiteFlowRefs(read(`flows:\n  add: [${A}]`), read(`flows:\n  add: [${B}]`))).toEqual(['flow:aaaaaaaaaaaa', 'flow:bbbbbbbbbbbb'])
    expect(suiteFlowRefs(read(`flows:\n  add: [${A}]`), read('flows:\n  add: []'))).toEqual(['flow:aaaaaaaaaaaa'])
    expect(suiteFlowRefs(read('flows: [nope'), read(`flows:\n  add: [${B}]`))).toEqual(['flow:bbbbbbbbbbbb'])
  })

  it('is what the resolver puts in flows.add', () => {
    const preset: ReconSuitePreset = { budgets: { minutes: 30, fixAttempts: 3 }, personas: [], platforms: [] }
    const base = read(`flows:\n  add: [${A}]`)
    const head = read(`flows:\n  add: [${B}, ${A}]`)
    expect(resolveReconSuite({ preset, base, head }).suite.flows.add).toEqual(suiteFlowRefs(base, head))
  })
})

describe('a relaxation only from a known base (recon-suite.md section 5, neat#2477)', () => {
  it('drops a warn and an auto-merge class, and keeps every other key', () => {
    const read = parseReconSuite(
      'version: 1\nbudgets: { minutes: 10 }\nplatforms: [web]\nchecks: { routes: warn, visual: block }\nflows: { deny: [orders], skip: ["step:a"] }\ntestData: { accounts: [admin] }\nautoMerge: { classes: [advisory-bump] }\n',
    )
    const unnamed = suiteFromUnnamedBase(read)
    const { suite } = resolveReconSuite({ preset: { budgets: { minutes: 30, fixAttempts: 2 }, personas: [], platforms: [] }, base: unnamed, head: { ok: true, suite: {}, present: false } })
    expect(suite.checks).toEqual({ visual: 'block' })
    expect(suite.autoMerge.classes).toEqual([])
    expect(suite.budgets.minutes).toBe(10)
    expect(suite.platforms).toContain('web')
    expect(suite.testData.accounts).toEqual(['admin'])
    expect(suite.flows).toMatchObject({ deny: ['orders'], skip: ['step:a'] })
    const bad = parseReconSuite('version: 1\nchecks: { tests: warn }\n')
    expect(suiteFromUnnamedBase(bad)).toBe(bad)
  })

  it('a pass that may rest on a deny word or a skip is unknown, and a fail stays a fail', async () => {
    const pass: GateConditionProvider = { name: 'routes', required: true, run: async () => ({ name: 'routes', status: 'pass', judged: true, detail: 'ok' }) }
    const fail: GateConditionProvider = { name: 'steps', required: true, run: async () => ({ name: 'steps', status: 'fail', detail: 'no' }) }
    const run = async (yml: string) =>
      Promise.all(withholdUnnamedSkips([pass, fail], parseReconSuite(yml)).map(async (p) => (await p.run({} as never)).status))
    expect(await run('version: 1\nflows: { deny: [orders] }\n')).toEqual(['unknown', 'fail'])
    expect(await run('version: 1\nflows: { skip: ["step:a"] }\n')).toEqual(['unknown', 'fail'])
    expect(await run('version: 1\nplatforms: [web]\n')).toEqual(['pass', 'fail'])
  })

  it('relaxes from base only when NEAT_GATE_SUITE_FROM is unset or base', () => {
    expect(gateSuiteFromBase({})).toBe(true)
    expect(gateSuiteFromBase({ NEAT_GATE_SUITE_FROM: 'base' })).toBe(true)
    expect(gateSuiteFromBase({ NEAT_GATE_SUITE_FROM: 'none' })).toBe(false)
    expect(gateSuiteFromBase({ NEAT_GATE_SUITE_FROM: 'other' })).toBe(false)
  })
})
