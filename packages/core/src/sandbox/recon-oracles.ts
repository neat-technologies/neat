import { EdgeType, Provenance, frontierId, incidentKindOf, type GraphEdge } from '@neat.is/types'
import { computeDivergences, newDivergences } from '../divergences.js'
import type { NeatGraph } from '../graph.js'
import { withNote, type GateProviderResult } from '../gate-providers.js'
import { isCountedDivergence } from '../pr-verdict.js'
import { exercised } from '../recon-coverage.js'
import { productionSet } from '../production-edges.js'
import { environmentFor } from '../runtime-env.js'
import { owningService } from '../traffic-source.js'
import { resolveOwningService } from '../traverse.js'
import { peerAddressFromAttrs } from '../ingest/span.js'
import { spanKey, type ObservedKinds, type ScratchSide } from './recon-scratch.js'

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

// A provider's own 5xx, when no base run shows the same call working: it says nothing of the
// change, so it is listed and never counted (section 3, #2670). The app's 5xx that follows from
// it carries no provider, and is judged as any other error.
function unprovenProviderError(bases: readonly ScratchSide[], head: ScratchSide, e: ScratchSide['incidents'][number]): string | undefined {
  const status = e.httpStatusCode
  if (typeof status !== 'number' || status < 500 || status > 599) return undefined
  // An incident names no dependency for a host outside the project, so the host is read off the call itself.
  const host = peerAddressFromAttrs(e.attributes ?? {})
  if (!host) return undefined
  const provider = frontierId(host)
  const calls = ({ graph }: ScratchSide, caller: string): GraphEdge[] =>
    graph.hasNode(provider)
      ? graph.inboundEdges(provider)
          .map((id) => graph.getEdgeAttributes(id) as GraphEdge)
          .filter((c) => c.type === EdgeType.CALLS && c.provenance === Provenance.OBSERVED && ownerIn(graph, c.source) === caller)
      : []
  const caller = ownerIn(head.graph, e.affectedNode)
  if (calls(head, caller).length === 0) return undefined
  const worked = bases.some((base) => {
    const before = calls(base, caller)
    return before.length > 0 && before.every((c) => (c.signal?.errorCount ?? 0) === 0)
  })
  return worked ? undefined : provider
}

const ownerIn = (graph: NeatGraph, id: string): string => (graph.hasNode(id) ? resolveOwningService(graph, id)?.id : undefined) ?? id

interface NewError {
  affectedNode: string
  kind: string
  dependencyNode?: string
  route?: string
}

/**
 * What head raised and no base run did, by key. `onRoute` holds those base raised too, but never on that route,
 * and `unreached` the ones of those where head failed to reach what base failed to reach as well.
 * `provider` holds a provider's 5xx no base run shows the same call working for.
 */
interface NewErrors {
  fresh: Map<string, NewError>
  onRoute: Map<string, NewError>
  unreached: Map<string, NewError>
  provider: Map<string, NewError>
}

