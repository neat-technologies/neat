import os from 'node:os'
import path from 'node:path'
import { promises as nodeFs } from 'node:fs'
import {
  NodeType,
  EdgeType,
  Provenance,
  agentSessionId,
  fileId,
  parseFileId,
  extractedEdgeId,
  confidenceForExtracted,
  type GraphEdge,
  type GraphNode,
  type AgentSessionNode,
} from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { markAgentSessionGraph } from '../persist.js'
import type { ParsedSession, ServiceDir, TouchAction } from './model.js'
import { sessionRecordingEnabled, sessionRetentionDays } from './config.js'
import { parseClaudeSession } from './claude.js'
import { listCodexSessions, type CodexFsDeps } from './codex-reader.js'
import { scrubParsedSession } from './scrub.js'

// Ingest agent sessions into the graph as a skipped layer (ADR-287,
// docs/contracts/agent-sessions.md). A session becomes one AgentSessionNode plus
// a `session ──TOUCHED──▶ file` edge for each file it touched that is already in
// the graph. A touch to a file extraction never saw creates no edge (it is
// counted on the node instead), so the layer never fabricates a FileNode
// (file-awareness.md). The layer is opt-in, scrubbed and local only, and like the
// dependency layer it sits outside every first-party query, so it moves no
// existing answer.

const TOUCH_ACTIONS: readonly TouchAction[] = ['read', 'edited', 'wrote']
const MS_PER_DAY = 86_400_000

const toPosix = (p: string): string => p.replace(/\\/g, '/')

// The FileNode id an absolute touched path resolves to, by nearest-service-wins
// (ADR-200): the deepest discovered service whose directory contains the path.
// Null when no service contains it (a file outside the scanned project).
export function resolveTouchToFileId(absPath: string, services: ServiceDir[]): string | null {
  let best: { name: string; rel: string; depth: number } | null = null
  for (const svc of services) {
    const rel = path.relative(svc.dir, absPath)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const depth = svc.dir.length
    if (!best || depth > best.depth) best = { name: svc.name, rel, depth }
  }
  return best ? fileId(best.name, toPosix(best.rel)) : null
}

// Add or refresh one session's node and its TOUCHED edges. Idempotent: the parse
// is recomputed from the whole transcript each run, so re-ingesting a session
// replaces its node and rebuilds its edges rather than double-counting.
//
// Every session passes the full scrub here, at the one place a session node is
// written (scrub.ts): its strings are scrubbed and its timestamps normalized and
// clamped to `now`, whatever the source already did. Returns the node id.
export function ingestSession(
  graph: NeatGraph,
  raw: ParsedSession,
  services: ServiceDir[],
  now: Date = new Date(),
): string {
  const session = scrubParsedSession(raw, now)
  // The graph now holds the session layer, so its saves keep the session file
  // (persist.ts) in step, including when every session later expires.
  markAgentSessionGraph(graph)
  const nodeId = agentSessionId(session.agent, session.sessionId)

  const resolved = new Map<string, Partial<Record<TouchAction, number>>>()
  let outside = 0
  for (const touch of session.touches) {
    const fid = resolveTouchToFileId(touch.absPath, services)
    if (fid && graph.hasNode(fid)) {
      const prev = resolved.get(fid) ?? {}
      for (const action of TOUCH_ACTIONS) {
        const n = touch.counts[action]
        if (n) prev[action] = (prev[action] ?? 0) + n
      }
      resolved.set(fid, prev)
    } else {
      outside++
    }
  }

  const node: AgentSessionNode = {
    id: nodeId,
    type: NodeType.AgentSessionNode,
    agent: session.agent,
    sessionId: session.sessionId,
    ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
    ...(session.title ? { title: session.title } : {}),
    ...(session.startedAt ? { startedAt: session.startedAt } : {}),
    ...(session.endedAt ? { endedAt: session.endedAt } : {}),
    ...(session.messageCount !== undefined ? { messageCount: session.messageCount } : {}),
    ...(outside > 0 ? { touchesOutsideGraph: outside } : {}),
  }

  if (graph.hasNode(nodeId)) {
    // Drop the session's existing edges before rebuilding, so a touch that is no
    // longer in the transcript leaves no stale edge behind.
    const stale: string[] = []
    graph.forEachOutEdge(nodeId, (key) => stale.push(key))
    for (const key of stale) graph.dropEdge(key)
    graph.replaceNodeAttributes(nodeId, node)
  } else {
    graph.addNode(nodeId, node)
  }

  for (const [fid, counts] of resolved) {
    const agentActions = TOUCH_ACTIONS.filter((a) => counts[a]).map((a) => ({ action: a, count: counts[a]! }))
    const total = agentActions.reduce((sum, x) => sum + x.count, 0)
    const relPath = parseFileId(fid)?.relPath ?? ''
    const key = extractedEdgeId(nodeId, fid, EdgeType.TOUCHED)
    const edge: GraphEdge = {
      id: key,
      source: nodeId,
      target: fid,
      type: EdgeType.TOUCHED,
      provenance: Provenance.EXTRACTED,
      confidence: confidenceForExtracted('structural'),
      callCount: total,
      evidence: { file: relPath, agentActions },
    }
    graph.addEdgeWithKey(key, nodeId, fid, edge)
  }
  return nodeId
}

