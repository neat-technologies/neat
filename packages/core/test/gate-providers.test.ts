import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GateConditionSchema, type GateCondition, type SecurityDiff } from '@neat.is/types'
import {
  GateProviderRegistry,
  gateEvidence,
  gateProviders,
  evaluateGateProviders,
  runGateProviders,
  type GateConditionProvider,
  type GateContext,
  type GateProviderResult,
} from '../src/gate-providers.js'
import { buildGateVerdict, gateFromCheckouts, type GateCheckoutsDeps, type GateVerdictInput } from '../src/pr-verdict.js'
import { makeGraph } from '../src/graph.js'

// The condition-provider seam for the no-regression gate (ADR-277). A required provider
// that throws or returns unknown fails the verdict; a provider named after a built-in
// replaces it in place and always counts; a non-required provider is reported only.

const cleanDiff = (): SecurityDiff =>
  ({
    advisories: 'mirror',
    asOf: '2026-11-29T00:00:00Z',
    stale: 0,
    errors: [],
    base: { ref: 'base', inventory: 0 },
    head: { ref: 'head', inventory: 0 },
    introduced: [],
    removed: [],
    stillPresent: [],
    context: { introduced: [], removed: [] },
  }) as SecurityDiff

const emptyExtract: GateCheckoutsDeps['extract'] = async () => ({ extractionErrors: 0, skippedFiles: 0 })

const provider = (
  name: string,
  required: boolean,
  run: (ctx: GateContext) => Promise<GateProviderResult> | GateProviderResult,
): GateConditionProvider => ({ name, required, run: async (ctx) => run(ctx) })

const ok = (name: string): GateProviderResult => ({ name, status: 'pass', judged: true, detail: 'ok' })

const ctx = (): GateContext => ({
  baseDir: '/b',
  headDir: '/h',
  baseGraph: makeGraph(),
  headGraph: makeGraph(),
  changedPaths: [],
})

// Every built-in passes, so `passed` turns only on the provider conditions.
const greenInput = (extra: GateVerdictInput['extra']): GateVerdictInput => ({
  introducedDivergences: [],
  securityDiff: cleanDiff(),
  observedBreaks: [],
  affectedFiles: 1,
  affectedServices: 1,
  gate: { tests: 'pass' },
  extra,
})

