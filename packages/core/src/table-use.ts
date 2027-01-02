import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { settlesQuietCall } from './runtime-env.js'
import { resolveOwningService } from './traverse.js'

// Which declared and observed edges to a SQL table are one access (divergence-query.md section 5c-2,
// #2691). An app that keeps its queries in a shared workspace package declares a table in the package's
// file and is observed calling it from its own, so the two edges start at different services. The
// declared edge carries the services whose running code reaches it (`evidence.reachedFrom`).

interface Call {
  service: string
  edge: GraphEdge
  live: boolean
}

/**
 * Whether the other half of a table edge, declared or observed, is on the graph too: `explained` when the
 * running code reaches the table, `unsure` when code names it and where the service starts isn't known.
 */
export function tableUse(graph: NeatGraph): (edge: GraphEdge) => 'explained' | 'unsure' | null {
  // Table -> the calls production makes or made to it, and the services whose code reaches a place that names it.
  const calls = new Map<string, Call[]>()
  const reaching = new Map<string, Set<string>>()
  const perhaps = new Map<string, Set<string>>()
  const add = (to: Map<string, Set<string>>, table: string, services: readonly string[] = []): void => {
    to.set(table, new Set([...(to.get(table) ?? []), ...services]))
  }
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CALLS) return
    const target = graph.getNodeAttributes(e.target) as GraphNode
    if (target.type !== NodeType.InfraNode || target.kind !== 'sql-table') return
    if (e.provenance === Provenance.EXTRACTED) {
      add(reaching, e.target, e.evidence?.reachedFrom)
      add(perhaps, e.target, e.evidence?.perhapsReachedFrom)
    }
    const live = e.provenance === Provenance.OBSERVED
    const owner = live || e.provenance === Provenance.STALE ? resolveOwningService(graph, e.source) : null
    if (owner) calls.set(e.target, [...(calls.get(e.target) ?? []), { service: owner.id, edge: e, live }])
  })

  return (edge) => {
    if (edge.type !== EdgeType.CALLS) return null
    if (edge.provenance === Provenance.EXTRACTED) {
      // When it can't be told, the finding on production's side says so, and one finding is enough.
      const from = new Set([...(edge.evidence?.reachedFrom ?? []), ...(edge.evidence?.perhapsReachedFrom ?? [])])
      const own = (calls.get(edge.target) ?? []).filter((c) => from.has(c.service))
      // A live call says nothing about another environment where the calls went quiet.
      const live = own.filter((c) => c.live)
      // A statement that only confirms says nothing until the table has been seen and gone quiet (section 5c-1).
      const said = live.length > 0 || edge.evidence?.confirmsOnly === true
      return said && own.every((c) => live.some((l) => settlesQuietCall(c.edge, l.edge))) ? 'explained' : null
    }
    // Traffic that went quiet doesn't take the table out of the code.
    const seen = edge.provenance === Provenance.OBSERVED || edge.provenance === Provenance.STALE
    const owner = seen ? resolveOwningService(graph, edge.source) : null
    if (owner === null) return null
    return reaching.get(edge.target)?.has(owner.id) ? 'explained' : perhaps.get(edge.target)?.has(owner.id) ? 'unsure' : null
  }
}

/** What the code says about one table's columns outside a schema (section 5c-1, #2716). */
export interface StatementColumns {
  /** Named by a statement the code of a service seen calling the table reaches. */
  named: Set<string>
  /** Named only where NEAT can't tell whether that code runs. */
  perhaps: Set<string>
  /** Written in one as a bare word that may be SQL's own. */
  words: Set<string>
  /** That code uses the table in a way that doesn't say which columns. */
  unread: boolean
}

/** Null when no such statement is known to run. With only ones that may, the finding on the table already says NEAT can't tell. */
export function statementColumns(graph: NeatGraph, table: string): StatementColumns | null {
  const into = graph.mapInEdges(table, (_id, attrs) => attrs as GraphEdge).filter((e) => e.type === EdgeType.CALLS)
  const callers = new Set<string>()
  for (const e of into) {
    if (e.provenance !== Provenance.OBSERVED && e.provenance !== Provenance.STALE) continue
    const owner = resolveOwningService(graph, e.source)
    if (owner) callers.add(owner.id)
  }
  const out: StatementColumns = { named: new Set(), perhaps: new Set(), words: new Set(), unread: false }
  let statements = false
  for (const e of into) {
    if (e.provenance !== Provenance.EXTRACTED) continue
    const runs = e.evidence?.reachedFrom?.some((s) => callers.has(s)) === true
    if (!runs && e.evidence?.perhapsReachedFrom?.some((s) => callers.has(s)) !== true) continue
    const isStatement = e.evidence?.confirmsOnly === true || e.evidence?.namedColumns !== undefined || e.evidence?.columnsUnread === true
    if (isStatement && runs) statements = true
    for (const c of e.evidence?.namedColumns ?? []) (runs ? out.named : out.perhaps).add(c)
    for (const c of e.evidence?.perhapsColumns ?? []) out.words.add(c)
    if (!isStatement || e.evidence?.columnsUnread) out.unread = true
  }
  return statements ? out : null
}
