import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { SessionStepSchema, type SessionStep } from '@neat.is/types'
import { appendLedgerRecords } from '../ledger-write.js'
import { serialized } from '../serial-queue.js'
import type { ParsedSpan } from '../otel.js'
import type { IngestContext } from './context.js'
import { httpResponseStatus } from './span.js'

// The sequence ledger (recon-flows.md section 2, neat#1984). A served request carrying the
// OTel `session.id` attribute, whose request matched a route, adds one row: the salted hash
// of the session id, the method, the route, the status class, the time and the environment.
// Nothing else from the span is stored. Rows go through the ledger writer, so the credential
// scrub runs on them.

export const SESSION_ID_ATTRIBUTE = 'session.id'
/** At most this many rows per session. */
export const MAX_STEPS_PER_SESSION = 200
/** At most this many sessions per environment; the oldest goes first. */
export const MAX_SESSIONS_PER_ENV = 10_000
/** At most this many new sessions admitted per minute per environment (a flood can't flush the ledger). */
export const MAX_NEW_SESSIONS_PER_MINUTE = 60
/** Rows older than this go. */
export const SESSION_LEDGER_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** The file is rewritten within the caps on this process's first append, and again every this many appends. */
export const SESSION_LEDGER_TRIM_EVERY = 10_000

const WIRE_SPAN_KIND_SERVER = 2

interface EnvState {
  /** Admitted sessions, oldest first (Map keeps insertion order), with their row counts. */
  sessions: Map<string, number>
  minute: number
  admittedThisMinute: number
  /** New sessions refused by the rate cap, shown with the mined flows. */
  dropped: number
}

// Per ledger, per environment. Module state, because a daemon builds a fresh IngestContext
// for each span. In memory only: after a restart the counts start again, and the miner
// re-applies every cap when it reads the ledger, so the ledger's effective size stays bounded.
const STATE = new Map<string, Map<string, EnvState>>()
const SALTS = new Map<string, Promise<string>>()
// Appends since the last trim, per ledger. Absent: not trimmed yet in this process.
const SINCE_TRIM = new Map<string, number>()

function envState(ledger: string, env: string): EnvState {
  let byEnv = STATE.get(ledger)
  if (!byEnv) STATE.set(ledger, (byEnv = new Map()))
  let s = byEnv.get(env)
  if (!s) byEnv.set(env, (s = { sessions: new Map(), minute: -1, admittedThisMinute: 0, dropped: 0 }))
  return s
}

/** How many new sessions the rate cap has refused for `env` since this process started. */
export function droppedSessions(ledger: string, env: string): number {
  return STATE.get(ledger)?.get(env)?.dropped ?? 0
}

/** Clear the in-memory admission state (tests). */
export function resetSessionLedgerState(): void {
  STATE.clear()
  SALTS.clear()
  SINCE_TRIM.clear()
}

/**
 * The ledger's caps (recon-flows.md section 2) on a set of rows, oldest dropped first: rows
 * within 7 days of `now`, each session's latest 200, and per environment the 10,000 sessions
 * seen most recently. Rows come back in time order. The trim and the miner's read both use it.
 */
export function boundSessionRows(rows: readonly SessionStep[], now: number): SessionStep[] {
  const byEnv = new Map<string, Map<string, SessionStep[]>>()
  for (const r of rows) {
    if (now - Date.parse(r.time) > SESSION_LEDGER_AGE_MS) continue
    let sessions = byEnv.get(r.env)
    if (!sessions) byEnv.set(r.env, (sessions = new Map()))
    const list = sessions.get(r.session) ?? []
    list.push(r)
    sessions.set(r.session, list)
  }
  const kept: SessionStep[] = []
  for (const sessions of byEnv.values()) {
    const lists = [...sessions.values()].map((l) => l.sort((a, b) => a.time.localeCompare(b.time)).slice(-MAX_STEPS_PER_SESSION))
    lists.sort((a, b) => b[b.length - 1]!.time.localeCompare(a[a.length - 1]!.time))
    for (const l of lists.slice(0, MAX_SESSIONS_PER_ENV)) kept.push(...l)
  }
  return kept.sort((a, b) => a.time.localeCompare(b.time))
}

