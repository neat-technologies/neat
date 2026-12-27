import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EdgeType, NodeType, Provenance, type GraphEdge, type Policy } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { holdingOf, proveNoNewPolicyViolation } from '../src/formal/proofs.js'
import { formalGateProviders, policyProofProvider } from '../src/formal/gate-providers.js'
import { LeanUnavailableError } from '../src/formal/lean.js'

// formal-proofs.md section 7 (ADR-297 decision 5): the gate holds every policy, a block
// policy nothing can hold fails closed, and compatibility, blast-radius and field-guard
// block policies are held by the TypeScript evaluator until their encodings land.

const lean = process.env.NEAT_LEAN_ELAN_HOME ? describe : describe.skip
const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }

function node(g: NeatGraph, id: string, type: NodeType, extra: Record<string, unknown> = {}): void {
  g.addNode(id, { id, type, name: id, ...extra } as never)
}
function edge(g: NeatGraph, source: string, target: string, type: string): void {
  const id = `${type}:${source}->${target}`
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED } as unknown as GraphEdge)
}

/** web -> api -> db, admin -> db. The database has three dependents. */
function shop(): NeatGraph {
  const g = makeGraph()
  for (const s of ['web', 'api', 'admin']) node(g, `service:${s}`, NodeType.ServiceNode, { owner: 'team' })
  node(g, 'database:postgresql:db', NodeType.DatabaseNode)
  edge(g, 'service:web', 'service:api', EdgeType.CALLS)
  edge(g, 'service:api', 'database:postgresql:db', EdgeType.CONNECTS_TO)
  edge(g, 'service:admin', 'database:postgresql:db', EdgeType.CONNECTS_TO)
  return g
}

/** shop plus a worker calling api, so the database's blast radius grows to four. */
function grown(): NeatGraph {
  const g = shop()
  node(g, 'service:worker', NodeType.ServiceNode, { owner: 'team' })
  edge(g, 'service:worker', 'service:api', EdgeType.CALLS)
  return g
}

const own = (severity: Policy['severity']): Policy => ({
  id: `own-${severity}`,
  name: 'owned',
  severity,
  rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' },
})
const radius = (severity: Policy['severity'], id = `radius-${severity}`): Policy => ({
  id,
  name: 'small blast radius',
  severity,
  rule: { type: 'blast-radius', nodeType: NodeType.DatabaseNode, maxAffected: 3 },
})
// A rule type Lean can't encode and the grace period doesn't cover, as any type added
// later would be. The schema has none today, so it is cast.
const future = (onViolation: Policy['onViolation']): Policy =>
  ({ id: `future-${onViolation}`, name: 'future', severity: 'info', onViolation, rule: { type: 'future-rule' } }) as unknown as Policy

// An `openapi` rule. Its `violated` check is held by the sandbox `openapi` check when that is
// in the run (sandbox-qa.md section 5), and by nothing otherwise.
const spec = (onViolation: Policy['onViolation'], checks?: Array<'unimplemented' | 'undeclared' | 'violated'>, id = `spec-${onViolation}`): Policy => ({
  id,
  name: 'implements its spec',
  severity: 'info',
  onViolation,
  rule: { type: 'openapi', spec: 'openapi.yaml', ...(checks ? { checks } : {}) },
})

