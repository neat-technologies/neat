// Paths that exist only in a framework's build output (neat#2674). Substrate-level: ingest uses the check, and the
// snapshot load uses the clean-up, on the serialized graph before it is imported.
import { EdgeType, NodeType, Provenance, confidenceForObservedSignal, inferredEdgeId, observedEdgeId, parseFileId, parseSymbolId, serviceId, type ErrorEvent } from '@neat.is/types'
import { latencyPercentiles, type LatencyHistogram } from './latency-digest.js'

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
 * each of their runtime edges moves to the service that owned the file (its CONTAINS edge, else the service its id
 * names), merged into that service's own edge of the same kind when there is one, by the rules ingest uses. A chunk
 * whose service isn't in the graph is kept as it is. Calls between a chunk and its own service, or another chunk of
 * it, have nowhere to go in a graph with no self-edges. Works on the exported arrays, like the snapshot migrations, so
 * it changes no live graph. Returns the graph to import and how many file nodes went.
 */
export function withoutBuildOutputFiles<T>(exported: T): { graph: T; dropped: number } {
  const src = exported as { nodes?: SerializedNode[]; edges?: SerializedEdge[] }
  if (!src || !Array.isArray(src.nodes) || !Array.isArray(src.edges)) return { graph: exported, dropped: 0 }
  const type = new Map(src.nodes.map((n) => [n.key, n.attributes?.type]))
  const chunks = src.nodes
    .filter((n) => {
      const a = n.attributes ?? {}
      if (a.type !== NodeType.FileNode || a.discoveredVia !== 'otel') return false
      const rel = typeof a.path === 'string' ? a.path : parseFileId(n.key)?.relPath ?? ''
      return isBuildOutputPath(rel)
    })
    .map((n) => n.key)
  if (chunks.length === 0) return { graph: exported, dropped: 0 }
  // Each chunk file's owning service: its CONTAINS edge, else the service its id names, when that is in the graph.
  const owner = new Map<string, string>()
  for (const e of src.edges) {
    const a = e.attributes ?? {}
    if (a.type === EdgeType.CONTAINS && !a.ran && chunks.includes(e.target) && type.get(e.source) === NodeType.ServiceNode) owner.set(e.target, e.source)
  }
  for (const f of chunks) {
    if (owner.has(f)) continue
    const named = parseFileId(f)?.service
    if (named && type.get(serviceId(named)) === NodeType.ServiceNode) owner.set(f, serviceId(named))
  }
  // A chunk with no service to take its calls is kept, with what was seen through it.
  const files = new Set(chunks.filter((f) => owner.has(f)))
  if (files.size === 0) return { graph: exported, dropped: 0 }
  const gone = new Map<string, string>()
  for (const f of files) gone.set(f, f)
  for (const e of src.edges) {
    const a = e.attributes ?? {}
    if (a.type === EdgeType.CONTAINS && files.has(e.source) && type.get(e.target) === NodeType.SymbolNode) gone.set(e.target, e.source)
  }
  const ownerOf = (id: string): string => owner.get(gone.get(id)!)!
  const kept: SerializedEdge[] = []
  const byKey = new Map<string, SerializedEdge>()
  for (const e of src.edges) if (!gone.has(e.source) && !gone.has(e.target) && e.key) byKey.set(e.key, e)
  const moved: SerializedEdge[] = []
  for (const e of src.edges) {
    if (!gone.has(e.source) && !gone.has(e.target)) {
      kept.push(e)
      continue
    }
    const a = e.attributes ?? {}
    if (a.type === EdgeType.CONTAINS) continue
    const source = gone.has(e.source) ? ownerOf(e.source) : e.source
    const target = gone.has(e.target) ? ownerOf(e.target) : e.target
    if (source === target) continue
    const env = typeof a.env === 'string' ? a.env : undefined
    const key = a.provenance === Provenance.INFERRED ? inferredEdgeId(source, target, String(a.type), env) : observedEdgeId(source, target, String(a.type), env)
    const { evidence, ...rest } = a as Record<string, unknown> & { evidence?: { file?: unknown } }
    const keepEvidence = evidence && !(typeof evidence.file === 'string' && isBuildOutputPath(evidence.file))
    const grain = source.startsWith('file:') || source.startsWith('symbol:') ? 'file' : 'service'
    const movedAttrs: Record<string, unknown> = { ...rest, ...(keepEvidence ? { evidence } : {}), id: key, source, target, ...(rest.grain !== undefined ? { grain } : {}) }
    const existing = byKey.get(key)
    if (!existing) {
      const edge: SerializedEdge = { key, source, target, attributes: movedAttrs }
      byKey.set(key, edge)
      moved.push(edge)
      continue
    }
    existing.attributes = mergeEdgeRecords(existing.attributes ?? {}, movedAttrs)
  }
  const nodes = src.nodes.filter((n) => !gone.has(n.key))
  return { graph: { ...src, nodes, edges: [...kept, ...moved] } as T, dropped: files.size }
}

type Rec = Record<string, unknown>
const time = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : NaN)
const later = (x: unknown, y: unknown): unknown => (Number.isNaN(time(x)) ? y : Number.isNaN(time(y)) ? x : time(x) >= time(y) ? x : y)

/**
 * Two records of the same edge folded into one, by the rules ingest applies span by span (upsertObservedEdge): calls
 * and errors added, latency histograms added and percentiles worked out again, the most recent failure kept with its
 * exemplar and the good calls counted after it, the earlier first sighting only when both know theirs, the later last
 * one, live over STALE, confidence graded again, and the ways it was observed combined.
 */