/** The ledger's rows that parse; a line that doesn't is skipped. No ledger: none. */
export async function readSessionLedger(ledger: string): Promise<SessionStep[]> {
  let text: string
  try {
    text = await fs.readFile(ledger, 'utf8')
  } catch {
    return []
  }
  const rows: SessionStep[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = SessionStepSchema.safeParse(JSON.parse(line))
      if (parsed.success) rows.push(parsed.data)
    } catch {
      continue
    }
  }
  return rows
}

// Rewrite the ledger within the caps, through a temp file and a rename so a crash leaves
// the old ledger whole. Rows were scrubbed when written and carry no free text, so they go
// back as they are.
async function trimLedger(ledger: string, now: number): Promise<void> {
  const kept = boundSessionRows(await readSessionLedger(ledger), now)
  const tmp = `${ledger}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await fs.writeFile(tmp, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length > 0 ? '\n' : ''), 'utf8')
  await fs.rename(tmp, ledger)
}

// The project's salt, beside its ledger, made once. The hash groups a session's requests
// and says nothing else.
function salt(ledger: string): Promise<string> {
  let p = SALTS.get(ledger)
  if (!p) {
    const file = `${ledger}.salt`
    p = (async () => {
      try {
        return (await fs.readFile(file, 'utf8')).trim()
      } catch {
        const fresh = randomBytes(32).toString('hex')
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, fresh + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }).catch(() => undefined)
        return (await fs.readFile(file, 'utf8')).trim()
      }
    })()
    SALTS.set(ledger, p)
  }
  return p
}

function statusClass(span: ParsedSpan): SessionStep['statusClass'] {
  const status = httpResponseStatus(span)
  if (status === undefined) return span.statusCode === 2 ? '5xx' : '2xx'
  if (status >= 500) return '5xx'
  if (status >= 400) return '4xx'
  if (status >= 300) return '3xx'
  return '2xx'
}

/**
 * Record one served request with a session key. No ledger, not a SERVER span, no
 * `session.id`, or no matched route: nothing. A session past its row cap, or a new session
 * past the per-minute rate, adds no row.
 */
export function recordSessionStep(
  ctx: IngestContext,
  span: ParsedSpan,
  route: string | undefined,
  time: string,
  env: string,
): Promise<boolean> {
  const ledger = ctx.sessionsPath
  if (!ledger || !route || span.kind !== WIRE_SPAN_KIND_SERVER) return Promise.resolve(false)
  const raw = span.attributes[SESSION_ID_ATTRIBUTE]
  if (typeof raw !== 'string' || raw.length === 0) return Promise.resolve(false)
  const method = span.httpMethod?.toUpperCase()
  if (!method) return Promise.resolve(false)
  // One ledger's admissions, appends and trims run one at a time, so a trim never drops a
  // row appended while it read.
  return serialized(path.resolve(ledger), () => admit(ctx, ledger, span, raw, method, route, time, env))
}

async function admit(
  ctx: IngestContext,
  ledger: string,
  span: ParsedSpan,
  raw: string,
  method: string,
  route: string,
  time: string,
  env: string,
): Promise<boolean> {
  const session = createHash('sha256').update(`${await salt(ledger)}\u0000${raw}`).digest('hex').slice(0, 32)
  const state = envState(ledger, env)
  const count = state.sessions.get(session)
  if (count === undefined) {
    const minute = Math.floor((ctx.now?.() ?? Date.now()) / 60_000)
    if (minute !== state.minute) {
      state.minute = minute
      state.admittedThisMinute = 0
    }
    if (state.admittedThisMinute >= MAX_NEW_SESSIONS_PER_MINUTE) {
      state.dropped++
      return false
    }
    state.admittedThisMinute++
    state.sessions.set(session, 0)
    if (state.sessions.size > MAX_SESSIONS_PER_ENV) state.sessions.delete(state.sessions.keys().next().value!)
  } else if (count >= MAX_STEPS_PER_SESSION) {
    return false
  }
  state.sessions.set(session, (state.sessions.get(session) ?? 0) + 1)

  const row: SessionStep = { session, method, route, statusClass: statusClass(span), time, env }
  await appendLedgerRecords(ledger, [row])
  const since = SINCE_TRIM.get(ledger)
  if (since === undefined || since + 1 >= SESSION_LEDGER_TRIM_EVERY) {
    await trimLedger(ledger, ctx.now?.() ?? Date.now())
    SINCE_TRIM.set(ledger, 0)
  } else {
    SINCE_TRIM.set(ledger, since + 1)
  }
  return true
}
