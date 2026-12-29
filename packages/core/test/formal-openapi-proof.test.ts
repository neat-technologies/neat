import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EdgeType,
  NodeType,
  Provenance,
  extractedEdgeId,
  observedEdgeId,
  routeId,
  serviceId,
  type GraphEdge,
  type OpenApiCheck,
  type Policy,
} from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { OpenApiOperation, OpenApiSpec } from '../src/openapi.js'
import { holdingOf, proveNoNewPolicyViolation } from '../src/formal/proofs.js'
import { openApiPlan, unheldChecks, type GateSpecs } from '../src/formal/openapi-encode.js'
import { policyProofProvider, readGateSpecs } from '../src/formal/gate-providers.js'
import { LeanUnavailableError } from '../src/formal/lean.js'
import { loadPolicySources } from '../src/policy.js'

// formal-proofs.md section 7 (ADR-297 decision 5): the gate holds the `unimplemented` and
// `undeclared` checks of an `openapi` rule in Lean, reading each checkout's specs, and
// leaves `violated` outside Lean, so a block rule checking it fails closed.

const lean = process.env.NEAT_LEAN_ELAN_HOME ? describe : describe.skip
const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }

function service(g: NeatGraph, name: string, repoPath?: string): void {
  g.addNode(serviceId(name), { id: serviceId(name), type: NodeType.ServiceNode, name, language: 'javascript', ...(repoPath !== undefined ? { repoPath } : {}) } as never)
}

function route(g: NeatGraph, svc: string, method: string, template: string, how: 'extracted' | 'observed' | 'stale' = 'extracted'): string {
  const id = routeId(svc, method, template)
  g.addNode(id, { id, type: NodeType.RouteNode, name: `${method} ${template}`, service: svc, method, pathTemplate: template, discoveredVia: how === 'extracted' ? 'static' : 'otel' } as never)
  const s = serviceId(svc)
  const eid = how === 'extracted' ? extractedEdgeId(s, id, EdgeType.CONTAINS) : observedEdgeId(s, id, EdgeType.CONTAINS)
  const provenance = how === 'extracted' ? Provenance.EXTRACTED : how === 'observed' ? Provenance.OBSERVED : Provenance.STALE
  g.addEdgeWithKey(eid, s, id, { id: eid, source: s, target: id, type: EdgeType.CONTAINS, provenance } as unknown as GraphEdge)
  return id
}

function op(method: string, template: string, extra: Partial<OpenApiOperation> = {}): OpenApiOperation {
  return { method, template, templates: [template], file: 'services/api/openapi.yaml', line: 10, responses: ['200'], ...extra }
}

function spec(operations: OpenApiOperation[], file = 'services/api/openapi.yaml'): OpenApiSpec {
  return { file, pathsLine: 3, operations }
}

/** api serves GET /pets and GET /pets/:id. */
function shop(): NeatGraph {
  const g = makeGraph()
  service(g, 'api', 'services/api')
  route(g, 'api', 'GET', '/pets')
  route(g, 'api', 'GET', '/pets/:id')
  return g
}

const petsSpec = (): OpenApiSpec =>
  spec([op('GET', '/pets', { operationId: 'listPets', line: 6 }), op('GET', '/pets/{petId}', { operationId: 'getPet', line: 12 })])

const rule = (onViolation: Policy['onViolation'], checks?: OpenApiCheck[], extra: Record<string, unknown> = {}): Policy => ({
  id: `api-${onViolation}${checks ? `-${checks.join('-')}` : ''}`,
  name: 'api contract',
  severity: 'info',
  onViolation,
  rule: { type: 'openapi', spec: 'services/api/openapi.yaml', ...(checks ? { checks } : {}), ...extra },
})

const both: OpenApiCheck[] = ['unimplemented', 'undeclared']

function sides(head: OpenApiSpec | null, base: OpenApiSpec | null | 'absent', file = 'services/api/openapi.yaml'): GateSpecs {
  const read = (s: OpenApiSpec | null) => ({
    specs: new Map(s ? [[file, s]] : []),
    errors: s ? [] : [{ file, message: `${file}: not valid YAML` }],
  })
  return {
    head: read(head),
    base: base === 'absent' ? { specs: new Map(), errors: [{ file, message: `${file}: no such file` }] } : read(base),
    baseAbsent: base === 'absent' ? [file] : [],
  }
}