export function mergeEdgeRecords(cur: Rec, add: Rec): Rec {
  const cs = (cur.signal as Rec | undefined) ?? {}
  const as = (add.signal as Rec | undefined) ?? {}
  const calls = (r: Rec, sig: Rec): number => Number(sig.spanCount ?? r.callCount ?? 0) || 0
  const spanCount = calls(cur, cs) + calls(add, as)
  const errorCount = (Number(cs.errorCount) || 0) + (Number(as.errorCount) || 0)
  const hist: Record<string, number> = {}
  for (const h of [cs.latencyHist, as.latencyHist]) {
    if (!h || typeof h !== 'object') continue
    for (const [k, v] of Object.entries(h as Record<string, number>)) hist[k] = (hist[k] ?? 0) + (Number(v) || 0)
  }
  const hasHist = Object.keys(hist).length > 0
  const latencyMs = (hasHist ? latencyPercentiles(hist as LatencyHistogram) : undefined) ?? (later(cur.lastObserved, add.lastObserved) === add.lastObserved ? as.latencyMs ?? cs.latencyMs : cs.latencyMs ?? as.latencyMs)
  // The most recent failure wins, with its own exemplar and the good calls seen after it on that record.
  const failed = [cs, as].filter((x) => typeof x.lastErrorAt === 'string')
  const last = failed.length === 0 ? undefined : failed.length === 1 ? failed[0]! : time(cs.lastErrorAt) >= time(as.lastErrorAt) ? cs : as
  const lastError = last?.lastError ?? (time(cs.lastErrorAt) >= time(as.lastErrorAt) ? cs.lastError ?? as.lastError : as.lastError ?? cs.lastError)
  const pair = [cs.pairCountedSince, as.pairCountedSince].filter((x): x is string => typeof x === 'string').sort()[0]
  const signal: Rec = {
    spanCount,
    errorCount,
    ...(cs.lastObservedAgeMs !== undefined || as.lastObservedAgeMs !== undefined
      ? { lastObservedAgeMs: Math.min(...[cs.lastObservedAgeMs, as.lastObservedAgeMs].filter((x): x is number => typeof x === 'number')) }
      : {}),
    ...(hasHist ? { latencyHist: hist } : {}),
    ...(latencyMs ? { latencyMs } : {}),
    ...(lastError ? { lastError } : {}),
    ...(last ? { lastErrorAt: last.lastErrorAt, okSinceError: Number(last.okSinceError) || 0 } : {}),
    ...(pair ? { pairCountedSince: pair } : {}),
  }
  const live = cur.provenance === Provenance.OBSERVED || add.provenance === Provenance.OBSERVED
  const firsts = [cur.firstObserved, add.firstObserved]
  const out: Rec = {
    ...cur,
    callCount: spanCount,
    signal,
    lastObserved: later(cur.lastObserved, add.lastObserved),
    provenance: live ? Provenance.OBSERVED : cur.provenance,
  }
  if (firsts.every((x) => typeof x === 'string')) out.firstObserved = (firsts as string[]).sort()[0]
  else delete out.firstObserved
  if (live) out.confidence = confidenceForObservedSignal(signal as Parameters<typeof confidenceForObservedSignal>[0])
  const via = [...new Set([...((cur.observedVia as string[] | undefined) ?? []), ...((add.observedVia as string[] | undefined) ?? [])])]
  if (via.length > 0) out.observedVia = via.slice(0, 16)
  return out
}

// The span attributes that name a call site, in both OpenTelemetry generations.
const CODE_ATTRS = ['code.file.path', 'code.filepath', 'code.line.number', 'code.lineno', 'code.function.name', 'code.function', 'code.column.number', 'code.column']

/** Attributes with a build chunk's call site taken out: a chunk is never the place an incident says to look (neat#2674). */
export function withoutBuildOutputCodeAttrs<A extends Record<string, unknown> | undefined>(attrs: A): A {
  if (!attrs) return attrs
  const file = attrs['code.file.path'] ?? attrs['code.filepath']
  if (typeof file !== 'string' || !isBuildOutputPath(file.replace(/^file:\/\//, ''))) return attrs
  const out: Record<string, unknown> = { ...attrs }
  for (const k of CODE_ATTRS) delete out[k]
  return out as A
}

/**
 * An incident recorded before neat#2674 against a build chunk (its affected node a chunk's file or symbol, or its
 * call site a chunk) reads as its service's, the service named in the chunk's own id, which is the graph's: the chunk
 * is never named as the file it failed in.
 */
export function withoutBuildOutputLocus(ev: ErrorEvent): ErrorEvent {
  const node = typeof ev.affectedNode === 'string' ? ev.affectedNode : ''
  const parsed = parseFileId(node) ?? parseSymbolId(node)
  const chunkNode = parsed !== null && parsed !== undefined && isBuildOutputPath(parsed.relPath)
  const e = ev as ErrorEvent & { codeFilepath?: string; codeLineno?: number; attributes?: Record<string, unknown> }
  const chunkPath = typeof e.codeFilepath === 'string' && isBuildOutputPath(e.codeFilepath)
  const attributes = withoutBuildOutputCodeAttrs(e.attributes)
  if (!chunkNode && !chunkPath && attributes === e.attributes) return ev
  const { codeFilepath: _f, codeLineno: _l, ...rest } = e
  return {
    ...(chunkPath ? rest : e),
    ...(attributes !== e.attributes ? { attributes } : {}),
    ...(chunkNode && parsed ? { affectedNode: serviceId(parsed.service) } : {}),
  } as ErrorEvent
}