function newErrors(bases: readonly ScratchSide[], head: ScratchSide): NewErrors {
  const seen = new Set<string>()
  const served = new Set<string>()
  const notReached = new Set<string>()
  // The address tried is what says it's the same thing; without one, the error's own key is.
  const tried = (side: ScratchSide, e: ScratchSide['incidents'][number]): string | undefined => {
    const address = side.unreached.get(spanKey(e))
    return address === '' ? errorKey(e) : address
  }
  const routed = (side: ScratchSide, e: ScratchSide['incidents'][number]) => side.routeOf.get(spanKey(e))
  const onRouteKey = (e: ScratchSide['incidents'][number], route: string): string => `${errorKey(e)}\u0000${route}`
  for (const base of bases) {
    for (const route of base.served) served.add(route)
    for (const e of base.incidents) {
      seen.add(errorKey(e))
      const address = tried(base, e)
      if (address !== undefined) notReached.add(address)
      const route = routed(base, e)
      // On no known route, it may have been on any of them.
      seen.add(onRouteKey(e, route?.key ?? '*'))
    }
  }
  const out: NewErrors = { fresh: new Map(), onRoute: new Map(), unreached: new Map(), provider: new Map() }
  for (const e of head.incidents) {
    const route = routed(head, e)
    const item: NewError = {
      affectedNode: e.affectedNode,
      kind: incidentKindOf(e),
      ...(e.dependencyNode ? { dependencyNode: e.dependencyNode } : {}),
      ...(route ? { route: route.name } : {}),
    }
    if (!seen.has(errorKey(e))) {
      const provider = unprovenProviderError(bases, head, e)
      if (provider) out.provider.set(`${errorKey(e)}${provider}`, { ...item, dependencyNode: provider })
      else if (!out.fresh.has(errorKey(e))) out.fresh.set(errorKey(e), item)
      continue
    }
    // Only a route base served says that base didn't raise it there: a new or renamed one may reach an old error.
    if (!route || !served.has(route.key) || seen.has(onRouteKey(e, '*'))) continue
    const key = onRouteKey(e, route.key)
    const address = tried(head, e)
    const provider = unprovenProviderError(bases, head, e)
    const kept = address !== undefined && notReached.has(address) ? out.unreached : provider ? out.provider : out.onRoute
    if (!seen.has(key) && !kept.has(key)) kept.set(key, provider ? { ...item, dependencyNode: provider } : item)
  }
  return out
}

const errorCount = (n: number): string => `${n} new error${n === 1 ? '' : 's'}`

function errorList(items: readonly NewError[]): { newErrors: NewError[]; on: string } {
  const text = (e: NewError) => [e.affectedNode, e.kind, e.dependencyNode ?? '', e.route ?? ''].join('\u0000')
  const list = [...items].sort((a, b) => text(a).localeCompare(text(b)))
  return { newErrors: list, on: [...new Set(list.map((e) => e.affectedNode))].join(', ') }
}

/** `GET /a, GET /b and 3 more`, at most five and in `room` characters. The evidence names them all. */
function routesNamed(items: Iterable<NewError>, room = 300): string {
  const names = [...new Set([...items].map((e) => e.route!))].sort()
  for (let n = Math.min(5, names.length); n > 0; n--) {
    const text = `${names.slice(0, n).join(', ')}${names.length > n ? ` and ${names.length - n} more` : ''}`
    if (text.length <= room) return text
  }
  return `${names.length} route${names.length === 1 ? '' : 's'}`
}

// What a pass says of the errors only their route tells apart: whole in a coverage note (gate-providers.ts).
function routeNote({ onRoute, unreached, provider }: NewErrors): string {
  const room = [onRoute, unreached, provider].filter((m) => m.size > 0).length > 1 ? 30 : 110
  return [
    ...(provider.size > 0 ? [`${provider.size} provider 5xx on head, not seen working on base`] : []),
    ...(onRoute.size > 0 ? [`head raised an error on ${routesNamed(onRoute.values(), room)} that base raised only elsewhere, not confirmed`] : []),
    ...(unreached.size > 0 ? [`head failed to reach on ${routesNamed(unreached.values(), room)} what base failed to reach elsewhere`] : []),
  ].join('; ')
}

/** Whether a second run has anything to settle. */
export function hasNewErrors(base: ScratchSide, head: ScratchSide): boolean {
  const { fresh, onRoute } = newErrors([base], head)
  return fresh.size + onRoute.size > 0
}

/**
 * recon-errors: errors the head run raised that the base run didn't, keyed by
 * (affectedNode, incident kind, dependencyNode). The message is never part of the key.
 *
 * An error base raised too, but on another route, is judged on its own route (neat#2543). It fails only
 * when the second run confirms it (`settleErrors`); unconfirmed, the pass says so. A failure to reach something
 * base didn't reach either says nothing of the change, so that one is only said.
 */
