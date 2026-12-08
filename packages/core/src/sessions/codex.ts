import path from 'node:path'
import { scrubGitBranch, scrubSessionId, scrubTitle } from './scrub.js'
import type { FileTouch, ParsedSession, TouchAction } from './model.js'

// Parse Codex sessions as a graph source (ADR-287, agent-sessions.md §7). Codex
// keeps two stores and this adapter reads both:
//   - current: a SQLite store (~/.codex/thread_history_1.sqlite), table
//     `thread_items`, one row per item with `item_type` and an `item_json` blob.
//     File touches are `fileChange` items; titles come from `session_index.jsonl`.
//   - archived: ~/.codex/archived_sessions/rollout-*.jsonl, the older loose event
//     log, where an edit is an apply_patch `function_call` rather than a clean
//     `fileChange`.
//
// Like the Claude parser these functions are PURE over already-read input: they
// take decoded rows or file text and never touch the filesystem, so the read-time
// opt-in gate stays in the recorder. Every stored string passes the shared scrub
// (scrub.ts); Codex file paths are absolute, so a touch needs no cwd resolution.

// A fileChange `kind.type` maps to the action NEAT records. A delete still counts
// as a touch the session made; it resolves to no FileNode once the file is gone,
// so it falls out of the graph as a touch-outside rather than a dangling edge.
const ACTION_BY_CHANGE_KIND: Record<string, TouchAction> = {
  add: 'wrote',
  update: 'edited',
  delete: 'edited',
  move: 'edited',
}

// One row of the Codex `thread_items` table, as the reader hands it over. Only the
// fields the parse reads are named; `item_json` is the item as written, decoded per
// `item_type`.
export interface CodexThreadItem {
  thread_id: string
  rollout_ordinal: number
  created_at_ms: number
  item_type: string
  item_json: string
}

interface FileChangeItem {
  type: 'fileChange'
  changes?: Array<{
    path?: unknown
    kind?: { type?: unknown; move_path?: unknown }
  }>
}

const MESSAGE_ITEM_TYPES = new Set(['userMessage', 'agentMessage'])
/** The item types counted as messages, for a reader that counts them in SQL. */
export const CODEX_MESSAGE_ITEM_TYPES: readonly string[] = [...MESSAGE_ITEM_TYPES]

/**
 * What the reader takes from the thread store: one summary per thread (first and last
 * item time, message count, all computed in SQL) and the `fileChange` rows only. No
 * message body is ever read out of the store.
 */
export interface CodexThreadData {
  threads: Array<{ thread_id: string; first_ms: number | null; last_ms: number | null; message_count: number }>
  fileChanges: CodexThreadItem[]
}

/** The same summary built from whole rows, for a caller that already holds them. */
export function codexThreadDataFromItems(items: CodexThreadItem[]): CodexThreadData {
  const threads = new Map<string, CodexThreadData['threads'][number]>()
  for (const item of items) {
    const t = threads.get(item.thread_id) ?? { thread_id: item.thread_id, first_ms: null, last_ms: null, message_count: 0 }
    if (typeof item.created_at_ms === 'number' && Number.isFinite(item.created_at_ms)) {
      if (t.first_ms === null || item.created_at_ms < t.first_ms) t.first_ms = item.created_at_ms
      if (t.last_ms === null || item.created_at_ms > t.last_ms) t.last_ms = item.created_at_ms
    }
    if (MESSAGE_ITEM_TYPES.has(item.item_type)) t.message_count++
    threads.set(item.thread_id, t)
  }
  return { threads: [...threads.values()], fileChanges: items.filter((i) => i.item_type === 'fileChange') }
}

function addTouch(byPath: Map<string, Partial<Record<TouchAction, number>>>, absPath: string, action: TouchAction): void {
  if (!absPath || !path.isAbsolute(absPath)) return
  const counts = byPath.get(absPath) ?? {}
  counts[action] = (counts[action] ?? 0) + 1
  byPath.set(absPath, counts)
}

