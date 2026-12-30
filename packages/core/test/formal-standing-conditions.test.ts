import { describe, expect, it } from 'vitest'
import { EdgeType, NodeType, PolicyRuleSchema, Provenance, type GraphEdge, type Policy } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import {
  conditionFix,
  parseConditions,
  PROOF_SCOPE,
  proveNoNewPolicyViolation,
  proveStatedConditions,
} from '../src/formal/proofs.js'
import { conditionKey } from '../src/formal/gate-providers.js'
import { checkLean, LeanUnavailableError } from '../src/formal/lean.js'

// ADR-297 decision 7 (formal-proofs.md sections 6 and 7): no-path-avoiding in the
// stated-conditions language, and standing conditions held at the gate by
// Conditions.lean's decider.

const lean = process.env.NEAT_LEAN_ELAN_HOME ? describe : describe.skip
const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }

function node(g: NeatGraph, id: string, type: NodeType = NodeType.ServiceNode): void {
  g.addNode(id, { id, type, name: id } as never)
}
function edge(g: NeatGraph, source: string, target: string, type: string = EdgeType.CALLS, evidence?: { file: string; line: number }): void {
  const id = `${type}:${source}->${target}`
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED, ...(evidence ? { evidence } : {}) } as unknown as GraphEdge)
}

/** web -> auth -> api -> billing, and api -> db: every call from web to billing goes through auth. */
function gated(): NeatGraph {
  const g = makeGraph()
  for (const s of ['web', 'auth', 'api', 'billing', 'admin']) node(g, `service:${s}`)
  node(g, 'database:postgresql:db', NodeType.DatabaseNode)
  edge(g, 'service:web', 'service:auth', EdgeType.CALLS, { file: 'web/auth.ts', line: 4 })
  edge(g, 'service:auth', 'service:api', EdgeType.CALLS, { file: 'auth/api.ts', line: 9 })
  edge(g, 'service:api', 'service:billing', EdgeType.CALLS, { file: 'api/billing.ts', line: 21 })
  edge(g, 'service:api', 'database:postgresql:db', EdgeType.CONNECTS_TO, { file: 'api/db.ts', line: 2 })
  return g
}

/** The same, with a call from web straight to api that skips auth. */
function bypassed(): NeatGraph {
  const g = gated()
  edge(g, 'service:web', 'service:api', EdgeType.CALLS, { file: 'web/api.ts', line: 30 })
  return g
}

const avoiding = { kind: 'no-path-avoiding' as const, from: 'service:web', to: 'service:billing', through: ['service:auth'] }
const policy = (id: string, condition: unknown, onViolation: Policy['onViolation'] = 'log'): Policy => ({
  id,
  name: id,
  severity: 'info',
  onViolation,
  rule: PolicyRuleSchema.parse({ type: 'condition', condition }),
})

describe('parsing no-path-avoiding', () => {
  it('takes it, and says what is wrong with a malformed through list', () => {
    expect(parseConditions([avoiding])).toEqual([avoiding])
    expect(parseConditions([{ ...avoiding, edgeTypes: ['CALLS'] }])).toEqual([{ ...avoiding, edgeTypes: ['CALLS'] }])
    expect(() => parseConditions([{ ...avoiding, through: [] }])).toThrow('condition 0: through must be a non-empty array of node ids')
    expect(() => parseConditions([{ ...avoiding, through: 'service:auth' }])).toThrow('condition 0: through must be a non-empty array of node ids')
    expect(() => parseConditions([{ ...avoiding, through: ['service:auth', ''] }])).toThrow('condition 0: through.1 must be a non-empty string')
    expect(() => parseConditions([{ ...avoiding, edgeTypes: ['CALS'] }])).toThrow('condition 0: edgeTypes: CALS is not an edge type')
  })

  it('keys a repeat as the same after edgeTypes defaults and sorts', () => {
    expect(conditionKey(avoiding)).toBe(conditionKey({ ...avoiding, edgeTypes: ['CALLS'] }))
    expect(conditionKey(avoiding)).not.toBe(conditionKey({ ...avoiding, through: ['service:api'] }))
    expect(conditionKey(avoiding)).not.toBe(conditionKey({ kind: 'no-path', from: avoiding.from, to: avoiding.to }))
  })

  it('tells the agent to route the path through a named node', () => {
    expect(conditionFix(avoiding, { kind: 'path', edges: [] })).toBe('Route this path through one of the named nodes, or remove a call on it.')
  })
})

