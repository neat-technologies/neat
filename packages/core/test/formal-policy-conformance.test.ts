import { describe, expect, it } from 'vitest'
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
import { evaluateAllPolicies } from '../src/policy.js'
import { canonicalizeTemplate } from '../src/identity/route.js'
import type { OpenApiOperation, OpenApiSpec } from '../src/openapi.js'
import { LEAN_PRELUDE, internNodes, leanGraph, newTables } from '../src/formal/encode.js'
import { openApiPlan } from '../src/formal/openapi-encode.js'
import { ruleLiteral, type Encodable } from '../src/formal/proofs.js'
import { checkLean, ensureLean } from '../src/formal/lean.js'

// formal-proofs.md section 7 (ADR-297): Policy.lean's `spec*` is the plain statement the
// gate's policy proof is about, and evaluateAllPolicies is what check_policies and the
// daemon report. This binds the two: on generated graphs holding every kind of node the
// evaluators treat specially (frontier, dependency, agent session), the violations each
// encoded rule has in TypeScript are exactly the ones Lean's spec gives.
// Runs where the pinned toolchain is available (CI's lean job sets NEAT_LEAN_ELAN_HOME).

const lean = process.env.NEAT_LEAN_ELAN_HOME ? describe : describe.skip

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

const TYPES = [NodeType.ServiceNode, NodeType.DatabaseNode, NodeType.FrontierNode]
const KINDS = [EdgeType.CALLS, EdgeType.CONNECTS_TO, EdgeType.DEPENDS_ON]
const PROVS = [Provenance.EXTRACTED, Provenance.OBSERVED, Provenance.INFERRED, Provenance.STALE]

/** A small graph with services, databases, frontier peers, dependency and session nodes. */
function generate(seed: number): NeatGraph {
  const r = rng(seed)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const g = makeGraph()
  const ids: string[] = []
  const n = 3 + Math.floor(r() * 8)
  for (let i = 0; i < n; i++) {
    const roll = r()
    // Session and dependency nodes are told apart by id, as the code tells them apart.
    const [id, type] =
      roll < 0.12 ? [`session:s${i}`, NodeType.ServiceNode] : roll < 0.24 ? [`dep:npm:p${i}@1.0.0`, NodeType.ServiceNode] : [`n:${i}`, pick(TYPES)]
    const owner = pick([undefined, '', 'team'])
    g.addNode(id, { id, type, name: id, ...(owner === undefined ? {} : { owner }) } as never)
    ids.push(id)
  }
  const m = Math.floor(r() * n * 2)
  for (let i = 0; i < m; i++) {
    const source = pick(ids)
    const target = pick(ids)
    // The graph refuses self-loops.
    if (source === target) continue
    const type = pick(KINDS)
    const provenance = pick(PROVS)
    const id = `e${i}`
    g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance } as unknown as GraphEdge)
  }
  return g
}

const policy = (id: string, rule: Encodable): Policy => ({ id, name: id, severity: 'error', rule })

function rulesFor(seed: number, g: NeatGraph): Policy[] {
  const r = rng(seed * 104729)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const nodes = g.nodes()
  return [
    policy('structural', { type: 'structural', fromNodeType: pick(TYPES), edgeType: pick(KINDS), toNodeType: pick(TYPES) }),
    policy('ownership', { type: 'ownership', nodeType: pick(TYPES), field: 'owner' }),
    policy('provenance', { type: 'provenance', edgeType: pick(KINDS), required: pick([pick(PROVS), [pick(PROVS), pick(PROVS)]]) }),
    policy('provenance-to', {
      type: 'provenance',
      edgeType: pick(KINDS),
      required: pick(PROVS),
      ...(nodes.length ? { targetNodeId: pick(nodes) } : {}),
    }),
  ]
}

/** Each violation as `<policyId> node <id>` or `<policyId> edge <src> <dst> <type> <prov>`. */
function typescriptSide(g: NeatGraph, policies: Policy[]): string[] {
  const out = evaluateAllPolicies(g, policies, { now: () => 0 }).map((v) => {
    if (v.subject.edgeId) {
      const e = g.getEdgeAttributes(v.subject.edgeId) as GraphEdge
      return `${v.policyId} edge ${e.source} ${e.target} ${e.type} ${e.provenance}`
    }
    return `${v.policyId} node ${v.subject.nodeId}`
  })
  return [...new Set(out)].sort()
}

