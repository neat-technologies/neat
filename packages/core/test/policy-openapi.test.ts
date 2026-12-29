import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import {
  EdgeType,
  NodeType,
  PoliciesResponseSchema,
  PolicyViolationSchema,
  Provenance,
  extractedEdgeId,
  observedEdgeId,
  routeId,
  serviceId,
  type GraphEdge,
  type GraphNode,
  type Policy,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { evaluateAllPolicies, loadPolicySources, selectApplicablePolicies } from '../src/policy.js'
import { buildApi } from '../src/api.js'
import { discoverOpenApiSpecs } from '../src/extract/openapi.js'
import { drainExtractionErrors } from '../src/extract/errors.js'
import type { DiscoveredService } from '../src/extract/shared.js'
import { setDiscoveredSpecs } from '../src/spec-sources.js'

// The `openapi` rule and its evaluator (ADR-297, policy-schema.md,
// policy-evaluation.md), and the routes that read the specs it names.

const SPEC = [
  'openapi: 3.0.3', // 1
  'info: { title: users, version: "1" }', // 2
  'servers: [{ url: https://users.example.com/v1 }]', // 3
  'paths:', // 4
  '  /users/{id}:', // 5
  '    get:', // 6
  '      operationId: getUser', // 7
  '      responses:', // 8
  "        '200': { description: ok }", // 9
  "        '404': { description: missing }", // 10
  '    delete:', // 11
  '      responses:', // 12
  "        '204': { description: gone }", // 13
].join('\n')

function newGraph(): NeatGraph {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  g.addNode(serviceId('users'), {
    id: serviceId('users'),
    type: NodeType.ServiceNode,
    name: 'users',
    language: 'javascript',
    repoPath: 'services/users',
  } as GraphNode)
  const route = (method: string, template: string, observed?: Record<string, number>): void => {
    const id = routeId('users', method, template)
    g.addNode(id, { id, type: NodeType.RouteNode, name: `${method} ${template}`, service: 'users', method, pathTemplate: template, discoveredVia: 'static' } as GraphNode)
    const eid = extractedEdgeId(serviceId('users'), id, EdgeType.CONTAINS)
    g.addEdgeWithKey(eid, serviceId('users'), id, { id: eid, source: serviceId('users'), target: id, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as GraphEdge)
    if (observed) {
      const oid = observedEdgeId(serviceId('users'), id, EdgeType.CONTAINS)
      g.addEdgeWithKey(oid, serviceId('users'), id, {
        id: oid,
        source: serviceId('users'),
        target: id,
        type: EdgeType.CONTAINS,
        provenance: Provenance.OBSERVED,
        lastObserved: '2026-12-01T00:00:00.000Z',
        callCount: 9,
        statusCodes: observed,
      } as GraphEdge)
    }
  }
  route('GET', '/v1/users/:id', { '200': 5, '302': 1, '418': 2, '500': 1 })
  route('POST', '/v1/admin/reset')
  return g
}

function openapiPolicy(rule: Partial<Extract<Policy['rule'], { type: 'openapi' }>> = {}): Policy {
  return {
    id: 'users-api',
    name: 'users implements its spec',
    severity: 'error',
    rule: { type: 'openapi', spec: 'services/users/openapi.yaml', ...rule },
  }
}

let root: string

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'policy-openapi-'))
  mkdirSync(path.join(root, 'services/users'), { recursive: true })
  writeFileSync(path.join(root, 'services/users/openapi.yaml'), SPEC, 'utf8')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

async function writePolicies(policies: Policy[]): Promise<string> {
  const p = path.join(root, 'policy.json')
  writeFileSync(p, JSON.stringify({ version: 1, policies }), 'utf8')
  return p
}

const now = () => Date.parse('2026-12-14T00:00:00.000Z')

