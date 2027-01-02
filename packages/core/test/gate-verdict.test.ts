import { describe, it, expect } from 'vitest'
import { EdgeType, Provenance, serviceId } from '@neat.is/types'
import type { Divergence, SecurityDiff, SecurityDiffEntry } from '@neat.is/types'
import { buildGateVerdict, type GateVerdictInput } from '../src/pr-verdict.js'

// ADR-277: the four tri-state conditions + the parallel Sniper-targetable findings. Fail-closed:
// an unevaluable condition is unknown and `passed` is true only when all four pass. observed-break
// findings ride the list but never affect a condition or `passed`.

const common = { confidence: 0.9, reason: 'r', recommendation: 'rec' }

const configMismatch = (source: string, field = 'port'): Divergence =>
  ({
    type: 'config-mismatch',
    source,
    target: source,
    kind: 'address-port',
    field,
    evidence: [
      { role: 'caller address', value: 'a:1', location: 'x:1', provenance: Provenance.EXTRACTED },
      { role: 'service port', value: '2', location: 'Service s', provenance: Provenance.OBSERVED },
    ],
    ...common,
  }) as Divergence

const missingObserved = (source: string, target: string): Divergence =>
  ({ type: 'missing-observed', source, target, edgeType: EdgeType.CALLS, ...common }) as Divergence

const sdiff = (over: Partial<SecurityDiff> = {}): SecurityDiff =>
  ({
    advisories: 'mirror',
    asOf: '2026-11-15T00:00:00Z',
    stale: 0,
    errors: [],
    base: { ref: 'b', inventory: 0 },
    head: { ref: 'h', inventory: 0 },
    introduced: [],
    removed: [],
    stillPresent: [],
    context: { introduced: [], removed: [] },
    ...over,
  }) as SecurityDiff

const vulnEntry = (advisoryId: string, pkg: string, card: Record<string, unknown> = {}): SecurityDiffEntry =>
  ({
    advisoryId,
    ecosystem: 'npm',
    package: pkg,
    service: 'api',
    before: null,
    after: {
      kind: 'security',
      id: 'card',
      service: 'api',
      advisory: { id: advisoryId },
      dependency: { version: '1.2.3', manifest: { file: 'package.json' } },
      fix: { fixedIn: ['1.2.4'] },
      reachability: { level: 'imported', importers: [{ file: 'src/app.ts', line: 7, provenance: 'EXTRACTED' }], observed: [], supporting: [] },
      ...card,
    },
  }) as unknown as SecurityDiffEntry

const input = (over: Partial<GateVerdictInput> = {}): GateVerdictInput => ({
  introducedDivergences: [],
  securityDiff: sdiff(),
  observedBreaks: [],
  affectedFiles: 1,
  affectedServices: 1,
  gate: { tests: 'pass' },
  ...over,
})

const reasonOf = (v: ReturnType<typeof buildGateVerdict>, name: string) => v.conditions.find((c) => c.name === name)