describe('runGateProviders', () => {
  it('turns a provider that throws into an unknown condition without its message', async () => {
    const [r] = await runGateProviders(
      [provider('boots', true, () => { throw new Error('secret at /home/me/app.ts:12') })],
      ctx(),
    )
    expect(r!.condition.status).toBe('unknown')
    expect(r!.condition.name).toBe('boots')
    expect(r!.condition.detail).not.toContain('secret')
    expect(r!.required).toBe(true)
  })

  it("keeps a provider's reason and coverage note on the condition it files", async () => {
    const [u, p] = await runGateProviders(
      [
        provider('routes', true, () => ({ name: 'routes', status: 'unknown', detail: 'no plan', reason: 'no-runtime-plan' })),
        provider('steps', true, () => ({ name: 'steps', status: 'pass', judged: true, detail: 'ok', coverage: { note: 'none declared, not applicable' } })),
      ],
      ctx(),
    )
    expect(u!.condition).toEqual({ name: 'routes', status: 'unknown', detail: 'no plan', reason: 'no-runtime-plan' })
    expect(p!.condition).toEqual({ name: 'steps', status: 'pass', detail: 'ok', coverage: { note: 'none declared, not applicable' } })
    // A coverage note never decides the verdict; a reason never turns an unknown into a pass.
    const verdict = buildGateVerdict(greenInput([
      { condition: p!.condition, required: true },
      { condition: u!.condition, required: false },
    ]))
    expect(verdict.passed).toBe(true)
    expect(verdict.conditions.find((c) => c.name === 'steps')!.coverage).toEqual({ note: 'none declared, not applicable' })
    expect(buildGateVerdict(greenInput([{ condition: u!.condition, required: true }])).passed).toBe(false)
  })

  it('files a pass that says neither empty nor judged as unknown, NEAT side, and never strips judged onto the condition (neat-infra#757)', async () => {
    const [bare, marked] = await runGateProviders(
      [
        provider('bare', true, () => ({ name: 'bare', status: 'pass', detail: 'looked at nothing' }) as never),
        provider('marked', true, () => ok('marked')),
      ],
      ctx(),
    )
    expect(bare!.condition).toEqual({ name: 'bare', status: 'unknown', reason: 'sandbox-unavailable', detail: 'the bare check passed without saying whether it judged anything' })
    expect(marked!.condition).toEqual({ name: 'marked', status: 'pass', detail: 'ok' })
  })

  it('files a pass whose coverage.empty is outside the closed set as unknown, even beside judged', async () => {
    for (const empty of [null, '', false, 'made-up', 0]) {
      const [r] = await runGateProviders(
        [provider('odd', true, () => ({ name: 'odd', status: 'pass', judged: true, detail: 'x', coverage: { note: 'n', empty } }) as never)],
        ctx(),
      )
      expect(r!.condition, String(empty)).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    }
    const [good] = await runGateProviders([provider('ok', true, () => ({ name: 'ok', status: 'pass', detail: 'x', coverage: { note: 'n', empty: 'nothing-to-check' } }))], ctx())
    expect(good!.condition).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check' } })
  })

  it('keeps coverage.empty on a pass and drops it from any other status (neat-infra#757)', async () => {
    const empty = { note: 'pages visited', covered: 0, total: 0, empty: 'nothing-to-check' as const }
    const [p, u] = await runGateProviders(
      [
        provider('ui', true, () => ({ name: 'ui', status: 'pass', detail: 'no pages to visit', coverage: empty })),
        provider('visual', true, () => ({ name: 'visual', status: 'unknown', detail: 'x', reason: 'visual-unproven', coverage: empty })),
      ],
      ctx(),
    )
    expect(p!.condition.coverage).toEqual(empty)
    expect(u!.condition.coverage).toEqual({ note: 'pages visited', covered: 0, total: 0 })
    expect(GateConditionSchema.safeParse(u!.condition).success).toBe(true)
  })

  it('drops a reason on a condition that is not unknown', async () => {
    const [r] = await runGateProviders(
      [provider('steps', true, () => ({ name: 'steps', status: 'fail', detail: 'a step failed', reason: 'build-failed' }) as GateCondition)],
      ctx(),
    )
    expect(r!.condition).toEqual({ name: 'steps', status: 'fail', detail: 'a step failed' })
  })

  it('names the condition after the provider, whatever name the run returns', async () => {
    const [r] = await runGateProviders([provider('boots', false, () => ok('something-else'))], ctx())
    expect(r!.condition).toEqual({ name: 'boots', status: 'pass', detail: 'ok' })
  })

  it('keeps going after a provider throws, in order', async () => {
    const out = await runGateProviders(
      [provider('a', true, () => { throw new Error('x') }), provider('b', true, () => ok('b'))],
      ctx(),
    )
    expect(out.map((e) => [e.condition.name, e.condition.status])).toEqual([['a', 'unknown'], ['b', 'pass']])
  })

  it('refuses two providers with one name', async () => {
    await expect(runGateProviders([provider('a', true, () => ok('a')), provider('a', false, () => ok('a'))], ctx())).rejects.toThrow(
      /more than once/,
    )
  })
})

describe("a run result's required (no-regression-gate.md section 5)", () => {
  it('replaces the static required for that run, for a run-weighted provider, and says so', async () => {
    const { evaluated } = await evaluateGateProviders(
      [
        { name: 'visual', required: false, runWeighted: true, run: async () => ({ ...ok('visual'), required: true }) },
        { name: 'other', required: true, runWeighted: true, run: async () => ({ ...ok('other'), required: false }) },
      ],
      ctx(),
    )
    expect(evaluated.map((e) => e.required)).toEqual([true, false])
    expect(evaluated[0]!.condition.detail).toBe('ok (required in this run)')
    expect(evaluated[1]!.condition.detail).toBe('ok (not required in this run)')
  })

  it("is ignored from any provider that isn't run-weighted", async () => {
    const { evaluated } = await evaluateGateProviders([{ name: 'ui', required: true, run: async () => ({ ...ok('ui'), required: false }) }], ctx())
    expect(evaluated[0]!.required).toBe(true)
    expect(evaluated[0]!.condition.detail).toBe('ok')
  })

  it('keeps the static value when the run throws, or returns none', async () => {
    const { evaluated } = await evaluateGateProviders(
      [
        { name: 'a', required: false, runWeighted: true, run: async () => { throw new Error('x') } },
        { name: 'b', required: true, runWeighted: true, run: async () => ok('b') },
      ],
      ctx(),
    )
    expect(evaluated.map((e) => e.required)).toEqual([false, true])
    expect(evaluated[1]!.condition.detail).toBe('ok')
  })
})

