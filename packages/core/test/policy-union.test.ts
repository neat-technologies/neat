import { afterEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  EdgeType,
  NodeType,
  Provenance,
  extractedEdgeId,
  routeId,
  serviceId,
  type GraphEdge,
  type GraphNode,
  type Policy,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { readDirectoryPolicySources, type DirectoryPolicySources } from '../src/policy-sources.js'
import { HostedPolicySources, evaluatePolicySet, mergeRepoPolicies, type RepoPolicySources } from '../src/policy-union.js'
import { mergedPolicySources } from '../src/policy-status.js'
import { suppliedFromMerged } from '../src/policy-triggers.js'

// A hosted project's policy set (policy-evaluation.md, "A hosted project's policy set";
// ADR-297 decision 6, #2230): the union of the bound repos' policies, strictest wins.

const now = () => Date.parse('2026-12-17T00:00:00.000Z')

function graph(): NeatGraph {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  g.addNode('service:api', { id: 'service:api', type: NodeType.ServiceNode, name: 'api', language: 'typescript', owner: 'platform' } as GraphNode)
  g.addNode('service:billing', { id: 'service:billing', type: NodeType.ServiceNode, name: 'billing', language: 'typescript' } as GraphNode)
  // A service with one route, for the `openapi` rules.
  g.addNode(serviceId('users'), { id: serviceId('users'), type: NodeType.ServiceNode, name: 'users', language: 'javascript', owner: 'id', team: 'id' } as GraphNode)
  const rid = routeId('users', 'GET', '/users/:id')
  g.addNode(rid, { id: rid, type: NodeType.RouteNode, name: 'GET /users/:id', service: 'users', method: 'GET', pathTemplate: '/users/:id', discoveredVia: 'static' } as GraphNode)
  const eid = extractedEdgeId(serviceId('users'), rid, EdgeType.CONTAINS)
  g.addEdgeWithKey(eid, serviceId('users'), rid, { id: eid, source: serviceId('users'), target: rid, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as GraphEdge)
  return g
}

const owners = (over: Partial<Policy> = {}, field = 'owner'): Policy => ({
  id: 'owners',
  name: 'every service names an owner',
  severity: 'warning',
  rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field },
  ...over,
})

const loaded = (policies: Policy[], hash = JSON.stringify(policies)): DirectoryPolicySources => ({
  status: 'loaded',
  policies,
  hash,
  specs: new Map(),
  errors: [],
  skipped: [],
})

const repo = (name: string, state: RepoPolicySources['state']): RepoPolicySources => ({ repo: name, state })

function ok(set: ReturnType<typeof mergeRepoPolicies>) {
  if (!set.ok) throw new Error(`expected a merged set, got ${set.error}: ${set.details}`)
  return set
}

describe('mergeRepoPolicies', () => {
  it('holds a shared id once, with the strictest action and the most severe severity', () => {
    const set = ok(
      mergeRepoPolicies([
        repo('acme/web', loaded([owners({ name: 'web names', severity: 'info', onViolation: 'log' })])),
        repo('acme/api', loaded([owners({ name: 'api names', severity: 'error', onViolation: 'block' })])),
        repo('acme/zed', loaded([owners({ name: 'zed names', severity: 'critical', onViolation: 'alert' })])),
      ]),
    )
    expect(set.policies).toHaveLength(1)
    const [p] = set.policies
    expect(p!.onViolation).toBe('block')
    expect(p!.severity).toBe('critical')
    // Named by the declaration whose action is the strictest.
    expect(p!.name).toBe('api names')
    expect(set.origins).toEqual({ owners: ['acme/api', 'acme/web', 'acme/zed'] })
  })

  it('resolves a missing onViolation from each repo\'s own severity before comparing', () => {
    // critical resolves to block, outranking an explicit alert.
    const set = ok(
      mergeRepoPolicies([
        repo('acme/a', loaded([owners({ name: 'a', severity: 'warning', onViolation: 'alert' })])),
        repo('acme/b', loaded([owners({ name: 'b', severity: 'critical' })])),
      ]),
    )
    expect(set.policies[0]!.onViolation).toBe('block')
    expect(set.policies[0]!.name).toBe('b')
  })

  it('breaks a tie on action by repo order, whatever order the repos arrive in', () => {
    const set = ok(
      mergeRepoPolicies([
        repo('acme/zed', loaded([owners({ name: 'zed', onViolation: 'alert' })])),
        repo('acme/api', loaded([owners({ name: 'api', onViolation: 'alert' })])),
      ]),
    )
    expect(set.policies[0]!.name).toBe('api')
    expect(set.declared.map((d) => d.repo)).toEqual(['acme/api', 'acme/zed'])
  })

  it('holds distinct ids side by side', () => {
    const set = ok(
      mergeRepoPolicies([
        repo('acme/a', loaded([owners({ id: 'a-owners' })])),
        repo('acme/b', loaded([owners({ id: 'b-owners' })])),
      ]),
    )
    expect(set.policies.map((p) => p.id).sort()).toEqual(['a-owners', 'b-owners'])
    const ids = evaluatePolicySet(graph(), set, { now }).map((v) => v.id).sort()
    expect(ids).toEqual(['a-owners:service:billing', 'b-owners:service:billing'])
  })

  it('evaluates one rule two repos declare identically once, under the plain id', () => {
    const set = ok(
      mergeRepoPolicies([
        repo('acme/a', loaded([owners({ onViolation: 'log' })])),
        // Same rule, keys in another order.
        repo('acme/b', loaded([{ ...owners({ onViolation: 'block' }), rule: { field: 'owner', nodeType: NodeType.ServiceNode, type: 'ownership' } }])),
      ]),
    )
    const violations = evaluatePolicySet(graph(), set, { now })
    expect(violations.map((v) => v.id)).toEqual(['owners:service:billing'])
    expect(violations[0]!.onViolation).toBe('block')
  })

  it('evaluates each repo\'s rule under a shared id, each violation id naming its repo', () => {
    const set = ok(
      mergeRepoPolicies([
        repo('acme/b', loaded([owners({ onViolation: 'block' }, 'team')])),
        repo('acme/a', loaded([owners({ onViolation: 'log' }, 'owner')])),
      ]),
    )
    const violations = evaluatePolicySet(graph(), set, { now })
    const ids = violations.map((v) => v.id).sort()
    expect(ids).toEqual([
      // a's rule: owner. Only billing lacks one.
      'owners:service:billing#acme/a',
      // b's rule: team. api and billing lack one.
      'owners:service:api#acme/b',
      'owners:service:billing#acme/b',
    ].sort())
    expect(new Set(ids).size).toBe(ids.length)
    // One policy: the stricter action and the merged name on every violation.
    expect(violations.every((v) => v.policyId === 'owners' && v.onViolation === 'block')).toBe(true)
    expect(violations.find((v) => v.id === 'owners:service:api#acme/b')!.message).toContain('the rule acme/b declares')
    // Stable: the same sources give the same ids.
    expect(evaluatePolicySet(graph(), set, { now }).map((v) => v.id).sort()).toEqual(ids)
  })

  it('keeps an identical rule with the first repo when a third repo differs', () => {
    const set = ok(
      mergeRepoPolicies([
        repo('acme/c', loaded([owners({}, 'team')])),
        repo('acme/b', loaded([owners({}, 'owner')])),
        repo('acme/a', loaded([owners({}, 'owner')])),
      ]),
    )
    const ids = evaluatePolicySet(graph(), set, { now }).map((v) => v.id).sort()
    expect(ids).toEqual(['owners:service:api#acme/c', 'owners:service:billing#acme/a', 'owners:service:billing#acme/c'])
  })

  it('puts the whole set in error when one repo\'s policy.json failed, naming the repo', () => {
    const set = mergeRepoPolicies([
      repo('acme/a', loaded([owners()])),
      repo('acme/b', { status: 'invalid', error: 'policy.json failed to parse: Unexpected token' }),
    ])
    expect(set.ok).toBe(false)
    if (set.ok) return
    expect(set.error).toBe('policy.json failed to parse in a bound repo')
    expect(set.details).toContain('acme/b: policy.json failed to parse: Unexpected token')
    // And a read reports it, never an empty set of violations.
    expect(mergedPolicySources(set)).toEqual({ ok: false, error: set.error, details: set.details })
  })

  it('puts the whole set in error while a bound repo is pending', () => {
    const set = mergeRepoPolicies([repo('acme/a', loaded([owners()])), repo('acme/b', { status: 'pending' })])
    expect(set.ok).toBe(false)
    if (set.ok) return
    expect(set.error).toBe('a bound repo has not been read yet')
    expect(set.details).toContain('acme/b')
  })

  it('moves its hash when any repo\'s sources do, and only then', () => {
    const a = mergeRepoPolicies([repo('acme/a', loaded([owners()], 'h1')), repo('acme/b', loaded([], ''))])
    const same = mergeRepoPolicies([repo('acme/b', loaded([], '')), repo('acme/a', loaded([owners()], 'h1'))])
    const moved = mergeRepoPolicies([repo('acme/a', loaded([owners()], 'h2')), repo('acme/b', loaded([], ''))])
    expect(same.hash).toBe(a.hash)
    expect(moved.hash).not.toBe(a.hash)
  })
})

describe('a spec is its own repo\'s', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  // A repo with a policy.json and an openapi.yaml at its root.
  async function repoDir(policies: Policy[], spec?: string): Promise<DirectoryPolicySources> {
    const dir = mkdtempSync(path.join(tmpdir(), 'neat-union-'))
    dirs.push(dir)
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies }))
    if (spec !== undefined) writeFileSync(path.join(dir, 'openapi.yaml'), spec)
    return readDirectoryPolicySources(dir)
  }

  const specDeclaring = (method: string, p: string) =>
    ['openapi: 3.0.3', 'info: { title: t, version: "1" }', 'paths:', `  ${p}:`, `    ${method}:`, '      responses:', "        '200': { description: ok }"].join('\n')

  const usersApi: Policy = {
    id: 'users-api',
    name: 'users implements its spec',
    severity: 'error',
    rule: { type: 'openapi', spec: 'openapi.yaml', service: 'users', checks: ['unimplemented', 'undeclared'] },
  }

  it('reads two repos\' same spec path as two specs, each rule against its own', async () => {
    // a declares the route the graph has; b declares one it doesn't.
    const set = ok(
      mergeRepoPolicies([
        repo('acme/a', await repoDir([usersApi], specDeclaring('get', '/users/{id}'))),
        repo('acme/b', await repoDir([usersApi], specDeclaring('post', '/orders'))),
      ]),
    )
    const ids = evaluatePolicySet(graph(), set, { now }).map((v) => v.id).sort()
    // Equal rule text, but different specs: two variants, so the ids name the repo.
    expect(ids).toEqual([
      'users-api:undeclared:users:GET /users/:param#acme/b',
      'users-api:unimplemented:users:POST /orders#acme/b',
    ])
  })

  it('names the repo on a skipped spec part, which the loop logs and a read does not refuse', async () => {
    const spec = ['openapi: 3.0.3', 'info: { title: t, version: "1" }', 'paths:', '  /remote:', "    $ref: 'https://example.com/paths.yaml'"].join('\n')
    const set = ok(mergeRepoPolicies([repo('acme/a', await repoDir([usersApi], spec))]))
    expect(set.specErrors).toEqual([])
    expect(set.specSkipped).toHaveLength(1)
    expect(set.specSkipped[0]).toMatch(/^acme\/a: openapi\.yaml: remote \$ref/)
    expect(suppliedFromMerged(set).errors).toEqual(set.specSkipped)
    expect(mergedPolicySources(set).ok).toBe(true)
  })

  it('names the repo on a spec that fails to load, and a read reports it', async () => {
    const set = ok(
      mergeRepoPolicies([
        repo('acme/a', await repoDir([owners()])),
        repo('acme/b', await repoDir([usersApi])),
      ]),
    )
    expect(set.specErrors).toEqual(['acme/b: openapi.yaml: file not found'])
    // The rest stays in force for the loop.
    expect(evaluatePolicySet(graph(), set, { now }).map((v) => v.id)).toEqual(['owners:service:billing'])
    const read = mergedPolicySources(set)
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.details).toBe('acme/b: openapi.yaml: file not found')
  })
})

