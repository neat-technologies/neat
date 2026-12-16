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
import { STUBS_PATH } from './stubs.js'
import { packRef, type VendorPack } from './packs/types.js'

// The stub's plan for a run, read from the graph (sandbox-qa.md §8, neat#1987): which external
// hosts it answers under a network alias, what each answers by default, and the status the
// `observed` fault serves. Pure: it reads the graph and the base checkout's fixtures and starts
// nothing. The container that serves this plan is a later piece and needs Docker.

export interface StubHostPlan {
  host: string
  /** The last HTTP error status production returned for the host, for the `observed` fault. */
  observedErrorStatus?: number
}

/** A vendor answer pack's fixture as the stub carries it: section 8's shape plus the pack it came from. */
export type PackFixture = StubFixture & {
  /** The pack's reference, `google-sheets@1`. */
  pack: string
}

export interface StubPlan {
  hosts: StubHostPlan[]
  /** Hosts NEAT saw, or a fixture names, that it can't alias (an IP literal, a name that isn't a hostname). Cases that need one are unknown. */
  unservable: string[]
  fixtures: StubFixture[]
  /**
   * NEAT's vendor answer packs for the hosts the stub serves (sandbox-qa.md section 10), ranked
   * below `fixtures`: a request a repo fixture matches never gets a pack answer.
   */
  packs?: PackFixture[]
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
  /**
   * NEAT's vendor answer packs the run may answer with (section 10). A pack never adds a host:
   * only its fixtures for hosts the stub already serves are kept.
   */
  packs?: readonly VendorPack[]
}


// `frontier:<host>` carries host:port from the OTel peer attribute. The alias is the host alone.
function hostOfFrontier(frontierHost: string): string {
  const colon = frontierHost.lastIndexOf(':')
  return colon > 0 && /^\d+$/.test(frontierHost.slice(colon + 1)) ? frontierHost.slice(0, colon) : frontierHost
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
        const frontier = parseFrontierId(e.target)
        if (frontier === null || e.provenance !== Provenance.OBSERVED) continue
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
  const packs: PackFixture[] = (input.packs ?? []).flatMap((p) => p.fixtures.filter((f) => seen.has(f.host.toLowerCase())).map((f) => ({ ...f, pack: packRef(p) })))
  return { ok: true, plan: { hosts, unservable: [...unservable].sort(), fixtures, ...(packs.length > 0 ? { packs } : {}) } }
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
  /** The vendor answer pack whose fixture answered, `google-sheets@1`, when a pack did. */
  pack?: string
}

/** The empty JSON object a request no fixture matches gets (ADR-294 decision 3). */
export const STUB_DEFAULT_ANSWER: Readonly<StubAnswer> = Object.freeze({ status: 200, body: Object.freeze({}) })

// The matching fixture with the most literal segments, if any matches.
function mostSpecific<F extends StubFixture>(fixtures: readonly F[], req: StubRequest): F | undefined {
  let best: F | undefined
  for (const f of fixtures) {
    if (f.host.toLowerCase() !== req.host.toLowerCase() || f.method.toUpperCase() !== req.method.toUpperCase()) continue
    if (!templateMatchesPath(f.path, req.path)) continue
    if (best === undefined || templateLiteralCount(f.path) > templateLiteralCount(best.path)) best = f
  }
  return best
}

/**
 * What the stub answers when no fault applies (§8 and §10): the matching repo fixture with the
 * most literal segments; else the matching pack fixture with the most; else 200 and `{}`. A repo
 * fixture always outranks a pack, however general it is. Fixtures were checked for ties when
 * read and packs ship tie-free, so each most specific match is unique.
 */
export function stubAnswer(fixtures: readonly StubFixture[], req: StubRequest, packs: readonly PackFixture[] = []): StubAnswer {
  const own = mostSpecific(fixtures, req)
  if (own !== undefined) return { status: own.status, body: own.body ?? {}, template: own.path }
  const pack = mostSpecific(packs, req)
  if (pack !== undefined) return { status: pack.status, body: pack.body ?? {}, template: pack.path, pack: pack.pack }
  return { ...STUB_DEFAULT_ANSWER }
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