// Drop session nodes whose last activity is older than the retention window.
// dropNode removes the node's edges with it. Returns how many were expired.
export function expireOldSessions(graph: NeatGraph, now: Date, retentionDays: number): number {
  const cutoff = new Date(now.getTime() - retentionDays * MS_PER_DAY).toISOString()
  const toDrop: string[] = []
  graph.forEachNode((id, attrs) => {
    const n = attrs as GraphNode
    if (n.type !== NodeType.AgentSessionNode) return
    const last = n.endedAt ?? n.startedAt
    if (last && last < cutoff) toDrop.push(id)
  })
  for (const id of toDrop) graph.dropNode(id)
  return toDrop.length
}

// The filesystem surface the ingest reads session transcripts through. Injectable
// so a test can prove the read-time gate (no call happens when recording is off)
// and drive ingestion from a fake home without a real ~/.claude.
export interface SessionFsDeps {
  readdir(p: string, opts: { withFileTypes: true }): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>>
  readFile(p: string, enc: 'utf8'): Promise<string>
}

const defaultFsDeps: SessionFsDeps = {
  readdir: (p, opts) => nodeFs.readdir(p, opts),
  readFile: (p, enc) => nodeFs.readFile(p, enc),
}

async function listClaudeSessionFiles(home: string, deps: SessionFsDeps): Promise<string[]> {
  const root = path.join(home, '.claude', 'projects')
  let slugs: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>
  try {
    slugs = await deps.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    const dir = path.join(root, slug.name)
    let entries: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>
    try {
      entries = await deps.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path.join(dir, entry.name))
    }
  }
  return out
}

export interface RecordOptions {
  services: ServiceDir[]
  enabled?: boolean
  env?: NodeJS.ProcessEnv
  home?: string
  now?: Date
  retentionDays?: number
  deps?: SessionFsDeps
  // The Codex reader's filesystem + SQLite deps, injected in tests. Defaults to the
  // real ~/.codex via node:sqlite (sessions/codex-reader.ts).
  codexDeps?: CodexFsDeps
}

export interface RecordResult {
  enabled: boolean
  read: boolean
  ingested: number
  expired: number
}

// The read-time entrypoint. It reads the enable flag FIRST and returns without
// touching the filesystem when recording is off (the opt-in gate), then reads the
// Claude Code transcripts and the Codex sessions under `home`, ingests those within
// the retention window, and expires any session node past it.
export async function recordAgentSessions(graph: NeatGraph, opts: RecordOptions): Promise<RecordResult> {
  const enabled = opts.enabled ?? sessionRecordingEnabled(opts.env)
  if (!enabled) return { enabled: false, read: false, ingested: 0, expired: 0 }

  const now = opts.now ?? new Date()
  const retentionDays = opts.retentionDays ?? sessionRetentionDays(opts.env)
  const home = opts.home ?? os.homedir()
  const deps = opts.deps ?? defaultFsDeps
  const cutoff = new Date(now.getTime() - retentionDays * MS_PER_DAY).toISOString()

  const files = await listClaudeSessionFiles(home, deps)
  let ingested = 0
  for (const file of files) {
    let content: string
    try {
      content = await deps.readFile(file, 'utf8')
    } catch {
      continue
    }
    const fallback = path.basename(file).replace(/\.jsonl$/, '')
    const session = parseClaudeSession(content, fallback)
    if (!session) continue
    const last = session.endedAt ?? session.startedAt
    if (last && last < cutoff) continue
    ingestSession(graph, session, opts.services, now)
    ingested++
  }

  // Codex sessions (ADR-287 §7): the current SQLite thread store and the archived
  // rollouts, read through the same retention cutoff. The reader hands back already
  // scrubbed ParsedSessions, so they ingest exactly like the Claude ones.
  for (const session of await listCodexSessions({ home, ...(opts.codexDeps ? { deps: opts.codexDeps } : {}) })) {
    const last = session.endedAt ?? session.startedAt
    if (last && last < cutoff) continue
    ingestSession(graph, session, opts.services, now)
    ingested++
  }

  const expired = expireOldSessions(graph, now, retentionDays)
  return { enabled: true, read: true, ingested, expired }
}
