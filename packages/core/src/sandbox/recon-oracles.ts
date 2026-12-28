import { incidentKindOf, type RouteNode } from '@neat.is/types'
import { computeDivergences, newDivergences } from '../divergences.js'
import type { NeatGraph } from '../graph.js'
import type { GateProviderResult } from '../gate-providers.js'
import { isCountedDivergence } from '../pr-verdict.js'
import { exercised } from '../recon-coverage.js'
import { productionSet } from '../production-edges.js'
import { environmentFor } from '../runtime-env.js'
import { owningService } from '../traffic-source.js'
import { workedKey } from './recon-requests.js'
import type { ObservedKinds, ScratchSide } from './recon-scratch.js'

// Recon's graph oracles (recon-oracles.md section 3, neat#1982), pure over the two scratch
// graphs, the two extracted graphs and the production graph. Each returns a gate condition
// for a required provider. Details and evidence carry node ids, kinds, types and counts,
// never a message, an attribute value or a body (section 4). recon-connectors waits for
// the stub (neat#1987) and is not here.

/** The four condition names, in the order they are reported. */
export const RECON_ORACLES = ['recon-errors', 'recon-divergences', 'recon-observed-breaks', 'recon-connectors'] as const

// A side the oracles can't judge, before any judgement: a sink that hit its cap is
// missing spans (a truncated head would read as "base exercised it, head didn't"), and a
// sink with no spans has nothing to read.
function noSpans(name: string, base: ScratchSide, head: ScratchSide): GateProviderResult | null {
  if (base.truncated || head.truncated) {
    const side = base.truncated ? (head.truncated ? 'base and head' : 'base') : 'head'
    return { name, status: 'unknown', reason: 'sink-truncated', detail: `the ${side} run's sink hit its cap` }
  }
  if (base.spans > 0 && head.spans > 0) return null
  const side = base.spans === 0 ? (head.spans === 0 ? 'base and head' : 'base') : 'head'
  return { name, status: 'unknown', reason: 'no-run-spans', detail: `no spans from the ${side} run` }
}

// A side whose requests can't be told apart (neat#2448). An app's own copy older than 0.14.0 (the first
// with the one-copy check), loaded beside the sandbox's, may lose both route and call site (measured with
// 0.13.10), so every request's error lands on the service and a new
// error in one handler reads as an old one in another. A side is blind when the checkout may load its own
// otel-node AND some service has server spans, none of them naming a route or call site, AND the
// extracted graph holds routes for that service (for a span service the graph doesn't know: any routes
// at all). Counted per service, so a routed service can't hide a blind one beside it. Such a side can't
// pass an oracle; a failure it does find still fails. An app that never had routes (plain node:http) or
// declares no otel-node is judged as before.
export const INDISTINCT_DETAIL = "this app's own @neat.is/otel-node is loaded beside Recon's and its requests can't be told apart; update it to 0.14 or later"
function indistinct(base: ScratchSide, head: ScratchSide): string | null {
  const blind = (s: ScratchSide) =>
    s.ownOtelNode === true &&
    Object.entries(s.serverByService).some(([svc, c]) => {
      if (c.server === 0 || c.located > 0) return false
      return s.knownServices.includes(svc) ? s.routedServices.includes(svc) : s.routedServices.length > 0
    })
  const b = blind(base)
  const h = blind(head)
  return b || h ? (b && h ? 'base and head' : b ? 'base' : 'head') : null
}
function passOrIndistinct(result: GateProviderResult, base: ScratchSide, head: ScratchSide): GateProviderResult {
  if (result.status !== 'pass') return result
  const side = indistinct(base, head)
  return side ? { name: result.name, status: 'unknown', reason: 'no-run-spans', detail: `the ${side} run's server spans name no route or call site: ${INDISTINCT_DETAIL}` } : result
}

// What a side saw, for a pass's detail (section 3, "A pass says what the run saw"): counts by kind,
// and a plain word when a side saw no database call or no routed server span.
function sawLine(side: 'base' | 'head', o: ObservedKinds): string {
  const parts = [
    `${o.server} server span${o.server === 1 ? '' : 's'} (${o.routed} with a route)`,
    `${o.outbound} outbound`,
    `${o.database} database`,
    `${o.messaging} messaging`,
  ]
  const blind = [...(o.database === 0 ? ['no database calls'] : []), ...(o.routed === 0 ? ['no routed server spans'] : [])]
  return `${side} saw ${parts.join(', ')}${blind.length > 0 ? `; ${blind.join(' and ')} seen` : ''}`
}

