import { describe, expect, it } from 'vitest'
import {
  EdgeType,
  NodeType,
  PolicyFileSchema,
  PolicyRuleSchema,
  PolicyViolationSchema,
  Provenance,
  StatedConditionSchema,
  type GraphEdge,
  type Policy,
} from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { evaluateAllPolicies, selectApplicablePolicies } from '../src/policy.js'
import { checkConditions, previewCondition } from '../src/formal/conditions-check.js'

// ADR-297 decision 7: the `condition` rule type and `no-path-avoiding`, on daemon reads
// (policy-schema.md, policy-evaluation.md). One decider serves check_conditions' preview
// and the policy evaluator.

const ctx = { now: () => Date.parse('2026-12-14T12:00:00.000Z') }

function node(g: NeatGraph, id: string, type: NodeType = NodeType.ServiceNode, name = id): void {
  g.addNode(id, { id, type, name } as never)
}
function edge(g: NeatGraph, source: string, target: string, type: string = EdgeType.CALLS, evidence?: { file: string; line: number }): void {
  const id = `${type}:${source}->${target}`
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED, ...(evidence ? { evidence } : {}) } as unknown as GraphEdge)
}

/** web -> auth -> api -> billing: every call from web to billing goes through auth. */
function gated(): NeatGraph {
  const g = makeGraph()
  for (const s of ['web', 'auth', 'api', 'billing']) node(g, `service:${s}`, NodeType.ServiceNode, s)
  edge(g, 'service:web', 'service:auth', EdgeType.CALLS, { file: 'web/auth.ts', line: 4 })
  edge(g, 'service:auth', 'service:api', EdgeType.CALLS, { file: 'auth/api.ts', line: 9 })
  edge(g, 'service:api', 'service:billing', EdgeType.CALLS, { file: 'api/billing.ts', line: 21 })
  return g
}

/** The same, with a call from web straight to api that skips auth. */
function bypassed(): NeatGraph {
  const g = gated()
  edge(g, 'service:web', 'service:api', EdgeType.CALLS, { file: 'web/api.ts', line: 30 })
  return g
}

const avoiding = { kind: 'no-path-avoiding' as const, from: 'service:web', to: 'service:billing', through: ['service:auth'] }
const policy = (id: string, condition: unknown): Policy => ({ id, name: id, severity: 'error', rule: PolicyRuleSchema.parse({ type: 'condition', condition }) })

describe('the schemas', () => {
  it('takes no-path-avoiding in the stated-conditions language, with at least one through node', () => {
    expect(StatedConditionSchema.parse(avoiding)).toEqual(avoiding)
    expect(StatedConditionSchema.parse({ ...avoiding, edgeTypes: ['CALLS', 'IMPORTS'] })).toMatchObject({ edgeTypes: ['CALLS', 'IMPORTS'] })
    expect(StatedConditionSchema.safeParse({ ...avoiding, through: [] }).success).toBe(false)
    expect(StatedConditionSchema.safeParse({ ...avoiding, through: [''] }).success).toBe(false)
    expect(StatedConditionSchema.safeParse({ ...avoiding, edgeTypes: ['CALS'] }).success).toBe(false)
    expect(StatedConditionSchema.safeParse({ ...avoiding, extra: 1 }).success).toBe(false)
  })

  it('takes a condition rule in policy.json, and refuses one whose condition is malformed', () => {
    const file = { version: 1, policies: [{ id: 'auth-gate', name: 'auth gates billing', severity: 'error', rule: { type: 'condition', condition: avoiding } }] }
    expect(PolicyFileSchema.parse(file).policies[0]!.rule).toEqual({ type: 'condition', condition: avoiding })
    expect(PolicyRuleSchema.safeParse({ type: 'condition', condition: { kind: 'no-path', from: 'a' } }).success).toBe(false)
    expect(PolicyRuleSchema.safeParse({ type: 'condition' }).success).toBe(false)
  })

  it('lets a violation carry the condition rule type', () => {
    const [v] = evaluateAllPolicies(bypassed(), [policy('auth-gate', avoiding)], ctx)
    expect(PolicyViolationSchema.parse(v)).toEqual(v)
  })
})