describe('applies and note (no-regression-gate.md section 5)', () => {
  it('leaves out a provider whose applies is false, without running it', async () => {
    let ran = false
    const p: GateConditionProvider = { name: 'ui', required: true, applies: () => false, run: async () => { ran = true; return ok('ui') } }
    const { evaluated } = await evaluateGateProviders([p, provider('other', true, () => ok('other'))], ctx())
    expect(evaluated.map((e) => e.condition.name)).toEqual(['other'])
    expect(ran).toBe(false)
  })

  it('runs a provider whose applies is true, sync or async', async () => {
    const { evaluated } = await evaluateGateProviders(
      [
        { name: 'a', required: true, applies: () => true, run: async () => ok('a') },
        { name: 'b', required: true, applies: async () => true, run: async () => ok('b') },
      ],
      ctx(),
    )
    expect(evaluated.map((e) => e.condition.status)).toEqual(['pass', 'pass'])
  })

  it('makes a throw in applies unknown, never left out, without its message', async () => {
    const { evaluated } = await evaluateGateProviders(
      [{ name: 'ui', required: true, applies: () => { throw new Error('secret /home/me') }, run: async () => ok('ui') }],
      ctx(),
    )
    expect(evaluated).toHaveLength(1)
    expect(evaluated[0]!.condition).toMatchObject({ name: 'ui', status: 'unknown' })
    expect(evaluated[0]!.condition.detail).not.toContain('secret')
    expect(evaluated[0]!.required).toBe(true)
  })

  it('collects notes whether or not the provider applies, and drops a throwing or empty one', async () => {
    const { evaluated, notes } = await evaluateGateProviders(
      [
        { name: 'ui', required: true, applies: () => false, note: () => 'UI testing: web found; UI driver not available yet', run: async () => ok('ui') },
        { name: 'visual', required: false, note: () => { throw new Error('x') }, run: async () => ok('visual') },
        { name: 'other', required: false, note: async () => '  ', run: async () => ok('other') },
      ],
      ctx(),
    )
    expect(notes).toEqual(['UI testing: web found; UI driver not available yet'])
    expect(evaluated.map((e) => e.condition.name)).toEqual(['visual', 'other'])
  })

  it("puts a provider's note on the verdict's coverage notes, which never decide passed", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-applies-test-'))
    const baseDir = path.join(root, 'repo-base')
    const headDir = path.join(root, 'repo-head')
    await fs.mkdir(baseDir, { recursive: true })
    await fs.mkdir(headDir, { recursive: true })
    try {
      const verdict = await gateFromCheckouts({
        baseDir,
        headDir,
        gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
        providers: [{ name: 'ui', required: true, applies: () => false, note: () => 'UI driver not available yet', run: async () => ok('ui') }],
        deps: { extract: emptyExtract, scanDiff: async () => cleanDiff() },
      })
      expect(verdict.conditions.map((c) => c.name)).not.toContain('ui')
      expect(verdict.coverage).toEqual({ complete: true, notes: ['UI driver not available yet'] })
      expect(verdict.passed).toBe(true)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('gateEvidence', () => {
  it('groups evidence by section and provider, and drops what has no section', async () => {
    const evaluated = await runGateProviders(
      [
        { name: 'boots', required: true, section: 'sandbox', run: async () => ({ ...ok('boots'), evidence: { image: 'x' } }) },
        { name: 'lean', required: true, section: 'proofs', run: async () => ({ ...ok('lean'), evidence: [1] }) },
        { name: 'plain', required: true, run: async () => ({ ...ok('plain'), evidence: 'ignored' }) },
        { name: 'broken', required: true, section: 'sessions', run: async () => { throw new Error('x') } },
      ],
      ctx(),
    )
    expect(gateEvidence(evaluated)).toEqual({ sandbox: { boots: { image: 'x' } }, proofs: { lean: [1] } })
  })
})

describe('GateProviderRegistry', () => {
  it('lists providers in registration order and refuses a duplicate name', () => {
    const r = new GateProviderRegistry()
    r.register(provider('a', true, () => ok('a')))
    r.register(provider('b', false, () => ok('b')))
    expect(r.list().map((p) => p.name)).toEqual(['a', 'b'])
    expect(() => r.register(provider('a', true, () => ok('a')))).toThrow(/already registered/)
    expect(r.unregister('a')).toBe(true)
    expect(r.list().map((p) => p.name)).toEqual(['b'])
  })
})

describe('buildGateVerdict with provider conditions', () => {
  const extra = (name: string, status: GateCondition['status'], required: boolean) => ({
    condition: { name, status, detail: 'd' },
    required,
  })

  it('passes when every built-in and every required provider passes', () => {
    const v = buildGateVerdict(greenInput([extra('boots', 'pass', true)]))
    expect(v.conditions.map((c) => c.name)).toEqual(['blast-radius', 'tests', 'no-new-divergence', 'security', 'boots'])
    expect(v.passed).toBe(true)
  })

  it('fails closed on a required provider that is unknown or fails', () => {
    expect(buildGateVerdict(greenInput([extra('boots', 'unknown', true)])).passed).toBe(false)
    expect(buildGateVerdict(greenInput([extra('boots', 'fail', true)])).passed).toBe(false)
  })

  it('reports a non-required provider without letting it decide the verdict', () => {
    const v = buildGateVerdict(greenInput([extra('coverage', 'fail', false)]))
    expect(v.conditions.at(-1)).toEqual({ name: 'coverage', status: 'fail', detail: 'd' })
    expect(v.passed).toBe(true)
  })

  it('lets a tests provider replace the built-in tests condition in place', () => {
    const input = { ...greenInput([extra('tests', 'pass', true)]), gate: {} }
    const v = buildGateVerdict(input)
    expect(v.conditions.map((c) => c.name)).toEqual(['blast-radius', 'tests', 'no-new-divergence', 'security'])
    expect(v.conditions[1]).toEqual({ name: 'tests', status: 'pass', detail: 'd' })
    expect(v.passed).toBe(true)
  })

  it('counts a provider that replaces a built-in even when it says it is not required', () => {
    expect(buildGateVerdict(greenInput([extra('tests', 'fail', false)])).passed).toBe(false)
  })

  it('refuses two conditions under one name, a built-in name included', () => {
    expect(() => buildGateVerdict(greenInput([extra('boots', 'pass', true), extra('boots', 'fail', false)]))).toThrow(/more than once/)
    expect(() => buildGateVerdict(greenInput([extra('tests', 'pass', true), extra('tests', 'fail', true)]))).toThrow(/more than once/)
  })

  it('is the four built-ins alone when there are no providers', () => {
    const v = buildGateVerdict(greenInput(undefined))
    expect(v.conditions).toHaveLength(4)
    expect(v.passed).toBe(true)
  })
})

describe('gateFromCheckouts with providers', () => {
  let baseDir: string
  let headDir: string

  beforeAll(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-providers-test-'))
    baseDir = path.join(root, 'repo-base')
    headDir = path.join(root, 'repo-head')
    await fs.mkdir(baseDir, { recursive: true })
    await fs.mkdir(headDir, { recursive: true })
    // A non-source file: the extraction here is stubbed empty, and a changed source
    // file with no node would make blast radius unknown (#1855).
    await fs.writeFile(path.join(headDir, 'notes.md'), 'added\n')
  })

  afterAll(async () => {
    await fs.rm(path.dirname(baseDir), { recursive: true, force: true })
  })

  const deps = { extract: emptyExtract, scanDiff: async () => cleanDiff() }

  it('hands a provider both checkouts, both graphs and the changed paths', async () => {
    let seen: GateContext | undefined
    const verdict = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { blastRadius: { maxFiles: 50, maxServices: 10 } },
      providers: [provider('tests', true, (c) => { seen = c; return ok('tests') })],
      deps,
    })
    expect(seen!.baseDir).toBe(baseDir)
    expect(seen!.headDir).toBe(headDir)
    expect(seen!.changedPaths).toEqual(['notes.md'])
    expect(typeof seen!.baseGraph.order).toBe('number')
    expect(typeof seen!.headGraph.order).toBe('number')
    expect(verdict.conditions.find((c) => c.name === 'tests')!.status).toBe('pass')
    expect(verdict.passed).toBe(true)
  })

  it('fails closed when a required provider throws', async () => {
    const verdict = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
      providers: [provider('boots', true, () => { throw new Error('no') })],
      deps,
    })
    expect(verdict.conditions.at(-1)!.status).toBe('unknown')
    expect(verdict.passed).toBe(false)
  })

  it('reads the process-wide registry when no providers are passed', async () => {
    gateProviders.register(provider('registered', true, () => ok('registered')))
    try {
      const verdict = await gateFromCheckouts({
        baseDir,
        headDir,
        gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
        deps,
      })
      expect(verdict.conditions.map((c) => c.name)).toContain('registered')
      expect(verdict.passed).toBe(true)
    } finally {
      gateProviders.unregister('registered')
    }
  })
})