describe('fail closed', () => {
  it('leaves a no-path-avoiding naming a through node in neither graph unproven, naming the field', async () => {
    const r = await proveStatedConditions({ base: gated(), head: gated(), conditions: [{ ...avoiding, through: ['service:auht'] }] }, noLean)
    expect(r.conditions[0]).toMatchObject({ status: 'unproven', detail: 'unproven: condition 0: through service:auht is in neither base nor head' })
  })

  it('leaves a policy proof with a condition rule unproven when Lean is unavailable', async () => {
    const r = await proveNoNewPolicyViolation({ base: gated(), head: bypassed(), policies: [policy('auth-gate', avoiding)] }, noLean)
    expect(r.status).toBe('unproven')
    expect(r.outside).toEqual([])
  })
})

lean('no-path-avoiding proven and refuted by Lean (formal-proofs.md section 7)', () => {
  it('proves it where every path visits a through node, and where from or to is one', async () => {
    const r = await proveStatedConditions({
      base: gated(),
      head: gated(),
      conditions: [
        avoiding,
        { ...avoiding, through: ['service:web'] },
        { ...avoiding, to: 'service:web', through: ['service:web'] },
        { ...avoiding, through: ['service:api'], edgeTypes: ['CALLS', 'CONNECTS_TO'] },
      ],
    })
    expect(r.conditions.map((c) => c.status)).toEqual(['proven', 'proven', 'proven', 'proven'])
    expect(r.status).toBe('proven')
    expect(r.claim).toBe(`${PROOF_SCOPE}: all 4 stated condition(s) hold`)
  }, 300_000)

  it('refutes it with a shortest path that avoids the through nodes, confirmed by the kernel', async () => {
    const head = bypassed()
    // A longer way round that also skips auth; the witness is the shorter one.
    node(head, 'service:queue')
    edge(head, 'service:web', 'service:queue')
    edge(head, 'service:queue', 'service:api')
    const r = await proveStatedConditions({
      base: gated(),
      head,
      conditions: [avoiding, { ...avoiding, through: ['service:auth', 'service:api'] }, { ...avoiding, edgeTypes: ['IMPORTS'] }],
    })
    expect(r.conditions.map((c) => c.status)).toEqual(['refuted', 'proven', 'proven'])
    expect(r.conditions[0]!.witness).toEqual({
      kind: 'path',
      edges: [
        { from: 'service:web', to: 'service:api', edgeType: 'CALLS', file: 'web/api.ts', line: 30 },
        { from: 'service:api', to: 'service:billing', edgeType: 'CALLS', file: 'api/billing.ts', line: 21 },
      ],
    })
    expect(r.conditions[0]!.fix).toBe('Route this path through one of the named nodes, or remove a call on it.')
  }, 300_000)

  it('leaves it unproven when the kernel does not confirm the witness', async () => {
    let runs = 0
    const check: typeof checkLean = async (env, source, timeoutMs) =>
      runs++ === 0 ? checkLean(env, source, timeoutMs) : { ok: false, output: '', nonStandardAxioms: [], timedOut: false }
    const r = await proveStatedConditions({ base: gated(), head: bypassed(), conditions: [avoiding] }, { check })
    expect(r.conditions[0]).toMatchObject({ status: 'unproven' })
    expect(r.conditions[0]!.detail).toContain('did not confirm the witness')
    expect(runs).toBe(2)
  }, 300_000)
})