describe('the openapi evaluator', () => {
  it('raises one violation per finding, with the contract id, the route or service as subject, and the spec file and line', async () => {
    const sources = await loadPolicySources(await writePolicies([openapiPolicy()]))
    const vs = evaluateAllPolicies(newGraph(), sources.policies, { now, specs: sources.specs })
    for (const v of vs) PolicyViolationSchema.parse(v)
    expect(vs.map((v) => [v.id, v.ruleType, v.subject, v.message])).toEqual([
      [
        'users-api:unimplemented:users:DELETE /v1/users/:param',
        'openapi',
        { nodeId: 'service:users' },
        'users has no route for DELETE /v1/users/{id}, which services/users/openapi.yaml:11 declares',
      ],
      [
        'users-api:undeclared:users:POST /v1/admin/reset',
        'openapi',
        { nodeId: routeId('users', 'POST', '/v1/admin/reset') },
        'users serves POST /v1/admin/reset, which services/users/openapi.yaml does not declare (paths at services/users/openapi.yaml:4)',
      ],
      [
        'users-api:violated:users:GET /v1/users/:param',
        'openapi',
        { nodeId: routeId('users', 'GET', '/v1/users/:id') },
        'users answered GET /v1/users/{id} with 302 (1x), 418 (2x), which services/users/openapi.yaml:6 does not declare',
      ],
    ])
    expect(vs.every((v) => v.onViolation === 'alert' && v.severity === 'error')).toBe(true)
  })

  it("raises only the rule's checks", async () => {
    const sources = await loadPolicySources(await writePolicies([openapiPolicy({ checks: ['undeclared'] })]))
    const vs = evaluateAllPolicies(newGraph(), sources.policies, { now, specs: sources.specs })
    expect(vs.map((v) => v.id)).toEqual(['users-api:undeclared:users:POST /v1/admin/reset'])
  })

  it('raises nothing for a caller that passes no specs, and nothing for another service', async () => {
    const sources = await loadPolicySources(await writePolicies([openapiPolicy()]))
    expect(evaluateAllPolicies(newGraph(), sources.policies, { now })).toEqual([])
    const elsewhere = await loadPolicySources(await writePolicies([openapiPolicy({ service: 'billing' })]))
    const vs = evaluateAllPolicies(newGraph(), elsewhere.policies, { now, specs: elsewhere.specs })
    // billing has no routes at all: both operations are unimplemented there, dampened.
    expect(vs.map((v) => v.id).sort()).toEqual([
      'users-api:unimplemented:billing:DELETE /v1/users/:param',
      'users-api:unimplemented:billing:GET /v1/users/:param',
    ])
  })

  it('surfaces on the covered service and its routes as applicable policy', () => {
    const g = newGraph()
    const ids = (node: string) => selectApplicablePolicies(g, [openapiPolicy()], node).map((p) => `${p.ruleType} ${p.match}`)
    expect(ids('service:users')).toEqual(['openapi subject'])
    expect(ids(routeId('users', 'POST', '/v1/admin/reset'))).toEqual(['openapi region'])
  })
})