describe('how the gate holds an openapi rule\'s violated check (formal-proofs.md section 7)', () => {
  it('fails a block violated rule closed without the sandbox check, and leaves it to the check with it', () => {
    const bodies = spec('block', ['violated'])
    expect(holdingOf([bodies]).failClosed.map((p) => p.id)).toEqual(['spec-block'])
    expect(holdingOf([bodies], { openapiViolated: false }).failClosed.map((p) => p.id)).toEqual(['spec-block'])
    const held = holdingOf([bodies], { openapiViolated: true })
    expect(held.sandbox.map((p) => p.id)).toEqual(['spec-block'])
    expect([...held.failClosed, ...held.heuristic, ...held.outside]).toEqual([])
  })

  it('holds a block rule with all three checks between Lean and the sandbox, and only names the sandbox for violated', () => {
    const sandbox = { openapiViolated: true }
    // Lean holds unimplemented and undeclared (#2227); the sandbox holds violated.
    const all = holdingOf([spec('block')], sandbox)
    expect(all.sandbox.map((p) => p.id)).toEqual(['spec-block'])
    expect([...all.failClosed, ...all.heuristic, ...all.outside]).toEqual([])
    // Without the sandbox, violated is unheld and fails the rule closed.
    expect(holdingOf([spec('block')]).failClosed.map((p) => p.id)).toEqual(['spec-block'])
    // A rule with no violated check owes the sandbox nothing.
    const lean = holdingOf([spec('block', ['undeclared'])], sandbox)
    expect([...lean.sandbox, ...lean.failClosed, ...lean.outside]).toEqual([])
  })

  it('lists a non-block violated rule as outside without the sandbox, and as held with it', () => {
    expect(holdingOf([spec('alert', ['violated'])]).outside).toHaveLength(1)
    const held = holdingOf([spec('alert', ['violated'])], { openapiViolated: true })
    expect([...held.outside, ...held.sandbox, ...held.failClosed]).toEqual([])
  })

  it('names the sandbox-held policy on the proof result, and not as failing closed', async () => {
    const policies = [spec('block', ['violated'])]
    const without = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies }, noLean)
    expect(without).toMatchObject({ sandbox: [], failClosed: ['spec-block (openapi: violated)'] })
    const withCheck = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies, sandbox: { openapiViolated: true } }, noLean)
    expect(withCheck).toMatchObject({ sandbox: ['spec-block (openapi: violated)'], failClosed: [] })
  })

  it('passes what the run\'s sandbox holds from the gate providers to the proof', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'neat-policy-holding-'))
    try {
      writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies: [spec('block', ['violated'])] }))
      const ctx = { baseDir: '', headDir: dir, baseGraph: shop(), headGraph: shop(), changedPaths: [] }
      const evidenceOf = async (sandbox?: { openapiViolated: boolean }) => {
        const [provider] = await formalGateProviders({ headDir: dir, headConditions: null, prove: noLean, ...(sandbox ? { sandbox } : {}) })
        return (await provider!.run(ctx)).evidence as { sandbox: string[]; failClosed: string[] }
      }
      expect(await evidenceOf()).toMatchObject({ sandbox: [], failClosed: ['spec-block (openapi: violated)'] })
      expect(await evidenceOf({ openapiViolated: true })).toMatchObject({ sandbox: ['spec-block (openapi: violated)'], failClosed: [] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('how the gate holds each policy', () => {
  it('sorts unencoded policies by action and type, leaving encoded ones alone', () => {
    const h = holdingOf([own('critical'), radius('critical'), radius('error'), future('block'), future('alert')])
    expect(h.heuristic.map((p) => p.id)).toEqual(['radius-critical'])
    expect(h.failClosed.map((p) => p.id)).toEqual(['future-block'])
    expect(h.outside.map((p) => p.id)).toEqual(['radius-error', 'future-alert'])
  })

  it('leaves a block condition policy to the proof, never failing it closed', () => {
    const gate: Policy = {
      id: 'auth-gate',
      name: 'auth gates billing',
      severity: 'critical',
      onViolation: 'block',
      rule: { type: 'condition', condition: { kind: 'no-path', from: 'service:web', to: 'database:postgresql:db' } },
    }
    const h = holdingOf([gate])
    expect([...h.heuristic, ...h.failClosed, ...h.outside]).toEqual([])
  })

  it('reads the action from onViolation before severity', () => {
    const softened: Policy = { ...radius('critical'), onViolation: 'log' }
    expect(holdingOf([softened]).outside).toHaveLength(1)
    const hardened: Policy = { ...radius('info'), onViolation: 'block' }
    expect(holdingOf([hardened]).heuristic).toHaveLength(1)
  })

  it('lists each kind on the proof result, even when Lean is unavailable', async () => {
    const r = await proveNoNewPolicyViolation(
      { base: shop(), head: shop(), policies: [own('critical'), radius('critical'), radius('error'), future('block')] },
      noLean,
    )
    expect(r.status).toBe('unproven')
    expect(r.heuristic).toEqual(['radius-critical (blast-radius)'])
    expect(r.failClosed).toEqual(['future-block (future-rule)'])
    expect(r.outside).toEqual(['radius-error (blast-radius)'])
  })
})

describe('proven-policies holds grace-period policies with the evaluator', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })
  function headDirWith(policies: Policy[]): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'neat-policy-holding-'))
    dirs.push(dir)
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies }))
    return dir
  }
  const run = (policies: Policy[], base: NeatGraph, head: NeatGraph, prove = {}) =>
    policyProofProvider(prove).run({ baseDir: '', headDir: headDirWith(policies), baseGraph: base, headGraph: head, changedPaths: [] })

  it('fails on a new violation of a block blast-radius policy, marked heuristic, even without Lean', async () => {
    const r = await run([radius('critical')], shop(), grown(), noLean)
    expect(r.status).toBe('fail')
    expect(r.detail).toMatch(/^held heuristically, not proven: 1 new violation\(s\) of radius-critical$/)
    const hold = (r.evidence as { heuristicHold: { policies: string[]; newViolations: Array<{ policyId: string; subject: { nodeId?: string } }> } }).heuristicHold
    expect(hold.policies).toEqual(['radius-critical'])
    expect(hold.newViolations.map((v) => v.subject.nodeId)).toEqual(['database:postgresql:db'])
  })

  it('does not fail on a violation base already had', async () => {
    const r = await run([radius('critical')], grown(), grown(), noLean)
    // Lean is unavailable, so the proof part stays unknown; the evaluator adds no failure.
    expect(r.status).toBe('unknown')
    expect((r.evidence as { heuristicHold: { newViolations: unknown[] } }).heuristicHold.newViolations).toEqual([])
  })

  it('an empty policy.json is a pass that checked nothing, flagged, never a plain pass (neat-infra#757)', async () => {
    // Lean accepts the empty rule list: the fake answers as Lean does when every theorem holds.
    const proves = {
      lean: async () => ({}) as never,
      check: async () => ({ ok: true, output: "'ok' does not depend on any axioms", nonStandardAxioms: [], timedOut: false }),
    }
    const r = await run([], shop(), grown(), proves)
    expect(r).toMatchObject({ status: 'pass', coverage: { note: 'policies proven', covered: 0, total: 0, empty: 'nothing-to-check' } })
    expect(r.detail).toMatch(/0 encoded policies/)
  })

  it('a non-block blast-radius policy is outside, not held', async () => {
    const r = await run([radius('error')], shop(), grown(), noLean)
    expect(r.status).toBe('unknown')
    expect((r.evidence as { heuristicHold?: unknown }).heuristicHold).toBeUndefined()
  })
})