function saw(base: ScratchSide, head: ScratchSide): { line: string; observed: { base: ObservedKinds; head: ObservedKinds } } {
  return { line: `${sawLine('head', head.observed)}; ${sawLine('base', base.observed)}`, observed: { base: base.observed, head: head.observed } }
}

const errorKey = (e: ScratchSide['incidents'][number]): string =>
  `${e.affectedNode}\u0000${incidentKindOf(e)}\u0000${e.dependencyNode ?? ''}`

interface NewError {
  affectedNode: string
  kind: string
  dependencyNode?: string
  /** The route's node id, when the checkout declares it (section 4). */
  route?: string
}

/** `GET /x`, from the route node the checkout declares. Null for a route only the spans know (section 4). */
function declaredName(side: ScratchSide, id: string | undefined): string | null {
  if (id === undefined || !side.graph.hasNode(id)) return null
  const { method, pathTemplate } = side.graph.getNodeAttributes(id) as RouteNode
  return `${method} ${pathTemplate}`
}

// What `errors: ...` may take of the 200 characters a hosted run's coverage note has (recon-worker.md rule 6),
// so the count of unattached services still fits after it.
const ERRORS_NOTE_CHARS = 170

/**
 * Head's errors on a route the base run saw working (section 3, "An error on a route that worked on base",
 * neat#2543); how many of head's errors that base also has can't be compared by route; and the routes that
 * already failed on base and fail in another way on head, each as the checkout declares it or null.
 */
function routeErrors(base: ScratchSide, head: ScratchSide): { found: Map<string, NewError>; perService: number; changed: (string | null)[] } {
  const old = new Map<string, { routes: Set<string>; unplaced: boolean }>()
  for (const e of base.incidents) {
    const at = old.get(errorKey(e)) ?? { routes: new Set<string>(), unplaced: false }
    const route = base.requests.incidents.get(e.id)
    if (route) at.routes.add(route.key)
    else at.unplaced = true
    old.set(errorKey(e), at)
  }
  const failedBefore = new Set([...base.requests.incidents.values()].map((route) => route.key))
  const changed = new Map<string, string | null>()
  const found = new Map<string, NewError>()
  const uncompared = new Set<string>()
  for (const e of head.incidents) {
    const key = errorKey(e)
    const before = old.get(key)
    const route = head.requests.incidents.get(e.id)
    if (route && before?.routes.has(route.key)) continue
    if (!route || before?.unplaced || !base.requests.worked.has(workedKey(route.key, route.needs))) {
      if (route && before && !before.unplaced && failedBefore.has(route.key)) changed.set(route.key, declaredName(head, route.declared))
      else if (before) uncompared.add(`${key}\u0000${route?.key ?? ''}`)
      continue
    }
    found.set(`${key}\u0000${route.key}`, {
      affectedNode: e.affectedNode,
      kind: incidentKindOf(e),
      ...(e.dependencyNode ? { dependencyNode: e.dependencyNode } : {}),
      ...(route.declared ? { route: route.declared } : {}),
    })
  }
  return { found, perService: uncompared.size, changed: [...changed].sort(([a], [b]) => a.localeCompare(b)).map(([, name]) => name) }
}

/** Whether `recon-errors` would pass by key alone, with an error on a route that worked on base: it needs a second attempt. */
export function needsSecondAttempt(base: ScratchSide, head: ScratchSide): boolean {
  return reconErrors(base, head).status === 'pass' && routeErrors(base, head).found.size > 0
}

/** The second attempt's two sides, or why there is none. */
export type SecondAttempt = { base: ScratchSide; head: ScratchSide } | { why: string }

/**
 * recon-errors: errors the head run raised that the base run didn't, keyed by
 * (affectedNode, incident kind, dependencyNode), and errors on a route that worked on base that a
 * second attempt shows too. The message is never part of the key.
 */
