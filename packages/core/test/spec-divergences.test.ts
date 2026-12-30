import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  DivergenceSchema,
  EdgeType,
  NodeType,
  Provenance,
  extractedEdgeId,
  observedEdgeId,
  routeId,
  serviceId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { computeDivergences, divergenceIdentity } from '../src/divergences.js'
import {
  computeSpecDivergences,
  declaresStatus,
  specOwner,
  type SpecCoverage,
} from '../src/spec-divergences.js'
import type { OpenApiOperation, OpenApiSpec } from '../src/openapi.js'
import { runDivergences } from '../src/cli-client.js'
import { formatDivergenceLine } from '../src/monitor.js'
import { divergenceSummary } from '../src/goodybag.js'

// OpenAPI divergence (ADR-297 decisions 2 and 3, divergence-query.md §5k).

function newGraph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
}

function addService(g: NeatGraph, name: string, repoPath?: string): void {
  g.addNode(serviceId(name), {
    id: serviceId(name),
    type: NodeType.ServiceNode,
    name,
    language: 'javascript',
    ...(repoPath !== undefined ? { repoPath } : {}),
  } as GraphNode)
}

interface RouteOpts {
  extracted?: boolean
  observed?: boolean
  stale?: boolean
  statusCodes?: Record<string, number>
}

function addRoute(g: NeatGraph, service: string, method: string, template: string, o: RouteOpts = { extracted: true }): string {
  const id = routeId(service, method, template)
  g.addNode(id, {
    id,
    type: NodeType.RouteNode,
    name: `${method} ${template}`,
    service,
    method,
    pathTemplate: template,
    discoveredVia: o.extracted ? 'static' : 'otel',
  } as GraphNode)
  const svc = serviceId(service)
  if (o.extracted) {
    const eid = extractedEdgeId(svc, id, EdgeType.CONTAINS)
    g.addEdgeWithKey(eid, svc, id, { id: eid, source: svc, target: id, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as GraphEdge)
  }
  if (o.observed || o.stale) {
    const oid = observedEdgeId(svc, id, EdgeType.CONTAINS)
    g.addEdgeWithKey(oid, svc, id, {
      id: oid,
      source: svc,
      target: id,
      type: EdgeType.CONTAINS,
      provenance: o.stale ? Provenance.STALE : Provenance.OBSERVED,
      lastObserved: '2026-12-01T00:00:00.000Z',
      callCount: 10,
      ...(o.statusCodes ? { statusCodes: o.statusCodes } : {}),
    } as GraphEdge)
  }
  return id
}

function op(method: string, template: string, extra: Partial<OpenApiOperation> = {}): OpenApiOperation {
  return { method, template, templates: [template], file: 'openapi.yaml', line: 10, responses: ['200'], ...extra }
}

function spec(operations: OpenApiOperation[], file = 'openapi.yaml'): OpenApiSpec {
  return { file, pathsLine: 3, operations: operations.map((o) => ({ ...o, file: o.file === 'openapi.yaml' ? file : o.file })) }
}

const ALL_CHECKS = ['unimplemented', 'undeclared', 'violated'] as const

function cover(s: OpenApiSpec, service?: string, checks: SpecCoverage['checks'] = ALL_CHECKS): SpecCoverage {
  return { spec: s, ...(service ? { service } : {}), checks }
}

describe('matching an operation to a route (decision 2)', () => {
  it('matches {id} against :id, and a route method of ALL against any method', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/users/:id')
    addRoute(g, 'api', 'ALL', '/health')
    const out = computeSpecDivergences(g, [cover(spec([op('GET', '/users/{userId}'), op('POST', '/health'), op('HEAD', '/health')]))])
    expect(out).toEqual([])
  })

  it('does not match on a different method, a different service, or a different literal', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addService(g, 'other', 'other')
    addRoute(g, 'api', 'POST', '/users/:id')
    addRoute(g, 'other', 'GET', '/users/:id')
    addRoute(g, 'api', 'GET', '/user/:id')
    const out = computeSpecDivergences(g, [cover(spec([op('GET', '/users/{id}')]), 'api', ['unimplemented'])])
    expect(out.map((d) => d.type)).toEqual(['spec-unimplemented'])
  })

  it('matches under any of the operation server prefixes', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/pets')
    const o = op('GET', '/api/pets', { templates: ['/api/pets', '/pets'] })
    expect(computeSpecDivergences(g, [cover(spec([o]))])).toEqual([])
    const prefixOnly = op('GET', '/api/pets')
    expect(computeSpecDivergences(g, [cover(spec([prefixOnly]), undefined, ['unimplemented'])]).map((d) => d.type)).toEqual([
      'spec-unimplemented',
    ])
  })
})