lean('standing conditions at the gate (formal-proofs.md section 7)', () => {
  const state = [
    policy('auth-gate', avoiding),
    policy('no-admin', { kind: 'no-path', from: 'service:web', to: 'service:admin' }),
    policy('keeps-db', { kind: 'keeps-edge', from: 'service:api', to: 'database:postgresql:db', edgeType: 'CONNECTS_TO' }),
  ]

  it('passes when base and head both meet every condition, whatever its action', async () => {
    const head = gated()
    node(head, 'service:docs')
    const r = await proveNoNewPolicyViolation({
      base: gated(),
      head,
      policies: [...state, policy('no-new-calls', { kind: 'no-new-edge', edgeType: 'CALLS' }, 'block')],
    })
    expect(r.status).toBe('proven')
    expect(r.claim).toBe(`${PROOF_SCOPE}: the change creates no new violation of 4 encoded policies`)
    expect(r.outside).toEqual([])
  }, 300_000)

  it('passes a state condition base already failed, the kernel confirming base failed it', async () => {
    const r = await proveNoNewPolicyViolation({ base: bypassed(), head: bypassed(), policies: [policy('auth-gate', avoiding)] })
    expect(r.status).toBe('proven')
  }, 300_000)

  it('fails only the state condition base met and head does not', async () => {
    const base = bypassed()
    edge(base, 'service:auth', 'service:admin')
    const head = bypassed()
    edge(head, 'service:auth', 'service:admin')
    head.dropEdge('CONNECTS_TO:service:api->database:postgresql:db')
    const r = await proveNoNewPolicyViolation({ base, head, policies: state })
    // auth-gate and no-admin were already broken in base; only keeps-db is new.
    expect(r.status).toBe('refuted')
    expect(r.counterexamples).toEqual([
      {
        policyId: 'keeps-db',
        ruleType: 'condition',
        path: ['service:api', 'database:postgresql:db'],
        edgeType: 'CONNECTS_TO',
        witness: { kind: 'missing-edge', edge: { from: 'service:api', to: 'database:postgresql:db', edgeType: 'CONNECTS_TO' }, inBase: true },
        fix: 'Restore this call, which the change removed.',
      },
    ])
  }, 300_000)

  it('fails a no-path-avoiding the change breaks, with the avoiding path as its counterexample', async () => {
    const r = await proveNoNewPolicyViolation({
      base: gated(),
      head: bypassed(),
      policies: [policy('svc-owner', { kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }), ...state],
    })
    expect(r.status).toBe('refuted')
    expect(r.counterexamples).toEqual([
      {
        policyId: 'auth-gate',
        ruleType: 'condition',
        path: ['service:web', 'service:api', 'service:billing'],
        witness: {
          kind: 'path',
          edges: [
            { from: 'service:web', to: 'service:api', edgeType: 'CALLS', file: 'web/api.ts', line: 30 },
            { from: 'service:api', to: 'service:billing', edgeType: 'CALLS', file: 'api/billing.ts', line: 21 },
          ],
        },
        fix: 'Route this path through one of the named nodes, or remove a call on it.',
      },
    ])
  }, 300_000)

  it('holds no-new-edge and no-new-node-of-type as the conditions themselves, beside the other encoded rules', async () => {
    const head = bypassed()
    node(head, 'service:worker')
    const r = await proveNoNewPolicyViolation({
      base: gated(),
      head,
      policies: [
        policy('no-new-calls', { kind: 'no-new-edge', from: 'service:web' }),
        policy('no-new-services', { kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }),
        { id: 'own', name: 'own', severity: 'info', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' } },
      ],
    })
    expect(r.status).toBe('refuted')
    expect(r.counterexamples).toEqual([
      { policyId: 'own', ruleType: 'ownership', path: ['service:worker'] },
      {
        policyId: 'no-new-calls',
        ruleType: 'condition',
        path: ['service:web', 'service:api'],
        edgeType: 'CALLS',
        witness: { kind: 'new-edges', edges: [{ from: 'service:web', to: 'service:api', edgeType: 'CALLS', file: 'web/api.ts', line: 30 }], more: 0 },
        fix: 'Remove these calls, or narrow the pattern if they are intended.',
      },
      {
        policyId: 'no-new-services',
        ruleType: 'condition',
        path: ['service:worker'],
        witness: { kind: 'new-nodes', nodes: [{ id: 'service:worker' }], more: 0 },
        fix: 'Remove these, or drop the condition if adding them is intended.',
      },
    ])
  }, 300_000)

  it('leaves a standing condition naming a node in neither graph unproven', async () => {
    const r = await proveNoNewPolicyViolation({ base: gated(), head: gated(), policies: [policy('typo', { kind: 'no-path', from: 'service:web', to: 'service:admn' })] })
    expect(r.status).toBe('unproven')
    expect(r.detail).toBe('typo: to service:admn is in neither base nor head')
  }, 300_000)

  it('leaves a refutation unproven when the kernel does not confirm it', async () => {
    let runs = 0
    const check: typeof checkLean = async (env, source, timeoutMs) =>
      runs++ === 0 ? checkLean(env, source, timeoutMs) : { ok: false, output: '', nonStandardAxioms: [], timedOut: false }
    const r = await proveNoNewPolicyViolation({ base: gated(), head: bypassed(), policies: [policy('auth-gate', avoiding)] }, { check })
    expect(r.status).toBe('unproven')
    expect(r.detail).toBe('Lean found violations but did not confirm them')
    expect(runs).toBe(2)
  }, 300_000)
})
