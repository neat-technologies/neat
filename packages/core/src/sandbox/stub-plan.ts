import {
  NodeType,
  Provenance,
  StubHostSchema,
  parseFrontierId,
  type CaseFault,
  type GraphEdge,
  type StubFixture,
} from '@neat.is/types'
import { nodeScope, type NeatGraph } from '../graph.js'
import { edgeEnv, resolveEnvironment } from '../runtime-env.js'
import { templateLiteralCount, templateMatchesPath, templatesOverlap } from '../ingest/route.js'
import { STUBS_PATH } from './stubs.js'

// The stub's plan for a run, read from the graph (sandbox-qa.md §8, neat#1987): which external
// hosts it answers under a network alias, what each answers by default, and the status the
// `observed` fault serves. Pure: it reads the graph and the base checkout's fixtures and starts
// nothing. The container that serves this plan is a later piece and needs Docker.

export interface StubHostPlan {
  host: string
  /** The last HTTP error status production returned for the host, for the `observed` fault. */
  observedErrorStatus?: number
}

export interface StubPlan {
  hosts: StubHostPlan[]
  /** Hosts NEAT saw, or a fixture names, that it can't alias (an IP literal, a name that isn't a hostname). Cases that need one are unknown. */
  unservable: string[]
  fixtures: StubFixture[]
}

/** The plan, or why the fixtures can't make one: `cases` is then unknown, with the reason. */
export type StubPlanResult = { ok: true; plan: StubPlan } | { ok: false; reason: string }

export interface StubPlanInput {
  /** ServiceNode ids of the services the run boots. */
  services: readonly string[]
  /** The booted services' network aliases: a host among them is a booted service, never stubbed. */
  aliases: Iterable<string>
  /** The base checkout's fixtures (readStubFixtures). */
  fixtures: readonly StubFixture[]
  /** Hosts from a static index the run serves too: the n8n workflow index's (sandbox-qa.md section 8). */
  extraHosts?: readonly string[]
}


// `frontier:<host>` carries host:port from the OTel peer attribute. The alias is the host alone.
function hostOfFrontier(frontierHost: string): string {
  const colon = frontierHost.lastIndexOf(':')
  return colon > 0 && /^\d+$/.test(frontierHost.slice(colon + 1)) ? frontierHost.slice(0, colon) : frontierHost
}

/** The external host a node stands for (`frontier:<host>`, port dropped), or null for any other node. */
export function externalHostOf(nodeId: string): string | null {
  const frontier = parseFrontierId(nodeId)
  return frontier === null ? null : hostOfFrontier(frontier).toLowerCase()
}

/** Every ServiceNode id in a graph, sorted. */
export function serviceIds(graph: NeatGraph): string[] {
  const ids: string[] = []
  graph.forEachNode((id, a) => {
    if (a.type === NodeType.ServiceNode) ids.push(id)
  })
  return ids.sort()
}

// A hostname a network alias can carry. An IP literal can't be one, so the stub can't answer it.
function isAliasable(host: string): boolean {
  return StubHostSchema.safeParse(host).success && !/^\d+(\.\d+){3}$/.test(host)
}

export function planStub(graph: NeatGraph, input: StubPlanInput): StubPlanResult {
  const booted = new Set([...input.aliases].map((a) => a.toLowerCase()))
  // The production environment, as Recon reads it everywhere (recon-flows, recon-coverage). With
  // several environments and none of them production, no observed status is offered.
  const resolved = resolveEnvironment(graph)
  const env = 'env' in resolved ? resolved.env : undefined

  const seen = new Map<string, { status?: number; at?: string }>()
  const unservable = new Set<string>()
  for (const service of input.services) {
    for (const node of nodeScope(graph, service)) {
      if (!graph.hasNode(node)) continue
      for (const id of graph.outboundEdges(node)) {
        const e = graph.getEdgeAttributes(id) as GraphEdge
        const host = externalHostOf(e.target)
        if (host === null || e.provenance !== Provenance.OBSERVED) continue
        if (booted.has(host)) continue
        if (!isAliasable(host)) {
          unservable.add(host)
          continue
        }
        const entry = seen.get(host) ?? {}
        const err = e.signal?.lastError
        if (env !== undefined && edgeEnv(e) === env && err?.httpStatusCode !== undefined) {
          // The most recent error across the host's production edges; ties broken by status for determinism.
          const newer = entry.at === undefined || (err.at ?? '') > entry.at || ((err.at ?? '') === entry.at && err.httpStatusCode > (entry.status ?? 0))
          if (newer) {
            entry.status = err.httpStatusCode
            entry.at = err.at ?? ''
          }
        }
        seen.set(host, entry)
      }
    }
  }
  for (const raw of input.extraHosts ?? []) {
    const host = hostOfFrontier(raw).toLowerCase()
    if (booted.has(host)) continue
    if (!isAliasable(host)) unservable.add(host)
    else if (!seen.has(host)) seen.set(host, {})
  }
  const fixtures: StubFixture[] = []
  for (const f of input.fixtures) {
    const host = f.host.toLowerCase()
    // The booted service answers that host, so the fixture could never apply. A host may appear
    // in a verdict (sandbox-qa.md §2); nothing else from the file does.
    if (booted.has(host)) return { ok: false, reason: `${STUBS_PATH} has a fixture for ${host}, which a booted service answers` }
    if (!isAliasable(host)) {
      unservable.add(host)
      continue
    }
    fixtures.push(f)
    if (!seen.has(host)) seen.set(host, {})
  }
  const hosts = [...seen.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, v]) => (v.status !== undefined ? { host, observedErrorStatus: v.status } : { host }))
  return { ok: true, plan: { hosts, unservable: [...unservable].sort(), fixtures } }
}