describe('spec-unimplemented', () => {
  it('is 0.8 when the service has an EXTRACTED route, with the operation, the spec line and a declared spec side', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/users')
    const out = computeSpecDivergences(g, [cover(spec([op('GET', '/users'), op('DELETE', '/users/{id}', { operationId: 'deleteUser', line: 22 })]))])
    expect(out).toEqual([
      {
        type: 'spec-unimplemented',
        source: 'service:api',
        target: 'service:api',
        confidence: 0.8,
        reason: 'openapi.yaml:22 declares DELETE /users/{id} (deleteUser), but no route in api serves it.',
        recommendation: expect.any(String),
        operation: { method: 'DELETE', template: '/users/{id}', operationId: 'deleteUser' },
        specFile: 'openapi.yaml',
        specLine: 22,
        specProvenance: 'declared',
      },
    ])
    expect(DivergenceSchema.parse(out[0])).toEqual(out[0])
  })

  it('is dampened to 0.3 when the service has no EXTRACTED route', () => {
    const g = newGraph()
    addService(g, 'api', '')
    // An observed-first route only: route extraction never reached this service.
    addRoute(g, 'api', 'GET', '/users', { observed: true })
    const out = computeSpecDivergences(g, [cover(spec([op('GET', '/users'), op('GET', '/orders')]))])
    expect(out.map((d) => [d.type, d.confidence])).toEqual([['spec-unimplemented', 0.3]])
  })

  it('counts an OBSERVED route as implementing the operation', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/a')
    addRoute(g, 'api', 'GET', '/b', { observed: true })
    expect(computeSpecDivergences(g, [cover(spec([op('GET', '/a'), op('GET', '/b')]))])).toEqual([])
  })
})

describe('spec-undeclared', () => {
  it('is 0.9 for an OBSERVED route, 0.7 for an EXTRACTED-only one, naming the spec paths line', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/users')
    addRoute(g, 'api', 'GET', '/admin', { extracted: true })
    addRoute(g, 'api', 'POST', '/debug', { observed: true })
    const out = computeSpecDivergences(g, [cover(spec([op('GET', '/users')]))])
    const byTarget = Object.fromEntries(out.map((d) => [d.target, d]))
    expect(byTarget[routeId('api', 'POST', '/debug')]).toMatchObject({
      type: 'spec-undeclared',
      source: 'service:api',
      confidence: 0.9,
      operation: { method: 'POST', template: '/debug' },
      specFile: 'openapi.yaml',
      specLine: 3,
      specProvenance: 'declared',
      routeProvenance: 'OBSERVED',
    })
    expect(byTarget[routeId('api', 'GET', '/admin')]).toMatchObject({ confidence: 0.7, routeProvenance: 'EXTRACTED' })
    expect(out).toHaveLength(2)
  })

  it('does not judge an observed-first route whose edge has gone STALE', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/users')
    addRoute(g, 'api', 'GET', '/gone', { stale: true })
    expect(computeSpecDivergences(g, [cover(spec([op('GET', '/users')]))])).toEqual([])
  })

  it('is raised only in a service a spec covers, and a route any covering spec declares is declared', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addService(g, 'web', 'web')
    addRoute(g, 'api', 'GET', '/users')
    addRoute(g, 'api', 'GET', '/orders')
    addRoute(g, 'web', 'GET', '/home')
    const out = computeSpecDivergences(g, [
      cover(spec([op('GET', '/users')], 'a.yaml'), 'api'),
      cover(spec([op('GET', '/orders')], 'b.yaml'), 'api'),
    ])
    expect(out).toEqual([])
  })
})

