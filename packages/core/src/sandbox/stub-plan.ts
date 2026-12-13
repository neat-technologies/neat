import {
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
  /** Hosts NEAT saw but can't alias (an IP literal, a name that isn't a hostname). Cases that need one are unknown. */
  unservable: string[]
  fixtures: StubFixture[]
}

export interface StubPlanInput {
  /** ServiceNode ids of the services the run boots. */
  services: readonly string[]
  /** The booted services' network aliases: a host among them is a booted service, never stubbed. */
  aliases: Iterable<string>
  /** The base checkout's fixtures (readStubFixtures). */
  fixtures: readonly StubFixture[]
}

const RUNTIME = new Set<string>([Provenance.OBSERVED, Provenance.STALE])

// `frontier:<host>` carries host:port from the OTel peer attribute. The alias is the host alone.
function hostOfFrontier(frontierHost: string): string {
  const colon = frontierHost.lastIndexOf(':')
  return colon > 0 && /^\d+$/.test(frontierHost.slice(colon + 1)) ? frontierHost.slice(0, colon) : frontierHost
}

function isAliasable(host: string): boolean {
  return StubHostSchema.safeParse(host).success && !/^\d+(\.\d+){3}$/.test(host)
}

export function planStub(graph: NeatGraph, input: StubPlanInput): StubPlan {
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
        const frontier = parseFrontierId(e.target)
        if (frontier === null || !RUNTIME.has(e.provenance)) continue
        const host = hostOfFrontier(frontier).toLowerCase()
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
  for (const f of input.fixtures) {
    const host = f.host.toLowerCase()
    if (!booted.has(host) && !seen.has(host)) seen.set(host, {})
  }
  const hosts = [...seen.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, v]) => (v.status !== undefined ? { host, observedErrorStatus: v.status } : { host }))
  return { hosts, unservable: [...unservable].sort(), fixtures: [...input.fixtures] }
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