function touchesFromFileChange(item: FileChangeItem, byPath: Map<string, Partial<Record<TouchAction, number>>>): void {
  if (!Array.isArray(item.changes)) return
  for (const change of item.changes) {
    const action = typeof change?.kind?.type === 'string' ? ACTION_BY_CHANGE_KIND[change.kind.type] : undefined
    if (!action) continue
    if (typeof change.path === 'string') addTouch(byPath, change.path, action)
    // A move lands the content at move_path; record that file too.
    if (typeof change.kind?.move_path === 'string') addTouch(byPath, change.kind.move_path, action)
  }
}

// Build one session per thread from its `thread_items` rows. `titles` maps a
// thread id to its name (from session_index.jsonl); a thread with no recorded
// title keeps none. Rows may arrive in any order; they are read by
// `rollout_ordinal` so timestamps and counts do not depend on the query order.
export function parseCodexThreadItems(
  items: CodexThreadItem[],
  titles: ReadonlyMap<string, string> = new Map(),
): ParsedSession[] {
  return parseCodexThreadData(codexThreadDataFromItems(items), titles)
}

// One session per thread summary, its touches from that thread's `fileChange` rows,
// read in `rollout_ordinal` order.
export function parseCodexThreadData(
  data: CodexThreadData,
  titles: ReadonlyMap<string, string> = new Map(),
): ParsedSession[] {
  const changesByThread = new Map<string, CodexThreadItem[]>()
  for (const row of data.fileChanges) {
    if (row.item_type !== 'fileChange') continue
    const list = changesByThread.get(row.thread_id) ?? []
    list.push(row)
    changesByThread.set(row.thread_id, list)
  }

  const sessions: ParsedSession[] = []
  for (const thread of data.threads) {
    const threadId = thread.thread_id
    const rows = (changesByThread.get(threadId) ?? []).sort((a, b) => a.rollout_ordinal - b.rollout_ordinal)
    const byPath = new Map<string, Partial<Record<TouchAction, number>>>()
    for (const row of rows) {
      let parsed: FileChangeItem
      try {
        parsed = JSON.parse(row.item_json) as FileChangeItem
      } catch {
        continue
      }
      touchesFromFileChange(parsed, byPath)
    }
    const minMs = typeof thread.first_ms === 'number' && Number.isFinite(thread.first_ms) ? thread.first_ms : undefined
    const maxMs = typeof thread.last_ms === 'number' && Number.isFinite(thread.last_ms) ? thread.last_ms : undefined

    const sessionId = scrubSessionId(threadId)
    if (!sessionId) continue
    const title = titles.get(threadId)
    const touches: FileTouch[] = [...byPath].map(([absPath, counts]) => ({ absPath, counts }))
    sessions.push({
      agent: 'codex',
      sessionId,
      ...(title ? { title: scrubTitle(title) } : {}),
      ...(minMs !== undefined ? { startedAt: new Date(minMs).toISOString() } : {}),
      ...(maxMs !== undefined ? { endedAt: new Date(maxMs).toISOString() } : {}),
      messageCount: Number(thread.message_count) || 0,
      touches,
    })
  }
  return sessions
}

// The id → thread_name map from session_index.jsonl (one JSON object per line).
// A later line for the same id wins (the index appends on rename). Malformed lines
// are skipped.
export function parseCodexSessionIndex(content: string): Map<string, string> {
  const titles = new Map<string, string>()
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const o = JSON.parse(trimmed) as { id?: unknown; thread_name?: unknown }
      if (typeof o.id === 'string' && typeof o.thread_name === 'string' && o.thread_name) {
        titles.set(o.id, o.thread_name)
      }
    } catch {
      continue
    }
  }
  return titles
}

// ---- Archived rollout-*.jsonl (the older event-log format) -------------------

interface RolloutLine {
  type?: unknown
  payload?: unknown
  // session_meta carries the thread id, title, cwd and git branch on older rollouts.
  id?: unknown
  cwd?: unknown
  git_branch?: unknown
  timestamp?: unknown
}

