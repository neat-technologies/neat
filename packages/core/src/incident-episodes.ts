import {
  INCIDENT_EPISODE_REASON_SIDE,
  Provenance,
  serviceId,
  type ErrorEvent,
  type GraphEdge,
  type IncidentEpisode,
  type IncidentEpisodeEdge,
  type IncidentEpisodeReason,
  type IncidentEpisodes,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { isRecoveredK8sIncident } from './incident-lead.js'

// Incident episodes and their mitigation state (ADR-317, incident-mitigation.md).
// Pure: read from the ledger and the live graph, nothing written. An incident is
// mitigated when the system shows it works again, never because a fix merged.

/** K: healthy spans every failing edge needs since its last failure. */
export const MITIGATION_MIN_HEALTHY_SPANS = 10
/** H: time with no new failure before an episode can be anything but open. */
export const MITIGATION_QUIET_MS = 10 * 60_000
/** A failure on the same key within this window joins, or reopens, its episode. */
export const EPISODE_REOPEN_MS = 60 * 60_000
export const EPISODES_DEFAULT_LIMIT = 100
export const EPISODES_MAX_LIMIT = 500

export interface EpisodeOptions {
  now?: number
  limit?: number
  minHealthySpans?: number
  quietMs?: number
  reopenMs?: number
}

// The connector path writes its rows with traceId, spanId and id all equal
// (ingest/error-events.ts); a span row carries the span's own ids.
export function isConnectorRow(ev: ErrorEvent): boolean {
  return ev.traceId === ev.id && ev.spanId === ev.id
}

function failureKey(ev: ErrorEvent): string {
  return `${ev.affectedNode}\u0000${ev.dependencyNode ?? ''}`
}

function endMs(ev: ErrorEvent): number {
  const last = ev.lastTimestamp ? Date.parse(ev.lastTimestamp) : NaN
  const at = Date.parse(ev.timestamp)
  return Number.isFinite(last) && last > at ? last : at
}

/** Group ledger rows into episodes: a shared trace, or the same failure key within the reopen window. */
export function groupEpisodes(events: readonly ErrorEvent[], reopenMs = EPISODE_REOPEN_MS): ErrorEvent[][] {
  const order = events
    .map((ev, i) => ({ ev, i, t: Date.parse(ev.timestamp) }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t || a.i - b.i)
  const parent = order.map((_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!
      x = parent[x]!
    }
    return x
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }
  const byTrace = new Map<string, number>()
  const lastByKey = new Map<string, { idx: number; end: number }>()
  order.forEach((r, idx) => {
    const trace = byTrace.get(r.ev.traceId)
    if (trace === undefined) byTrace.set(r.ev.traceId, idx)
    else union(trace, idx)
    const key = failureKey(r.ev)
    const prev = lastByKey.get(key)
    if (prev && r.t - prev.end <= reopenMs) union(prev.idx, idx)
    const end = endMs(r.ev)
    lastByKey.set(key, { idx, end: prev && prev.end > end && r.t - prev.end <= reopenMs ? prev.end : end })
  })
  const groups = new Map<number, ErrorEvent[]>()
  order.forEach((r, idx) => {
    const root = find(idx)
    const g = groups.get(root)
    if (g) g.push(r.ev)
    else groups.set(root, [r.ev])
  })
  return [...groups.values()]
}

// The OBSERVED edges that touch the episode's nodes and last failed inside it.
function evidenceEdges(graph: NeatGraph, nodes: Set<string>, firstMs: number, lastMs: number): IncidentEpisodeEdge[] {
  const seen = new Map<string, IncidentEpisodeEdge>()
  for (const node of nodes) {
    if (!graph.hasNode(node)) continue
    graph.forEachEdge(node, (id, attrs) => {
      if (seen.has(id)) return
      const edge = attrs as GraphEdge
      if (edge.provenance !== Provenance.OBSERVED) return
      const at = edge.signal?.lastErrorAt
      if (!at) return
      const ms = Date.parse(at)
      if (!Number.isFinite(ms) || ms < firstMs || ms > lastMs) return
      seen.set(id, {
        id,
        okSinceError: edge.signal?.okSinceError ?? 0,
        lastErrorAt: at,
        ...(edge.lastObserved ? { lastObserved: edge.lastObserved } : {}),
      })
    })
  }
  return [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function unconfirmed(reason: IncidentEpisodeReason): Pick<IncidentEpisode, 'state' | 'reason' | 'side'> {
  return { state: 'unconfirmed', reason, side: INCIDENT_EPISODE_REASON_SIDE[reason] }
}

export function incidentEpisodes(
  graph: NeatGraph,
  events: readonly ErrorEvent[],
  options: EpisodeOptions = {},
): IncidentEpisodes {
  const now = options.now ?? Date.now()
  const minHealthySpans = options.minHealthySpans ?? MITIGATION_MIN_HEALTHY_SPANS
  const quietMs = options.quietMs ?? MITIGATION_QUIET_MS
  const reopenMs = options.reopenMs ?? EPISODE_REOPEN_MS
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? EPISODES_DEFAULT_LIMIT)), EPISODES_MAX_LIMIT)

  const episodes: IncidentEpisode[] = []
  for (const rows of groupEpisodes(events, reopenMs)) {
    const first = rows[0]!
    const firstMs = Date.parse(first.timestamp)
    const lastMs = Math.max(...rows.map(endMs))
    const nodes = new Set<string>()
    const services = new Set<string>()
    const serviceNodes = new Set<string>()
    for (const r of rows) {
      nodes.add(r.affectedNode)
      if (r.dependencyNode) nodes.add(r.dependencyNode)
      services.add(r.service)
      // The service's node, and the env-keyed one an OTel-only service has (ADR-280).
      serviceNodes.add(serviceId(r.service))
      if (r.env) serviceNodes.add(serviceId(r.service, r.env))
    }
    const quiet = Math.max(0, now - lastMs)
    const connector = rows.every(isConnectorRow)
    let edges: IncidentEpisodeEdge[] = []
    let ready: boolean | undefined
    let verdict: Pick<IncidentEpisode, 'state' | 'reason' | 'side'>

    if (connector) {
      const k8s = rows.filter((r) => r.errorType === 'k8s-deploy-failure')
      if (k8s.length === rows.length) {
        ready = k8s.every((r) => isRecoveredK8sIncident(graph, r))
        verdict = { state: ready ? 'mitigated' : 'open' }
      } else {
        verdict = quiet < quietMs ? { state: 'open' } : unconfirmed('connector-cannot-confirm')
      }
    } else {
      const touched = new Set([...nodes, ...serviceNodes])
      edges = evidenceEdges(graph, touched, firstMs, lastMs)
      if (quiet < quietMs) verdict = { state: 'open' }
      else if (edges.length === 0) verdict = unconfirmed('no-runtime-evidence')
      else if (edges.every((e) => e.okSinceError >= minHealthySpans)) verdict = { state: 'mitigated' }
      else verdict = unconfirmed('quiet')
    }

    episodes.push({
      id: first.id,
      firstAt: first.timestamp,
      lastAt: new Date(lastMs).toISOString(),
      rows: rows.length,
      rowIds: rows.slice(0, 20).map((r) => r.id),
      source: connector ? 'connector' : 'spans',
      nodes: [...nodes].sort(),
      services: [...services].sort(),
      ...verdict,
      evidence: { quietMs: quiet, edges, ...(ready !== undefined ? { ready } : {}) },
    })
  }
  episodes.sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt) || (a.id < b.id ? -1 : 1))
  return {
    thresholds: { minHealthySpans, quietMs, reopenMs },
    total: episodes.length,
    episodes: episodes.slice(0, limit),
  }
}