// The tests check's closed fields reach the verdict, not only the provider's result (neat#2441):
// the real tests provider, with Docker faked, through the gate's provider loop and verdict.
describe("the tests check's testRunner and testNeeds on the verdict", () => {
  const ok = (over: Record<string, unknown> = {}) => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1000, ...over })
  let dir: string
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-tests-fields-'))
  })
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })
  const verdictOf = async (exec: (cmd: string, args: string[]) => Promise<ReturnType<typeof ok>>) => {
    const { sandboxTestsProvider } = await import('../src/sandbox/tests-provider.js')
    const { evaluated } = await evaluateGateProviders([sandboxTestsProvider({ exec: exec as never })], { ...ctx(), baseDir: dir, headDir: dir })
    return buildGateVerdict(greenInput(evaluated)).conditions.find((c) => c.name === 'tests')!
  }

  it('carries testRunner beside no-tests-ran', async () => {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true })
    await fs.writeFile(path.join(dir, 'requirements.txt'), 'pytest\n')
    const tests = await verdictOf(async (_c, args) => (args[0] === 'run' ? ok({ code: 5 }) : args[0] === 'inspect' ? ok({ stdout: 'false\n' }) : ok()))
    expect(tests).toMatchObject({ status: 'unknown', reason: 'no-tests-ran', testRunner: 'pytest' })
  })

  it('carries testNeeds beside base-unrun', async () => {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
    let builds = 0
    let runs = 0
    const tests = await verdictOf(async (_c, args) => {
      if (args[0] === 'build') return ok({ code: ++builds === 2 ? 1 : 0 })
      if (args[0] === 'run') return ++runs === 1 ? ok({ code: 1, stderr: 'Error: connect ECONNREFUSED 10.0.0.2:5432' }) : ok()
      if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
      return ok()
    })
    expect(tests).toMatchObject({ status: 'unknown', reason: 'base-unrun', testNeeds: 'database' })
    expect(tests).not.toHaveProperty('testRunner')
  })

  it('drops either field beside a reason that does not allow it', async () => {
    const [r] = await runGateProviders(
      [provider('tests', true, () => ({ name: 'tests', status: 'unknown', detail: 'x', reason: 'build-failed', testRunner: 'pytest', testNeeds: 'database' }) as GateCondition)],
      ctx(),
    )
    expect(r!.condition).toEqual({ name: 'tests', status: 'unknown', detail: 'x', reason: 'build-failed' })
  })
})

