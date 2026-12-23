import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import {
  EdgeType,
  NodeType,
  PoliciesViolationsResponseSchema,
  Provenance,
  extractedEdgeId,
  routeId,
  serviceId,
  type GraphEdge,
  type GraphNode,
  type Policy,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { selectApplicablePolicies } from '../src/policy.js'
import { readDirectoryPolicySources, type DirectoryPolicySources } from '../src/policy-sources.js'
import {
  HostedPolicySources,
  mergeRepoPolicies,
  policySetSpecCoverage,
  policyVariants,
} from '../src/policy-union.js'
import { specCoverage, specFindings } from '../src/spec-divergences.js'

// #2291: on a hosted project, every read that answers from the project's policies takes the
// bound repos' merged set, as the four policy routes already do (policy-evaluation.md, "A
// hosted project's policy set", "Which reads take it"): applicable policies, the spec
// divergences, and the incident card's policies. A local project still reads its policy.json.

const USERS_ROUTE = routeId('users', 'GET', '/users/:id')

function graph(): NeatGraph {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  g.addNode('service:api', { id: 'service:api', type: NodeType.ServiceNode, name: 'api', language: 'typescript', owner: 'platform' } as GraphNode)
  g.addNode('service:billing', { id: 'service:billing', type: NodeType.ServiceNode, name: 'billing', language: 'typescript' } as GraphNode)
  g.addNode(serviceId('users'), { id: serviceId('users'), type: NodeType.ServiceNode, name: 'users', language: 'javascript', owner: 'id' } as GraphNode)
  g.addNode(USERS_ROUTE, { id: USERS_ROUTE, type: NodeType.RouteNode, name: 'GET /users/:id', service: 'users', method: 'GET', pathTemplate: '/users/:id', discoveredVia: 'static' } as GraphNode)
  const eid = extractedEdgeId(serviceId('users'), USERS_ROUTE, EdgeType.CONTAINS)
  g.addEdgeWithKey(eid, serviceId('users'), USERS_ROUTE, { id: eid, source: serviceId('users'), target: USERS_ROUTE, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as GraphEdge)
  return g
}

// Repo a holds `owners` on services; repo b holds the same id on routes, at a weaker action.
const ownersOnServices: Policy = {
  id: 'owners',
  name: 'every service names an owner',
  severity: 'critical',
  rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' },
}
const ownersOnRoutes: Policy = {
  ...ownersOnServices,
  name: 'every route names an owner',
  severity: 'info',
  onViolation: 'log',
  rule: { type: 'ownership', nodeType: NodeType.RouteNode, field: 'owner' },
}
const ownersTeam: Policy = { ...ownersOnRoutes, rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'team' } }

const usersApi: Policy = {
  id: 'users-api',
  name: 'users implements its spec',
  severity: 'error',
  rule: { type: 'openapi', spec: 'openapi.yaml', service: 'users', checks: ['unimplemented', 'undeclared'] },
}

const specDeclaring = (method: string, p: string): string =>
  ['openapi: 3.0.3', 'info: { title: t, version: "1" }', 'paths:', `  ${p}:`, `    ${method}:`, '      responses:', "        '200': { description: ok }"].join('\n')

const loaded = (policies: Policy[]): DirectoryPolicySources => ({
  status: 'loaded',
  policies,
  hash: JSON.stringify(policies),
  specs: new Map(),
  errors: [],
  skipped: [],
})

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

// A bound repo's clone, read the way the repo sync reads it.
async function repoDir(policies: Policy[], spec?: string): Promise<DirectoryPolicySources> {
  const dir = mkdtempSync(path.join(tmpdir(), 'neat-hosted-reads-'))
  dirs.push(dir)
  writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies }))
  if (spec !== undefined) writeFileSync(path.join(dir, 'openapi.yaml'), spec)
  return readDirectoryPolicySources(dir)
}

