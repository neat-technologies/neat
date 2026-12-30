import { EdgeType, NodeType, Provenance, type DataStore, type DataStoreWhy, type FileNode, type GraphEdge, type ServiceDataCoverage, type ServiceNode, type ServiceCoverageEntry, type ServiceCoverageResult, ServiceCoverageResultSchema } from '@neat.is/types'
import { resolve as resolveRegistry } from '@neat.is/instrumentation-registry'
import { canonicalEngine, dataClientEngine, dataClientHosts, dataClientPaths } from './compat.js'
import type { NeatGraph } from './graph.js'
import { productionSet } from './production-edges.js'
import { countOtherEnvEdges } from './env-view.js'
import { envField } from './runtime-env.js'
import { resolveOwningService } from './traverse.js'

// Per-service coverage (service-coverage.md, neat#2085). How much of a project NEAT
// can vouch for, stated as facts: the files extraction read and skipped, and per
// service whether production traffic touched it. The hosted score's formula is the
// control plane's; nothing here weighs or rounds.

/** The slice of the extraction-health record (#883) this reads. */
export interface ExtractionHealthInput {
  skippedFiles: number
  updatedAt?: string
}

interface Tally {
  firstObserved?: string
  observed: boolean
  // A crediting edge started at the service or a node it owns.
  ownEvidence: boolean
  lastObserved?: string
}

// The service a node belongs to, by the CONTAINS chain (file-awareness.md §2, §3).
function ownerOf(graph: NeatGraph, nodeId: string, cache: Map<string, string | null>): string | null {
  let owner = cache.get(nodeId)
  if (owner === undefined) {
    owner = resolveOwningService(graph, nodeId)?.id ?? null
    cache.set(nodeId, owner)
  }
  return owner
}

/**
 * Coverage for `env` (already resolved by the caller, ADR-280). `health` is the
 * latest extraction pass's record, or undefined when none was written, which makes
 * `static` null: unknown, never a clean pass. Pure: the graph is only read.
 */
// How long a service is watched before an unreached data store gets a \`why\` (#2645): a store not seen in the first
// minutes is not seen yet, not missing.
export const DATA_WATCH_MS = 60 * 60 * 1000

