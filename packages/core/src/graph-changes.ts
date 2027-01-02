import { isDependencyNodeId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from './graph.js'

// What a graph holds and what changed in it, as counts only (#2742). An operator who sees a count move after a
// restart reads from the daemon's log what was added and removed, by edge type and provenance, by node type, and for
// edges into a dependency by the package's name, at each moment it reports: after loading, after the start's reading,
// after each repository sync, and after a save that changed anything. No ids, paths, names of files or values.

export type Tally = Record<string, number>

export interface GraphHoldings {
  nodes: number
  edges: number
  /** Edges by `TYPE/PROVENANCE`. */
  edgesBy: Tally
}

export interface GraphChanges {
  edgesAdded: Tally
  edgesRemoved: Tally
  nodesAdded: Tally
  nodesRemoved: Tally
  /** Edges removed into a dependency, by `TYPE/PROVENANCE -> ecosystem:name` (no version). At most 10 named. */
  removedIntoPackages: Tally
  /**
   * Edges a step kept though it didn't produce them again, by why: their file couldn't be read, or the package's
   * version is uncertain (static-extraction, #2745). Told by the steps through `noteKept`.
   */
  kept: Tally
}

// Told by the steps that keep what they couldn't re-read; taken by the next report, whichever graph it is for.
let keptSinceReport: Tally = {}

/** A step kept `n` edges it didn't produce again, for `why` ("file unread", "version not certain"). */
export function noteKept(why: string, n: number): void {
  if (n > 0) bump(keptSinceReport, why, n)
}

const bump = (t: Tally, k: string, n = 1): void => {
  t[k] = (t[k] ?? 0) + n
}

const edgeKey = (e: Partial<GraphEdge> | undefined): string => `${e?.type ?? 'unknown'}/${e?.provenance ?? 'unknown'}`

/** A dependency id's ecosystem and name, without its version: `dep:npm:lodash@4.17.21` -> `npm:lodash`. */
function packageOf(target: string): string {
  const rest = target.replace(/^dep:/, '')
  const at = rest.lastIndexOf('@')
  return at > rest.indexOf(':') + 1 ? rest.slice(0, at) : rest
}

export function graphHoldings(graph: NeatGraph): GraphHoldings {
  const edgesBy: Tally = {}
  graph.forEachEdge((_id, attrs) => bump(edgesBy, edgeKey(attrs as GraphEdge)))
  return { nodes: graph.order, edges: graph.size, edgesBy }
}

/**
 * Counts what is added to and removed from `graph` from now on, through the graph's own events, so no step can
 * remove an edge unseen. `take()` answers the counts since the last take and starts again.
 */
export function trackGraphChanges(graph: NeatGraph): { take(): GraphChanges; stop(): void } {
  let c = empty()
  const onEdgeAdded = (p: { attributes?: GraphEdge }) => bump(c.edgesAdded, edgeKey(p.attributes))
  const onEdgeDropped = (p: { attributes?: GraphEdge; target?: string }) => {
    const k = edgeKey(p.attributes)
    bump(c.edgesRemoved, k)
    const target = p.target ?? p.attributes?.target
    if (target && isDependencyNodeId(target)) bump(c.removedIntoPackages, `${k} -> ${packageOf(target)}`)
  }
  const onNodeAdded = (p: { attributes?: GraphNode }) => bump(c.nodesAdded, String(p.attributes?.type ?? 'unknown'))
  const onNodeDropped = (p: { attributes?: GraphNode }) => bump(c.nodesRemoved, String(p.attributes?.type ?? 'unknown'))
  const events = graph as unknown as { on(e: string, f: (p: never) => void): void; off(e: string, f: (p: never) => void): void }
  events.on('edgeAdded', onEdgeAdded)
  events.on('edgeDropped', onEdgeDropped)
  events.on('nodeAdded', onNodeAdded)
  events.on('nodeDropped', onNodeDropped)
  return {
    take() {
      const out = { ...c, kept: keptSinceReport }
      keptSinceReport = {}
      c = empty()
      return out
    },
    stop() {
      events.off('edgeAdded', onEdgeAdded)
      events.off('edgeDropped', onEdgeDropped)
      events.off('nodeAdded', onNodeAdded)
      events.off('nodeDropped', onNodeDropped)
    },
  }
}

function empty(): GraphChanges {
  return { edgesAdded: {}, edgesRemoved: {}, nodesAdded: {}, nodesRemoved: {}, removedIntoPackages: {}, kept: {} }
}

export function isQuiet(c: GraphChanges): boolean {
  return [c.edgesAdded, c.edgesRemoved, c.nodesAdded, c.nodesRemoved, c.kept].every((t) => Object.keys(t).length === 0)
}

const show = (t: Tally, limit = 20): string => {
  const entries = Object.entries(t).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const shown = entries.slice(0, limit).map(([k, n]) => `${k}=${n}`).join(', ')
  return entries.length > limit ? `${shown}, and ${entries.length - limit} more` : shown || 'none'
}

/** One log line for a moment: what was added and removed since the last, and what the graph holds now. */
export function graphChangeLine(project: string, moment: string, c: GraphChanges | null, h: GraphHoldings): string {
  const held = `holds ${h.nodes} nodes, ${h.edges} edges (${show(h.edgesBy)})`
  if (!c) return `neatd: graph of "${project}" ${moment}: ${held}`
  const sum = (t: Tally) => Object.values(t).reduce((a, b) => a + b, 0)
  return (
    `neatd: graph of "${project}" ${moment}: edges added ${sum(c.edgesAdded)} (${show(c.edgesAdded)}), ` +
    `removed ${sum(c.edgesRemoved)} (${show(c.edgesRemoved)}); nodes added ${sum(c.nodesAdded)} (${show(c.nodesAdded)}), ` +
    `removed ${sum(c.nodesRemoved)} (${show(c.nodesRemoved)})` +
    (Object.keys(c.removedIntoPackages).length ? `; removed into packages: ${show(c.removedIntoPackages, 10)}` : '') +
    (Object.keys(c.kept).length ? `; kept though not produced again: ${show(c.kept)}` : '') +
    `; ${held}`
  )
}