type SpecDivergence = { type: string; source: string; target: string; operation: { method: string; template: string }; specFile: string }
const specTypes = (divs: SpecDivergence[]): Array<[string, string]> =>
  divs.filter((d) => d.type.startsWith('spec-')).map((d): [string, string] => [d.type, `${d.operation.method} ${d.operation.template}`]).sort()

describe('the hosted policy set, as the applicable and divergence reads take it', () => {
  it('lists every variant of an id under the merged policy, in listed order', () => {
    const set = mergeRepoPolicies([
      { repo: 'acme/a', state: loaded([ownersOnServices]) },
      { repo: 'acme/b', state: loaded([ownersOnRoutes]) },
    ])
    if (!set.ok) throw new Error(set.details)
    const variants = policyVariants(set)
    expect(variants.map((p) => [p.id, p.rule.type === 'ownership' ? p.rule.nodeType : '', p.severity, p.onViolation])).toEqual([
      ['owners', NodeType.ServiceNode, 'critical', 'block'],
      ['owners', NodeType.RouteNode, 'critical', 'block'],
    ])
    // A single source is its own policies.
    expect(policyVariants({ policies: [ownersOnServices] })).toEqual([ownersOnServices])
  })

  it('applies an id when any variant matches, and lists it once', () => {
    const set = mergeRepoPolicies([
      { repo: 'acme/a', state: loaded([ownersOnServices]) },
      { repo: 'acme/b', state: loaded([ownersOnRoutes]) },
    ])
    if (!set.ok) throw new Error(set.details)
    const g = graph()
    // Only b's rule reaches a route.
    expect(selectApplicablePolicies(g, policyVariants(set), USERS_ROUTE).map((p) => [p.policyId, p.onViolation])).toEqual([['owners', 'block']])
    // Both rules reach a service when b's is on services too: still one entry.
    const both = mergeRepoPolicies([
      { repo: 'acme/a', state: loaded([ownersOnServices]) },
      { repo: 'acme/b', state: loaded([ownersTeam]) },
    ])
    if (!both.ok) throw new Error(both.details)
    expect(policyVariants(both)).toHaveLength(2)
    expect(selectApplicablePolicies(g, policyVariants(both), 'service:api').map((p) => p.policyId)).toEqual(['owners'])
  })

  it("judges each repo's spec coverage apart, so the same spec path in two repos is two specs", async () => {
    const set = mergeRepoPolicies([
      { repo: 'acme/a', state: await repoDir([usersApi], specDeclaring('get', '/users/{id}')) },
      { repo: 'acme/b', state: await repoDir([usersApi], specDeclaring('post', '/orders')) },
    ])
    if (!set.ok) throw new Error(set.details)
    const coverage = policySetSpecCoverage(set)
    expect(coverage.map((c) => [c.repo, c.spec.file])).toEqual([
      ['acme/a', 'openapi.yaml'],
      ['acme/b', 'openapi.yaml'],
    ])
    // a declares the route the graph has; b declares one it doesn't, and not the route.
    expect(specFindings(graph(), coverage).map((f) => [f.divergence.type, f.divergence.operation])).toEqual([
      ['spec-unimplemented', { method: 'POST', template: '/orders' }],
      ['spec-undeclared', { method: 'GET', template: '/users/:id' }],
    ])
  })

  it('reads coverage with no repo as one group per service, as before', async () => {
    const a = await repoDir([usersApi], specDeclaring('get', '/users/{id}'))
    if (a.status !== 'loaded') throw new Error('expected a loaded repo')
    const local = policySetSpecCoverage({ policies: a.policies, specs: a.specs })
    expect(local).toEqual(specCoverage(a.policies, a.specs))
    expect(local.every((c) => c.repo === undefined)).toBe(true)
    expect(specFindings(graph(), local)).toEqual([])
  })
})