export function reconErrors(base: ScratchSide, head: ScratchSide): GateProviderResult {
  const name = 'recon-errors'
  const unknown = noSpans(name, base, head)
  if (unknown) return unknown
  const found = newErrors([base], head)
  const { fresh, onRoute, unreached, provider } = found
  const apart = {
    ...(onRoute.size > 0 ? { unconfirmed: errorList([...onRoute.values()]).newErrors } : {}),
    ...(unreached.size > 0 ? { unreached: errorList([...unreached.values()]).newErrors } : {}),
    ...(provider.size > 0 ? { providerErrors: errorList([...provider.values()]).newErrors } : {}),
  }
  if (fresh.size > 0) {
    const { newErrors: list, on } = errorList([...fresh.values()])
    return { name, status: 'fail', detail: `${errorCount(list.length)} on ${on}`, evidence: { newErrors: list, ...apart } }
  }
  const { line, observed } = saw(base, head)
  const pass: GateProviderResult = { name, status: 'pass', judged: true, detail: `no error the base run did not raise (${line})`, evidence: { observed } }
  if (onRoute.size + unreached.size + provider.size === 0) return passOrIndistinct(pass, base, head)
  return passOrIndistinct(withNote({ ...pass, evidence: { observed, ...apart } } as GateProviderResult, routeNote(found)), base, head)
}

/** Whether a side raised the error of `key` (an `onRoute` one) on the same routes in both of its runs. */
function steady(key: string, sides: readonly [ScratchSide, ScratchSide]): boolean {
  const error = key.slice(0, key.lastIndexOf('\u0000'))
  const [one, two] = sides.map((side) => new Set(side.incidents.filter((e) => errorKey(e) === error).map((e) => side.routeOf.get(spanKey(e))?.key ?? '*')))
  return one!.size === two!.size && [...one!].every((route) => two!.has(route))
}

/**
 * The second run's say (sandbox-qa.md section 5, Flakes): an error is a fail when head raised it both times and
 * base neither time. One only its route tells apart must also stay on its routes: an error that comes and goes on
 * any of them says nothing of the change. Never a pass where the first answer wasn't one.
 */
export function settleErrors(first: GateProviderResult, base: readonly [ScratchSide, ScratchSide], head: readonly [ScratchSide, ScratchSide]): GateProviderResult | null {
  const before = newErrors(base, head[0])
  const again = newErrors(base, head[1])
  const both = (k: 'fresh' | 'onRoute', and = (_key: string): boolean => true): NewError[] =>
    [...before[k]].filter(([key]) => again[k].has(key) && and(key)).map(([, e]) => e)
  const onRoute = both('onRoute', (key) => steady(key, base) && steady(key, head))
  const confirmed = [...both('fresh'), ...onRoute]
  if (confirmed.length > 0) {
    const { newErrors: list, on } = errorList(confirmed)
    const routes = onRoute.length > 0 ? ` (${routesNamed(onRoute)})` : ''
    return { name: first.name, status: 'fail', detail: `${errorCount(list.length)} on ${on}${routes}, raised in both of head's runs and neither of base's`, evidence: { newErrors: list } }
  }
  if (first.status !== 'fail') return null
  return { name: first.name, status: 'unknown', reason: 'quarantined', detail: `${first.detail}; a second run of head and base did not confirm any`, evidence: { unconfirmed: (first.evidence as { newErrors: NewError[] }).newErrors } }
}

/** recon-divergences: divergences the head run introduces, counted as the built-in condition counts them. */
export function reconDivergences(base: ScratchSide, head: ScratchSide): GateProviderResult {
  const name = 'recon-divergences'
  const unknown = noSpans(name, base, head)
  if (unknown) return unknown
  const before = computeDivergences(base.graph, { incidents: base.incidents }).divergences
  const introducedBy = (incidents: ScratchSide['incidents']) => newDivergences(before, computeDivergences(head.graph, { incidents }).divergences)
  const introduced = introducedBy(head.incidents)
  // Counted only when it is still there without the provider answers that say nothing of the change.
  const judged = head.incidents.filter((e) => !unprovenProviderError([base], head, e))
  const provider = judged.length === head.incidents.length ? [] : newDivergences(introducedBy(judged), introduced)
  const counted = introduced.filter((d) => isCountedDivergence(d) && !provider.includes(d))
  const shape = (d: (typeof introduced)[number]) => ({ type: d.type, source: d.source, target: d.target })
  const evidence = { counted: counted.map(shape), listed: introduced.filter((d) => !counted.includes(d)).map(shape) }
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