export function serviceCoverage(
  graph: NeatGraph,
  env: string,
  health: ExtractionHealthInput | undefined,
  opts: { now?: number } = {},
): ServiceCoverageResult {
  const now = opts.now ?? Date.now()
  const services: Array<{ id: string; node: ServiceNode }> = []
  let filesRead = 0
  graph.forEachNode((id, attrs) => {
    const n = attrs as { type?: string; env?: string; discoveredVia?: string }
    if (n.type === NodeType.ServiceNode) {
      // A service only another environment's spans minted is not a dark service of this one.
      if (n.env !== undefined && n.env !== env) return
      services.push({ id, node: attrs as ServiceNode })
    } else if (n.type === NodeType.FileNode && (attrs as FileNode).discoveredVia !== 'otel') {
      filesRead++
    }
  })

  const owners = new Map<string, string | null>()
  const tallies = new Map<string, Tally>()
  const credit = (svc: string, e: GraphEdge, own: boolean) => {
    const t = tallies.get(svc) ?? { observed: false, ownEvidence: false }
    t.observed = true
    if (own) t.ownEvidence = true
    if (e.lastObserved && (!t.lastObserved || Date.parse(e.lastObserved) > Date.parse(t.lastObserved))) t.lastObserved = e.lastObserved
    if (e.firstObserved && (!t.firstObserved || Date.parse(e.firstObserved) < Date.parse(t.firstObserved))) t.firstObserved = e.firstObserved
    tallies.set(svc, t)
  }
  for (const e of productionSet(graph, env)) {
    const from = ownerOf(graph, e.source, owners)
    const to = ownerOf(graph, e.target, owners)
    if (from) credit(from, e, true)
    // An edge inside one service (a served route) is its own evidence, already credited.
    if (to && to !== from) credit(to, e, false)
  }

  const production = productionSet(graph, env)
  const data = dataCoverage(graph, services, production, owners)
  const entries: ServiceCoverageEntry[] = services
    .map(({ id, node }) => {
      const t = tallies.get(id)
      const language = node.language && node.language !== 'unknown' ? node.language : undefined
      return {
        id,
        name: node.name,
        ...(language ? { language } : {}),
        ...(node.platform ? { platform: node.platform } : {}),
        observed: t?.observed ?? false,
        callerSideOnly: t ? !t.ownEvidence : false,
        ...(t?.lastObserved ? { lastObserved: t.lastObserved } : {}),
        ...(t?.firstObserved ? { firstObserved: t.firstObserved } : {}),
        // Watched long enough: first seen an hour ago or more, or observed by edges that predate firstObserved.
        data: withWhy(data.get(id)!, (t?.observed ?? false) && (!t?.firstObserved || now - Date.parse(t.firstObserved) >= DATA_WATCH_MS)),
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))

  return ServiceCoverageResultSchema.parse({
    static: health
      ? { filesRead, filesSkipped: health.skippedFiles, ...(health.updatedAt ? { extractedAt: health.updatedAt } : {}) }
      : null,
    count: entries.length,
    total: entries.length,
    services: entries,
    ...envField(env),
    otherEnvEdges: countOtherEnvEdges(graph, env),
  })
}

// ── Data stores (#2645) ────────────────────────────────────────────────────
// What a service's code says it uses, and which of it production traffic reached, so a service whose routes are
// seen while its database isn't says so instead of looking healthy.

const isDataStore = (graph: NeatGraph, id: string): boolean => {
  const n = graph.getNodeAttributes(id) as { type?: string; kind?: string }
  return n.type === NodeType.DatabaseNode || (n.type === NodeType.InfraNode && n.kind === 'sql-table')
}

interface StoreDraft {
  store: DataStore
  observed: boolean
  files: Set<string>
  // The store node's own host, when the graph knows it.
  host?: string
}

// A client package is traced when an instrumentation patches it (registry coverage bundled, first-party or
// third-party); one traced only over HTTP, or not at all, is not.
function clientTraced(pkg: string): boolean {
  const entry = resolveRegistry(pkg)
  return entry !== null && (entry.coverage === 'bundled' || entry.coverage === 'first-party' || entry.coverage === 'third-party')
}

function dataCoverage(
  graph: NeatGraph,
  services: Array<{ id: string; node: ServiceNode }>,
  production: Iterable<GraphEdge>,
  owners: Map<string, string | null>,
): Map<string, DataInput> {
  const workspaceNames = new Set(services.map((s) => s.node.name))
  const out = new Map<string, DataInput>()
  for (const { id } of services) out.set(id, { drafts: new Map(), clients: new Map(), hosts: new Set(), dataApiHosts: new Set() })
  const draft = (svc: string, storeId: string): StoreDraft => {
    const d = out.get(svc)!.drafts
    let x = d.get(storeId)
    if (!x) {
      const n = graph.getNodeAttributes(storeId) as { type?: string; name?: string; engine?: string; host?: string }
      const engine = n.engine ? canonicalEngine(n.engine) : undefined
      const host = n.type === NodeType.DatabaseNode ? (n.host ?? n.name) : undefined
      x = { store: { id: storeId, name: n.name ?? storeId, ...(engine ? { engine } : {}) }, observed: false, files: new Set(), ...(host ? { host } : {}) }
      d.set(storeId, x)
    }
    return x
  }
  // What the code declares: EXTRACTED edges from the service or a node it owns to a data store.
  graph.forEachEdge((_e, attrs) => {
    const e = attrs as GraphEdge
    if (e.provenance !== Provenance.EXTRACTED || !isDataStore(graph, e.target)) return
    const svc = ownerOf(graph, e.source, owners)
    if (!svc || !out.has(svc)) return
    const x = draft(svc, e.target)
    if ((graph.getNodeAttributes(e.source) as { type?: string }).type === NodeType.FileNode) x.files.add(e.source)
  })
  // What traffic reached: data stores, and the hosts an HTTP data client calls.
  for (const e of production) {
    const svc = ownerOf(graph, e.source, owners)
    if (!svc || !out.has(svc)) continue
    if (isDataStore(graph, e.target)) {
      draft(svc, e.target).observed = true
      continue
    }
    const peer = graph.getNodeAttributes(e.target) as { host?: string; name?: string }
    const host = peer.host ?? peer.name
    if (typeof host !== 'string') continue
    out.get(svc)!.hosts.add(host.toLowerCase())
    if ((e as GraphEdge & { dataApi?: boolean }).dataApi) out.get(svc)!.dataApiHosts.add(host.toLowerCase())
  }
  // Client packages: direct dependencies, and those a workspace package of the repo brings in.
  graph.forEachEdge((_e, attrs, source, target) => {
    const e = attrs as GraphEdge & { dependency?: { scope?: string; introducedBy?: string[] } }
    if (e.type !== EdgeType.DEPENDS_ON || !out.has(source)) return
    const dep = graph.getNodeAttributes(target) as { type?: string; name?: string }
    if (dep.type !== NodeType.DependencyNode || !dep.name) return
    const scope = e.dependency?.scope
    const viaWorkspace = (e.dependency?.introducedBy ?? []).some((n) => workspaceNames.has(n))
    if (scope !== 'direct' && !viaWorkspace) return
    const engine = dataClientEngine(dep.name)
    if (engine === undefined) return
    out.get(source)!.clients.set(dep.name, engine)
  })
  return out
}

interface DataInput {
  drafts: Map<string, StoreDraft>
  clients: Map<string, string | null>
  // Hosts the service's traffic called, lower-cased.
  hosts: Set<string>
  // Of those, hosts called at a data provider's database API path (an edge with dataApi).
  dataApiHosts: Set<string>
}

const underSuffix = (h: string, suffixes: readonly string[]): boolean => suffixes.some((s) => h === s || h.endsWith(`.${s}`))

// Whether traffic reached a store through an HTTP data client. Only a call that identifies the store counts: to the
// store's own host when it has one (a Neon or PlanetScale endpoint), or, with no host known, a call to the client's
// provider at its database API path (compat.json dataClientPaths). A provider's hosts also serve its auth, storage,
// queues and other databases, so a call to them alone never makes a store seen.
function httpStoreReached(store: DataStore, storeHost: string | undefined, input: DataInput): boolean {
  const via = store.via
  if (!via) return false
  const suffixes = dataClientHosts(via)
  if (!suffixes) return false
  if (storeHost) return input.hosts.has(storeHost.toLowerCase())
  if (!dataClientPaths(via)) return false
  return [...input.dataApiHosts].some((h) => underSuffix(h, suffixes))
}

// Why an unreached store wasn't seen, from what NEAT knows of its client. \`client-not-covered\` only where the
// instrumentation registry says the client is a gap; a client it doesn't list is \`unknown\`, never "not covered".
function whyUnreached(via: string | undefined, clients: Map<string, string | null>, tracedDrivers: number): DataStoreWhy {
  if (via !== undefined && (clients.get(via) ?? null) !== null) {
    const entry = resolveRegistry(via)
    if (!entry) return 'unknown'
    if (entry.coverage === 'gap') return 'client-not-covered'
    return 'not-reached'
  }
  // An ORM, or no client known: it goes through whatever driver the service has.
  return tracedDrivers > 0 ? 'not-reached' : 'unknown'
}

function withWhy(input: DataInput, explain: boolean): ServiceDataCoverage {
  const drafts = [...input.drafts.values()]
  // A client whose engine no store names yet stands for its store (`client:<package>`); one whose engine a store
  // names becomes that store's `via`. An ORM (no engine) adds nothing when a store is already known.
  for (const [pkg, engine] of [...input.clients.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const match = drafts.filter((d) => (engine ? d.store.engine === engine : true))
    if (match.length > 0) {
      for (const d of match) if (!d.store.via && (engine || !d.store.engine)) d.store.via = pkg
      continue
    }
    if (!engine && drafts.length > 0) continue
    drafts.push({ store: { id: `client:${pkg}`, name: pkg, ...(engine ? { engine } : {}), via: pkg }, observed: false, files: new Set() })
  }
  // A store reached through an HTTP client counts only when the call identifies it (httpStoreReached). A client-only
  // store of a driver counts as reached when traffic reached a store of its engine.
  for (const d of drafts) {
    if (d.observed) continue
    if (d.store.via && dataClientHosts(d.store.via)) {
      d.observed = httpStoreReached(d.store, d.host, input)
      continue
    }
    if (!d.store.id.startsWith('client:')) continue
    d.observed = drafts.some((o) => o.observed && !o.store.id.startsWith('client:') && (!d.store.engine || !o.store.engine || o.store.engine === d.store.engine))
  }
  const tracedDrivers = [...input.clients.entries()].filter(([pkg, engine]) => engine !== null && (clientTraced(pkg) || dataClientHosts(pkg) !== undefined)).length
  const declared: DataStore[] = drafts
    .map((d) => {
      const files = [...d.files].map((f) => f.replace(/^file:[^:]+:/, '')).sort()
      const store: DataStore = { ...d.store, ...(files.length > 0 ? { usedIn: { count: files.length, example: files[0] } } : {}) }
      if (!explain || d.observed) return store
      const why = whyUnreached(d.store.via, input.clients, tracedDrivers)
      return { ...store, why, ...(why === 'client-not-covered' && d.store.via ? { library: d.store.via } : {}) }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  const observed = drafts.filter((d) => d.observed).map((d) => d.store.id).sort()
  const state = declared.length === 0 ? 'none-declared' : observed.length === declared.length ? 'seen' : observed.length === 0 ? 'unseen' : 'partly-seen'
  return { declared, observed, state }
}