describe('policy-derived reads over REST on a hosted project', () => {
  let slot: string
  let app: FastifyInstance
  let store: HostedPolicySources

  beforeEach(async () => {
    slot = mkdtempSync(path.join(tmpdir(), 'neat-hosted-slot-'))
    dirs.push(slot)
    // The slot's own policy.json, which a hosted project does not read: a rule on every
    // service and a spec rule that would raise divergences of its own.
    writeFileSync(
      path.join(slot, 'policy.json'),
      JSON.stringify({ version: 1, policies: [{ ...ownersOnServices, id: 'slot-file' }, { ...usersApi, id: 'slot-spec' }] }),
    )
    writeFileSync(path.join(slot, 'openapi.yaml'), specDeclaring('delete', '/slot'))
    store = new HostedPolicySources()
    const projects = new Projects()
    projects.set('default', { graph: graph(), scanPath: slot, paths: pathsForProject('default', slot) })
    app = await buildApi({ projects, hostedPolicies: (name) => (name === 'default' ? () => store.merged() : undefined) })
  })
  afterEach(async () => {
    await app.close()
  })

  const get = async (url: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await app.inject({ method: 'GET', url })
    return { status: res.statusCode, body: res.json() as Record<string, unknown> }
  }
  const applicable = (node: string) => get(`/policies/applicable?node=${encodeURIComponent(node)}`)
  const card = (node: string) => get(`/graph/incident-card/${encodeURIComponent(node)}`)

  it("serves the bound repos' applicable policies at both mounts, never the slot's policy.json", async () => {
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([ownersOnServices]))
    store.set('acme/b', loaded([ownersOnRoutes]))
    for (const prefix of ['', '/projects/default']) {
      const route = await get(`${prefix}/policies/applicable?node=${encodeURIComponent(USERS_ROUTE)}`)
      expect(route.status).toBe(200)
      expect((route.body.applicable as Array<{ policyId: string; onViolation: string; severity: string }>).map((p) => [p.policyId, p.severity, p.onViolation])).toEqual([
        ['owners', 'critical', 'block'],
      ])
    }
    const svc = await applicable('service:billing')
    expect((svc.body.applicable as Array<{ policyId: string }>).map((p) => p.policyId)).toEqual(['owners'])
  })

  it("composes the card with the bound repos' policies", async () => {
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([ownersOnServices]))
    store.set('acme/b', loaded([ownersTeam]))
    const res = await card('service:billing')
    expect(res.status).toBe(200)
    expect((res.body.policies as Array<{ policyName: string; onViolation: string }>).map((p) => [p.policyName, p.onViolation])).toEqual([
      [ownersOnServices.name, 'block'],
    ])
  })

  it('answers applicable policies with a 400 naming the repo while the set is in error, and degrades the card', async () => {
    const unlisted = await applicable('service:api')
    expect(unlisted.status).toBe(400)
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([ownersOnServices]))
    const pending = await applicable('service:api')
    expect(pending.status).toBe(400)
    expect(pending.body.details).toContain('acme/b')
    store.set('acme/b', { status: 'invalid', error: 'policy.json failed to parse: Unexpected end of JSON input' })
    const broken = await applicable('service:api')
    expect(broken.status).toBe(400)
    expect(broken.body).toMatchObject({ error: 'policy.json failed to parse in a bound repo' })
    expect(broken.body.details).toContain('acme/b: policy.json failed to parse')
    // The card is still composed, with no policies.
    const c = await card('service:billing')
    expect(c.status).toBe(200)
    expect(c.body.policies).toBeUndefined()
  })

  it('serves applicable policies when only a spec fails to load, as a local read does', async () => {
    store.retain(['acme/a'])
    store.set('acme/a', await repoDir([ownersOnServices, usersApi]))
    const res = await applicable(serviceId('users'))
    expect(res.status).toBe(200)
    expect((res.body.applicable as Array<{ policyId: string }>).map((p) => p.policyId)).toEqual(['owners', 'users-api'])
  })

  it("computes each repo's spec divergences against its own spec, matching the violations", async () => {
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', await repoDir([usersApi], specDeclaring('get', '/users/{id}')))
    store.set('acme/b', await repoDir([usersApi], specDeclaring('post', '/orders')))
    for (const prefix of ['', '/projects/default']) {
      const res = await get(`${prefix}/graph/divergences`)
      expect(res.status).toBe(200)
      expect(specTypes(res.body.divergences as SpecDivergence[])).toEqual([
        ['spec-undeclared', 'GET /users/:id'],
        ['spec-unimplemented', 'POST /orders'],
      ])
    }
    const violations = PoliciesViolationsResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies/violations' })).json()).violations
    expect(violations.map((v) => v.id).sort()).toEqual([
      'users-api:undeclared:users:GET /users/:param#acme/b',
      'users-api:unimplemented:users:POST /orders#acme/b',
    ])
  })

  it('leaves a failed spec out and keeps the rest, and has no spec divergence while the set is in error', async () => {
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', await repoDir([usersApi], specDeclaring('post', '/orders')))
    // b's rule names a spec its clone does not have.
    store.set('acme/b', await repoDir([usersApi]))
    const partial = await get('/graph/divergences')
    expect(partial.status).toBe(200)
    expect(specTypes(partial.body.divergences as SpecDivergence[])).toEqual([
      ['spec-undeclared', 'GET /users/:id'],
      ['spec-unimplemented', 'POST /orders'],
    ])
    // The policy routes report the spec.
    const v = await app.inject({ method: 'GET', url: '/policies/violations' })
    expect(v.statusCode).toBe(400)
    expect((v.json() as { details: string }).details).toContain('acme/b')

    store.set('acme/b', { status: 'invalid', error: 'policy.json failed to parse: nope' })
    const errored = await get('/graph/divergences')
    expect(errored.status).toBe(200)
    expect(specTypes(errored.body.divergences as SpecDivergence[])).toEqual([])
  })
})