lean('the gate with Lean', () => {
  it('fails closed on a block policy Lean cannot encode, naming it', async () => {
    const r = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies: [own('critical'), future('block')] })
    expect(r.status).toBe('unproven')
    expect(r.claim).toBe("unproven: 1 block policy Lean can't encode, so the gate fails closed")
    expect(r.detail).toBe('block, not encoded: future-block (future-rule)')
  }, 120_000)

  it('a non-block policy Lean cannot encode stays outside and the proof stands', async () => {
    const r = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies: [own('critical'), future('alert')] })
    expect(r.status).toBe('proven')
    expect(r.detail).toBe('not encoded: future-alert (future-rule)')
  }, 120_000)

  it('a refutation still wins over an unencoded block policy', async () => {
    const head = shop()
    node(head, 'service:orphan', NodeType.ServiceNode)
    const r = await proveNoNewPolicyViolation({ base: shop(), head, policies: [own('critical'), future('block')] })
    expect(r.status).toBe('refuted')
  }, 120_000)

  it('passes a block violated rule with the sandbox check in the run, and fails it closed without', async () => {
    const policies = [own('critical'), spec('block', ['violated'])]
    const held = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies, sandbox: { openapiViolated: true } })
    expect(held.status).toBe('proven')
    expect(held.detail).toBe('held by the sandbox openapi check, not proven: spec-block (openapi: violated)')
    const alone = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies })
    expect(alone.status).toBe('unproven')
    expect(alone.detail).toBe('block, not encoded: spec-block (openapi: violated)')
  }, 120_000)

  it('passes with the proof, and says which policies were held heuristically', async () => {
    const policies = [own('critical'), radius('critical')]
    const prove = (await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies })).detail
    expect(prove).toBe('held heuristically, not proven: radius-critical (blast-radius)')
    const dir = mkdtempSync(path.join(os.tmpdir(), 'neat-policy-holding-'))
    try {
      writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies }))
      const r = await policyProofProvider().run({ baseDir: '', headDir: dir, baseGraph: shop(), headGraph: shop(), changedPaths: [] })
      expect(r.status).toBe('pass')
      expect(r.detail).toMatch(/^proven over NEAT's graph: .*; held heuristically, not proven: radius-critical$/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it('fails on a heuristic violation even when the encoded policies are proven', async () => {
    const policies = [own('critical'), radius('critical')]
    const dir = mkdtempSync(path.join(os.tmpdir(), 'neat-policy-holding-'))
    try {
      writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies }))
      const r = await policyProofProvider().run({ baseDir: '', headDir: dir, baseGraph: shop(), headGraph: grown(), changedPaths: [] })
      expect(r.status).toBe('fail')
      expect((r.evidence as { status: string }).status).toBe('proven')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
