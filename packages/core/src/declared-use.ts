import { EdgeType, NodeType, Provenance, type DatabaseNode, type FrontierNode, type GraphEdge, type GraphNode, type ServiceNode } from '@neat.is/types'
import { canonicalEngine, clientEngineOf, packageOwnsHost } from './compat.js'
import { standInEngine } from './identity/database.js'
import type { NeatGraph } from './graph.js'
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
  // Engines production reached from this service, now or before.
  reached: Set<string>
}

export interface DeclaredUse {
  /** The code says `source` uses `target`, and not where `target` is. */
  withoutAddress(source: string, target: string): boolean
  /** `target` is a stand-in database, and production reached a database of its engine from the same service. */
  standInReached(source: string, target: string): boolean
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
  graph.forEachNode((id, attrs) => {
    if (attrs.type !== NodeType.ServiceNode) return
    byName.set(attrs.name, [...(byName.get(attrs.name) ?? []), attrs])
    uses.set(id, { packages: new Set(), engines: new Set(), addressed: new Set(), reached: new Set() })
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
    if (e.type !== EdgeType.CONNECTS_TO) return
    const target = graph.getNodeAttributes(e.target) as GraphNode
    if (target.type !== NodeType.DatabaseNode) return
    const use = uses.get(ownerOf(e.source) ?? '')
    if (!use) return
    const engine = canonicalEngine(target.engine)
    if (e.provenance === Provenance.OBSERVED || e.provenance === Provenance.STALE) use.reached.add(engine)
    else if (e.provenance === Provenance.EXTRACTED) {
      const standIn = target.host !== undefined && standInEngine(target.host) === engine
      ;(standIn ? use.engines : use.addressed).add(engine)
    }
  })

  const databaseAt = (id: string): DatabaseNode | undefined => {
    const n = graph.hasNode(id) ? (graph.getNodeAttributes(id) as GraphNode) : undefined
    return n?.type === NodeType.DatabaseNode ? n : undefined
  }
  return {
    withoutAddress(source, target) {
      const use = uses.get(ownerOf(source) ?? '')
      if (!use || !graph.hasNode(target)) return false
      const db = databaseAt(target)
      if (db) {
        const engine = canonicalEngine(db.engine)
        return use.engines.has(engine) && !use.addressed.has(engine)
      }
      const node = graph.getNodeAttributes(target) as GraphNode
      if (node.type !== NodeType.FrontierNode) return false
      const host = (node as FrontierNode).host
      return [...use.packages].some((pkg) => packageOwnsHost(pkg, host))
    },
    standInReached(source, target) {
      const use = uses.get(ownerOf(source) ?? '')
      const db = databaseAt(target)
      if (!use || !db?.host) return false
      const engine = canonicalEngine(db.engine)
      return standInEngine(db.host) === engine && use.reached.has(engine)
    },
  }
}
