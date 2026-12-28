// OpenAPI divergence (ADR-297 decisions 2 and 3, divergence-query.md §5k). Pure:
// the parsed specs come in as data, the way incidents do, and the graph is only
// read. computeDivergences runs it for `opts.specs`, and the `openapi` policy
// evaluator turns the same findings into violations, so there is one computation.
//
// An operation `(service, METHOD, template)` matches a RouteNode by the rule SERVER
// spans fuse by (routeMatchesTemplate): the same service, the same method or a
// route method of `ALL`, and the same normalizePathTemplate key, under any of the
// operation's server prefixes. The runtime side is the route's OBSERVED
// `service ──CONTAINS──▶ route` edge; there is no second span matcher.

import type {
  Divergence,
  GraphEdge,
  GraphNode,
  OpenApiCheck,
  Policy,
  RouteNode,
  ServiceNode,
} from '@neat.is/types'
import { EdgeType, NodeType, Provenance, isPageRoute, serviceId } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { normalizePathTemplate } from './identity/route.js'
import { routeMatchesTemplate } from './ingest/route.js'
import { normalizeSpecPath, type OpenApiOperation, type OpenApiSpec } from './openapi.js'


/** The three checks an `openapi` rule can name, in their default order. */
export const OPENAPI_CHECKS: readonly OpenApiCheck[] = ['unimplemented', 'undeclared', 'violated']

/**
 * One named spec as `computeDivergences` takes it in `opts.specs`: the parsed spec,
 * the service the rule names (absent: the spec's owner, the nearest service that
 * contains the file, ADR-200), and the checks the rule asks for.
 */
export interface SpecCoverage {
  spec: OpenApiSpec
  service?: string
  checks: readonly OpenApiCheck[]
  /**
   * The bound repo whose rule names the spec, on a hosted project's merged set. Coverage
   * of different repos is judged apart, so a spec path only ever means a file in its own
   * repo (policy-evaluation.md, "A hosted project's policy set"). Absent locally.
   */
  repo?: string
}

/** A finding with the named spec it came from and the service it is about. */
export interface SpecFinding {
  divergence: Divergence
  /** The named spec's normalised path (the root file, even when the operation sits in a referenced file). */
  spec: string
  service: string
}

const UNIMPLEMENTED_CONFIDENCE = 0.8
const UNIMPLEMENTED_UNREACHED_CONFIDENCE = 0.3
const UNDECLARED_OBSERVED_CONFIDENCE = 0.9
const UNDECLARED_EXTRACTED_CONFIDENCE = 0.7
const VIOLATED_CONFIDENCE = 0.9

/** The checks of each `openapi` rule whose spec loaded, as coverage. Rules whose spec isn't in `specs` cover nothing. */
export function specCoverage(policies: readonly Policy[], specs: ReadonlyMap<string, OpenApiSpec>): SpecCoverage[] {
  const out: SpecCoverage[] = []
  for (const p of policies) {
    if (p.rule.type !== 'openapi') continue
    const spec = specs.get(normalizeSpecPath(p.rule.spec))
    if (!spec) continue
    out.push({
      spec,
      ...(p.rule.service !== undefined ? { service: p.rule.service } : {}),
      checks: p.rule.checks ?? OPENAPI_CHECKS,
    })
  }
  return out
}

/**
 * The service that owns a repo-relative file: the deepest ServiceNode whose
 * `repoPath` contains it (ADR-200, nearest service wins). Undefined when none does.
 */
export function specOwner(graph: NeatGraph, file: string): string | undefined {
  const target = normalizeSpecPath(file)
  let best: { name: string; depth: number } | undefined
  graph.forEachNode((_id, attrs) => {
    const n = attrs as GraphNode
    if (n.type !== NodeType.ServiceNode) return
    const repoPath = (n as ServiceNode).repoPath
    if (repoPath === undefined) return
    const dir = normalizeSpecPath(repoPath)
    const root = dir === '' || dir === '.'
    if (!root && target !== dir && !target.startsWith(dir + '/')) return
    const depth = root ? 0 : dir.length
    if (!best || depth > best.depth || (depth === best.depth && n.name < best.name)) best = { name: n.name, depth }
  })
  return best?.name
}

export function routesByService(graph: NeatGraph): Map<string, Array<{ id: string; node: RouteNode }>> {
  const out = new Map<string, Array<{ id: string; node: RouteNode }>>()
  graph.forEachNode((id, attrs) => {
    const n = attrs as GraphNode
    if (n.type !== NodeType.RouteNode) return
    const route = n as RouteNode
    const list = out.get(route.service) ?? []
    list.push({ id, node: route })
    out.set(route.service, list)
  })
  for (const list of out.values()) list.sort((a, b) => a.id.localeCompare(b.id))
  return out
}

