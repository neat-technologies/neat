// Snapshot v13 → v14 (#2647): the history of a shared file moves to where ingest now keeps it.
//
// Until v13, an app that ran another workspace package's file left that history on a file of its own, keyed by the
// machine's path (`file:a:repo/packages/b/src/x.ts`). Ingest now lands it on the package's file (`file:b:src/x.ts`),
// with the app in each edge's id (`ranBy`). Without this step an older project would show the same call twice, with its
// counts split, and keep the false warning the long path caused.

import {
  EdgeType,
  NodeType,
  Provenance,
  inferredEdgeId,
  observedEdgeId,
  parseEdgeId,
  parseFileId,
  type ErrorEvent,
  type FileNode,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { packageRoot, workspaceFile, type WorkspacePackage } from './identity/workspace-file.js'
import { latencyPercentiles } from './latency-digest.js'

type Node = { key: string; attributes?: Record<string, unknown> }
type Edge = { key?: string; source: string; target: string; attributes?: Record<string, unknown> }

const earlier = (a?: string, b?: string): string | undefined => (a && b ? (a < b ? a : b) : undefined)
const sum = (a?: number, b?: number): number => (a ?? 0) + (b ?? 0)

/** Two runtime edges that turned out to be one: counts added, and everything else from the one seen last. */
export function mergeRuntimeEdges(a: GraphEdge, b: GraphEdge): GraphEdge {
  const [last, first] = (b.lastObserved ?? '') > (a.lastObserved ?? '') ? [b, a] : [a, b]
  const out: GraphEdge = { ...last }
  // Live if either is: the quiet one is the same call seen from an older deployment.
  const live = [last, first].find((e) => e.provenance === Provenance.OBSERVED)
  if (live) {
    out.provenance = live.provenance
    if (live.confidence !== undefined) out.confidence = live.confidence
  }
  // Absent means first seen at an unknown time, and it stays unknown.
  const since = earlier(a.firstObserved, b.firstObserved)
  if (since) out.firstObserved = since
  else delete out.firstObserved
  if (a.callCount !== undefined || b.callCount !== undefined) out.callCount = sum(a.callCount, b.callCount)
  const planes = [...new Set([...(a.observedVia ?? []), ...(b.observedVia ?? [])])].sort().slice(0, 16)
  if (planes.length > 0) out.observedVia = planes
  const s = last.signal
  const f = first.signal
  if (!s || !f) {
    if (s ?? f) out.signal = s ?? f
    return out
  }
  const failed = (f.lastErrorAt ?? '') > (s.lastErrorAt ?? '') ? f : s
  const hist = s.latencyHist || f.latencyHist ? { ...s.latencyHist } : undefined
  if (hist) for (const [bucket, n] of Object.entries(f.latencyHist ?? {})) hist[bucket] = sum(hist[bucket], n)
  const latencyMs = latencyPercentiles(hist)
  out.signal = {
    ...s,
    spanCount: sum(s.spanCount, f.spanCount),
    errorCount: sum(s.errorCount, f.errorCount),
    ...(hist ? { latencyHist: hist } : {}),
    ...(latencyMs ? { latencyMs } : {}),
    ...(failed.lastErrorAt !== undefined ? { lastErrorAt: failed.lastErrorAt } : {}),
    ...(failed.okSinceError !== undefined ? { okSinceError: failed.okSinceError } : {}),
    ...(failed.lastError ?? s.lastError ?? f.lastError ? { lastError: failed.lastError ?? s.lastError ?? f.lastError } : {}),
  }
  return out
}

/** Move that history in an exported graph, in place. Returns how many files were folded into another package's. */
export function moveSharedFileHistory(exported: unknown): number {
  const g = exported as { nodes?: Node[]; edges?: Edge[] }
  if (!Array.isArray(g?.nodes) || !Array.isArray(g.edges)) return 0
  const nodes = new Map(g.nodes.map((n) => [n.key, n]))
  const packages: (WorkspacePackage & { id: string })[] = []
  for (const n of g.nodes) {
    const a = n.attributes as GraphNode | undefined
    if (a?.type !== NodeType.ServiceNode) continue
    const repoPath = packageRoot(a.repoPath)
    if (repoPath) packages.push({ id: n.key, name: a.name, repoPath })
  }
  if (packages.length === 0) return 0
  const isStaticFile = (id: string): boolean => {
    const a = nodes.get(id)?.attributes
    return a?.type === NodeType.FileNode && a.discoveredVia !== 'otel'
  }

  // The service each observed-only file belongs to. A file with two, or with symbols of its own, is left as it is.
  const owner = new Map<string, string | null>()
  for (const e of g.edges) {
    if (e.attributes?.type !== EdgeType.CONTAINS) continue
    if (nodes.get(e.source)?.attributes?.type !== NodeType.ServiceNode) owner.set(e.source, null)
    else if (!owner.has(e.target)) owner.set(e.target, e.source)
    else if (owner.get(e.target) !== e.source) owner.set(e.target, null)
  }

  const moved = new Map<string, { to: string; path: string; ranBy: string }>()
  for (const n of g.nodes) {
    const a = n.attributes as GraphNode | undefined
    if (a?.type !== NodeType.FileNode || a.discoveredVia !== 'otel') continue
    const ranBy = owner.get(n.key)
    if (!ranBy) continue
    const root = (nodes.get(ranBy)?.attributes as { deployedRepoRoot?: string } | undefined)?.deployedRepoRoot
    const hit = workspaceFile(a.path, packages.filter((p) => p.id !== ranBy), isStaticFile, root)
    if (hit) moved.set(n.key, { to: hit.fileNodeId, path: hit.path, ranBy })
  }
  if (moved.size === 0) return 0

  const byId = new Map<string, Edge>()
  const edges: Edge[] = []
  const put = (id: string, a: GraphEdge, hadKey: boolean): void => {
    const present = byId.get(id)
    if (present) {
      const was = present.attributes as unknown as GraphEdge
      // A `ran` link says the same thing however often it is made.
      if (!was.ran) present.attributes = mergeRuntimeEdges(was, a) as unknown as Record<string, unknown>
      return
    }
    const edge: Edge = { ...(hadKey ? { key: id } : {}), source: a.source, target: a.target, attributes: a as unknown as Record<string, unknown> }
    byId.set(id, edge)
    edges.push(edge)
  }
  const touched: Edge[] = []
  for (const e of g.edges) {
    if (moved.has(e.source) || moved.has(e.target)) {
      touched.push(e)
      continue
    }
    edges.push(e)
    const id = (e.attributes?.id as string | undefined) ?? e.key
    if (id) byId.set(id, e)
  }
  for (const e of touched) {
    const from = moved.get(e.source)
    const to = moved.get(e.target)
    const old = e.attributes as unknown as GraphEdge
    const hadKey = e.key !== undefined
    const source = from?.to ?? e.source
    const target = to?.to ?? e.target
    if (to && old.type === EdgeType.CONTAINS && e.source === to.ranBy) {
      const id = observedEdgeId(source, target, EdgeType.CONTAINS)
      put(id, { id, source, target, type: EdgeType.CONTAINS, provenance: Provenance.OBSERVED, ran: true }, hadKey)
      continue
    }
    const oldId = old.id ?? e.key ?? ''
    const parsed = parseEdgeId(oldId)
    const ranBy = from?.ranBy ?? parsed?.ranBy
    let id: string
    if (parsed?.provenance === Provenance.OBSERVED) id = observedEdgeId(source, target, parsed.type, parsed.env, ranBy)
    else if (parsed?.provenance === Provenance.INFERRED) id = inferredEdgeId(source, target, parsed.type, parsed.env)
    else id = oldId.endsWith(`${e.source}->${e.target}`) ? `${oldId.slice(0, -`${e.source}->${e.target}`.length)}${source}->${target}` : oldId
    put(
      id,
      {
        ...old,
        id,
        source,
        target,
        ...(parsed?.provenance === Provenance.OBSERVED && ranBy ? { ranBy } : {}),
        ...(from && old.evidence?.file === parseFileId(e.source)?.relPath ? { evidence: { ...old.evidence, file: from.path } } : {}),
      },
      hadKey,
    )
  }

  for (const [oldId, { to, ranBy }] of moved) {
    const f = nodes.get(to)!.attributes as unknown as FileNode
    const ran = new Set(f.runtimeServices ?? [])
    if (ran.size < 64) ran.add(ranBy)
    f.runtimeServices = [...ran].sort()
    f.movedFrom = [...new Set([...(f.movedFrom ?? []), oldId])].sort().slice(0, MOVED_FROM_LIMIT)
  }
  g.nodes = g.nodes.filter((n) => !moved.has(n.key))
  g.edges = edges
  return moved.size
}

/** The most former ids a file keeps, as in FileNodeSchema. */
const MOVED_FROM_LIMIT = 256

// The incident ledger is append-only and isn't rewritten: a hosted project's belongs to another process. An incident
// recorded on a file that moved is read under the file's new id instead, by every reader (readErrorEvents).
const movedByLedger = new Map<string, ReadonlyMap<string, string>>()

/** Read `errorsPath` through the files `graph` took over. Called wherever a project's snapshot is loaded. */
export function followMovedFiles(graph: NeatGraph, errorsPath: string): void {
  const moved = new Map<string, string>()
  graph.forEachNode((id, a) => {
    if (a.type === NodeType.FileNode) for (const old of a.movedFrom ?? []) moved.set(old, id)
  })
  if (moved.size > 0) movedByLedger.set(errorsPath, moved)
  else movedByLedger.delete(errorsPath)
}

/** An incident as it reads now: on the file that took over the one it was recorded on, if any. */
export function onMovedFile(errorsPath: string, ev: ErrorEvent): ErrorEvent {
  const now = movedByLedger.get(errorsPath)?.get(ev.affectedNode)
  const path = now === undefined ? undefined : parseFileId(now)?.relPath
  if (now === undefined || path === undefined) return ev
  const was = parseFileId(ev.affectedNode)?.relPath
  const attributes = ev.attributes && Object.fromEntries(Object.entries(ev.attributes).map(([k, v]) => [k, CODE_PATH_KEYS.has(k) && v === was ? path : v]))
  return { ...ev, affectedNode: now, ...(attributes ? { attributes } : {}) }
}

const CODE_PATH_KEYS: ReadonlySet<string> = new Set(['code.filepath', 'code.file.path'])