// A check's last question (no-regression-gate.md section 5, neat#2461).
describe('a check’s last question', () => {
  const said: string[] = []
  const withLast = (last: GateConditionProvider['last']): GateConditionProvider[] => {
    said.length = 0
    const p = (name: string): GateConditionProvider => provider(name, true, () => (said.push(name), ok(name)))
    return [{ ...p('tests'), last: async (...a) => (said.push('last'), last!(...a)) }, p('routes')]
  }
  const fail: GateProviderResult = { name: 'tests', status: 'fail', detail: 'gone' }
  const status = async (providers: GateConditionProvider[], opts: Parameters<typeof evaluateGateProviders>[2] = {}) => (await evaluateGateProviders(providers, ctx(), opts)).evaluated.map((e) => e.condition.detail)

  it('comes after every check, and is told its own answer', async () => {
    let told = ''
    const providers = withLast(async (_c, answer) => ((told = answer.detail), fail))
    expect(await status(providers)).toEqual(['gone', 'ok'])
    expect(said).toEqual(['tests', 'routes', 'last'])
    expect(told).toBe('ok')
  })
  it('keeps the answer when it says nothing, throws, or has too little time', async () => {
    expect(await status(withLast(async () => null))).toEqual(['ok', 'ok'])
    expect(await status(withLast(async () => Promise.reject(new Error('no'))))).toEqual(['ok', 'ok'])
    expect(await status(withLast(async () => fail), { now: () => 0, deadline: 70_000 })).toEqual(['ok', 'ok'])
    expect(said).not.toContain('last')
    expect(await status(withLast(async () => fail), { now: () => 0, deadline: 90_000 })).toEqual(['gone', 'ok'])
  })
  it('is stopped in time to clean up', async () => {
    const slow = withLast(() => new Promise(() => {}))
    expect(await status(slow, { deadline: Date.now() + 20_050, minStartMs: 0 })).toEqual(['ok', 'ok'])
    expect(said).toContain('last')
  })
})
