import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { EdgeType, NodeType, Provenance, type GraphEdge, type Policy } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import {
  PROOF_SCOPE,
  parseConditions,
  proveNoNewPolicyViolation,
  proveNoPath,
  proveStatedConditions,
} from '../src/formal/proofs.js'
import { LeanUnavailableError } from '../src/formal/lean.js'
import { extractFromDirectory } from '../src/extract.js'
import { loadPolicyFile } from '../src/policy.js'

// ADR-281, targets 2-4. The Lean-backed cases run where the pinned toolchain is
// available (CI's lean job sets NEAT_LEAN_ELAN_HOME); the fail-closed cases run
// everywhere.

const lean = process.env.NEAT_LEAN_ELAN_HOME ? describe : describe.skip

function node(g: NeatGraph, id: string, type: NodeType, extra: Record<string, unknown> = {}): void {
  g.addNode(id, { id, type, name: id, ...extra } as never)
}
function edge(g: NeatGraph, source: string, target: string, type: string, provenance = Provenance.EXTRACTED): void {
  const id = `${type}:${source}->${target}:${provenance}`
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance } as unknown as GraphEdge)
}

/** web -> api -> db, and an unconnected admin service. */
function shop(): NeatGraph {
  const g = makeGraph()
  for (const s of ['web', 'api', 'admin']) node(g, `service:${s}`, NodeType.ServiceNode, s === 'admin' ? {} : { owner: 'team' })
  node(g, 'database:postgresql:db', NodeType.DatabaseNode)
  edge(g, 'service:web', 'service:api', EdgeType.CALLS)
  edge(g, 'service:api', 'database:postgresql:db', EdgeType.CONNECTS_TO)
  edge(g, 'service:admin', 'database:postgresql:db', EdgeType.CONNECTS_TO)
  return g
}

const policy = (id: string, rule: Policy['rule']): Policy => ({ id, name: id, severity: 'error', rule })