describe('spec-violated', () => {
  function graphWithCodes(codes: Record<string, number>): NeatGraph {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/users/:id', { extracted: true, observed: true, statusCodes: codes })
    return g
  }
  const users = op('GET', '/users/{id}', { responses: ['200', '4XX'], line: 12, operationId: 'getUser' })

  it('raises an observed code below 500 the operation does not declare, with the code and its count, at 0.9', () => {
    const out = computeSpecDivergences(graphWithCodes({ '200': 40, '302': 3, '404': 2 }), [cover(spec([users]))])
    expect(out).toEqual([
      {
        type: 'spec-violated',
        source: 'service:api',
        target: routeId('api', 'GET', '/users/:id'),
        confidence: 0.9,
        reason: 'api answered GET /users/{id} with 302 3 times, a status openapi.yaml:12 does not declare.',
        recommendation: expect.any(String),
        operation: { method: 'GET', template: '/users/{id}', operationId: 'getUser' },
        specFile: 'openapi.yaml',
        specLine: 12,
        specProvenance: 'declared',
        routeProvenance: 'OBSERVED',
        statusCode: 302,
        count: 3,
      },
    ])
    expect(DivergenceSchema.parse(out[0])).toEqual(out[0])
  })

  it('leaves 5xx to observed-failing and skips the other bucket', () => {
    expect(computeSpecDivergences(graphWithCodes({ '200': 1, '500': 9, '503': 1, other: 4 }), [cover(spec([users]))])).toEqual([])
  })

  it('counts a code as declared by its exact code, its range, or default', () => {
    expect(declaresStatus(['200'], '200')).toBe(true)
    expect(declaresStatus(['4XX'], '418')).toBe(true)
    expect(declaresStatus(['4xx'], '418')).toBe(true)
    expect(declaresStatus(['4XX'], '302')).toBe(false)
    expect(declaresStatus(['default'], '302')).toBe(true)
    expect(declaresStatus(['201'], '200')).toBe(false)
    const withDefault = op('GET', '/users/{id}', { responses: ['200', 'default'] })
    expect(computeSpecDivergences(graphWithCodes({ '302': 1, '418': 1 }), [cover(spec([withDefault]))])).toEqual([])
  })

  it('reads nothing on a route with no statusCodes, and judges no route that matches no operation', () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/users/:id', { extracted: true, observed: true })
    addRoute(g, 'api', 'GET', '/other', { extracted: true, observed: true, statusCodes: { '418': 1 } })
    const out = computeSpecDivergences(g, [cover(spec([users]))])
    expect(out.map((d) => d.type)).toEqual(['spec-undeclared'])
  })
})

describe('ownership and checks', () => {
  it('a spec belongs to the nearest service containing it, unless the rule names one', () => {
    const g = newGraph()
    addService(g, 'root', '')
    addService(g, 'api', 'services/api')
    addService(g, 'apiary', 'services/apiary')
    expect(specOwner(g, 'services/api/openapi.yaml')).toBe('api')
    expect(specOwner(g, 'services/apiary/spec/openapi.yaml')).toBe('apiary')
    expect(specOwner(g, 'docs/openapi.yaml')).toBe('root')
    addRoute(g, 'api', 'GET', '/a')
    addRoute(g, 'root', 'GET', '/b')
    const s = spec([op('GET', '/b')], 'services/api/openapi.yaml')
    // Owned by api: /b is unimplemented there and /a undeclared.
    expect(computeSpecDivergences(g, [cover(s)]).map((d) => `${d.type} ${d.source}`).sort()).toEqual([
      'spec-undeclared service:api',
      'spec-unimplemented service:api',
    ])
    // Named for root: root serves /b.
    expect(computeSpecDivergences(g, [cover(s, 'root')])).toEqual([])
  })

  it('a spec no service contains and no rule assigns produces nothing', () => {
    const g = newGraph()
    addService(g, 'api', 'services/api')
    expect(computeSpecDivergences(g, [cover(spec([op('GET', '/x')], 'docs/openapi.yaml'))])).toEqual([])
  })

  it("narrows to the rule's checks, and two rules naming one spec give the union", () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/extra')
    addRoute(g, 'api', 'GET', '/users/:id', { extracted: true, observed: true, statusCodes: { '418': 1 } })
    const s = spec([op('GET', '/users/{id}'), op('GET', '/missing')])
    const types = (c: SpecCoverage[]): string[] => computeSpecDivergences(g, c).map((d) => d.type).sort()
    expect(types([cover(s, 'api', ['unimplemented'])])).toEqual(['spec-unimplemented'])
    expect(types([cover(s, 'api', ['undeclared'])])).toEqual(['spec-undeclared'])
    expect(types([cover(s, 'api', ['violated'])])).toEqual(['spec-violated'])
    expect(types([cover(s, 'api', ['unimplemented']), cover(s, 'api', ['violated'])])).toEqual(['spec-unimplemented', 'spec-violated'])
  })
})