export function reconErrors(base: ScratchSide, head: ScratchSide, second: SecondAttempt = { why: 'there was no second run' }): GateProviderResult {
  const name = 'recon-errors'
  const unknown = noSpans(name, base, head)
  if (unknown) return unknown
  const seen = new Set(base.incidents.map(errorKey))
  const fresh = new Map<string, NewError>()
  for (const e of head.incidents) {
    const key = errorKey(e)
    if (seen.has(key) || fresh.has(key)) continue
    fresh.set(key, { affectedNode: e.affectedNode, kind: incidentKindOf(e), ...(e.dependencyNode ? { dependencyNode: e.dependencyNode } : {}) })
  }
  const newErrors = [...fresh.values()].sort((a, b) => errorKey(a as never).localeCompare(errorKey(b as never)))
  if (newErrors.length === 0) {
    const { found, perService, changed } = routeErrors(base, head)
    const why = 'why' in second ? second.why : noSpans(name, second.base, second.head)?.detail
    const again = 'why' in second || why ? new Map<string, NewError>() : routeErrors(second.base, second.head).found
    const both = [...found].filter(([k]) => again.has(k)).sort(([a], [b]) => a.localeCompare(b)).map(([, e]) => e)
    if (both.length > 0) {
      const nodes = [...new Set(both.map((e) => e.affectedNode))]
      const routes = [...new Set(both.flatMap((e) => e.route ?? []))]
      return {
        name,
        status: 'fail',
        detail: `${both.length} new error${both.length === 1 ? '' : 's'} on ${nodes.join(', ')}, where base worked${routes.length > 0 ? ` (${routes.join(', ')})` : ''}, on both of two runs`,
        evidence: { newErrors: both },
      }
    }
    const { line, observed } = saw(base, head)
    const notCounted = found.size > 0 ? [`${found.size} on a route that worked on base not counted: ${why ?? 'not seen again on a second run'}`] : []
    const one = changed.length === 1
    const named = changed.filter((n): n is string => n !== null).slice(0, 3)
    const more = changed.length - named.length
    const count = `${changed.length} ${one ? 'route' : 'routes'} already failed, and ${one ? 'fails' : 'fail'} differently now`
    const differently = changed.length === 0 ? [] : [named.length === 0 ? count : `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''} already failed, and ${one ? 'fails' : 'fail'} differently now`]
    const perKey = perService > 0 ? [`${perService} that base has too counted per service, not by route`] : []
    const notes = [...notCounted, ...differently, ...perKey]
    // In the coverage note too: a hosted run doesn't send the detail (recon-worker.md rule 6). The first that fits.
    const shortKey = perService > 0 ? [`${perService} counted per service`] : []
    const says = [notes, [...notCounted, ...differently, ...shortKey], [...notCounted, ...(changed.length > 0 ? [count] : []), ...shortKey], [...notCounted, ...(changed.length > 0 ? [count] : [])]].map((n) => `errors: ${n.join('; ')}`)
    const coverage = notes.length > 0 ? { coverage: { note: says.find((n) => n.length <= ERRORS_NOTE_CHARS) ?? says[3]! } } : {}
    return passOrIndistinct({ name, status: 'pass', judged: true, detail: `no error the base run did not raise${notes.map((n) => `; ${n}`).join('')} (${line})`, evidence: { observed }, ...coverage }, base, head)
  }
  const nodes = [...new Set(newErrors.map((e) => e.affectedNode))]
  return {
    name,
    status: 'fail',
    detail: `${newErrors.length} new error${newErrors.length === 1 ? '' : 's'} on ${nodes.join(', ')}`,
    evidence: { newErrors },
  }
}

/** recon-divergences: divergences the head run introduces, counted as the built-in condition counts them. */
export function reconDivergences(base: ScratchSide, head: ScratchSide): GateProviderResult {
  const name = 'recon-divergences'
  const unknown = noSpans(name, base, head)
  if (unknown) return unknown
  const introduced = newDivergences(
    computeDivergences(base.graph, { incidents: base.incidents }).divergences,
    computeDivergences(head.graph, { incidents: head.incidents }).divergences,
  )
  const counted = introduced.filter(isCountedDivergence)
  const shape = (d: (typeof introduced)[number]) => ({ type: d.type, source: d.source, target: d.target })
  const evidence = { counted: counted.map(shape), listed: introduced.filter((d) => !isCountedDivergence(d)).map(shape) }
  if (counted.length === 0) {
    const { line, observed } = saw(base, head)
    return passOrIndistinct({ name, status: 'pass', judged: true, detail: `no counted divergence introduced (${evidence.listed.length} listed; ${line})`, evidence: { ...evidence, observed } }, base, head)
  }
  return { name, status: 'fail', detail: `${counted.length} divergence${counted.length === 1 ? '' : 's'} introduced`, evidence }
}

