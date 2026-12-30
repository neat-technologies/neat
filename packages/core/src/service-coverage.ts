import { EdgeType, NodeType, Provenance, type DataStore, type DataStoreWhy, type FileNode, type GraphEdge, type ServiceDataCoverage, type ServiceNode, type ServiceCoverageEntry, type ServiceCoverageResult, ServiceCoverageResultSchema } from '@neat.is/types'
import { resolve as resolveRegistry } from '@neat.is/instrumentation-registry'
import { canonicalEngine, dataClientEngine } from './compat.js'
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
export function serviceCoverage(graph: NeatGraph, env: string, health: ExtractionHealthInput | undefined): ServiceCoverageResult {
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
        data: withWhy(data.get(id)!, t?.observed ?? false),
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
): Map<string, { drafts: Map<string, StoreDraft>; clients: Map<string, string | null> }> {
  const workspaceNames = new Set(services.map((s) => s.node.name))
  const out = new Map<string, { drafts: Map<string, StoreDraft>; clients: Map<string, string | null> }>()
  for (const { id } of services) out.set(id, { drafts: new Map(), clients: new Map() })
  const draft = (svc: string, storeId: string): StoreDraft => {
    const d = out.get(svc)!.drafts
    let x = d.get(storeId)
    if (!x) {
      const n = graph.getNodeAttributes(storeId) as { name?: string; engine?: string }
      const engine = n.engine ? canonicalEngine(n.engine) : undefined
      x = { store: { id: storeId, name: n.name ?? storeId, ...(engine ? { engine } : {}) }, observed: false, files: new Set() }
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
  // What traffic reached.
  for (const e of production) {
    if (!isDataStore(graph, e.target)) continue
    const svc = ownerOf(graph, e.source, owners)
    if (!svc || !out.has(svc)) continue
    draft(svc, e.target).observed = true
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

function withWhy(
  input: { drafts: Map<string, StoreDraft>; clients: Map<string, string | null> },
  serviceObserved: boolean,
): ServiceDataCoverage {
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
  // A client-only store counts as reached when traffic reached any store of its engine.
  for (const d of drafts) {
    if (!d.store.id.startsWith('client:') || d.observed) continue
    d.observed = drafts.some((o) => o.observed && !o.store.id.startsWith('client:') && (!d.store.engine || !o.store.engine || o.store.engine === d.store.engine))
  }
  const traced = [...input.clients.keys()].filter(clientTraced)
  const declared: DataStore[] = drafts
    .map((d) => {
      const files = [...d.files].map((f) => f.replace(/^file:[^:]+:/, '')).sort()
      const store: DataStore = { ...d.store, ...(files.length > 0 ? { usedIn: { count: files.length, example: files[0] } } : {}) }
      if (!serviceObserved || d.observed) return store
      let why: DataStoreWhy = 'unknown'
      let library: string | undefined
      const via = d.store.via
      // Only a driver (a client with an engine) can be uncovered; an ORM talks through its driver.
      const viaIsDriver = via !== undefined && (input.clients.get(via) ?? null) !== null
      if (via && viaIsDriver && !clientTraced(via)) {
        why = 'client-not-covered'
        library = via
      } else if (via || traced.length > 0) why = 'not-reached'
      return { ...store, why, ...(library ? { library } : {}) }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  const observed = drafts.filter((d) => d.observed).map((d) => d.store.id).sort()
  const state = declared.length === 0 ? 'none-declared' : observed.length === declared.length ? 'seen' : observed.length === 0 ? 'unseen' : 'partly-seen'
  return { declared, observed, state }
}