describe('loadPolicySources', () => {
  it('reads each named spec once and keeps policies without one as they are', async () => {
    const sources = await loadPolicySources(
      await writePolicies([
        openapiPolicy(),
        { ...openapiPolicy({ spec: './services/users/openapi.yaml', checks: ['violated'] }), id: 'again' },
        { id: 'own', name: 'owners', severity: 'info', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' } },
      ]),
    )
    expect([...sources.specs.keys()]).toEqual(['services/users/openapi.yaml'])
    expect(sources.policies.map((p) => p.id)).toEqual(['users-api', 'again', 'own'])
    expect(sources.errors).toEqual([])
    expect(sources.skipped).toEqual([])
  })

  it('reports a spec it cannot read as an error, and a skipped part apart from it', async () => {
    writeFileSync(path.join(root, 'swagger.yaml'), 'swagger: "2.0"\npaths: {}\n', 'utf8')
    writeFileSync(
      path.join(root, 'partial.yaml'),
      "openapi: 3.1.0\npaths:\n  /a: { $ref: 'https://example.com/a.yaml' }\n  /b: { get: { responses: {} } }\n",
      'utf8',
    )
    const sources = await loadPolicySources(
      await writePolicies([openapiPolicy({ spec: 'swagger.yaml' }), { ...openapiPolicy({ spec: 'partial.yaml' }), id: 'p2' }]),
    )
    expect(sources.errors.map((e) => e.file)).toEqual(['swagger.yaml'])
    expect(sources.skipped.map((e) => e.file)).toEqual(['partial.yaml'])
    expect([...sources.specs.keys()]).toEqual(['partial.yaml'])
  })
})

describe('REST: the routes read the specs policy.json names', () => {
  let app: FastifyInstance

  afterEach(async () => {
    await app?.close()
  })

  it('GET /graph/divergences carries the three types at both mounts', async () => {
    await writePolicies([openapiPolicy()])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    for (const url of ['/graph/divergences', '/projects/default/graph/divergences']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(200)
      const types = res.json().divergences.map((d: { type: string }) => d.type)
      expect(types.filter((t: string) => t.startsWith('spec-')).sort()).toEqual([
        'spec-undeclared',
        'spec-unimplemented',
        'spec-violated',
        'spec-violated',
      ])
    }
    const filtered = await app.inject({ method: 'GET', url: '/graph/divergences?type=spec-unimplemented' })
    expect(filtered.json().divergences).toEqual([
      expect.objectContaining({ type: 'spec-unimplemented', operation: { method: 'DELETE', template: '/v1/users/{id}' }, specLine: 11 }),
    ])
  })

  it('GET /graph/divergences has no spec types when no rule names a spec, and still answers when one fails to load', async () => {
    await writePolicies([])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    const none = await app.inject({ method: 'GET', url: '/graph/divergences' })
    expect(none.json().divergences.some((d: { type: string }) => d.type.startsWith('spec-'))).toBe(false)
    await app.close()
    await writePolicies([openapiPolicy({ spec: 'missing.yaml' })])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    const failed = await app.inject({ method: 'GET', url: '/graph/divergences' })
    expect(failed.statusCode).toBe(200)
    expect(failed.json().divergences.some((d: { type: string }) => d.type.startsWith('spec-'))).toBe(false)
  })

  it('POST /policies/check returns the openapi violations, and a spec that fails to load as an error', async () => {
    await writePolicies([openapiPolicy({ checks: ['unimplemented'] })])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    const res = await app.inject({ method: 'POST', url: '/policies/check', payload: {} })
    expect(res.statusCode).toBe(200)
    expect(res.json().violations.map((v: { id: string }) => v.id)).toEqual(['users-api:unimplemented:users:DELETE /v1/users/:param'])
    await app.close()

    await writePolicies([openapiPolicy({ spec: 'missing.yaml' })])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    const bad = await app.inject({ method: 'POST', url: '/projects/default/policies/check', payload: {} })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().details).toContain('missing.yaml')
  })
})