describe('which openapi checks Lean holds', () => {
  it('leaves only violated unheld', () => {
    expect(unheldChecks({ type: 'openapi', spec: 'x' })).toEqual(['violated'])
    expect(unheldChecks({ type: 'openapi', spec: 'x', checks: both })).toEqual([])
    expect(unheldChecks({ type: 'openapi', spec: 'x', checks: ['violated', 'undeclared'] })).toEqual(['violated'])
  })

  it('fails a block rule checking violated closed, lists a non-block one, and leaves the encodable ones to the proof', () => {
    const h = holdingOf([rule('block'), rule('alert'), rule('block', both), rule('block', ['unimplemented'])])
    expect(h.failClosed.map((p) => p.id)).toEqual(['api-block'])
    expect(h.outside.map((p) => p.id)).toEqual(['api-alert'])
    expect(h.heuristic).toEqual([])
  })
})

describe('planning the openapi rules', () => {
  const plan = (policies: Policy[], specs: GateSpecs, base = shop(), head = shop()) => openApiPlan({ base, head, policies, specs })

  it('encodes a rule whose spec both sides read', () => {
    const p = plan([rule('block', both)], sides(petsSpec(), petsSpec()))
    expect(p.unencoded).toEqual([])
    expect(p.rules.map((r) => r.id)).toEqual(['api-block-unimplemented-undeclared'])
    expect(p.source).toContain('def specRules')
  })

  it('leaves a rule unencoded when head cannot read its spec', () => {
    const p = plan([rule('block', both)], sides(null, petsSpec()))
    expect(p.unencoded.map((u) => u.why)).toEqual(['services/api/openapi.yaml could not be read in head'])
    expect(p.rules).toEqual([])
  })

  it('leaves a rule unencoded when base has its spec and cannot read it', () => {
    const p = plan([rule('block', both)], sides(petsSpec(), null))
    expect(p.unencoded.map((u) => u.why)).toEqual(['services/api/openapi.yaml could not be read in base'])
  })

  it("holds base to head's copy of a spec base doesn't have, and says so", () => {
    const p = plan([rule('block', both)], sides(petsSpec(), 'absent'))
    expect(p.unencoded).toEqual([])
    expect(p.notes).toEqual(["base has no services/api/openapi.yaml, so base is held to head's copy"])
  })

  it('leaves a rule with no service unencoded when no head service contains its spec', () => {
    const head = makeGraph()
    service(head, 'api', 'elsewhere')
    const p = plan([rule('block', both)], sides(petsSpec(), petsSpec()), shop(), head)
    expect(p.unencoded.map((u) => u.why)).toEqual(['no service in head contains services/api/openapi.yaml, so the rule would hold vacuously'])
  })

  it('encodes a rule that names its service even when no service contains the spec', () => {
    const head = makeGraph()
    service(head, 'api')
    const p = plan([rule('block', both, { service: 'api' })], sides(petsSpec(), petsSpec()), shop(), head)
    expect(p.unencoded).toEqual([])
  })

  it('leaves undeclared unencoded when another spec covering the service cannot be read', () => {
    const other: Policy = { ...rule('log', ['unimplemented']), id: 'admin', rule: { type: 'openapi', spec: 'services/api/admin.yaml', checks: ['unimplemented'] } }
    const specs: GateSpecs = {
      head: { specs: new Map([['services/api/openapi.yaml', petsSpec()], ['services/api/admin.yaml', spec([], 'services/api/admin.yaml')]]), errors: [] },
      base: { specs: new Map([['services/api/openapi.yaml', petsSpec()]]), errors: [{ file: 'services/api/admin.yaml', message: 'bad' }] },
      baseAbsent: [],
    }
    const p = plan([rule('block', both), rule('block', ['unimplemented']), other], specs)
    expect(p.unencoded.map((u) => [u.policy.id, u.why])).toEqual([
      ['api-block-unimplemented-undeclared', 'undeclared for api needs services/api/admin.yaml, which could not be read in base'],
      ['admin', 'services/api/admin.yaml could not be read in base'],
    ])
    // The rule checking only unimplemented doesn't read the other spec.
    expect(p.rules.map((r) => r.id)).toEqual(['api-block-unimplemented'])
  })

  it('treats a spec base lacks and head cannot read as unread in head only', () => {
    const p = plan([rule('block', both)], sides(null, 'absent'))
    expect(p.unencoded.map((u) => u.why)).toEqual(['services/api/openapi.yaml could not be read in head'])
  })
})