function containsEdges(graph: NeatGraph, svcId: string, routeNodeId: string): GraphEdge[] {
  if (!graph.hasNode(svcId)) return []
  const out: GraphEdge[] = []
  for (const edgeId of graph.inboundEdges(routeNodeId)) {
    const e = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (e.type === EdgeType.CONTAINS && e.source === svcId) out.push(e)
  }
  return out
}

function isExtractedRoute(route: RouteNode, contains: readonly GraphEdge[]): boolean {
  if (route.discoveredVia === 'static' || route.discoveredVia === 'merged') return true
  return contains.some((e) => e.provenance === Provenance.EXTRACTED)
}

// The `statusCodes` count on the OBSERVED route edges, summed across environments.
// The field joins GraphEdgeSchema with #2182 (ADR-297 decision 4); until then it is
// read through this narrow type and is absent, so nothing is judged.
function observedStatusCodes(observed: readonly GraphEdge[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of observed) {
    const codes = (e as GraphEdge & { statusCodes?: Record<string, number> }).statusCodes
    if (!codes) continue
    for (const [code, n] of Object.entries(codes)) {
      if (typeof n === 'number' && n > 0) out.set(code, (out.get(code) ?? 0) + n)
    }
  }
  return out
}

/** A route of a covered service, with what the checks read off it: its OBSERVED `CONTAINS` edges and whether extraction declared it. */
export interface ServiceRoute {
  id: string
  node: RouteNode
  observed: GraphEdge[]
  extracted: boolean
}

/** The RouteNodes of one service, sorted by id. `routes` is routesByService's map, when the caller already has it. */
export function serviceRoutesOf(
  graph: NeatGraph,
  service: string,
  routes: Map<string, Array<{ id: string; node: RouteNode }>> = routesByService(graph),
): ServiceRoute[] {
  const svcId = serviceId(service)
  return (routes.get(service) ?? []).map((r) => {
    const contains = containsEdges(graph, svcId, r.id)
    return {
      ...r,
      observed: contains.filter((e) => e.provenance === Provenance.OBSERVED),
      extracted: isExtractedRoute(r.node, contains),
    }
  })
}

/**
 * Whether `spec-undeclared` judges a route: it is EXTRACTED, or OBSERVED now. One that is
 * neither (an observed-first route gone STALE) is not judged.
 */
export function isJudgedRoute(r: ServiceRoute): boolean {
  // A declared page answers a browser: no OpenAPI operation describes it (divergence-query.md §5k).
  return !isPageRoute(r.node) && (r.observed.length > 0 || r.extracted)
}

/** Whether an operation matches a route of `service` (decision 2): the function every OpenAPI check, the gate's included, matches by. */
export function operationMatches(op: OpenApiOperation, service: string, route: RouteNode): boolean {
  return op.templates.some((t) => routeMatchesTemplate(route, service, op.method, normalizePathTemplate(t)))
}

/** Whether an operation's responses declare a status code: the exact code, its range (`4XX`), or `default`. */
export function declaresStatus(responses: readonly string[], code: string): boolean {
  return responses.some((r) => r === code || r === 'default' || (/^[1-5]xx$/i.test(r) && r[0] === code[0]))
}

function operationLabel(op: { method: string; template: string; operationId?: string }): string {
  return `${op.method} ${op.template}${op.operationId ? ` (${op.operationId})` : ''}`
}

function operationField(op: OpenApiOperation): { method: string; template: string; operationId?: string } {
  return {
    method: op.method,
    template: op.template,
    ...(op.operationId !== undefined ? { operationId: op.operationId } : {}),
  }
}

/**
 * Every OpenAPI divergence the covered specs give, with the spec and service each
 * is about. Coverage whose service can't be resolved (no rule service, no owning
 * ServiceNode) gives nothing. A spec named by several rules for one service is
 * checked once, for the union of their checks; whether a route is declared is
 * judged against every spec covering its service, of the same repo when the
 * coverage names one.
 */