// A Codex apply_patch call names its files in an argument blob. The archived
// rollout records the edit as a `function_call` (name apply_patch) rather than a
// structured fileChange, so the touched files are read from the patch header lines
// (`*** Update File: <path>`, `*** Add File: <path>`, `*** Delete File: <path>`),
// which carry the path relative to the session cwd.
const APPLY_PATCH_LINE = /^\*\*\*\s+(Add|Update|Delete)\s+File:\s+(.+?)\s*$/i
const APPLY_PATCH_ACTION: Record<string, TouchAction> = { add: 'wrote', update: 'edited', delete: 'edited' }

function touchesFromApplyPatch(patch: string, cwd: string | undefined, byPath: Map<string, Partial<Record<TouchAction, number>>>): void {
  for (const raw of patch.split('\n')) {
    const m = APPLY_PATCH_LINE.exec(raw)
    if (!m) continue
    const action = APPLY_PATCH_ACTION[m[1]!.toLowerCase()]
    const rel = m[2]!
    if (!action) continue
    const abs = path.isAbsolute(rel) ? rel : cwd ? path.resolve(cwd, rel) : undefined
    // A relative path with no session cwd is dropped rather than resolved against
    // the daemon's own directory, the same rule the Claude parser follows.
    if (abs) addTouch(byPath, abs, action)
  }
}

// Parse one archived rollout transcript into a session. The archived rollout is the
// OLDER Codex format; current sessions live in the SQLite store (parsed above). Its
// reliable signal is the session_meta line (id, title, cwd, git branch) and the
// timestamps. File touches are read best-effort from apply_patch function_calls,
// whose exact nesting varies by Codex version and is not verified against a current
// archive; when the shape differs the session still records, with no touches rather
// than wrong ones. Returns null when the file names no session.
export function parseCodexRollout(content: string, fallbackSessionId: string): ParsedSession | null {
  let rawId: string | undefined
  let title: string | undefined
  let cwd: string | undefined
  let gitBranch: string | undefined
  let minTs: string | undefined
  let maxTs: string | undefined
  let messageCount = 0
  const byPath = new Map<string, Partial<Record<TouchAction, number>>>()

  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let o: RolloutLine
    try {
      o = JSON.parse(trimmed) as RolloutLine
    } catch {
      continue
    }
    if (o === null || typeof o !== 'object') continue
    const payload = (o.payload && typeof o.payload === 'object' ? (o.payload as Record<string, unknown>) : o) as Record<string, unknown>

    if (o.type === 'session_meta' || payload.type === 'session_meta') {
      if (typeof payload.id === 'string' && !rawId) rawId = payload.id
      if (typeof payload.cwd === 'string' && !cwd) cwd = payload.cwd
      if (typeof payload.git_branch === 'string' && !gitBranch) gitBranch = payload.git_branch
      const name = payload.thread_name ?? payload.title
      if (typeof name === 'string' && name) title = name
    }
    if (typeof o.timestamp === 'string' && o.timestamp) {
      if (minTs === undefined || o.timestamp < minTs) minTs = o.timestamp
      if (maxTs === undefined || o.timestamp > maxTs) maxTs = o.timestamp
    }
    const itemType = payload.type ?? o.type
    if (itemType === 'message' || itemType === 'UserMessage' || itemType === 'input_text') messageCount++

    // apply_patch function_call: the touched files ride in the argument blob.
    if (itemType === 'function_call' && payload.name === 'apply_patch') {
      const args = payload.arguments
      if (typeof args === 'string') touchesFromApplyPatch(args, cwd, byPath)
    }
  }

  const sessionId = scrubSessionId(rawId || fallbackSessionId)
  if (!sessionId) return null
  const touches: FileTouch[] = [...byPath].map(([absPath, counts]) => ({ absPath, counts }))
  return {
    agent: 'codex',
    sessionId,
    ...(gitBranch ? { gitBranch: scrubGitBranch(gitBranch) } : {}),
    ...(title ? { title: scrubTitle(title) } : {}),
    ...(minTs ? { startedAt: minTs } : {}),
    ...(maxTs ? { endedAt: maxTs } : {}),
    messageCount,
    touches,
  }
}