/**
 * One plan for both sides of an oracle run (recon-oracles.md section 2): the hosts base's, head's
 * and the project's live graph know for the services either side extracts. `aliases` are both
 * sides' booted names, so a host one side boots is stubbed on neither.
 */
export function planRunStub(input: {
  baseGraph: NeatGraph
  headGraph: NeatGraph
  liveGraph?: NeatGraph
  aliases: Iterable<string>
  fixtures: readonly StubFixture[]
}): StubPlanResult {
  const services = [...new Set([...serviceIds(input.baseGraph), ...serviceIds(input.headGraph)])].sort()
  const aliases = [...input.aliases]
  const extraHosts: string[] = []
  for (const graph of [input.baseGraph, ...(input.liveGraph ? [input.liveGraph] : [])]) {
    const known = planStub(graph, { services, aliases, fixtures: [] })
    if (known.ok) extraHosts.push(...known.plan.hosts.map((h) => h.host), ...known.plan.unservable)
  }
  return planStub(input.headGraph, { services, aliases, fixtures: input.fixtures, extraHosts })
}

export interface StubRequest {
  host: string
  method: string
  /** The concrete path, without query string. */
  path: string
}

export interface StubAnswer {
  status: number
  body: unknown
  /** The template of the fixture that answered, when one did. */
  template?: string
}

/** The empty JSON object a request no fixture matches gets (ADR-294 decision 3). */
export const STUB_DEFAULT_ANSWER: Readonly<StubAnswer> = Object.freeze({ status: 200, body: Object.freeze({}) })

/**
 * What the stub answers when no fault applies (§8): the matching fixture with the most literal
 * segments, else 200 and `{}`. Fixtures were checked for ties when read, so the most specific
 * match is unique.
 */
export function stubAnswer(fixtures: readonly StubFixture[], req: StubRequest): StubAnswer {
  let best: StubFixture | undefined
  for (const f of fixtures) {
    if (f.host.toLowerCase() !== req.host.toLowerCase() || f.method.toUpperCase() !== req.method.toUpperCase()) continue
    if (!templateMatchesPath(f.path, req.path)) continue
    if (best === undefined || templateLiteralCount(f.path) > templateLiteralCount(best.path)) best = f
  }
  if (best === undefined) return { ...STUB_DEFAULT_ANSWER }
  return { status: best.status, body: best.body ?? {}, template: best.path }
}

/**
 * Pairs of a case's faults that one request could match (§9, #2042): the same host without
 * case, the same method or either unnamed, and overlapping templates or either unnamed. A case
 * with any is malformed.
 */
export function overlappingFaults(faults: readonly CaseFault[]): [number, number][] {
  const out: [number, number][] = []
  for (let i = 0; i < faults.length; i++) {
    for (let j = i + 1; j < faults.length; j++) {
      const a = faults[i]!
      const b = faults[j]!
      if (a.host.toLowerCase() !== b.host.toLowerCase()) continue
      if (a.method && b.method && a.method.toUpperCase() !== b.method.toUpperCase()) continue
      if (a.path && b.path && !templatesOverlap(a.path, b.path)) continue
      out.push([i, j])
    }
  }
  return out
}