describe('policy-derived reads over REST on a local project', () => {
  let dir: string
  let app: FastifyInstance

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'neat-local-reads-'))
    dirs.push(dir)
    writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies: [ownersOnServices, usersApi] }))
    writeFileSync(path.join(dir, 'openapi.yaml'), specDeclaring('post', '/orders'))
    const projects = new Projects()
    projects.set('default', { graph: graph(), scanPath: dir, paths: pathsForProject('default', dir) })
    // A daemon with the hosted hook whose project is not hosted reads its policy.json.
    app = await buildApi({ projects, hostedPolicies: () => undefined })
  })
  afterEach(async () => {
    await app.close()
  })

  it('reads its policy.json for applicable policies, divergences and the card', async () => {
    const appl = (await app.inject({ method: 'GET', url: '/policies/applicable?node=service:billing' })).json() as { applicable: Array<{ policyId: string }> }
    expect(appl.applicable.map((p) => p.policyId)).toEqual(['owners'])
    const divs = (await app.inject({ method: 'GET', url: '/graph/divergences' })).json() as { divergences: SpecDivergence[] }
    expect(specTypes(divs.divergences)).toEqual([
      ['spec-undeclared', 'GET /users/:id'],
      ['spec-unimplemented', 'POST /orders'],
    ])
    const c = (await app.inject({ method: 'GET', url: '/graph/incident-card/service:billing' })).json() as { policies: Array<{ policyName: string }> }
    expect(c.policies.map((p) => p.policyName)).toEqual([ownersOnServices.name])
  })

  it('answers a policy.json that fails to parse as before: a 400 on applicable, no spec divergence, a card without policies', async () => {
    writeFileSync(path.join(dir, 'policy.json'), '{ not json')
    const appl = await app.inject({ method: 'GET', url: '/policies/applicable?node=service:billing' })
    expect(appl.statusCode).toBe(400)
    expect(appl.json()).toMatchObject({ error: 'policy.json failed to parse' })
    const divs = await app.inject({ method: 'GET', url: '/graph/divergences' })
    expect(divs.statusCode).toBe(200)
    expect(specTypes((divs.json() as { divergences: SpecDivergence[] }).divergences)).toEqual([])
    const c = await app.inject({ method: 'GET', url: '/graph/incident-card/service:billing' })
    expect(c.statusCode).toBe(200)
    expect((c.json() as { policies?: unknown }).policies).toBeUndefined()
  })
})
