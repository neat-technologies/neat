// Paths that exist only in a framework's build output (neat#2674). Substrate-level: ingest uses the check, and the
// snapshot load uses the clean-up, on the serialized graph before it is imported.
import { EdgeType, NodeType, Provenance, inferredEdgeId, observedEdgeId, parseFileId, parseSymbolId, serviceId, type ErrorEvent } from '@neat.is/types'

// A path that exists only in a framework's build output, not in the source: Next.js's `.next/` (chunks such as
// `.next/server/chunks/ssr/_1kzb70-l7o_mw._.js`) and Vercel's `.vercel/output/` (neat#2674). Checked after source-map
// resolution, so a mapped chunk has already become its source file. Never a file node, an evidence file or a mismatch.
export function isBuildOutputPath(relPath: string): boolean {
  return /(?:^|\/)\.next\//.test(relPath) || /(?:^|\/)\.vercel\/output\//.test(relPath)
}

interface SerializedNode {
  key: string
  attributes?: Record<string, unknown>
}
interface SerializedEdge {
  key?: string
  source: string
  target: string
  attributes?: Record<string, unknown>
}

/**
 * Removes file nodes ingest made from a build-only path before neat#2674, with the symbols under them, from a
 * serialized graph as a snapshot is loaded, so an older snapshot stops showing chunks as files and stops reporting
 * mismatches from them. Only nodes ingest discovered (`discoveredVia: 'otel'`). What was seen through them isn't lost:
 * each of their runtime edges moves to the service that owned the file, merged into that service's own edge of the
 * same kind when there is one (counts added, the earliest first sighting and the latest last one kept), with the
 * chunk dropped from its evidence. Works on the exported arrays, like the snapshot migrations, so it changes no live
 * graph. Returns the graph to import and how many file nodes went.
 */
export function withoutBuildOutputFiles<T>(exported: T): { graph: T; dropped: number } {
  const src = exported as { nodes?: SerializedNode[]; edges?: SerializedEdge[] }
  if (!src || !Array.isArray(src.nodes) || !Array.isArray(src.edges)) return { graph: exported, dropped: 0 }
  const type = new Map(src.nodes.map((n) => [n.key, n.attributes?.type]))
  const files = new Set(
    src.nodes
      .filter((n) => {
        const a = n.attributes ?? {}
        if (a.type !== NodeType.FileNode || a.discoveredVia !== 'otel') return false
        const rel = typeof a.path === 'string' ? a.path : n.key.split(':').slice(2).join(':')
        return isBuildOutputPath(rel)
      })
      .map((n) => n.key),
  )
  if (files.size === 0) return { graph: exported, dropped: 0 }
  // Each chunk file's owning service, and the symbols under it, which go with it.
  const owner = new Map<string, string>()
  const gone = new Map<string, string | undefined>()
  for (const f of files) gone.set(f, undefined)
  for (const e of src.edges) {
    const a = e.attributes ?? {}
    if (a.type !== EdgeType.CONTAINS) continue
    if (files.has(e.target) && !a.ran && type.get(e.source) === NodeType.ServiceNode) owner.set(e.target, e.source)
    if (files.has(e.source) && type.get(e.target) === NodeType.SymbolNode) gone.set(e.target, e.source)
  }
  const ownerOf = (id: string): string | undefined => {
    const file = files.has(id) ? id : gone.get(id)
    return file ? owner.get(file) : undefined
  }
  const kept: SerializedEdge[] = []
  const byKey = new Map<string, SerializedEdge>()
  for (const e of src.edges) if (!gone.has(e.source) && !gone.has(e.target) && e.key) byKey.set(e.key, e)
  const moved: SerializedEdge[] = []
  for (const e of src.edges) {
    const touches = gone.has(e.source) || gone.has(e.target)
    if (!touches) {
      kept.push(e)
      continue
    }
    const a = e.attributes ?? {}
    if (a.type === EdgeType.CONTAINS) continue
    const source = gone.has(e.source) ? ownerOf(e.source) : e.source
    const target = gone.has(e.target) ? ownerOf(e.target) : e.target
    if (!source || !target || source === target) continue
    const env = typeof a.env === 'string' ? a.env : undefined
    const key = a.provenance === Provenance.INFERRED ? inferredEdgeId(source, target, String(a.type), env) : observedEdgeId(source, target, String(a.type), env)
    const { evidence, ...rest } = a as Record<string, unknown> & { evidence?: { file?: unknown } }
    const keepEvidence = evidence && !(typeof evidence.file === 'string' && isBuildOutputPath(evidence.file))
    const existing = byKey.get(key)
    if (!existing) {
      const edge: SerializedEdge = { key, source, target, attributes: { ...rest, ...(keepEvidence ? { evidence } : {}), id: key, source, target } }
      byKey.set(key, edge)
      moved.push(edge)
      continue
    }
    existing.attributes = mergeCounts(existing.attributes ?? {}, a)
  }
  const nodes = src.nodes.filter((n) => !gone.has(n.key))
  return { graph: { ...src, nodes, edges: [...kept, ...moved] } as T, dropped: files.size }
}

// One edge's record with another's folded in: counts added, the earliest first sighting and the latest last one.
function mergeCounts(cur: Record<string, unknown>, add: Record<string, unknown>): Record<string, unknown> {
  const out = { ...cur }
  if (typeof cur.callCount === 'number' || typeof add.callCount === 'number') out.callCount = (Number(cur.callCount) || 0) + (Number(add.callCount) || 0)
  const first = [cur.firstObserved, add.firstObserved].filter((x): x is string => typeof x === 'string').sort()[0]
  const last = [cur.lastObserved, add.lastObserved].filter((x): x is string => typeof x === 'string').sort().at(-1)
  if (first) out.firstObserved = first
  if (last) out.lastObserved = last
  const cs = cur.signal as Record<string, unknown> | undefined
  const as = add.signal as Record<string, unknown> | undefined
  if (cs || as) {
    const sig: Record<string, unknown> = { ...(as ?? {}), ...(cs ?? {}) }
    for (const k of Object.keys(as ?? {})) {
      if (typeof cs?.[k] === 'number' && typeof as?.[k] === 'number' && /count$/i.test(k)) sig[k] = (cs[k] as number) + (as[k] as number)
    }
    out.signal = sig
  }
  return out
}

/**
 * An incident recorded before neat#2674 against a build chunk (its affected node a chunk's file or symbol, or its
 * code path a chunk) reads as its service's: the chunk is never named as the file it failed in.
 */
export function withoutBuildOutputLocus(ev: ErrorEvent): ErrorEvent {
  const node = typeof ev.affectedNode === 'string' ? ev.affectedNode : ''
  const rel = parseFileId(node)?.relPath ?? parseSymbolId(node)?.relPath
  const chunkNode = rel !== undefined && isBuildOutputPath(rel)
  const e = ev as ErrorEvent & { codeFilepath?: string; codeLineno?: number }
  const chunkPath = typeof e.codeFilepath === 'string' && isBuildOutputPath(e.codeFilepath)
  if (!chunkNode && !chunkPath) return ev
  const { codeFilepath: _f, codeLineno: _l, ...rest } = e
  return { ...(chunkPath ? rest : e), ...(chunkNode && ev.service ? { affectedNode: serviceId(ev.service) } : {}) } as ErrorEvent
}