const REPORT = `
def report (c : Nat) (g : G) (bound : Nat) (rules : List Rule) : IO Unit := do
  for (r, i) in rules.zipIdx do
    for n in List.range bound do
      if specNode g r n then IO.println s!"C {c} {i} node {n}"
    for e in g.edges do
      if specEdge g r e then IO.println s!"C {c} {i} edge {e.src} {e.dst} {e.kind} {e.prov}"
`

lean('the policy spec agrees with evaluateAllPolicies (formal-proofs.md section 7)', () => {
  it('on 300 generated graphs with frontier, dependency and agent-session nodes', async () => {
    const cases = Array.from({ length: 300 }, (_, i) => {
      const g = generate(i + 1)
      const policies = rulesFor(i + 1, g)
      const t = newTables()
      internNodes(t, [g])
      const rules = policies.map((p) => ruleLiteral(t, p.rule as Encodable))
      const body = leanGraph(t, g, { fields: ['owner'] })
      return { g, policies, t, rules, body }
    })
    const source =
      `${LEAN_PRELUDE}open NeatProofs.Policy\n${REPORT}\n` +
      cases
        .map((c, i) => `def g${i} : G where${c.body}\n\n#eval report ${i} g${i} ${c.t.nodes.size} [${c.rules.join(', ')}]\n`)
        .join('\n')
    const check = await checkLean(await ensureLean(), source, 600_000)
    expect(check.output).not.toMatch(/error/)

    const lines = [...check.output.matchAll(/^C (\d+) (\d+) (node|edge) (\d+(?: \d+)*)$/gm)]
    const leanSide = cases.map(() => new Set<string>())
    for (const m of lines) {
      const c = cases[Number(m[1])]!
      const pid = c.policies[Number(m[2])]!.id
      const nums = m[4]!.split(' ').map(Number)
      leanSide[Number(m[1])]!.add(
        m[3] === 'node'
          ? `${pid} node ${c.t.nodes.names[nums[0]!]}`
          : `${pid} edge ${c.t.nodes.names[nums[0]!]} ${c.t.nodes.names[nums[1]!]} ${c.t.kinds.names[nums[2]!]} ${c.t.provs.names[nums[3]!]}`,
      )
    }

    let sessionEdges = 0
    let violations = 0
    cases.forEach((c, i) => {
      const ts = typescriptSide(c.g, c.policies)
      expect([...leanSide[i]!].sort(), `case ${i}`).toEqual(ts)
      violations += ts.length
      c.g.forEachEdge((_e, _a, s, t) => {
        if (s.startsWith('session:') || t.startsWith('session:')) sessionEdges++
      })
    })
    // The generated graphs exercise what the test is for.
    expect(violations).toBeGreaterThan(300)
    expect(sessionEdges).toBeGreaterThan(100)
  }, 900_000)
})

// The `openapi` route set (formal-proofs.md section 7): on generated services, routes and
// specs, the keys OpenApi.lean's plain `unimplemented` and `undeclared` give over the
// encoding are exactly the violations evaluateAllPolicies raises for those checks, on base
// and on head, and `check` passes exactly when head has no such violation base didn't.
// Routes use ALL and every param syntax; operations sit under one or several server prefixes.

const SEGMENTS = ['pets', 'orders', 'users']
const PARAMS = ['{id}', '{petId}', ':id', '[id]', '<int:id>']
const PREFIX_SETS = [[''], ['/v1'], ['/v1', '/api'], ['/api']]
const SPEC_FILES = ['services/api/openapi.yaml', 'services/api/admin.yaml', 'services/web/openapi.yaml', 'openapi.yaml']

interface ApiCase {
  base: { g: NeatGraph; specs: Map<string, OpenApiSpec> }
  head: { g: NeatGraph; specs: Map<string, OpenApiSpec> }
  policies: Policy[]
}

