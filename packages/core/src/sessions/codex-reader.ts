import os from 'node:os'
import path from 'node:path'
import { promises as nodeFs } from 'node:fs'
import type { ParsedSession } from './model.js'
import {
  CODEX_MESSAGE_ITEM_TYPES,
  parseCodexRollout,
  parseCodexSessionIndex,
  parseCodexThreadData,
  type CodexThreadData,
  type CodexThreadItem,
} from './codex.js'

// Read Codex sessions off this machine into ParsedSessions (ADR-287,
// agent-sessions.md §7). Combines the current SQLite thread store with the
// archived rollout-*.jsonl log, deduped so a session that exists in both is read
// once (the SQLite store wins, being the structured form). Every read is injectable
// so the recorder's opt-in gate and the tests drive it without a real ~/.codex.
//
// DEPENDENCY DECISION (open, flagged for the PR): the SQLite thread store is read
// through `node:sqlite`, a built-in (Node 22.5+), NOT a third-party dependency. On
// a runtime without it (Node 20, the current engine floor) the reader returns null
// for the SQLite source and falls back to the rollout archives, so the adapter
// degrades rather than failing. The alternatives are a native dep (better-sqlite3)
// or a wasm one (sql.js, which cannot see rows still in the -wal file); both are
// heavier and are the call to make in review.

export interface CodexFsDeps {
  readdir(p: string, opts: { withFileTypes: true }): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>>
  readFile(p: string, enc: 'utf8'): Promise<string>
  // Reads the per-thread summaries and the fileChange rows from a Codex SQLite db, or
  // null when SQLite is not readable on this runtime. Injectable so a test drives the
  // parse without a db.
  readThreadItems(dbPath: string): Promise<CodexThreadData | null>
}

// The minimal shape of node:sqlite the reader uses. node:sqlite is a built-in
// (Node 22.5+), but its own types may be absent from the repo's @types/node and it
// is missing entirely on Node 20, so it is loaded by a guarded dynamic import
// against this local shape rather than against its module types, and the specifier
// is held in a variable so the typechecker does not try to resolve the module.
interface NodeSqliteDatabase {
  prepare(sql: string): { all(...params: unknown[]): unknown[] }
  close(): void
}
interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDatabase
}

// The SQL the default reader runs. The recorder reads every 5 minutes, so it never
// pulls message bodies: per-thread times and message counts are aggregated in SQL, and
// item_json is read only for fileChange rows.
export const CODEX_THREAD_SUMMARY_SQL =
  `SELECT thread_id, MIN(created_at_ms) AS first_ms, MAX(created_at_ms) AS last_ms, ` +
  `SUM(CASE WHEN item_type IN (${CODEX_MESSAGE_ITEM_TYPES.map(() => '?').join(', ')}) THEN 1 ELSE 0 END) AS message_count ` +
  `FROM thread_items GROUP BY thread_id`
export const CODEX_FILE_CHANGES_SQL =
  "SELECT thread_id, rollout_ordinal, created_at_ms, item_type, item_json FROM thread_items WHERE item_type = 'fileChange'"

// The default thread-store reader: node:sqlite if the runtime has it, else null.
// Read-only, and it reads the summaries and the fileChange rows and nothing else.
export async function readThreadItemsViaNodeSqlite(dbPath: string): Promise<CodexThreadData | null> {
  const specifier = 'node:sqlite'
  // process.getBuiltinModule reaches a built-in without going through a bundler's
  // module resolution; the dynamic import covers a runtime that lacks it.
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule
  let mod: NodeSqliteModule | undefined
  try {
    mod = getBuiltin?.(specifier) as NodeSqliteModule | undefined
  } catch {
    mod = undefined
  }
  if (!mod) {
    try {
      mod = (await import(specifier)) as unknown as NodeSqliteModule
    } catch {
      return null // Node < 22.5: no built-in SQLite. Fall back to rollout archives.
    }
  }
  const db = new mod.DatabaseSync(dbPath, { readOnly: true })
  try {
    const threads = db.prepare(CODEX_THREAD_SUMMARY_SQL).all(...CODEX_MESSAGE_ITEM_TYPES) as unknown as CodexThreadData['threads']
    const fileChanges = db.prepare(CODEX_FILE_CHANGES_SQL).all() as unknown as CodexThreadItem[]
    return { threads, fileChanges }
  } finally {
    db.close()
  }
}

const defaultDeps: CodexFsDeps = {
  readdir: (p, opts) => nodeFs.readdir(p, opts),
  readFile: (p, enc) => nodeFs.readFile(p, enc),
  readThreadItems: readThreadItemsViaNodeSqlite,
}

async function readText(deps: CodexFsDeps, p: string): Promise<string | null> {
  try {
    return await deps.readFile(p, 'utf8')
  } catch {
    return null
  }
}

// The current SQLite thread stores under ~/.codex: thread_history_*.sqlite. Named
// by glob so a future rotation (thread_history_2.sqlite) is picked up.
async function threadDbPaths(codexDir: string, deps: CodexFsDeps): Promise<string[]> {
  let entries: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>
  try {
    entries = await deps.readdir(codexDir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((e) => e.isFile() && /^thread_history_\d+\.sqlite$/.test(e.name))
    .map((e) => path.join(codexDir, e.name))
}

export interface ListCodexOptions {
  home?: string
  deps?: CodexFsDeps
}

// All Codex sessions on this machine, from the SQLite store (current) and the
// archived rollout-*.jsonl (older). A session present in both is kept once, the
// SQLite form preferred. Returns [] when ~/.codex is absent or unreadable.
export async function listCodexSessions(opts: ListCodexOptions = {}): Promise<ParsedSession[]> {
  const home = opts.home ?? os.homedir()
  const deps = opts.deps ?? defaultDeps
  const codexDir = path.join(home, '.codex')

  const indexText = await readText(deps, path.join(codexDir, 'session_index.jsonl'))
  const titles = indexText ? parseCodexSessionIndex(indexText) : new Map<string, string>()

  const byId = new Map<string, ParsedSession>()

  // Current: SQLite thread store(s).
  for (const dbPath of await threadDbPaths(codexDir, deps)) {
    let data: CodexThreadData | null
    try {
      data = await deps.readThreadItems(dbPath)
    } catch {
      data = null
    }
    if (!data) continue
    for (const session of parseCodexThreadData(data, titles)) byId.set(session.sessionId, session)
  }

  // Archived: rollout-*.jsonl. Skip one whose session is already read from SQLite.
  const archivedDir = path.join(codexDir, 'archived_sessions')
  let archived: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>
  try {
    archived = await deps.readdir(archivedDir, { withFileTypes: true })
  } catch {
    archived = []
  }
  for (const entry of archived) {
    if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue
    const content = await readText(deps, path.join(archivedDir, entry.name))
    if (content === null) continue
    // Only used when the rollout's own session_meta names no id: take the trailing
    // UUID in the filename, else the whole basename.
    const base = entry.name.replace(/\.jsonl$/, '')
    const uuid = base.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
    const session = parseCodexRollout(content, uuid ? uuid[0] : base)
    if (session && !byId.has(session.sessionId)) byId.set(session.sessionId, session)
  }

  return [...byId.values()]
}
