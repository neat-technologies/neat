import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import {
  NodeType,
  PoliciesResponseSchema,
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
import { HostedPolicySources } from '../src/policy-union.js'
import { setDiscoveredSpecs } from '../src/spec-sources.js'
import type { DirectoryPolicySources } from '../src/policy-sources.js'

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

// #2230: on a hosted project the policy routes serve the bound repos' merged set
// (policy-tools.md, policy-evaluation.md "A hosted project's policy set").
describe('policy reads over REST on a hosted project', () => {
  let dir: string
  let app: FastifyInstance
  let store: HostedPolicySources
  let hostedGraph: NeatGraph

  const loaded = (policies: Policy[]): DirectoryPolicySources => ({
    status: 'loaded',
    policies,
    hash: JSON.stringify(policies),
    specs: new Map(),
    errors: [],
    skipped: [],
  })
  // Repo b holds the same id with another rule (a `team` field) and a weaker action.
  const team: Policy = { ...owners, name: 'every service names a team', severity: 'warning', onViolation: 'log', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'team' } }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'policy-hosted-'))
    // A policy.json in the slot's own directory, which a hosted project does not read.
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies: [{ ...owners, id: 'slot-file' }] }), 'utf8')
    store = new HostedPolicySources()
    hostedGraph = graph()
    const projects = new Projects()
    projects.set('default', { graph: hostedGraph, scanPath: dir, paths: pathsForProject('default', dir) })
    app = await buildApi({ projects, hostedPolicies: (name) => (name === 'default' ? () => store.merged() : undefined) })
  })
  afterEach(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const bind = (): void => {
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([owners, logged]))
    store.set('acme/b', loaded([team]))
  }

  it('lists each id once, merged, with each repo\'s own policies beside it', async () => {
    bind()
    const res = await app.inject({ method: 'GET', url: '/policies' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { policies: Policy[]; repos: Array<{ repo: string; policies: Policy[] }> }
    expect(body.policies.map((p) => p.id)).toEqual(['owners', 'owners-log'])
    expect(body.policies[0]).toMatchObject({ onViolation: 'block', severity: 'critical', name: owners.name })
    expect(body.repos.map((r) => [r.repo, r.policies.map((p) => p.id)])).toEqual([
      ['acme/a', ['owners', 'owners-log']],
      ['acme/b', ['owners']],
    ])
  })

  it("lists each repo's named specs as its sources, a spec that fails to load included, as a local read does", async () => {
    const api = (id: string, spec: string): Policy => ({ id, name: id, severity: 'error', onViolation: 'log', rule: { type: 'openapi', spec } })
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', { ...loaded([api('a-api', './openapi.yaml')]), specs: new Map([['openapi.yaml', { operations: [{}, {}] } as never]]) })
    store.set('acme/b', { ...loaded([api('b-api', 'spec/api.yaml')]), errors: [{ file: 'spec/api.yaml', message: 'spec/api.yaml: file not found' }] })
    const res = await app.inject({ method: 'GET', url: '/policies' })
    expect(res.statusCode).toBe(200)
    expect((res.json() as { sources: unknown }).sources).toEqual({
      specs: [
        { file: 'acme/a:openapi.yaml', policies: ['a-api'], loaded: true, operations: 2 },
        { file: 'acme/b:spec/api.yaml', policies: ['b-api'], loaded: false },
      ],
      errors: [{ file: 'acme/b:spec/api.yaml', message: 'spec/api.yaml: file not found' }],
      skipped: [],
    })
    // The reads that evaluate still refuse a set with a spec that didn't load.
    expect((await app.inject({ method: 'GET', url: '/policies/violations' })).statusCode).toBe(400)
  })

  it("lists each repo's discovered specs after the named ones, from the set its pass kept, naming no clone directory", async () => {
    const api = (id: string, spec: string): Policy => ({ id, name: id, severity: 'error', onViolation: 'log', rule: { type: 'openapi', spec } })
    const ops = (n: number): never => ({ operations: Array.from({ length: n }, () => ({})) }) as never
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', { ...loaded([api('a-api', './openapi.yaml')]), specs: new Map([['openapi.yaml', ops(2)]]) })
    store.set('acme/b', { ...loaded([api('b-api', 'spec/api.yaml')]), errors: [{ file: 'spec/api.yaml', message: 'spec/api.yaml: file not found' }] })
    // What each repo's last pass discovered in its clone, removed since.
    const cloneA = path.join(tmpdir(), 'neat-repo-aaaaaa')
    setDiscoveredSpecs(hostedGraph, {
      root: cloneA,
      source: 'acme/a',
      specs: [
        { file: 'openapi.yaml', service: 'api', spec: ops(2), errors: [] },
        { file: 'admin.yaml', service: 'api', spec: ops(1), errors: [{ file: 'shared/r.yaml', message: `${cloneA}/shared/r.yaml: $ref names nothing` }] },
      ],
    })
    setDiscoveredSpecs(hostedGraph, {
      root: path.join(tmpdir(), 'neat-repo-bbbbbb'),
      source: 'acme/b',
      specs: [
        // Named by a's rule, but b's own file: listed for b.
        { file: 'openapi.yaml', spec: null, errors: [{ file: 'openapi.yaml', message: 'openapi.yaml: swagger 2.0 is not read; only OpenAPI 3.0 and 3.1 are read' }] },
        // Named by b's own rule: listed once, as named.
        { file: 'spec/api.yaml', spec: null, errors: [{ file: 'spec/api.yaml', message: 'spec/api.yaml: file not found' }] },
      ],
    })
    // A repo no longer bound, and the slot's own directory: neither is the project's.
    setDiscoveredSpecs(hostedGraph, { root: path.join(tmpdir(), 'neat-repo-cccccc'), source: 'acme/gone', specs: [{ file: 'gone.yaml', spec: ops(1), errors: [] }] })
    setDiscoveredSpecs(hostedGraph, { root: dir, source: 'default', specs: [{ file: 'slot.yaml', spec: ops(1), errors: [] }] })
    const res = await app.inject({ method: 'GET', url: '/policies' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { sources: unknown; repos: Array<{ repo: string }> }
    expect(PoliciesResponseSchema.parse(body).sources).toEqual({
      specs: [
        { file: 'acme/a:openapi.yaml', policies: ['a-api'], loaded: true, operations: 2 },
        { file: 'acme/b:spec/api.yaml', policies: ['b-api'], loaded: false },
        { file: 'acme/a:admin.yaml', policies: [], loaded: true, operations: 1 },
        { file: 'acme/b:openapi.yaml', policies: [], loaded: false },
      ],
      errors: [
        { file: 'acme/b:spec/api.yaml', message: 'spec/api.yaml: file not found' },
        { file: 'acme/b:openapi.yaml', message: 'openapi.yaml: swagger 2.0 is not read; only OpenAPI 3.0 and 3.1 are read' },
      ],
      skipped: [{ file: 'acme/a:shared/r.yaml', message: './shared/r.yaml: $ref names nothing' }],
    })
    expect(body.repos.map((r) => r.repo)).toEqual(['acme/a', 'acme/b'])
    // The merged set the policy loop and the other reads share is left as it was.
    const merged = store.merged()
    expect(merged.ok ? merged.sources.specs : []).toHaveLength(2)
  })

  it('serves the violations of every repo\'s rule, and a status row naming the repos', async () => {
    bind()
    const violations = PoliciesViolationsResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies/violations' })).json()).violations
    expect(violations.map((v) => v.id)).toEqual([
      'owners-log:service:billing',
      'owners:service:api#acme/b',
      'owners:service:billing#acme/a',
      'owners:service:billing#acme/b',
    ])
    expect(violations.filter((v) => v.policyId === 'owners').every((v) => v.onViolation === 'block')).toBe(true)
    const status = PolicyStatusResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies/status' })).json())
    expect(status.policies.map((r) => [r.policyId, r.source, r.violations])).toEqual([
      ['owners', 'acme/a:policy.json, acme/b:policy.json', 3],
      ['owners-log', 'acme/a:policy.json', 1],
    ])
    const check = (await app.inject({ method: 'POST', url: '/policies/check', payload: {} })).json() as { allowed: boolean; violations: Array<{ id: string }> }
    expect(check.allowed).toBe(false)
    expect(check.violations.map((v) => v.id).sort()).toEqual(violations.map((v) => v.id).sort())
  })

  it('answers 400 on every policy read while a bound repo is pending or its policy.json is broken', async () => {
    const reads = async (): Promise<Array<{ status: number; error: string; details: string }>> => {
      const out = []
      for (const [method, url] of [['GET', '/policies'], ['GET', '/policies/violations'], ['GET', '/policies/status'], ['POST', '/policies/check']] as const) {
        const res = await app.inject({ method, url, ...(method === 'POST' ? { payload: {} } : {}) })
        out.push({ status: res.statusCode, ...(res.json() as { error: string; details: string }) })
      }
      return out
    }
    // Before the bound repos are even listed.
    expect((await reads()).every((r) => r.status === 400)).toBe(true)
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([owners]))
    for (const r of await reads()) {
      expect(r.status).toBe(400)
      expect(r.details).toContain('acme/b')
    }
    store.set('acme/b', { status: 'invalid', error: 'policy.json failed to parse: Unexpected end of JSON input' })
    for (const r of await reads()) {
      expect(r.status).toBe(400)
      expect(r.error).toBe('policy.json failed to parse in a bound repo')
      expect(r.details).toContain('acme/b: policy.json failed to parse')
    }
  })

  it('leaves a local project reading its policy.json', async () => {
    const projects = new Projects()
    projects.set('default', { graph: graph(), scanPath: dir, paths: pathsForProject('default', dir) })
    const local = await buildApi({ projects, hostedPolicies: () => undefined })
    try {
      const body = (await local.inject({ method: 'GET', url: '/policies' })).json() as { policies: Policy[] }
      expect(body.policies.map((p) => p.id)).toEqual(['slot-file'])
      expect(body).not.toHaveProperty('repos')
    } finally {
      await local.close()
    }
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