describe('the proof result without Lean', () => {
  it('names each openapi rule it cannot hold, by why', async () => {
    const r = await proveNoNewPolicyViolation(
      { base: shop(), head: shop(), policies: [rule('block'), rule('alert'), rule('block', both), rule('log', both)], specs: sides(petsSpec(), null) },
      noLean,
    )
    expect(r.status).toBe('unproven')
    expect(r.failClosed).toEqual(['api-block (openapi: services/api/openapi.yaml could not be read in base)', 'api-block-unimplemented-undeclared (openapi: services/api/openapi.yaml could not be read in base)'])
    expect(r.outside).toEqual(['api-alert (openapi: services/api/openapi.yaml could not be read in base)', 'api-log-unimplemented-undeclared (openapi: services/api/openapi.yaml could not be read in base)'])
    expect(r.encoded).toEqual([])
  })

  it('without specs, no openapi check is encoded', async () => {
    const r = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies: [rule('block', both), rule('block', ['violated'])] }, noLean)
    expect(r.failClosed).toEqual(['api-block-violated (openapi: violated)', 'api-block-unimplemented-undeclared (openapi: its spec was not read)'])
  })

  it('a block rule held but for violated is encoded and fails closed for violated', async () => {
    const r = await proveNoNewPolicyViolation({ base: shop(), head: shop(), policies: [rule('block')], specs: sides(petsSpec(), petsSpec()) }, noLean)
    expect(r.encoded).toEqual(['api-block'])
    expect(r.failClosed).toEqual(['api-block (openapi: violated)'])
  })
})

describe('reading each checkout for the gate', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })
  const dir = (files: Record<string, string>) => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'neat-openapi-gate-'))
    dirs.push(d)
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(d, f)), { recursive: true })
      writeFileSync(path.join(d, f), text)
    }
    return d
  }
  const yaml = (paths: string) => `openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n${paths}`
  const policyJson = (policies: Policy[]) => JSON.stringify({ version: 1, policies })

  it('reads head from the head checkout, base from the base checkout, and lists what base lacks', async () => {
    const policies = [rule('block', both), { ...rule('log', both), id: 'web', rule: { type: 'openapi' as const, spec: 'web.yaml', checks: both } }, { ...rule('log', both), id: 'broken', rule: { type: 'openapi' as const, spec: 'broken.yaml', checks: both } }]
    const head = dir({
      'policy.json': policyJson(policies),
      'services/api/openapi.yaml': yaml('  /pets:\n    get:\n      responses: { "200": { description: ok } }\n  /pets/{id}:\n    get:\n      responses: { "200": { description: ok } }\n'),
      'web.yaml': yaml('  /:\n    get:\n      responses: { "200": { description: ok } }\n'),
      'broken.yaml': yaml('  /:\n    get:\n      responses: { "200": { description: ok } }\n'),
    })
    const base = dir({
      'services/api/openapi.yaml': yaml('  /pets:\n    get:\n      responses: { "200": { description: ok } }\n'),
      'broken.yaml': 'swagger: "2.0"\n',
    })
    const specs = await readGateSpecs(base, await loadPolicySources(path.join(head, 'policy.json')))
    expect(specs.head.specs.get('services/api/openapi.yaml')!.operations.map((o) => o.template)).toEqual(['/pets', '/pets/{id}'])
    expect(specs.base.specs.get('services/api/openapi.yaml')!.operations.map((o) => o.template)).toEqual(['/pets'])
    expect(specs.baseAbsent).toEqual(['web.yaml'])
    expect(specs.base.specs.has('broken.yaml')).toBe(false)
    // Both are unread in base; only the one base has at all counts as unreadable.
    expect(specs.base.errors.map((e) => e.file).sort()).toEqual(['broken.yaml', 'web.yaml'])
  })
})