describe('readDirectoryPolicySources', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })
  const dir = () => {
    const d = mkdtempSync(path.join(tmpdir(), 'neat-sources-'))
    dirs.push(d)
    return d
  }

  it('reads no policy.json as no policies', async () => {
    expect(await readDirectoryPolicySources(dir())).toMatchObject({ status: 'loaded', policies: [] })
  })

  it('reads a policy.json that does not parse as invalid, naming no directory', async () => {
    const d = dir()
    writeFileSync(path.join(d, 'policy.json'), '{ not json')
    const r = await readDirectoryPolicySources(d)
    expect(r.status).toBe('invalid')
    if (r.status === 'invalid') {
      expect(r.error).toMatch(/^policy\.json failed to parse: /)
      expect(r.error).not.toContain(d)
    }
  })

  it('reads a policy.json that does not match the schema as invalid', async () => {
    const d = dir()
    writeFileSync(path.join(d, 'policy.json'), JSON.stringify({ version: 2, policies: [] }))
    expect((await readDirectoryPolicySources(d)).status).toBe('invalid')
  })

  it('keeps the specs a policy names with repo-relative paths only', async () => {
    const d = dir()
    writeFileSync(path.join(d, 'policy.json'), JSON.stringify({ version: 1, policies: [{ id: 'x', name: 'x', severity: 'info', rule: { type: 'openapi', spec: './openapi.yaml' } }] }))
    writeFileSync(path.join(d, 'openapi.yaml'), 'openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths: {}\n')
    const r = await readDirectoryPolicySources(d)
    expect(r.status).toBe('loaded')
    if (r.status !== 'loaded') return
    expect([...r.specs.keys()]).toEqual(['openapi.yaml'])
    expect(JSON.stringify([...r.specs.values()])).not.toContain(d)
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('HostedPolicySources', () => {
  it('is in error until the bound repos are listed, then pending until each is read', () => {
    const store = new HostedPolicySources()
    expect(store.merged()).toMatchObject({ ok: false, error: 'the bound repos have not been read yet' })
    store.retain(['acme/a'])
    expect(store.merged()).toMatchObject({ ok: false, error: 'a bound repo has not been read yet' })
    store.set('acme/a', loaded([owners()]))
    expect(store.merged()).toMatchObject({ ok: true })
  })

  it('reads an empty bound-repo list as no policies, not as an error', () => {
    const store = new HostedPolicySources()
    store.retain([])
    expect(store.merged()).toMatchObject({ ok: true, policies: [] })
  })

  it('keeps a repo\'s last read across passes that do not read it, and drops an unbound repo', () => {
    const store = new HostedPolicySources()
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([owners({ id: 'a' })]))
    store.set('acme/b', loaded([owners({ id: 'b' })]))
    // A later pass lists both and reads neither (a failed clone, or nothing re-queued).
    store.retain(['acme/a', 'acme/b'])
    expect(ok(store.merged()).policies.map((p) => p.id).sort()).toEqual(['a', 'b'])
    store.retain(['acme/a'])
    expect(ok(store.merged()).policies.map((p) => p.id)).toEqual(['a'])
  })

  it('tells its listeners when the set moves, and not when a list read changes nothing', () => {
    const store = new HostedPolicySources()
    let changes = 0
    const off = store.onChange(() => changes++)
    store.retain(['acme/a'])
    expect(changes).toBe(1)
    store.retain(['acme/a'])
    expect(changes).toBe(1)
    store.set('acme/a', loaded([owners()]))
    expect(changes).toBe(2)
    off()
    store.retain([])
    expect(changes).toBe(2)
  })
})