function apiCase(seed: number): ApiCase {
  const r = rng(seed * 7919 + 13)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const path = () => {
    const segs = [pick(SEGMENTS)]
    if (r() < 0.6) segs.push('PARAM')
    if (r() < 0.3) segs.push(pick(SEGMENTS))
    return segs
  }
  const render = (segs: string[]) => '/' + segs.map((s) => (s === 'PARAM' ? pick(PARAMS) : s)).join('/')
  const routes = () => {
    const out: Array<{ svc: string; method: string; template: string; how: 'extracted' | 'observed' | 'stale' | 'both' }> = []
    for (const svc of ['api', 'web']) {
      const n = Math.floor(r() * 6)
      for (let i = 0; i < n; i++) {
        out.push({ svc, method: pick(['GET', 'GET', 'POST', 'DELETE', 'ALL']), template: canonicalizeTemplate(pick(['', '/v1', '/api']) + render(path())), how: pick(['extracted', 'observed', 'stale', 'both'] as const) })
      }
    }
    return out
  }
  const build = (rs: ReturnType<typeof routes>) => {
    const g = makeGraph()
    for (const [name, repoPath] of [['api', 'services/api'], ['web', 'services/web']]) {
      g.addNode(serviceId(name!), { id: serviceId(name!), type: NodeType.ServiceNode, name, language: 'javascript', repoPath } as never)
    }
    for (const x of rs) {
      const id = routeId(x.svc, x.method, x.template)
      if (g.hasNode(id)) continue
      g.addNode(id, { id, type: NodeType.RouteNode, name: `${x.method} ${x.template}`, service: x.svc, method: x.method, pathTemplate: x.template, discoveredVia: x.how === 'extracted' || x.how === 'both' ? 'static' : 'otel' } as never)
      const s = serviceId(x.svc)
      if (x.how === 'extracted' || x.how === 'both') {
        const e = extractedEdgeId(s, id, EdgeType.CONTAINS)
        g.addEdgeWithKey(e, s, id, { id: e, source: s, target: id, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as unknown as GraphEdge)
      }
      if (x.how !== 'extracted') {
        const e = observedEdgeId(s, id, EdgeType.CONTAINS)
        const provenance = x.how === 'stale' ? Provenance.STALE : Provenance.OBSERVED
        g.addEdgeWithKey(e, s, id, { id: e, source: s, target: id, type: EdgeType.CONTAINS, provenance } as unknown as GraphEdge)
      }
    }
    return g
  }
  const operations = (file: string): OpenApiOperation[] => {
    const n = Math.floor(r() * 6)
    return Array.from({ length: n }, (_, i) => {
      const p = render(path())
      const templates = [...new Set(pick(PREFIX_SETS).map((pre) => canonicalizeTemplate(pre + p)))]
      return { method: pick(['GET', 'GET', 'POST', 'DELETE', 'PUT']), template: templates[0]!, templates, file, line: 5 + i, responses: ['200'], ...(r() < 0.5 ? { operationId: `op${i}` } : {}) }
    })
  }
  const baseRoutes = routes()
  const baseSpecs = new Map(SPEC_FILES.map((f) => [f, { file: f, pathsLine: 3, operations: operations(f) }]))
  // Head drops some routes and adds others, and edits some specs.
  const headRoutes = [...baseRoutes.filter(() => r() < 0.75), ...routes().slice(0, Math.floor(r() * 3))]
  const headSpecs = new Map(
    [...baseSpecs].map(([f, s]) => [f, r() < 0.5 ? s : { ...s, operations: [...s.operations.filter(() => r() < 0.7), ...operations(f).slice(0, 2)] }]),
  )
  const checkSets: OpenApiCheck[][] = [['unimplemented'], ['undeclared'], ['unimplemented', 'undeclared'], ['unimplemented', 'undeclared', 'violated']]
  const policies: Policy[] = Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => {
    const service = pick([undefined, undefined, 'api', 'web', 'ghost'])
    return { id: `api${i}`, name: `api${i}`, severity: 'error', rule: { type: 'openapi', spec: pick(SPEC_FILES), checks: pick(checkSets), ...(service ? { service } : {}) } }
  })
  return { base: { g: build(baseRoutes), specs: baseSpecs }, head: { g: build(headRoutes), specs: headSpecs }, policies }
}