describe('buildGateVerdict (ADR-277)', () => {
  it('all four conditions pass, no findings => passed', () => {
    const v = buildGateVerdict(input())
    expect(v.conditions.map((c) => c.name)).toEqual(['blast-radius', 'tests', 'no-new-divergence', 'security'])
    expect(v.conditions.every((c) => c.status === 'pass')).toBe(true)
    expect(v.findings).toHaveLength(0)
    expect(v.passed).toBe(true)
  })

  it('a test outcome handed in by the caller says it was attested, not run by NEAT', () => {
    const v = buildGateVerdict(input())
    expect(v.conditions.find((c) => c.name === 'tests')!.detail).toBe('test suite: pass (attested by caller, not run by NEAT)')
  })

  it('an absent test outcome is unknown and fails closed', () => {
    const v = buildGateVerdict(input({ gate: {} }))
    expect(reasonOf(v, 'tests')).toMatchObject({ status: 'unknown', reason: 'tests-not-run' })
    expect(v.passed).toBe(false)
  })

  it('asked to leave tests out, there is no tests condition and the rest decide (ADR-348)', () => {
    const v = buildGateVerdict(input({ gate: { tests: 'none' } }))
    expect(v.conditions.map((c) => c.name)).toEqual(['blast-radius', 'no-new-divergence', 'security'])
    expect(v.passed).toBe(true)
    expect(buildGateVerdict(input({ gate: { tests: 'none' }, securityDiff: null })).passed).toBe(false)
    expect(buildGateVerdict(input({ gate: { tests: 'fail' } })).passed).toBe(false)
  })

  it('a counted divergence fails no-new-divergence and emits a divergence finding', () => {
    const v = buildGateVerdict(input({ introducedDivergences: [configMismatch('service:a')] }))
    expect(v.conditions.find((c) => c.name === 'no-new-divergence')!.status).toBe('fail')
    expect(v.findings.filter((f) => f.kind === 'divergence')).toHaveLength(1)
    expect(v.passed).toBe(false)
  })

  it('missing-observed does not count (a new edge has had no chance to be observed)', () => {
    const v = buildGateVerdict(input({ introducedDivergences: [missingObserved('service:a', 'service:b')] }))
    expect(v.conditions.find((c) => c.name === 'no-new-divergence')!.status).toBe('pass')
    expect(v.findings.filter((f) => f.kind === 'divergence')).toHaveLength(0)
  })

  it('security is unknown when advisories are off or the scan did not run, never pass', () => {
    const off = buildGateVerdict(input({ securityDiff: sdiff({ asOf: null, advisories: 'disabled' }) }))
    const sec = off.conditions.find((c) => c.name === 'security')!
    expect(sec.status).toBe('unknown')
    expect(sec.detail).toMatch(/disabled/)
    expect(off.passed).toBe(false)
    expect(buildGateVerdict(input({ securityDiff: null })).conditions.find((c) => c.name === 'security')!.status).toBe(
      'unknown',
    )
  })

  it('an introduced vulnerability fails security and emits a vulnerability finding', () => {
    const v = buildGateVerdict(input({ securityDiff: sdiff({ introduced: [vulnEntry('GHSA-xxxx', 'left-pad')] }) }))
    expect(v.conditions.find((c) => c.name === 'security')!.status).toBe('fail')
    const f = v.findings.find((fi) => fi.kind === 'vulnerability')!
    expect(f.advisoryId).toBe('GHSA-xxxx')
    expect(f.fixedIn).toBe('1.2.4')
    expect(f.provenance).toBe(Provenance.EXTRACTED)
    expect(f.findingId).toMatch(/^[0-9a-f]{64}$/)
    expect(v.passed).toBe(false)
  })

  it('a precondition-unmet vulnerability is never a gate fail or a finding (ADR-292)', () => {
    const unmet = vulnEntry('GHSA-yyyy', 'qs', {
      reachability: { level: 'precondition-unmet', importers: [], path: [], observed: [], supporting: [] },
    })
    const v = buildGateVerdict(input({ securityDiff: sdiff({ introduced: [unmet] }) }))
    expect(v.conditions.find((c) => c.name === 'security')!.status).toBe('pass')
    expect(v.findings.filter((fi) => fi.kind === 'vulnerability')).toEqual([])
    expect(v.passed).toBe(true)
  })

  it("a vulnerability limited to an OS the service doesn't build for is never a gate fail or a finding (security-card.md §2e)", () => {
    const elsewhere = vulnEntry('GO-2099-0006', 'stdlib', {
      reachability: { level: 'reachable-static', importers: [], path: [], observed: [], supporting: [], platform: { goos: ['windows'], target: { os: 'linux', image: 'golang:1.22' }, applies: false } },
    })
    const v = buildGateVerdict(input({ securityDiff: sdiff({ introduced: [elsewhere] }) }))
    expect(v.conditions.find((c) => c.name === 'security')!.status).toBe('pass')
    expect(v.findings.filter((fi) => fi.kind === 'vulnerability')).toEqual([])
    // Without a known OS it still counts.
    const unknownOs = vulnEntry('GO-2099-0006', 'stdlib', {
      reachability: { level: 'reachable-static', importers: [], path: [], observed: [], supporting: [], platform: { goos: ['windows'] } },
    })
    expect(buildGateVerdict(input({ securityDiff: sdiff({ introduced: [unknownOs] }) })).conditions.find((c) => c.name === 'security')!.status).toBe('fail')
  })

  // Where a vulnerability finding points depends on how it is fixed (#1751, ruled 2026-11-21).
  describe('a vulnerability finding points at code by fix type', () => {
    const finding = (card: Record<string, unknown>) =>
      buildGateVerdict(input({ securityDiff: sdiff({ introduced: [vulnEntry('GHSA-xxxx', 'left-pad', card)] }) })).findings.find(
        (fi) => fi.kind === 'vulnerability',
      )!
    const bump = { fix: { fixedIn: ['1.2.4'], action: { kind: 'bump-to-fixedIn', to: '1.2.4', via: [] } } }
    const replace = { fix: { fixedIn: null, action: { kind: 'remove-or-replace', reason: 'no fixed release' } } }

    it('a bump points at the manifest, on the importing service', () => {
      const f = finding({ ...bump, dependency: { version: '1.2.3', manifest: { file: '/package-lock.json', line: 12 } } })
      expect(f.affectedNode).toBe(serviceId('api'))
      expect(f.locus).toEqual({ file: 'package-lock.json', line: 12 })
    })

    it('a bump with no recorded manifest file has no locus', () => {
      const f = finding({ ...bump, dependency: { version: '1.2.3', manifest: { file: '' } } })
      expect(f.affectedNode).toBe(serviceId('api'))
      expect(f.locus).toBeNull()
    })

    it('a remove-or-replace on a reachable-static card points at the head of the call path', () => {
      const caller = 'symbol:api:src/routes/orders.ts#OrderRoute.handle'
      const f = finding({
        ...replace,
        reachability: {
          level: 'reachable-static',
          importers: [{ file: 'src/app.ts', line: 7, provenance: 'EXTRACTED' }],
          path: [{ from: caller, to: 'symbol:dep:npm:left-pad@1.2.3:index.js#leftPad', provenance: 'EXTRACTED' }],
          observed: [],
          supporting: [],
        },
      })
      expect(f.affectedNode).toBe(caller)
      expect(f.locus).toEqual({ file: 'src/routes/orders.ts', symbol: 'OrderRoute.handle' })
    })

    it('a call path that starts at a file points at the file', () => {
      const f = finding({
        ...replace,
        reachability: {
          level: 'reachable-static',
          importers: [],
          path: [{ from: 'file:api:src/boot.ts', to: 'symbol:dep:npm:left-pad@1.2.3:index.js#leftPad', provenance: 'EXTRACTED' }],
          observed: [],
          supporting: [],
        },
      })
      expect(f.affectedNode).toBe('file:api:src/boot.ts')
      expect(f.locus).toEqual({ file: 'src/boot.ts' })
    })

    it('a remove-or-replace on a reachable-observed card points at the importer seen running', () => {
      const runner = 'symbol:api:src/jobs/sync.ts#syncAll'
      const f = finding({
        ...replace,
        reachability: {
          level: 'reachable-observed',
          importers: [{ file: 'src/app.ts', line: 7, provenance: 'EXTRACTED' }],
          observed: [{ source: 'instrumentation-scope', at: '2026-11-21T00:00:00Z', provenance: 'OBSERVED' }],
          supporting: [{ kind: 'importer-observed', symbol: runner, at: '2026-11-21T00:00:00Z' }],
        },
      })
      expect(f.affectedNode).toBe(runner)
      expect(f.locus).toEqual({ file: 'src/jobs/sync.ts', symbol: 'syncAll' })
      expect(f.provenance).toBe(Provenance.OBSERVED)
    })

    it('a remove-or-replace with no first-party caller points at the service with no locus', () => {
      // Imported only: an importer is not a caller, so nothing is named.
      const f = finding(replace)
      expect(f.affectedNode).toBe(serviceId('api'))
      expect(f.locus).toBeNull()
    })

    it('the finding id does not depend on where it points', () => {
      const a = finding(bump).findingId
      const b = finding({
        ...replace,
        reachability: {
          level: 'reachable-static',
          importers: [],
          path: [{ from: 'symbol:api:src/a.ts#f', to: 'symbol:dep:npm:left-pad@1.2.3:index.js#leftPad', provenance: 'EXTRACTED' }],
          observed: [],
          supporting: [],
        },
      }).findingId
      expect(a).toBe(b)
    })
  })

  it('blast radius over a ceiling the repo set fails', () => {
    const v = buildGateVerdict(input({ affectedFiles: 999, gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } } }))
    expect(v.conditions.find((c) => c.name === 'blast-radius')!.status).toBe('fail')
    expect(v.passed).toBe(false)
    expect(v.advisory).toBeUndefined()
  })

  it('an observed break is a finding but never affects passed', () => {
    const v = buildGateVerdict(input({ observedBreaks: [{ id: 'service:x' }] }))
    const f = v.findings.find((fi) => fi.kind === 'observed-break')!
    expect(f.affectedNode).toBe('service:x')
    expect(f.locus).toBeNull()
    expect(f.provenance).toBe(Provenance.OBSERVED)
    expect(v.passed).toBe(true)
  })

  it('findingId is a deterministic 64-char lowercase hex digest', () => {
    const a = buildGateVerdict(input({ introducedDivergences: [configMismatch('service:a')] })).findings[0]!
    const b = buildGateVerdict(input({ introducedDivergences: [configMismatch('service:a')] })).findings[0]!
    expect(a.findingId).toBe(b.findingId)
    expect(a.findingId).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('the built-in conditions say why they are unknown (ADR-315)', () => {
  it('blast-radius: changed files not in the graph is graph-uncovered, NEAT side', () => {
    expect(reasonOf(buildGateVerdict(input({ uncoveredPaths: ['src/new.ts'] })), 'blast-radius')).toMatchObject({ status: 'unknown', reason: 'graph-uncovered' })
  })
  it('tests: an outcome handed in carries no reason', () => {
    expect(reasonOf(buildGateVerdict(input()), 'tests')?.reason).toBeUndefined()
  })
  it('security: advisories disabled is the repo side, a lookup that failed is NEAT side', () => {
    expect(reasonOf(buildGateVerdict(input({ securityDiff: sdiff({ asOf: null, advisories: 'disabled' } as never) })), 'security')).toMatchObject({ status: 'unknown', reason: 'advisories-off' })
    expect(reasonOf(buildGateVerdict(input({ securityDiff: null })), 'security')).toMatchObject({ status: 'unknown', reason: 'advisories-unavailable' })
  })
  it('every unknown built-in condition carries a reason with a side', async () => {
    const { GATE_UNKNOWN_REASON_SIDE } = await import('@neat.is/types')
    const v = buildGateVerdict(input({ uncoveredPaths: ['x.ts'], gate: {}, securityDiff: null }))
    for (const c of v.conditions.filter((c) => c.status === 'unknown')) {
      expect(c.reason, c.name).toBeDefined()
      expect(GATE_UNKNOWN_REASON_SIDE[c.reason!], c.name).toBeDefined()
    }
  })
})

// ADR-325 (Deniz, 2026-12-24): over the default limit only warns unless the repo set its own.
describe('blast radius over the default limit warns, and a limit the repo sets blocks (ADR-325)', () => {
  const blast = (v: ReturnType<typeof buildGateVerdict>) => v.conditions.find((c) => c.name === 'blast-radius')!
  const tests = { tests: 'pass' as const }

  it('over the default with nothing set passes, keeps its fail and its count, and is listed in advisory', () => {
    const v = buildGateVerdict(input({ affectedFiles: 41, dependentFiles: 22, affectedServices: 4 }))
    expect(blast(v)).toMatchObject({ status: 'fail', detail: '63 file(s) (41 changed, 22 depend on them), 4 service(s) (ceiling 50/10)' })
    expect(v.advisory).toEqual(['blast-radius'])
    expect(v.passed).toBe(true)
  })

  it('the same change with a limit set fails, and is not advisory', () => {
    const v = buildGateVerdict(input({ affectedFiles: 41, dependentFiles: 22, affectedServices: 4, gate: { ...tests, blastRadius: { maxFiles: 50 } } }))
    expect(blast(v).status).toBe('fail')
    expect(v.advisory).toBeUndefined()
    expect(v.passed).toBe(false)
  })

  it('setting only one limit blocks on that one alone', () => {
    // Only files set; over the default service count warns.
    const servicesOver = buildGateVerdict(input({ affectedFiles: 3, affectedServices: 12, gate: { ...tests, blastRadius: { maxFiles: 50 } } }))
    expect(blast(servicesOver)).toMatchObject({ status: 'fail', detail: '3 file(s), 12 service(s) (ceiling 50/10)' })
    expect(servicesOver.advisory).toEqual(['blast-radius'])
    expect(servicesOver.passed).toBe(true)
    // Only services set; over it blocks, whatever files do.
    const setOver = buildGateVerdict(input({ affectedFiles: 3, affectedServices: 3, gate: { ...tests, blastRadius: { maxServices: 2 } } }))
    expect(blast(setOver)).toMatchObject({ status: 'fail', detail: '3 file(s), 3 service(s) (ceiling 50/2)' })
    expect(setOver.passed).toBe(false)
    expect(setOver.advisory).toBeUndefined()
    // Over both, one of them set: the set one decides, so it blocks.
    const both = buildGateVerdict(input({ affectedFiles: 99, affectedServices: 99, gate: { ...tests, blastRadius: { maxFiles: 50 } } }))
    expect(both.passed).toBe(false)
  })

  it('graph-uncovered still blocks with nothing set', () => {
    const v = buildGateVerdict(input({ uncoveredPaths: ['src/new.ts'] }))
    expect(blast(v)).toMatchObject({ status: 'unknown', reason: 'graph-uncovered' })
    expect(v.advisory).toBeUndefined()
    expect(v.passed).toBe(false)
  })

  it('another condition failing still fails the verdict beside an advisory blast radius', () => {
    const v = buildGateVerdict(input({ affectedFiles: 999, introducedDivergences: [configMismatch('service:a')] }))
    expect(v.advisory).toEqual(['blast-radius'])
    expect(v.conditions.find((c) => c.name === 'no-new-divergence')!.status).toBe('fail')
    expect(v.passed).toBe(false)
  })

  it('both limits set: never advisory, even when it passes', () => {
    const v = buildGateVerdict(input({ gate: { ...tests, blastRadius: { maxFiles: 50, maxServices: 10 } } }))
    expect(v.passed).toBe(true)
    expect(v.advisory).toBeUndefined()
  })

  it('a provider that replaces blast-radius always counts', () => {
    const v = buildGateVerdict(
      input({ extra: [{ condition: { name: 'blast-radius', status: 'fail', detail: 'provider' }, required: false }] }),
    )
    expect(v.advisory).toBeUndefined()
    expect(v.passed).toBe(false)
  })

  it('a non-required provider condition is listed beside it', () => {
    const v = buildGateVerdict(
      input({ affectedFiles: 999, extra: [{ condition: { name: 'recon-agent', status: 'fail', detail: 'x' }, required: false }] }),
    )
    expect(v.advisory).toEqual(['blast-radius', 'recon-agent'])
    expect(v.passed).toBe(true)
  })
})