lean('the openapi checks with Lean', () => {
  const prove = (base: NeatGraph, head: NeatGraph, policies: Policy[], specs: GateSpecs) => proveNoNewPolicyViolation({ base, head, policies, specs })

  it('proves a change that keeps every divergence base already had', async () => {
    // Both sides lack DELETE /pets/{petId}: not new.
    const s = spec([...petsSpec().operations, op('DELETE', '/pets/{petId}', { line: 20 })])
    const r = await prove(shop(), shop(), [rule('block', both)], sides(s, s))
    expect(r.status).toBe('proven')
    expect(r.encoded).toEqual(['api-block-unimplemented-undeclared'])
    expect(r.claim).toBe("proven over NEAT's graph: the change creates no new violation of 1 encoded policy")
  }, 120_000)

  it('refutes a change that drops a route the spec declares, naming the operation', async () => {
    const head = makeGraph()
    service(head, 'api', 'services/api')
    route(head, 'api', 'GET', '/pets')
    const r = await prove(shop(), head, [rule('block', both)], sides(petsSpec(), petsSpec()))
    expect(r.status).toBe('refuted')
    expect(r.counterexamples).toEqual([
      {
        policyId: 'api-block-unimplemented-undeclared',
        ruleType: 'openapi',
        path: ['service:api'],
        openapi: { check: 'unimplemented', service: 'api', spec: 'services/api/openapi.yaml', method: 'GET', template: '/pets/{petId}', operationId: 'getPet', file: 'services/api/openapi.yaml', line: 12 },
        fix: 'Implement GET /pets/{petId} in api, or take it out of services/api/openapi.yaml if api no longer offers it.',
      },
    ])
    expect(r.detail).toBe('api-block-unimplemented-undeclared: unimplemented GET /pets/{petId} (getPet), declared at services/api/openapi.yaml:12, has no route in api')
  }, 120_000)

  it('refutes a change that serves a route the spec does not declare, naming the route', async () => {
    const head = shop()
    const id = route(head, 'api', 'POST', '/pets', 'observed')
    const r = await prove(shop(), head, [rule('alert', both)], sides(petsSpec(), petsSpec()))
    expect(r.status).toBe('refuted')
    expect(r.counterexamples!.map((c) => [c.path, c.openapi?.check, c.openapi?.route, c.fix])).toEqual([
      [[id], 'undeclared', id, 'Declare POST /pets in services/api/openapi.yaml, or remove the route from api if it should not be served.'],
    ])
  }, 120_000)

  it("refutes an operation head's spec adds without a route", async () => {
    const head = spec([...petsSpec().operations, op('POST', '/pets', { line: 30 })])
    const r = await prove(shop(), shop(), [rule('log', ['unimplemented'])], sides(head, petsSpec()))
    expect(r.status).toBe('refuted')
    expect(r.counterexamples!.map((c) => `${c.openapi!.method} ${c.openapi!.template}`)).toEqual(['POST /pets'])
  }, 120_000)

  it("holds base to head's copy when base has no spec, so what base already did is not new", async () => {
    const s = spec([...petsSpec().operations, op('DELETE', '/pets/{petId}', { line: 20 })])
    const r = await prove(shop(), shop(), [rule('block', both)], sides(s, 'absent'))
    expect(r.status).toBe('proven')
    expect(r.detail).toBe("base has no services/api/openapi.yaml, so base is held to head's copy")
  }, 120_000)

  it('matches as get_divergences does: ALL routes, param syntaxes and server prefixes', async () => {
    const g = makeGraph()
    service(g, 'api', 'services/api')
    route(g, 'api', 'ALL', '/v1/pets/:id')
    route(g, 'api', 'GET', '/api/orders/[orderId]')
    const s = spec([
      op('DELETE', '/v1/pets/{petId}'),
      op('GET', '/v1/orders/{id}', { templates: ['/v1/orders/{id}', '/api/orders/{id}'] }),
    ])
    // Head drops the ALL route: DELETE /v1/pets/{petId} is now unimplemented.
    const head = makeGraph()
    service(head, 'api', 'services/api')
    route(head, 'api', 'GET', '/api/orders/[orderId]')
    expect((await prove(g, g, [rule('block', both)], sides(s, s))).status).toBe('proven')
    const r = await prove(g, head, [rule('block', both)], sides(s, s))
    expect(r.status).toBe('refuted')
    expect(r.counterexamples!.map((c) => `${c.openapi!.check} ${c.openapi!.method} ${c.openapi!.template}`)).toEqual(['unimplemented DELETE /v1/pets/{petId}'])
  }, 120_000)

  it('does not judge a stale observed-first route as undeclared', async () => {
    const head = shop()
    route(head, 'api', 'PUT', '/pets/:id', 'stale')
    const r = await prove(shop(), head, [rule('block', both)], sides(petsSpec(), petsSpec()))
    expect(r.status).toBe('proven')
  }, 120_000)

  it('fails a block rule checking violated closed when nothing is new, and still refutes when something is', async () => {
    const held = await prove(shop(), shop(), [rule('block')], sides(petsSpec(), petsSpec()))
    expect(held.status).toBe('unproven')
    expect(held.detail).toBe('block, not encoded: api-block (openapi: violated)')
    const head = shop()
    route(head, 'api', 'POST', '/pets')
    expect((await prove(shop(), head, [rule('block')], sides(petsSpec(), petsSpec()))).status).toBe('refuted')
  }, 120_000)

  it('a non-block rule checking violated is held on the rest and listed outside for violated', async () => {
    const r = await prove(shop(), shop(), [rule('alert')], sides(petsSpec(), petsSpec()))
    expect(r.status).toBe('proven')
    expect(r.outside).toEqual(['api-alert (openapi: violated)'])
    expect(r.encoded).toEqual(['api-alert'])
  }, 120_000)

  describe('through the gate provider', () => {
    const dirs: string[] = []
    afterEach(() => {
      while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
    })
    const dir = (files: Record<string, string>) => {
      const d = mkdtempSync(path.join(os.tmpdir(), 'neat-openapi-gate-'))
      dirs.push(d)
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(d, f)), { recursive: true })
        writeFileSync(path.join(d, f), text)
      }
      return d
    }
    const yaml = `openapi: 3.1.0\ninfo: { title: t, version: '1' }\nservers:\n  - url: https://pets.example/v1\npaths:\n  /pets:\n    get:\n      operationId: listPets\n      responses: { "200": { description: ok } }\n  /pets/{petId}:\n    get:\n      operationId: getPet\n      responses: { "200": { description: ok } }\n`
    const policies = [rule('block', both)]
    const v1 = () => {
      const g = makeGraph()
      service(g, 'api', 'services/api')
      route(g, 'api', 'GET', '/v1/pets')
      route(g, 'api', 'GET', '/v1/pets/:petId')
      return g
    }

    it('fails the condition with the witness when the head drops a declared route', async () => {
      const headDir = dir({ 'policy.json': JSON.stringify({ version: 1, policies }), 'services/api/openapi.yaml': yaml })
      const baseDir = dir({ 'services/api/openapi.yaml': yaml })
      const head = makeGraph()
      service(head, 'api', 'services/api')
      route(head, 'api', 'GET', '/v1/pets')
      const r = await policyProofProvider().run({ baseDir, headDir, baseGraph: v1(), headGraph: head, changedPaths: [] })
      expect(r.status).toBe('fail')
      const cx = (r.evidence as { counterexamples: Array<{ openapi: { template: string; operationId: string; line: number } }> }).counterexamples
      expect(cx.map((c) => c.openapi)).toMatchObject([{ template: '/v1/pets/{petId}', operationId: 'getPet', line: 11 }])
    }, 120_000)

    it('passes when nothing is new', async () => {
      const headDir = dir({ 'policy.json': JSON.stringify({ version: 1, policies }), 'services/api/openapi.yaml': yaml })
      const baseDir = dir({ 'services/api/openapi.yaml': yaml })
      const r = await policyProofProvider().run({ baseDir, headDir, baseGraph: v1(), headGraph: v1(), changedPaths: [] })
      expect(r.status).toBe('pass')
    }, 120_000)

    it("fails closed when base's spec cannot be read", async () => {
      const headDir = dir({ 'policy.json': JSON.stringify({ version: 1, policies }), 'services/api/openapi.yaml': yaml })
      const baseDir = dir({ 'services/api/openapi.yaml': 'swagger: "2.0"\n' })
      const r = await policyProofProvider().run({ baseDir, headDir, baseGraph: v1(), headGraph: v1(), changedPaths: [] })
      expect(r.status).toBe('unknown')
      expect(r.detail).toBe("unproven: 1 block policy Lean can't encode, so the gate fails closed")
      expect((r.evidence as { detail: string }).detail).toBe(
        'block, not encoded: api-block-unimplemented-undeclared (openapi: services/api/openapi.yaml could not be read in base)',
      )
    }, 120_000)
  })
})