/** The violations of the Lean-held checks, by policy, as `<check> <key>`. */
function apiViolations(side: ApiCase['base'], policies: Policy[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>(policies.map((p) => [p.id, new Set<string>()]))
  for (const v of evaluateAllPolicies(side.g, policies, { now: () => 0, specs: side.specs })) {
    const rest = v.id.slice(v.policyId.length + 1)
    const check = rest.slice(0, rest.indexOf(':'))
    if (check === 'unimplemented' || check === 'undeclared') out.get(v.policyId)!.add(`${check} ${rest.slice(check.length + 1)}`)
  }
  return out
}

lean('the openapi route set agrees with evaluateAllPolicies (formal-proofs.md section 7)', () => {
  it('on 300 generated base and head pairs with ALL routes, param syntaxes and server prefixes', async () => {
    const cases = Array.from({ length: 300 }, (_, i) => {
      const c = apiCase(i + 1)
      const plan = openApiPlan({
        base: c.base.g,
        head: c.head.g,
        policies: c.policies,
        specs: { head: { specs: c.head.specs, errors: [] }, base: { specs: c.base.specs, errors: [] }, baseAbsent: [] },
      })
      return { c, plan }
    })
    const source =
      `${LEAN_PRELUDE}\n` +
      cases
        .map(({ plan }, i) => {
          if (plan.rules.length === 0) return ''
          const report = plan.rules
            .map((_, r) =>
              [
                `#eval do\n  for k in List.range ${plan.keyNames.length} do`,
                ...(['sb', 'sh'] as const).flatMap((side) =>
                  (['unimplemented', 'undeclared'] as const).map(
                    (check) => `    if NeatProofs.OpenApi.${check} C${i}.${side}${r} k then IO.println s!"K ${i} ${r} ${side} ${check} {k}"`,
                  ),
                ),
                `#eval IO.println s!"D ${i} ${r} {NeatProofs.OpenApi.check C${i}.sb${r} C${i}.sh${r}}"`,
              ].join('\n'),
            )
            .join('\n')
          return `namespace C${i}\n${plan.source}end C${i}\n${report}\n`
        })
        .join('\n')
    const check = await checkLean(await ensureLean(), source, 600_000)
    expect(check.output).not.toMatch(/error/)

    const leanKeys = new Map<string, Set<string>>()
    for (const m of check.output.matchAll(/^K (\d+) (\d+) (sb|sh) (unimplemented|undeclared) (\d+)$/gm)) {
      const { plan } = cases[Number(m[1])]!
      const at = `${m[1]} ${plan.rules[Number(m[2])]!.id} ${m[3]}`
      if (!leanKeys.has(at)) leanKeys.set(at, new Set())
      leanKeys.get(at)!.add(`${m[4]} ${plan.keyNames[Number(m[5])]}`)
    }
    const decided = new Map([...check.output.matchAll(/^D (\d+) (\d+) (true|false)$/gm)].map((m) => [`${m[1]} ${m[2]}`, m[3] === 'true']))

    const seen = { encoded: 0, vacuous: 0, divergences: 0, regressions: 0, held: 0, allRoutes: 0, prefixed: 0 }
    cases.forEach(({ c, plan }, i) => {
      const base = apiViolations(c.base, c.policies)
      const head = apiViolations(c.head, c.policies)
      // A rule left unencoded here names no service head has, and raises nothing: holding it would be vacuous.
      for (const u of plan.unencoded) {
        expect(head.get(u.policy.id)!.size, `case ${i} ${u.policy.id}`).toBe(0)
        seen.vacuous++
      }
      plan.rules.forEach((p, r) => {
        seen.encoded++
        const ts = { sb: base.get(p.id)!, sh: head.get(p.id)! }
        for (const side of ['sb', 'sh'] as const) {
          expect([...(leanKeys.get(`${i} ${p.id} ${side}`) ?? [])].sort(), `case ${i} ${p.id} ${side}`).toEqual([...ts[side]].sort())
          seen.divergences += ts[side].size
        }
        const regression = [...ts.sh].some((v) => !ts.sb.has(v))
        expect(decided.get(`${i} ${r}`), `case ${i} ${p.id} decision`).toBe(!regression)
        if (regression) seen.regressions++
        else seen.held++
      })
      c.head.g.forEachNode((_id, a) => {
        if ((a as { method?: string }).method === 'ALL') seen.allRoutes++
      })
      for (const s of c.head.specs.values()) seen.prefixed += s.operations.filter((o) => o.templates.length > 1).length
    })
    // The generated cases exercise what the test is for.
    expect(seen.encoded).toBeGreaterThan(300)
    expect(seen.vacuous).toBeGreaterThan(20)
    expect(seen.divergences).toBeGreaterThan(1000)
    expect(seen.regressions).toBeGreaterThan(50)
    expect(seen.held).toBeGreaterThan(50)
    expect(seen.allRoutes).toBeGreaterThan(100)
    expect(seen.prefixed).toBeGreaterThan(100)
  }, 900_000)
})