export function specFindings(graph: NeatGraph, coverage: readonly SpecCoverage[]): SpecFinding[] {
  // One group per service, and per repo when the coverage names one: a repo's specs never
  // decide whether a route is declared against another repo's.
  type Group = { service: string; specs: Map<string, { spec: OpenApiSpec; checks: Set<OpenApiCheck> }> }
  const groups = new Map<string, Group>()
  for (const c of coverage) {
    const service = c.service ?? specOwner(graph, c.spec.file)
    if (service === undefined) continue
    const key = c.repo === undefined ? service : `${service}\0${c.repo}`
    const group = groups.get(key) ?? { service, specs: new Map() }
    const entry = group.specs.get(c.spec.file) ?? { spec: c.spec, checks: new Set<OpenApiCheck>() }
    for (const check of c.checks) entry.checks.add(check)
    group.specs.set(c.spec.file, entry)
    groups.set(key, group)
  }
  if (groups.size === 0) return []

  const routes = routesByService(graph)
  const out: SpecFinding[] = []
  for (const key of [...groups.keys()].sort()) {
    const { service, specs } = groups.get(key)!
    const svcId = serviceId(service)
    const covers = [...specs.values()].sort((a, b) => a.spec.file.localeCompare(b.spec.file))
    const serviceRoutes = serviceRoutesOf(graph, service, routes)
    const allOps = covers.flatMap((c) => c.spec.operations.map((op) => ({ op, cover: c })))
    const reached = serviceRoutes.some((r) => r.extracted && !isPageRoute(r.node))

    // spec-unimplemented: an operation no RouteNode, EXTRACTED or OBSERVED, matches.
    for (const cover of covers) {
      if (!cover.checks.has('unimplemented')) continue
      for (const op of cover.spec.operations) {
        if (serviceRoutes.some((r) => operationMatches(op, service, r.node))) continue
        out.push({
          spec: cover.spec.file,
          service,
          divergence: {
            type: 'spec-unimplemented',
            source: svcId,
            target: svcId,
            confidence: reached ? UNIMPLEMENTED_CONFIDENCE : UNIMPLEMENTED_UNREACHED_CONFIDENCE,
            reason: `${op.file}:${op.line} declares ${operationLabel(op)}, but no route in ${service} serves it.`,
            recommendation: reached
              ? 'Implement the operation in the service, or take it out of the spec if the service no longer offers it.'
              : `NEAT found no declared routes in ${service}, so its router may be one route extraction does not read. Check that the service serves the operation before acting on this.`,
            operation: operationField(op),
            specFile: op.file,
            specLine: op.line,
            specProvenance: 'declared',
          },
        })
      }
    }

    // spec-undeclared: a route that matches no operation of any spec covering the service.
    const undeclaredCover = covers.find((c) => c.checks.has('undeclared'))
    if (undeclaredCover) {
      for (const r of serviceRoutes) {
        if (allOps.some(({ op }) => operationMatches(op, service, r.node))) continue
        if (!isJudgedRoute(r)) continue
        const observed = r.observed.length > 0
        const spec = undeclaredCover.spec
        out.push({
          spec: spec.file,
          service,
          divergence: {
            type: 'spec-undeclared',
            source: svcId,
            target: r.id,
            confidence: observed ? UNDECLARED_OBSERVED_CONFIDENCE : UNDECLARED_EXTRACTED_CONFIDENCE,
            reason: `${service} ${observed ? 'serves' : 'declares'} ${r.node.method} ${r.node.pathTemplate}${observed ? ' in production' : ''}, which ${spec.file} does not declare.`,
            recommendation: 'Declare the route in the spec, or remove it from the service if it should not be served.',
            operation: { method: r.node.method, template: r.node.pathTemplate },
            specFile: spec.file,
            specLine: spec.pathsLine,
            specProvenance: 'declared',
            routeProvenance: observed ? Provenance.OBSERVED : Provenance.EXTRACTED,
          },
        })
      }
    }

    // spec-violated: a status code below 500 on the OBSERVED route edge that none of
    // the operations the route matches declares. 5xx stays with observed-failing.
    for (const r of serviceRoutes) {
      if (r.observed.length === 0) continue
      const matched = allOps.filter(({ op }) => operationMatches(op, service, r.node))
      const judge = matched.find(({ cover }) => cover.checks.has('violated'))
      if (!judge) continue
      const codes = observedStatusCodes(r.observed)
      for (const code of [...codes.keys()].sort()) {
        if (!/^\d{3}$/.test(code)) continue
        if (Number(code) >= 500) continue
        if (matched.some(({ op }) => declaresStatus(op.responses, code))) continue
        const count = codes.get(code)!
        const op = judge.op
        out.push({
          spec: judge.cover.spec.file,
          service,
          divergence: {
            type: 'spec-violated',
            source: svcId,
            target: r.id,
            confidence: VIOLATED_CONFIDENCE,
            reason: `${service} answered ${op.method} ${op.template} with ${code} ${count === 1 ? 'once' : `${count} times`}, a status ${op.file}:${op.line} does not declare.`,
            recommendation: 'Declare the response in the spec, or change the handler so it answers with a status the spec declares.',
            operation: operationField(op),
            specFile: op.file,
            specLine: op.line,
            specProvenance: 'declared',
            routeProvenance: Provenance.OBSERVED,
            statusCode: Number(code),
            count,
          },
        })
      }
    }
  }
  return out
}

/** The OpenAPI divergences for `opts.specs` (divergence-query.md §5k). */
export function computeSpecDivergences(graph: NeatGraph, coverage: readonly SpecCoverage[]): Divergence[] {
  return specFindings(graph, coverage).map((f) => f.divergence)
}
