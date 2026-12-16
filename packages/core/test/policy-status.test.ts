import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import {
  NodeType,
  PoliciesViolationsResponseSchema,
  PolicyStatusResponseSchema,
  type GateRunRecord,
  type GraphEdge,
  type GraphNode,
  type Policy,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { PolicyViolationsLog } from '../src/policy.js'
import { appendGateRun } from '../src/gate-runs.js'
import { currentPolicyViolations, proofFor } from '../src/policy-status.js'

// #2175, ADR-297 decisions 6 and 8: policy reads answer with what the live graph violates
// now, never the ledger, which under bare `neat` nothing appends to.

const owners: Policy = {
  id: 'owners',
  name: 'every service names an owner',
  severity: 'critical',
  rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' },
}
const logged: Policy = { ...owners, id: 'owners-log', name: 'owners, logged only', severity: 'info' }

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode('service:api', { id: 'service:api', type: NodeType.ServiceNode, name: 'api', language: 'typescript', owner: 'platform' } as GraphNode)
  g.addNode('service:billing', { id: 'service:billing', type: NodeType.ServiceNode, name: 'billing', language: 'typescript' } as GraphNode)
  return g
}

describe('policy reads over REST', () => {
  let dir: string
  let app: FastifyInstance
  let g: NeatGraph
  let paths: ReturnType<typeof pathsForProject>

  const writePolicies = (policies: Policy[]): void =>
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies }), 'utf8')

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'policy-status-'))
    paths = pathsForProject('default', dir)
    g = graph()
    const projects = new Projects()
    projects.set('default', { graph: g, scanPath: dir, paths })
    app = await buildApi({ projects })
  })
  afterEach(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns the violations the graph has now, though the ledger is empty', async () => {
    writePolicies([owners])
    const res = await app.inject({ method: 'GET', url: '/policies/violations' })
    expect(res.statusCode).toBe(200)
    const body = PoliciesViolationsResponseSchema.parse(res.json())
    expect(body.violations.map((v) => v.subject.nodeId)).toEqual(['service:billing'])
    expect(body.evaluatedAt).toBeDefined()
  })

  it('drops a violation once the graph no longer has it', async () => {
    writePolicies([owners])
    expect((await app.inject({ method: 'GET', url: '/policies/violations' })).json().violations).toHaveLength(1)
    g.mergeNodeAttributes('service:billing', { owner: 'payments' } as never)
    expect((await app.inject({ method: 'GET', url: '/policies/violations' })).json().violations).toEqual([])
  })

  it('re-reads a policy file that changed between reads', async () => {
    writePolicies([])
    expect((await app.inject({ method: 'GET', url: '/policies/violations' })).json().violations).toEqual([])
    writePolicies([owners])
    expect((await app.inject({ method: 'GET', url: '/policies/violations' })).json().violations).toHaveLength(1)
  })

  it('serves the ledger at ?history=1, whatever the graph has now', async () => {
    writePolicies([owners])
    const log = new PolicyViolationsLog(paths.policyViolationsPath)
    const [now] = currentPolicyViolations(g, { policies: [owners], hash: 'x' }).violations
    await log.append({ ...now!, id: 'owners:service:gone', subject: { nodeId: 'service:gone' } })
    const history = (await app.inject({ method: 'GET', url: '/policies/violations?history=1' })).json()
    expect(history.violations.map((v: { id: string }) => v.id)).toEqual(['owners:service:gone'])
    expect(history).not.toHaveProperty('evaluatedAt')
    const current = (await app.inject({ method: 'GET', url: '/policies/violations' })).json()
    expect(current.violations.map((v: { subject: { nodeId: string } }) => v.subject.nodeId)).toEqual(['service:billing'])
  })

  it('reports a policy file that fails to parse as that error on every read, never as no violations', async () => {
    writeFileSync(path.join(dir, 'policy.json'), '{ "version": 1, "policies": [', 'utf8')
    for (const url of ['/policies/violations', '/policies/status']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(400)
      expect(res.json().error, url).toBe('policy.json failed to parse')
    }
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies: [{ id: 'x' }] }), 'utf8')
    expect((await app.inject({ method: 'GET', url: '/policies/violations' })).statusCode).toBe(400)
  })

  it('reports an OpenAPI spec a policy names that cannot be read as a 400 on every read', async () => {
    writePolicies([{ id: 'spec', name: 'api follows its spec', severity: 'error', rule: { type: 'openapi', spec: 'api/openapi.yaml' } } as Policy])
    for (const url of ['/policies/violations', '/policies/status']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(400)
      expect(res.json().error, url).toBe('an OpenAPI spec a policy names failed to load')
    }
  })

  it('answers with no violations and no rows when there is no policy file', async () => {
    expect((await app.inject({ method: 'GET', url: '/policies/violations' })).json().violations).toEqual([])
    expect((await app.inject({ method: 'GET', url: '/policies/status' })).json().policies).toEqual([])
  })

  it('gives one status row per policy, with the action resolved and no proof before any gate run', async () => {
    writePolicies([owners, logged])
    const res = await app.inject({ method: 'GET', url: '/policies/status' })
    expect(res.statusCode).toBe(200)
    const body = PolicyStatusResponseSchema.parse(res.json())
    expect(body.policies).toEqual([
      expect.objectContaining({ policyId: 'owners', ruleType: 'ownership', onViolation: 'block', source: 'policy.json', status: 'fail', violations: 1 }),
      expect.objectContaining({ policyId: 'owners-log', onViolation: 'log', status: 'fail', violations: 1 }),
    ])
    expect(body.policies[0]).not.toHaveProperty('proof')
    expect(body.policies[0]!.evaluatedAt).toBe(body.evaluatedAt)
  })

  it('takes each policy proof from the latest stored gate run', async () => {
    writePolicies([owners, logged, { ...owners, id: 'later', name: 'added after the gate ran' }])
    const run = (proof: Record<string, unknown>): GateRunRecord => ({
      verdict: { conditions: [], findings: [], passed: false },
      proofs: { 'proven-policies': { property: 'no-new-policy-violation', claim: 'c', detail: 'd', outside: [], ...proof } },
    }) as GateRunRecord
    await appendGateRun(paths.gateRunsPath!, run({ status: 'proven', encoded: ['owners', 'owners-log'] }))
    await appendGateRun(paths.gateRunsPath!, run({
      status: 'refuted',
      encoded: ['owners', 'owners-log'],
      counterexamples: [{ policyId: 'owners', ruleType: 'ownership', path: ['service:billing'] }],
    }))
    const rows = (await app.inject({ method: 'GET', url: '/policies/status' })).json().policies as Array<{ policyId: string; proof?: string }>
    expect(Object.fromEntries(rows.map((r) => [r.policyId, r.proof]))).toEqual({ owners: 'refuted', 'owners-log': 'unproven', later: undefined })
  })
})