describe('computeDivergences with opts.specs', () => {
  function mixedGraph(): NeatGraph {
    const g = newGraph()
    addService(g, 'api', '')
    addService(g, 'web', 'web')
    addRoute(g, 'api', 'GET', '/users/:id', { extracted: true, observed: true, statusCodes: { '200': 5, '409': 2, '418': 1 } })
    addRoute(g, 'api', 'GET', '/extra')
    // A declared call with no observed twin, so the edge-grain pass has something to say.
    g.addEdgeWithKey(extractedEdgeId('service:web', 'service:api', EdgeType.CALLS), 'service:web', 'service:api', {
      id: extractedEdgeId('service:web', 'service:api', EdgeType.CALLS),
      source: 'service:web',
      target: 'service:api',
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
      confidence: 0.9,
    } as GraphEdge)
    return g
  }
  const s = spec([op('GET', '/users/{id}', { responses: ['200'] }), op('POST', '/users'), op('PUT', '/users/{id}')])

  it('without specs the answer is byte-identical, with them the other divergences are unchanged', () => {
    const g = mixedGraph()
    const strip = (r: { computedAt: string }) => JSON.stringify({ ...r, computedAt: '' })
    const without = computeDivergences(g)
    expect(strip(computeDivergences(g, { specs: [] }))).toBe(strip(without))
    expect(strip(computeDivergences(g, { specs: undefined }))).toBe(strip(without))
    expect(without.divergences.some((d) => d.type.startsWith('spec-'))).toBe(false)
    const withSpecs = computeDivergences(g, { specs: [cover(s)] })
    expect(withSpecs.divergences.filter((d) => !d.type.startsWith('spec-'))).toEqual(without.divergences)
  })

  it('carries the three types, ordered by confidence then operation and code, and filters by type and node', () => {
    const g = mixedGraph()
    const r = computeDivergences(g, { specs: [cover(s)] })
    const spec_ = r.divergences.filter((d) => d.type.startsWith('spec-'))
    expect(spec_.map((d) => `${d.type} ${d.confidence} ${'operation' in d ? `${d.operation.method} ${d.operation.template}` : ''}${'statusCode' in d ? ` ${d.statusCode}` : ''}`)).toEqual([
      'spec-violated 0.9 GET /users/{id} 409',
      'spec-violated 0.9 GET /users/{id} 418',
      'spec-unimplemented 0.8 POST /users',
      'spec-unimplemented 0.8 PUT /users/{id}',
      'spec-undeclared 0.7 GET /extra',
    ])
    const only = computeDivergences(g, { specs: [cover(s)], type: new Set(['spec-violated'] as const) })
    expect(only.divergences.map((d) => d.type)).toEqual(['spec-violated', 'spec-violated'])
    const scoped = computeDivergences(g, { specs: [cover(s)], node: routeId('api', 'GET', '/extra') })
    expect(scoped.divergences.map((d) => d.type)).toEqual(['spec-undeclared'])
  })

  it('gives each finding its own identity: the operation, and the code for spec-violated', () => {
    const g = mixedGraph()
    const ds = computeDivergences(g, { specs: [cover(s)] }).divergences.filter((d) => d.type.startsWith('spec-'))
    expect(new Set(ds.map(divergenceIdentity)).size).toBe(ds.length)
    // A moved line is the same divergence.
    const moved = computeDivergences(g, {
      specs: [cover(spec(s.operations.map((o) => ({ ...o, line: o.line + 7 }))))],
    }).divergences.filter((d) => d.type.startsWith('spec-'))
    expect(moved.map(divergenceIdentity)).toEqual(ds.map(divergenceIdentity))
  })
})

describe('the CLI, the monitor and the card name the three types', () => {
  it('renders the operation, where the spec declares it and the provenance of each side', async () => {
    const g = newGraph()
    addService(g, 'api', '')
    addRoute(g, 'api', 'GET', '/users/:id', { extracted: true, observed: true, statusCodes: { '418': 2 } })
    addRoute(g, 'api', 'GET', '/extra')
    const result = computeDivergences(g, {
      specs: [cover(spec([op('GET', '/users/{id}', { line: 9 }), op('POST', '/users', { line: 14, operationId: 'createUser' })]))],
    })
    const cli = await runDivergences({ get: async <T>() => result as T }, {})
    const lines = cli.block!.split('\n').filter((l) => l.startsWith('  • '))
    expect(lines).toEqual([
      '  • [spec-violated] service:api — GET /users/{id} answered 418 2x (OBSERVED), not declared at openapi.yaml:9 — confidence 0.90',
      '  • [spec-unimplemented] service:api — POST /users (createUser) declared at openapi.yaml:14, no route serves it — confidence 0.80',
      '  • [spec-undeclared] service:api — route GET /extra (EXTRACTED) is not declared in openapi.yaml (paths at line 3) — confidence 0.70',
    ])
    expect(formatDivergenceLine(result.divergences[0]!)).toBe(
      '⚠ divergence [spec-violated] service:api — GET /users/{id} answered 418 2x (OBSERVED), not declared at openapi.yaml:9',
    )
    expect(divergenceSummary(result.divergences[1]!)).toBe('POST /users (createUser) declared at openapi.yaml:14, no route serves it')
  })
})