describe('deciding no-path-avoiding over one graph', () => {
  it('holds when every path visits a through node', () => {
    expect(previewCondition(gated(), avoiding, 0)).toMatchObject({ status: 'holds' })
  })

  it('fails with the shortest path that avoids the through nodes', () => {
    const g = bypassed()
    // A longer path that also avoids auth, so the witness has to be the shortest.
    node(g, 'service:queue')
    edge(g, 'service:web', 'service:queue')
    edge(g, 'service:queue', 'service:api')
    const p = previewCondition(g, avoiding, 3)
    expect(p).toMatchObject({ index: 3, status: 'fails' })
    expect(p.detail).toContain('Route this path through one of the named nodes, or remove a call on it.')
    expect(p.witness).toEqual({
      kind: 'path',
      edges: [
        { from: 'service:web', to: 'service:api', edgeType: 'CALLS', file: 'web/api.ts', line: 30 },
        { from: 'service:api', to: 'service:billing', edgeType: 'CALLS', file: 'api/billing.ts', line: 21 },
      ],
    })
  })

  it('holds outright when from or to is a through node', () => {
    const g = bypassed()
    expect(previewCondition(g, { ...avoiding, through: ['service:web'] }, 0).status).toBe('holds')
    expect(previewCondition(g, { ...avoiding, through: ['service:billing'] }, 0).status).toBe('holds')
    expect(previewCondition(g, { ...avoiding, to: 'service:web', through: ['service:web'] }, 0).status).toBe('holds')
  })

  it('follows only the edge types named, CALLS by default', () => {
    const g = gated()
    edge(g, 'service:web', 'service:api', EdgeType.IMPORTS)
    expect(previewCondition(g, avoiding, 0).status).toBe('holds')
    expect(previewCondition(g, { ...avoiding, edgeTypes: ['CALLS', 'IMPORTS'] }, 0).status).toBe('fails')
    expect(previewCondition(g, { ...avoiding, edgeTypes: ['IMPORTS'] }, 0).status).toBe('holds')
  })

  it('resolves through names in check_conditions, and reports one that names no node by its index', () => {
    const g = bypassed()
    const ok = checkConditions(g, [{ kind: 'no-path-avoiding', from: 'web', to: 'billing', through: ['auth'] }])
    expect(ok.resolved).toEqual([{ ...avoiding, through: ['service:auth'] }])
    expect(ok.previews[0]!.status).toBe('fails')
    const bad = checkConditions(g, [{ kind: 'no-path-avoiding', from: 'web', to: 'billing', through: ['auth', 'gatekeeper'] }])
    expect(bad.resolved).toBeUndefined()
    expect(bad.problems).toMatchObject([{ index: 0, field: 'through.1' }])
  })
})

describe('the condition evaluator on daemon reads (policy-evaluation.md)', () => {
  it('raises nothing while a state condition holds', () => {
    const policies = [
      policy('auth-gate', avoiding),
      policy('no-admin', { kind: 'no-path', from: 'service:web', to: 'service:admin' }),
      policy('keeps-auth', { kind: 'keeps-edge', from: 'service:web', to: 'service:auth', edgeType: 'CALLS' }),
    ]
    expect(evaluateAllPolicies(gated(), policies, ctx)).toEqual([])
  })

  it('raises one violation per failing state condition, its subject the path or the missing edge, with a deterministic id', () => {
    const head = bypassed()
    head.dropEdge('CALLS:service:web->service:auth')
    const policies = [
      policy('auth-gate', avoiding),
      policy('no-billing', { kind: 'no-path', from: 'service:web', to: 'service:billing' }),
      policy('keeps-auth', { kind: 'keeps-edge', from: 'service:web', to: 'service:auth', edgeType: 'CALLS' }),
    ]
    const vs = evaluateAllPolicies(head, policies, ctx)
    expect(vs.map((v) => [v.id, v.ruleType, v.subject])).toEqual([
      ['auth-gate:no-path-avoiding:service:web -> service:billing', 'condition', { path: ['service:web', 'service:api', 'service:billing'] }],
      ['no-billing:no-path:service:web -> service:billing', 'condition', { path: ['service:web', 'service:api', 'service:billing'] }],
      ['keeps-auth:keeps-edge:service:web -CALLS-> service:auth', 'condition', { path: ['service:web', 'service:auth'] }],
    ])
    expect(evaluateAllPolicies(head, policies, ctx).map((v) => v.id)).toEqual(vs.map((v) => v.id))
  })

  it('raises nothing for no-new-edge or no-new-node-of-type, which only the gate holds', () => {
    const policies = [
      policy('no-calls', { kind: 'no-new-edge', edgeType: 'CALLS' }),
      policy('no-services', { kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }),
    ]
    expect(evaluateAllPolicies(bypassed(), policies, ctx)).toEqual([])
  })

  it('surfaces the policy on the nodes it names, and on its through nodes as region', () => {
    const policies = [policy('auth-gate', avoiding)]
    expect(selectApplicablePolicies(gated(), policies, 'service:web')).toMatchObject([{ policyId: 'auth-gate', ruleType: 'condition', match: 'subject' }])
    expect(selectApplicablePolicies(gated(), policies, 'service:auth')).toMatchObject([{ policyId: 'auth-gate', match: 'region' }])
    expect(selectApplicablePolicies(gated(), policies, 'service:api')).toEqual([])
  })
})
