import { ENV_UNKNOWN, EdgeType, NodeType, Provenance, type DatabaseNode, type FileNode, type FrontierNode, type GraphEdge, type GraphNode, type ServiceNode } from '@neat.is/types'
import { canonicalEngine, clientEngineOf, isSameTenantHost, isTenantHost, packageOwnsHost } from './compat.js'
import { standInEngine } from './identity/database.js'
import type { NeatGraph } from './graph.js'
import { edgeEnv } from './runtime-env.js'
import { resolveOwningService } from './traverse.js'

// What a service's code says it uses without saying where it is (divergence-query.md
// §5d-1, #2670): the clients and SDKs in its manifest, and the engine an ORM's schema
// or config names. Provider-neutral: which package means which engine or host is data
// in compat.json, read through compat.ts.

interface ServiceUse {
  packages: Set<string>
  // Engines the code names with no address: a client package, or a stand-in host.
  engines: Set<string>
  // Engines the code gives a real address for.
  addressed: Set<string>
  // Databases and provider hosts production reached from this service, now or before, with the environment.
  databases: Array<{ engine: string; host: string; env: string }>
  called: Array<{ host: string; env: string }>
}

/**
 * How the code's silence about an address bears on what production reached. With no `others`, the code
 * accounts for it: it says it uses this, and there is one. With some, it can't account for them all, and
 * NEAT can't tell which one it means.
 */
export interface Unaddressed {
  what: string
  others: string[]
}

export interface DeclaredUse {
  /** The code says `source` uses `target`, and not where `target` is. Null when it doesn't say so. */
  withoutAddress(source: string, target: string, env: string): Unaddressed | null
  /**
   * Production reached what `target` stands for from the same service, under another node: a stand-in
   * database by its engine, a provider's customer address by its host.
   */
  reachedElsewhere(source: string, target: string): boolean
}

/** Is this declared host one extraction made up for an unresolved url? */
export function isStandInHost(graph: NeatGraph, host: string): boolean {
  const engine = standInEngine(host)
  if (engine === undefined) return false
  return graph.someNode((_id, n) => n.type === NodeType.DatabaseNode && (n as DatabaseNode).host === host && canonicalEngine((n as DatabaseNode).engine) === engine)
}

export function declaredUse(graph: NeatGraph): DeclaredUse {
  const owners = new Map<string, string | null>()
  const ownerOf = (id: string): string | null => {
    let owner = owners.get(id)
    if (owner === undefined) {
      owner = resolveOwningService(graph, id)?.id ?? null
      owners.set(id, owner)
    }
    return owner
  }

  const byName = new Map<string, ServiceNode[]>()
  const uses = new Map<string, ServiceUse>()
  // The provider addresses any code in the project names: one service can name the address another calls.
  const named = new Set<string>()
  graph.forEachNode((id, attrs) => {
    if (attrs.type === NodeType.FileNode) for (const host of (attrs as FileNode).providerHosts ?? []) named.add(host)
    if (attrs.type !== NodeType.ServiceNode) return
    byName.set(attrs.name, [...(byName.get(attrs.name) ?? []), attrs])
    uses.set(id, { packages: new Set(), engines: new Set(), addressed: new Set(), databases: [], called: [] })
  })
  // A workspace package is a service node of its own, so its manifest is read the same way.
  const addPackages = (into: Set<string>, svc: ServiceNode): void => {
    for (const name of Object.keys(svc.dependencies ?? {})) {
      if (into.has(name)) continue
      into.add(name)
      for (const local of byName.get(name) ?? []) addPackages(into, local)
    }
  }
  for (const [id, use] of uses) {
    addPackages(use.packages, graph.getNodeAttributes(id) as ServiceNode)
    for (const pkg of use.packages) {
      const engine = clientEngineOf(pkg)
      if (engine) use.engines.add(engine)
    }
  }
  graph.forEachEdge((_id, e: GraphEdge) => {
    const target = graph.getNodeAttributes(e.target) as GraphNode
    if (target.type === NodeType.FrontierNode && e.type === EdgeType.CALLS && (e.provenance === Provenance.OBSERVED || e.provenance === Provenance.STALE)) {
      uses.get(ownerOf(e.source) ?? '')?.called.push({ host: (target as FrontierNode).host, env: edgeEnv(e) })
    }
    if (e.type !== EdgeType.CONNECTS_TO) return
    if (target.type !== NodeType.DatabaseNode) return
    const use = uses.get(ownerOf(e.source) ?? '')
    if (!use) return
    const engine = canonicalEngine(target.engine)
    if (e.provenance === Provenance.OBSERVED || e.provenance === Provenance.STALE) use.databases.push({ engine, host: target.host ?? target.id, env: edgeEnv(e) })
    else if (e.provenance === Provenance.EXTRACTED) {
      const standIn = target.host !== undefined && standInEngine(target.host) === engine
      ;(standIn ? use.engines : use.addressed).add(engine)
    }
  })

  const databaseAt = (id: string): DatabaseNode | undefined => {
    const n = graph.hasNode(id) ? (graph.getNodeAttributes(id) as GraphNode) : undefined
    return n?.type === NodeType.DatabaseNode ? n : undefined
  }
  // The other addresses seen in the same environment. Two of one customer (a pooled address and the
  // direct one) are one. Evidence that names no environment may be from any.
  const othersThan = (host: string, seen: ReadonlyArray<{ host: string; env: string }>, env: string): string[] => {
    const inEnv = seen.filter((s) => s.env === env || s.env === ENV_UNKNOWN || env === ENV_UNKNOWN)
    return [...new Set(inEnv.map((s) => s.host))].filter((h) => h !== host && !isSameTenantHost(h, host)).sort()
  }
  return {
    withoutAddress(source, target, env) {
      const use = uses.get(ownerOf(source) ?? '')
      if (!use || !graph.hasNode(target)) return null
      const db = databaseAt(target)
      if (db) {
        const engine = canonicalEngine(db.engine)
        if (!use.engines.has(engine) || use.addressed.has(engine)) return null
        return { what: `${engine} database`, others: othersThan(db.host ?? db.id, use.databases.filter((d) => d.engine === engine), env) }
      }
      const node = graph.getNodeAttributes(target) as GraphNode
      if (node.type !== NodeType.FrontierNode) return null
      const host = (node as FrontierNode).host
      for (const pkg of use.packages) {
        if (!packageOwnsHost(pkg, host)) continue
        const what = `${pkg} address`
        if (!isTenantHost(host)) return { what, others: [] }
        const given = [...named].filter((n) => packageOwnsHost(pkg, n))
        if (given.some((n) => isSameTenantHost(n, host))) return { what, others: [] }
        if (given.length > 0) continue
        return { what, others: othersThan(host, use.called.filter((c) => isTenantHost(c.host) && packageOwnsHost(pkg, c.host)), env) }
      }
      return null
    },
    reachedElsewhere(source, target) {
      const use = uses.get(ownerOf(source) ?? '')
      const node = graph.hasNode(target) ? (graph.getNodeAttributes(target) as GraphNode) : undefined
      if (use && node?.type === NodeType.InfraNode && isTenantHost(node.name)) {
        return use.called.some((c) => isSameTenantHost(node.name, c.host))
      }
      const db = databaseAt(target)
      if (!use || !db?.host) return false
      const engine = canonicalEngine(db.engine)
      return standInEngine(db.host) === engine && use.databases.some((d) => d.engine === engine)
    },
  }
}
