// Types for graph.mjs — the pure graph-diff and comment-rendering logic. The
// Action runs the .mjs directly; the daemon's pr-verdict route imports it, so
// the two render one verdict from one implementation.

export interface ActionGraph {
  nodes: Map<string, Record<string, unknown> & { type?: string; name?: string; path?: string }>
  edges: Array<{ key?: string; source: string; target: string; type?: string } & Record<string, unknown>>
}

export interface GraphDelta {
  routesAdded: string[]
  routesRemoved: string[]
  tablesAdded: string[]
  tablesRemoved: string[]
}

export interface ScanNode {
  id: string
  type?: string
  label: string
  change: 'removed' | 'changed'
}

export interface ObservedBreak extends ScanNode {
  dependentCount: number
  callCount: number
  inboundVolume?: number
  window?: string
  inboundLastObserved?: string
}

export interface RenderedComment {
  marker: string
  body: string
}

/** The fields of an evidence line (evidence-line.md) the verdict comment prints. */
export interface VerdictEvidence {
  env?: string
  /** The host's word that `env` is the project's production environment. Absent is not production. */
  production?: boolean
  productionEdges: number
  staticOnly: boolean
}

export type VerdictTier = 'red' | 'yellow' | 'green' | 'static-only' | 'unverified' | 'unread'

export const MARKER: string
export function loadGraph(path: string): ActionGraph
export function graphFromExport(raw: unknown): ActionGraph
export function diffGraphs(base: ActionGraph, head: ActionGraph): GraphDelta
export function serviceRoots(graph: ActionGraph): Map<string, string>
export function changedFileNodeIds(graph: ActionGraph, changedPaths: string[]): string[]
export function pathsUnderScan(changedPaths: string[], scanPath: string | undefined): string[]
export function changedNodeIds(base: ActionGraph | null, head: ActionGraph): string[]
export function formatDivergences(data: unknown, changedIds: string[]): string[]
export function observedBreakFrom(node: ScanNode, data: unknown): ObservedBreak | null
export function blastRadius(graph: ActionGraph, nodeId: string, maxDepth?: number): string[]
export function changedNodesForObservedScan(
  base: ActionGraph,
  head: ActionGraph,
  opts?: { limit?: number },
): ScanNode[]
export function renderComment(input: {
  graph: ActionGraph
  delta: GraphDelta
  changedFiles?: string[]
  divergences?: string[]
  connected?: boolean
}): RenderedComment
export function renderVerdict(input: {
  graph: ActionGraph
  delta: GraphDelta
  changedFiles?: string[]
  divergences?: string[]
  observedBreaks?: ObservedBreak[]
  tone?: 'loud' | 'professional'
  sniperDispatchUrl?: string
  graphDiffUrl?: string
  /** The evidence line the verdict was checked against. Absent is never read as static-only. */
  evidence?: VerdictEvidence
  /** Why `evidence` is absent, when known. */
  evidenceAbsent?: string
  /** What `evidence` counts: the PR's touched set (default) or the whole project. */
  evidenceScope?: 'pr' | 'project'
  /** Files on base or head that could not be read in full. With any, the comment names them and is never green. */
  unreadFiles?: string[]
}): RenderedComment & { tier: VerdictTier }
