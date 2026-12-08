// Debug mode (#878): a machine-level switch for pilot testing, and the one log
// every recorder writes to while it is on.
//
// The switch is a flag file, `~/.neat/debug/enabled`, holding the time it was
// turned on. `NEAT_DEBUG_MODE=1` or `=0` overrides it for one process. While it
// is on, the daemon records each REST query it answers (debug-recorder.ts) and
// the search hook records each search it steers, one JSON line apiece, into
// `~/.neat/debug/events.ndjson`. `neat debug watch` and `neat debug report`
// read that log. When the switch is off nothing is written, and the daemon's
// check costs one cached stat every couple of seconds.
//
// The hook (packages/claude-skill/hooks/neat-search-nudge.mjs) is a standalone
// script and cannot import this module, so it repeats the two paths below. Keep
// them in step.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { appendLedgerRecords } from './ledger-write.js'

// ~/.neat, overridable via NEAT_HOME (matches registry.ts and hooks-cli.ts).
function neatHome(): string {
  const override = process.env.NEAT_HOME
  if (override && override.length > 0) return path.resolve(override)
  return path.join(os.homedir(), '.neat')
}

export function debugDir(): string {
  return path.join(neatHome(), 'debug')
}

export function debugFlagPath(): string {
  return path.join(debugDir(), 'enabled')
}

export function debugLogPath(): string {
  return path.join(debugDir(), 'events.ndjson')
}

export interface DebugState {
  on: boolean
  // When the flag was written. Absent when the env forces the mode, or the flag
  // predates this field.
  since?: string
  // What decided it: the env override, or the flag file.
  source: 'env' | 'flag'
}

export function readDebugState(env: NodeJS.ProcessEnv = process.env): DebugState {
  const forced = env.NEAT_DEBUG_MODE
  if (forced === '1') return { on: true, source: 'env' }
  if (forced === '0') return { on: false, source: 'env' }
  let raw: string
  try {
    raw = fs.readFileSync(debugFlagPath(), 'utf8')
  } catch {
    return { on: false, source: 'flag' }
  }
  try {
    const parsed = JSON.parse(raw) as { since?: unknown }
    if (typeof parsed.since === 'string') return { on: true, since: parsed.since, source: 'flag' }
  } catch {
    // A flag with unreadable contents still means on.
  }
  return { on: true, source: 'flag' }
}

// When `on` last ran. Kept after `off`, so a report read after the session
// still covers just that session.
function lastOnPath(): string {
  return path.join(debugDir(), 'last-on')
}

export function lastDebugOn(): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(lastOnPath(), 'utf8')) as { since?: unknown }
    return typeof parsed.since === 'string' ? parsed.since : undefined
  } catch {
    return undefined
  }
}

// Turn the switch on (writing the start time) or off (removing the flag). The
// log is kept either way, so a report can still be read after `off`.
export function setDebugMode(on: boolean, now: Date = new Date()): DebugState {
  const flag = debugFlagPath()
  if (on) {
    fs.mkdirSync(path.dirname(flag), { recursive: true })
    const since = now.toISOString()
    fs.writeFileSync(flag, JSON.stringify({ since }) + '\n')
    fs.writeFileSync(lastOnPath(), JSON.stringify({ since }) + '\n')
    return { on: true, since, source: 'flag' }
  }
  fs.rmSync(flag, { force: true })
  return { on: false, source: 'flag' }
}

// The daemon asks on every request, so the answer is held for a short while
// rather than stat'ing the flag each time. Turning the mode on or off reaches a
// running daemon within this window, with no restart.
const CACHE_MS = 2000
let cached: { on: boolean; at: number } | undefined

export function debugEnabledCached(nowMs: number = Date.now()): boolean {
  if (cached && nowMs - cached.at < CACHE_MS) return cached.on
  const on = readDebugState().on
  cached = { on, at: nowMs }
  return on
}

// Tests flip the flag between requests; this drops the held answer.
export function resetDebugCache(): void {
  cached = undefined
}

// One line in the log. `daemon` rows come from the REST recorder, `hook` rows
// from the search hook; both carry `ts` and `source`, the rest is per source.
export interface DaemonDebugRecord {
  ts: string
  source: 'daemon'
  project?: string
  // The `x-neat-client` header: `mcp` for the MCP server, `cli` for the CLI.
  // Absent for any other caller (the web console, curl, a script).
  client?: string
  method: string
  route: string
  path: string
  status: number
  ms: number
  // Blast radius size, when the answer carried one.
  totalAffected?: number
  // Length of each top-level array in the answer (results, events, ...), so an
  // empty answer is visible without storing the answer.
  counts?: Record<string, number>
  error?: string
}

export interface HookDebugRecord {
  ts: string
  source: 'hook'
  session: string
  tool: string
  // search: Grep/Glob or a grep-family Bash; ops: kubectl, curl, ...;
  // neat: a NEAT query (an mcp__neat__ tool or a Bash `neat <query>`).
  kind: 'search' | 'ops' | 'neat'
  // Whether the graph had been consulted earlier in the session.
  consulted: boolean
  // What the hook did: nudge, loud (debug-loud), incident (incident-loud note),
  // deny (gate or incident-loud block), quiet (nudge-once already spoke, or an
  // ops probe after the graph was consulted), none (a NEAT query, recorded only).
  action: 'nudge' | 'loud' | 'incident' | 'deny' | 'quiet' | 'none'
}

export type DebugRecord = DaemonDebugRecord | HookDebugRecord

export async function appendDebugRecord(record: DebugRecord): Promise<void> {
  await appendLedgerRecords(debugLogPath(), [record])
}

// Every parseable row, oldest first, optionally from `since` on. A missing log
// is an empty one; a line that does not parse is skipped.
export function readDebugRecords(opts: { since?: string; file?: string } = {}): DebugRecord[] {
  let raw: string
  try {
    raw = fs.readFileSync(opts.file ?? debugLogPath(), 'utf8')
  } catch {
    return []
  }
  const cutoff = opts.since ? Date.parse(opts.since) : NaN
  const out: DebugRecord[] = []
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!row || typeof row !== 'object') continue
    const r = row as { ts?: unknown; source?: unknown }
    if (typeof r.ts !== 'string' || (r.source !== 'daemon' && r.source !== 'hook')) continue
    if (Number.isFinite(cutoff) && Date.parse(r.ts) < cutoff) continue
    out.push(row as DebugRecord)
  }
  return out
}