describe('fail closed without Lean', () => {
  const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }

  it('a no-path claim is unproven, never proven, when Lean is unavailable', async () => {
    const r = await proveNoPath({ graph: shop(), from: 'service:web', to: 'service:admin' }, noLean)
    expect(r.status).toBe('unproven')
    expect(r.claim.startsWith(PROOF_SCOPE)).toBe(false)
    expect(r.detail).toContain('offline')
  })

  it('a policy proof is unproven when Lean is unavailable', async () => {
    const r = await proveNoNewPolicyViolation(
      { base: shop(), head: shop(), policies: [policy('own', { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' })] },
      noLean,
    )
    expect(r.status).toBe('unproven')
  })

  it('rejects a malformed condition list', () => {
    expect(() => parseConditions({})).toThrow(/array/)
    expect(() => parseConditions([{ kind: 'is-safe' }])).toThrow(/kind must be one of/)
    expect(() => parseConditions([{ kind: 'no-path', from: 'a' }])).toThrow(/to must be/)
    expect(parseConditions([{ kind: 'no-new-edge', edgeType: 'CALLS' }])).toEqual([{ kind: 'no-new-edge', edgeType: 'CALLS' }])
  })
})

lean('proofs checked by Lean', () => {
  it('proves no CALLS path from web to admin and hands back the certificate', async () => {
    const r = await proveNoPath({ graph: shop(), from: 'service:web', to: 'service:admin' })
    expect(r.status).toBe('proven')
    expect(r.claim).toBe(`${PROOF_SCOPE}: no CALLS path from service:web to service:admin`)
    expect(r.certificate?.closedSet.sort()).toEqual(['service:api', 'service:web'])
  }, 120_000)

  it('refutes a no-path claim with the path Lean checked', async () => {
    const r = await proveNoPath({ graph: shop(), from: 'service:web', to: 'database:postgresql:db', edgeTypes: ['CALLS', 'CONNECTS_TO'] })
    expect(r.status).toBe('refuted')
    expect(r.counterexample).toEqual({ path: ['service:web', 'service:api', 'database:postgresql:db'], edgeTypes: ['CALLS', 'CONNECTS_TO'] })
  }, 120_000)

  const policies = [
    policy('svc-db', { type: 'structural', fromNodeType: NodeType.ServiceNode, edgeType: EdgeType.CONNECTS_TO, toNodeType: NodeType.DatabaseNode }),
    policy('own', { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' }),
    policy('calls-observed', { type: 'provenance', edgeType: EdgeType.CALLS, targetNodeId: 'service:api', required: Provenance.EXTRACTED }),
    policy('radius', { type: 'blast-radius', nodeType: NodeType.ServiceNode, maxAffected: 3 }),
  ]

  it('proves a change that only keeps old violations creates none, and names the rules outside the proof', async () => {
    // web has no CONNECTS_TO and admin has no owner in base already; neither is new.
    const head = shop()
    node(head, 'service:docs', NodeType.ServiceNode, { owner: 'team' })
    edge(head, 'service:docs', 'database:postgresql:db', EdgeType.CONNECTS_TO)
    const r = await proveNoNewPolicyViolation({ base: shop(), head, policies })
    expect(r.status).toBe('proven')
    expect(r.outside).toEqual(['radius (blast-radius)'])
  }, 120_000)

  it('refutes a change that adds violations, with each counterexample confirmed by Lean', async () => {
    const head = shop()
    node(head, 'service:worker', NodeType.ServiceNode)
    edge(head, 'service:worker', 'service:api', EdgeType.CALLS, Provenance.INFERRED)
    const r = await proveNoNewPolicyViolation({ base: shop(), head, policies })
    expect(r.status).toBe('refuted')
    expect(r.counterexamples).toEqual(
      expect.arrayContaining([
        { policyId: 'svc-db', ruleType: 'structural', path: ['service:worker'] },
        { policyId: 'own', ruleType: 'ownership', path: ['service:worker'] },
        { policyId: 'calls-observed', ruleType: 'provenance', path: ['service:worker', 'service:api'], edgeType: 'CALLS', provenance: 'INFERRED' },
      ]),
    )
    expect(r.counterexamples).toHaveLength(3)
  }, 120_000)

  it('decides each stated condition, and takes an agent proof only where NEAT has none', async () => {
    const head = shop()
    edge(head, 'service:admin', 'service:api', EdgeType.CALLS)
    const conditions = parseConditions([
      { kind: 'no-path', from: 'service:web', to: 'service:admin' },
      { kind: 'keeps-edge', from: 'service:api', to: 'database:postgresql:db', edgeType: 'CONNECTS_TO' },
      { kind: 'no-new-node-of-type', nodeType: NodeType.ServiceNode },
      { kind: 'no-new-edge', to: 'service:api' },
    ])
    const r = await proveStatedConditions({ base: shop(), head, conditions })
    expect(r.conditions.map((c) => c.status)).toEqual(['proven', 'proven', 'proven', 'refuted'])
    expect(r.status).toBe('refuted')
    expect(r.conditions[0]!.provenBy).toBe('neat')

    const sneaky = await proveStatedConditions(
      { base: shop(), head, conditions: conditions.slice(3), agentProofs: { 0: 'by sorry' } },
    )
    expect(sneaky.conditions[0]!.status).toBe('refuted')
  }, 180_000)

  it('accepts an agent proof Lean checks, and rejects one that cheats or is wrong', async () => {
    const conditions = parseConditions([
      { kind: 'keeps-edge', from: 'service:web', to: 'service:api', edgeType: 'CALLS' },
      { kind: 'keeps-edge', from: 'service:api', to: 'database:postgresql:db', edgeType: 'CONNECTS_TO' },
      { kind: 'no-new-node-of-type', nodeType: NodeType.ServiceNode },
    ])
    // NEAT's automation is swapped for a proof that can't work, so only the agent's route is left.
    const r = await proveStatedConditions(
      { base: shop(), head: shop(), conditions, agentProofs: { 0: 'by decide +kernel', 1: 'by sorry', 2: 'by rfl' } },
      { automation: 'by exact absurd rfl (by decide : (0 : Nat) ≠ 0)' },
    )
    expect(r.conditions[0]).toMatchObject({ status: 'proven', provenBy: 'agent' })
    expect(r.conditions[1]!.status).toBe('unproven')
    expect(r.conditions[1]!.detail).toContain('does not accept')
    // `rfl` happens to work on this Bool equation; Lean decides, NEAT doesn't second-guess it.
    expect(r.conditions[2]).toMatchObject({ status: 'proven', provenBy: 'agent' })
    expect(r.status).toBe('unproven')
  }, 180_000)
})

lean('the public shop fixture (the GTM repro)', () => {
  const dir = path.join(__dirname, 'fixtures/formal/shop')
  async function extracted(sub: string): Promise<NeatGraph> {
    const g = makeGraph()
    const saved = console.log
    console.log = () => undefined
    try {
      await extractFromDirectory(g, path.join(dir, sub), { source: 'test', announce: false })
    } finally {
      console.log = saved
    }
    return g
  }

  it('refutes "no new policy violation" with the two counterexamples Lean confirms', async () => {
    const policies = await loadPolicyFile(path.join(dir, 'policy.json'))
    const r = await proveNoNewPolicyViolation({ base: await extracted('base'), head: await extracted('head'), policies })
    expect(r.status).toBe('refuted')
    expect(r.counterexamples).toEqual([
      { policyId: 'service-has-database', ruleType: 'structural', path: ['service:service-c'] },
      {
        policyId: 'calls-to-b-seen-at-runtime',
        ruleType: 'provenance',
        path: ['file:service-c:index.js', 'service:service-b'],
        edgeType: 'CALLS',
        provenance: 'EXTRACTED',
      },
    ])
  }, 180_000)

  it('proves the conditions that hold and refutes the one that does not', async () => {
    const base = await extracted('base')
    const head = await extracted('head')
    const read = (f: string) => parseConditions(JSON.parse(readFileSync(path.join(dir, f), 'utf8')))
    const holds = await proveStatedConditions({ base, head, conditions: read('conditions.holds.json') })
    expect(holds.status).toBe('proven')
    const broken = await proveStatedConditions({ base, head, conditions: read('conditions.broken.json') })
    expect(broken.conditions.map((c) => c.status)).toEqual(['proven', 'refuted'])
  }, 180_000)
})