const NO_PRODUCTION = 'no production graph: production edges not checked'

/**
 * recon-observed-breaks: production edges the run exercised and broke on head, judged at
 * service grain on the source side. Excused only when base's extracted graph declared the
 * target and head's doesn't, or the whole source service is gone from head's.
 */
export function reconObservedBreaks(input: {
  production?: NeatGraph
  baseExtracted: NeatGraph
  headExtracted: NeatGraph
  base: ScratchSide
  head: ScratchSide
  /** Targets the run's stub answered for (recon-coverage.md's set): only the unexercised half applies to them. */
  stubbedPeers?: ReadonlySet<string>
}): GateProviderResult {
  const name = 'recon-observed-breaks'
  const unknown = noSpans(name, input.base, input.head)
  if (unknown) return unknown
  const settle = (r: GateProviderResult) => passOrIndistinct(r, input.base, input.head)
  if (!input.production) return settle({ name, status: 'pass', detail: NO_PRODUCTION, coverage: { note: NO_PRODUCTION, empty: 'no-production-graph' } })
  let env: string
  try {
    env = environmentFor(input.production)
  } catch {
    const note = 'several environments and none is production: production edges not checked'
    return settle({ name, status: 'pass', detail: note, coverage: { note, empty: 'no-production-graph' } })
  }
  const prod = input.production
  const breaks = new Map<string, { edge: string; type: string; service: string; target: string }>()
  const edges = [...productionSet(prod, env)]
  if (edges.length === 0) {
    // A production graph with no runtime edge in production has nothing for this check to read.
    const note = 'no production edges in the production graph: production edges not checked'
    return settle({ name, status: 'pass', detail: note, coverage: { note, empty: 'no-production-graph' } })
  }
  let exercisedCount = 0
  for (const e of edges) {
    // The same owning-service call recon-coverage.md section 2 reads, on the project graph.
    // A source no service owns is matched as itself.
    const service = owningService(prod, e.source)
    const removedTarget = input.baseExtracted.hasNode(e.target) && !input.headExtracted.hasNode(e.target)
    const removedService = input.baseExtracted.hasNode(service) && !input.headExtracted.hasNode(service)
    if (removedTarget || removedService) continue
    // One walk for Recon (recon-coverage.ts): service grain on the source, exact target.
    const b = exercised(input.base.graph, prod, e.id)
    const h = exercised(input.head.graph, prod, e.id)
    // A stubbed peer's errors are the stub's answers, a case's injected fault included: judged
    // by the case, never here. Only "base exercised it, head didn't" counts for it.
    const stubbed = input.stubbedPeers?.has(e.target) ?? false
    // The error half needs base to have exercised the edge cleanly: "whose base twin had no
    // errors" (section 3), never an edge base didn't run.
    if (b.hit || h.hit) exercisedCount++
    const broke = (!stubbed && b.hit && b.errors === 0 && h.hit && h.errors > 0) || (b.hit && !h.hit)
    if (broke) breaks.set(e.id, { edge: e.id, type: e.type, service, target: e.target })
  }
  const list = [...breaks.values()].sort((a, b) => a.edge.localeCompare(b.edge))
  if (list.length === 0 && exercisedCount === 0) {
    // Production has edges, but neither run exercised one: nothing here was judged.
    const note = 'production edges exercised'
    return settle({ name, status: 'pass', detail: 'neither run exercised a production edge', coverage: { note, covered: 0, total: edges.length, empty: 'nothing-to-check' } })
  }
  if (list.length === 0) return settle({ name, status: 'pass', judged: true, detail: 'no production edge the run exercised broke' })
  return { name, status: 'fail', detail: `${list.length} production edge${list.length === 1 ? '' : 's'} broke`, evidence: { breaks: list } }
}