// GET /policies lists the policy sources beside the parsed file (ADR-297 decision 8,
// policy-tools.md), at both mounts (ADR-026).
describe('REST: GET /policies lists the policy sources', () => {
  let app: FastifyInstance

  afterEach(async () => {
    await app?.close()
  })

  it('lists each named spec once, with its owner, the rules naming it and its operation count, at both mounts', async () => {
    const own: Policy = { id: 'own', name: 'owners', severity: 'info', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' } }
    await writePolicies([openapiPolicy(), own, { ...openapiPolicy({ spec: './services/users/openapi.yaml', checks: ['violated'] }), id: 'again' }])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    for (const url of ['/policies', '/projects/default/policies']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(200)
      const body = PoliciesResponseSchema.parse(res.json())
      expect(body.policies.map((p) => p.id), url).toEqual(['users-api', 'own', 'again'])
      expect(body.sources, url).toEqual({
        specs: [{ file: 'services/users/openapi.yaml', service: 'users', policies: ['users-api', 'again'], loaded: true, operations: 2 }],
        errors: [],
        skipped: [],
      })
    }
  })

  it('reports a spec that fails to load as an error with a 200, and a skipped part apart from it', async () => {
    writeFileSync(
      path.join(root, 'partial.yaml'),
      "openapi: 3.1.0\npaths:\n  /a: { $ref: 'https://example.com/a.yaml' }\n  /b: { get: { responses: {} } }\n",
      'utf8',
    )
    await writePolicies([openapiPolicy({ spec: 'missing.yaml' }), { ...openapiPolicy({ spec: 'partial.yaml' }), id: 'p2' }])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    for (const url of ['/policies', '/projects/default/policies']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(200)
      const { sources } = PoliciesResponseSchema.parse(res.json())
      expect(sources.specs, url).toEqual([
        { file: 'missing.yaml', policies: ['users-api'], loaded: false },
        { file: 'partial.yaml', policies: ['p2'], loaded: true, operations: 1 },
      ])
      expect(sources.errors.map((e) => e.file), url).toEqual(['missing.yaml'])
      expect(sources.errors[0]!.message, url).toContain('missing.yaml')
      expect(sources.skipped.map((e) => e.file), url).toEqual(['partial.yaml'])
    }
  })

  it('reports a policy.json that fails to parse as a 400 at both mounts, never an empty set', async () => {
    writeFileSync(path.join(root, 'policy.json'), '{ "version": 1, "policies": [', 'utf8')
    app = await buildApi({ graph: newGraph(), scanPath: root })
    for (const url of ['/policies', '/projects/default/policies']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(400)
      expect(res.json().error, url).toBe('policy.json failed to parse')
      expect(res.json()).not.toHaveProperty('policies')
    }
    writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ version: 1, policies: [{ id: 'x' }] }), 'utf8')
    expect((await app.inject({ method: 'GET', url: '/policies' })).statusCode).toBe(400)
  })

  it('answers the empty shape, with no sources, when there is no policy file or no rule names a spec', async () => {
    app = await buildApi({ graph: newGraph(), scanPath: root })
    const none = await app.inject({ method: 'GET', url: '/projects/default/policies' })
    expect(none.statusCode).toBe(200)
    expect(none.json()).toEqual({ version: 1, policies: [], sources: { specs: [], errors: [], skipped: [] } })
    await writePolicies([{ id: 'own', name: 'owners', severity: 'info', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' } }])
    const plain = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(plain.policies.map((p) => p.id)).toEqual(['own'])
    expect(plain.sources).toEqual({ specs: [], errors: [], skipped: [] })
  })

  it('leaves the owner out when no discovered service contains the spec', async () => {
    writeFileSync(path.join(root, 'openapi.yaml'), SPEC, 'utf8')
    await writePolicies([openapiPolicy({ spec: 'openapi.yaml', service: 'users' })])
    app = await buildApi({ graph: newGraph(), scanPath: root })
    const { sources } = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(sources.specs).toEqual([{ file: 'openapi.yaml', policies: ['users-api'], loaded: true, operations: 2 }])
  })
})

// GET /policies lists the specs extraction discovered under the project root beside the
// named ones (policy-tools.md, #2290): a discovered spec no rule names with
// `policies: []`, read from the set extraction kept, and never evaluated for it.
describe('REST: GET /policies lists the discovered specs', () => {
  let app: FastifyInstance

  afterEach(async () => {
    await app?.close()
    drainExtractionErrors()
  })

  const usersService = (): DiscoveredService => ({ dir: path.join(root, 'services/users'), node: { name: 'users' } }) as DiscoveredService

  // Beside services/users/openapi.yaml: an unnamed spec the users service owns, a swagger
  // file, a spec with a remote ref, and a spec no service owns.
  const discover = async (graph: NeatGraph): Promise<void> => {
    writeFileSync(path.join(root, 'services/users/admin.yaml'), 'openapi: 3.1.0\npaths:\n  /admin: { get: { responses: {} } }\n', 'utf8')
    mkdirSync(path.join(root, 'legacy'), { recursive: true })
    writeFileSync(path.join(root, 'legacy/api.yaml'), 'swagger: "2.0"\npaths: {}\n', 'utf8')
    writeFileSync(
      path.join(root, 'partial.yaml'),
      "openapi: 3.1.0\npaths:\n  /a: { $ref: 'https://example.com/a.yaml' }\n  /b: { get: { responses: {} } }\n",
      'utf8',
    )
    await discoverOpenApiSpecs(graph, [usersService()], root)
  }

  it('lists each discovered spec no rule names after the named ones, with no rules, at both mounts', async () => {
    const graph = newGraph()
    await discover(graph)
    await writePolicies([openapiPolicy()])
    app = await buildApi({ graph, scanPath: root })
    for (const url of ['/policies', '/projects/default/policies']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(200)
      const { sources } = PoliciesResponseSchema.parse(res.json())
      expect(sources.specs, url).toEqual([
        { file: 'services/users/openapi.yaml', service: 'users', policies: ['users-api'], loaded: true, operations: 2 },
        { file: 'legacy/api.yaml', policies: [], loaded: false },
        { file: 'partial.yaml', policies: [], loaded: true, operations: 1 },
        { file: 'services/users/admin.yaml', service: 'users', policies: [], loaded: true, operations: 1 },
      ])
      expect(sources.errors, url).toEqual([{ file: 'legacy/api.yaml', message: 'legacy/api.yaml: swagger 2.0 is not read; only OpenAPI 3.0 and 3.1 are read' }])
      expect(sources.skipped.map((e) => e.file), url).toEqual(['partial.yaml'])
    }
  })

  it('lists a spec both named and discovered once, as its rules read it', async () => {
    const graph = newGraph()
    await discover(graph)
    await writePolicies([openapiPolicy({ spec: './partial.yaml' })])
    app = await buildApi({ graph, scanPath: root })
    const { sources } = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(sources.specs.map((s) => [s.file, s.policies])).toEqual([
      ['partial.yaml', ['users-api']],
      ['legacy/api.yaml', []],
      ['services/users/admin.yaml', []],
      ['services/users/openapi.yaml', []],
    ])
    expect(sources.skipped.map((e) => e.file)).toEqual(['partial.yaml'])
  })

  it('lists the discovered specs with no policy file, and with one no rule of which names a spec', async () => {
    const graph = newGraph()
    await discover(graph)
    app = await buildApi({ graph, scanPath: root })
    const none = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(none.policies).toEqual([])
    expect(none.sources.specs.map((s) => s.file)).toEqual(['legacy/api.yaml', 'partial.yaml', 'services/users/admin.yaml', 'services/users/openapi.yaml'])
    expect(none.sources.specs.every((s) => s.policies.length === 0)).toBe(true)
    expect(none.sources.errors.map((e) => e.file)).toEqual(['legacy/api.yaml'])
    await writePolicies([{ id: 'own', name: 'owners', severity: 'info', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' } }])
    const plain = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(plain.sources).toEqual(none.sources)
  })

  it('evaluates nothing for a discovered spec it lists', async () => {
    const graph = newGraph()
    await discover(graph)
    await writePolicies([])
    app = await buildApi({ graph, scanPath: root })
    const listed = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(listed.sources.specs.some((s) => s.file === 'services/users/openapi.yaml')).toBe(true)
    const violations = await app.inject({ method: 'GET', url: '/policies/violations' })
    expect(violations.json().violations).toEqual([])
    const divergences = await app.inject({ method: 'GET', url: '/graph/divergences' })
    expect(divergences.json().divergences.some((d: { type: string }) => d.type.startsWith('spec-'))).toBe(false)
  })

  it('lists only the specs discovered under this project root, each once whichever source found it', async () => {
    const graph = newGraph()
    await discover(graph)
    const other = mkdtempSync(path.join(tmpdir(), 'policy-openapi-other-'))
    try {
      writeFileSync(path.join(other, 'openapi.yaml'), SPEC, 'utf8')
      await discoverOpenApiSpecs(graph, [], other, { source: 'elsewhere' })
      await discoverOpenApiSpecs(graph, [], root, { source: 'again' })
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
    app = await buildApi({ graph, scanPath: root })
    const { sources } = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(sources.specs.map((s) => s.file)).toEqual(['legacy/api.yaml', 'partial.yaml', 'services/users/admin.yaml', 'services/users/openapi.yaml'])
    expect(sources.errors).toHaveLength(1)
    expect(sources.skipped).toHaveLength(1)
  })

  it('reads the set as extraction kept it, not the file as it is now, by path across sources', async () => {
    const graph = newGraph()
    const ops = (n: number): never => ({ operations: Array.from({ length: n }, () => ({})) }) as never
    setDiscoveredSpecs(graph, { root, source: 'first', specs: [{ file: 'kept.yaml', spec: ops(3), errors: [] }] })
    setDiscoveredSpecs(graph, { root, source: 'second', specs: [{ file: 'b/also.yaml', spec: ops(1), errors: [] }] })
    app = await buildApi({ graph, scanPath: root })
    const { sources } = PoliciesResponseSchema.parse((await app.inject({ method: 'GET', url: '/policies' })).json())
    expect(sources.specs).toEqual([
      { file: 'b/also.yaml', policies: [], loaded: true, operations: 1 },
      { file: 'kept.yaml', policies: [], loaded: true, operations: 3 },
    ])
  })
})