describe('proofFor', () => {
  const run = (evidence: unknown): GateRunRecord =>
    ({ verdict: { conditions: [], findings: [], passed: true }, proofs: { 'proven-policies': evidence } }) as GateRunRecord

  it('is proven only for a policy a proven run held', () => {
    expect(proofFor(run({ status: 'proven', outside: [], encoded: ['a'] }), 'a')).toBe('proven')
    expect(proofFor(run({ status: 'proven', outside: [], encoded: ['a'] }), 'b')).toBeUndefined()
  })

  it('is unproven for a policy outside the proof, or one a run could not prove', () => {
    expect(proofFor(run({ status: 'proven', outside: ['b (blast-radius)'], encoded: ['a'] }), 'b')).toBe('unproven')
    expect(proofFor(run({ status: 'unproven', outside: [], encoded: ['a'] }), 'a')).toBe('unproven')
  })

  it('says nothing from a run without policy proofs, or one recorded before encoded was', () => {
    expect(proofFor(null, 'a')).toBeUndefined()
    expect(proofFor({ verdict: { conditions: [], findings: [], passed: true } } as GateRunRecord, 'a')).toBeUndefined()
    expect(proofFor(run({ status: 'proven', outside: [] }), 'a')).toBeUndefined()
  })
})

describe('currentPolicyViolations', () => {
  it('reuses its answer until the graph or the policy file changes', () => {
    const g = graph()
    const first = currentPolicyViolations(g, { policies: [owners], hash: 'h1' }, () => 1_000)
    expect(currentPolicyViolations(g, { policies: [owners], hash: 'h1' }, () => 2_000)).toBe(first)
    const changedFile = currentPolicyViolations(g, { policies: [owners], hash: 'h2' }, () => 3_000)
    expect(changedFile).not.toBe(first)
    g.mergeNodeAttributes('service:billing', { owner: 'payments' } as never)
    const changedGraph = currentPolicyViolations(g, { policies: [owners], hash: 'h2' }, () => 4_000)
    expect(changedGraph.violations).toEqual([])
    expect(changedGraph.evaluatedAt).toBe(new Date(4_000).toISOString())
  })
})
