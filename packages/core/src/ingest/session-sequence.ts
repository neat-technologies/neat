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
// scrub runs on them. The salt lives in NEAT home, never beside the hashes it salts.

export const SESSION_ID_ATTRIBUTE = 'session.id'
/** At most this many rows per session. */
export const MAX_STEPS_PER_SESSION = 200
/** At most this many sessions per environment. At the cap a new session is refused; a held one is never evicted. */
export const MAX_SESSIONS_PER_ENV = 10_000
/** At most this many new sessions admitted per minute per environment. */
export const MAX_NEW_SESSIONS_PER_MINUTE = 60
/** Rows older than this go, and a session whose newest row is older frees its place. */
export const SESSION_LEDGER_AGE_MS = 7 * 24 * 60 * 60 * 1000

const WIRE_SPAN_KIND_SERVER = 2

/** New sessions refused, by which bound refused them. Shown with the mined flows. */
export interface RefusedSessions {
  rate: number
  cap: number
}

interface HeldSession {
  rows: number
  first: number
  last: number
}

interface EnvState {
  sessions: Map<string, HeldSession>
  minute: number
  admittedThisMinute: number
  refused: RefusedSessions
}

// Per ledger, per environment. Module state, because a daemon builds a fresh IngestContext for
// each span. Seeded from the ledger on a process's first row, so a restart keeps the sessions the
// ledger already holds.
const STATE = new Map<string, Promise<Map<string, EnvState>>>()
const SALTS = new Map<string, Promise<string>>()

function freshEnv(): EnvState {
  return { sessions: new Map(), minute: -1, admittedThisMinute: 0, refused: { rate: 0, cap: 0 } }
}

function ledgerState(ledger: string): Promise<Map<string, EnvState>> {
  let p = STATE.get(ledger)
  if (!p) {
    p = (async () => {
      const byEnv = new Map<string, EnvState>()
      for (const r of await readSessionLedger(ledger)) {
        let env = byEnv.get(r.env)
        if (!env) byEnv.set(r.env, (env = freshEnv()))
        const t = Date.parse(r.time)
        const held = env.sessions.get(r.session)
        if (held) {
          held.rows++
          held.first = Math.min(held.first, t)
          held.last = Math.max(held.last, t)
        } else env.sessions.set(r.session, { rows: 1, first: t, last: t })
      }
      return byEnv
    })()
    STATE.set(ledger, p)
  }
  return p
}

/** The new sessions refused for `env` since this process started. */
export async function refusedSessions(ledger: string, env: string): Promise<RefusedSessions> {
  const s = (await STATE.get(path.resolve(ledger)))?.get(env)
  return s ? { ...s.refused } : { rate: 0, cap: 0 }
}

/** Clear the in-memory admission state (tests). */
export function resetSessionLedgerState(): void {
  STATE.clear()
  SALTS.clear()
}

/** Wait until every row queued for `ledger` is written (tests, and a caller about to read it). */
export function flushSessionLedger(ledger: string): Promise<void> {
  return serialized(path.resolve(ledger), async () => undefined)
}

/** Where a project's session salt lives: NEAT home, keyed by project (recon-flows.md section 1). */
export function sessionSaltPath(neatHome: string, project: string): string {
  return path.join(neatHome, 'salts', `sessions.${project.replace(/[^A-Za-z0-9._-]/g, '_')}.salt`)
}

/**
 * The ledger's caps (recon-flows.md section 2) on a set of rows: rows within 7 days of `now`,
 * each session's latest 200, and per environment at most 10,000 sessions, the ones held longest
 * (earliest first row) kept, so a later burst never pushes out a session already held. Rows come
 * back in time order. The trim and the miner's read both use it.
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
    const lists = [...sessions.values()].map((l) => l.sort((a, b) => a.time.localeCompare(b.time)))
    lists.sort((a, b) => a[0]!.time.localeCompare(b[0]!.time) || a[0]!.session.localeCompare(b[0]!.session))
    for (const l of lists.slice(0, MAX_SESSIONS_PER_ENV)) kept.push(...l.slice(-MAX_STEPS_PER_SESSION))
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

/**
 * Rewrite the ledger within the caps, through a temp file and a rename so a crash leaves the old
 * ledger whole. Run from the reconciliation sweep, never on the ingest path. It waits its turn
 * in the ledger's queue, so no row appended meanwhile is lost; rows queued behind it wait, and
 * ingest does not. No ledger: nothing.
 */
export function trimSessionLedger(ledger: string, now = Date.now()): Promise<void> {
  const key = path.resolve(ledger)
  return serialized(key, async () => {
    const rows = await readSessionLedger(key)
    if (rows.length === 0) return
    const kept = boundSessionRows(rows, now)
    if (kept.length === rows.length) return
    const tmp = `${key}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await fs.writeFile(tmp, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length > 0 ? '\n' : ''), 'utf8')
    await fs.rename(tmp, key)
    // The held sessions follow the file: a session trimmed away frees its place.
    const byEnv = await STATE.get(key)
    if (byEnv) {
      const left = new Set(kept.map((r) => `${r.env}\u0000${r.session}`))
      for (const [env, s] of byEnv) for (const id of [...s.sessions.keys()]) if (!left.has(`${env}\u0000${id}`)) s.sessions.delete(id)
    }
  })
}

// The project's salt, in NEAT home, made once. The hash groups a session's requests and says
// nothing else.
function salt(file: string): Promise<string> {
  let p = SALTS.get(file)
  if (!p) {
    p = (async () => {
      try {
        return (await fs.readFile(file, 'utf8')).trim()
      } catch {
        const fresh = randomBytes(32).toString('hex')
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        await fs.writeFile(file, fresh + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' }).catch(() => undefined)
        return (await fs.readFile(file, 'utf8')).trim()
      }
    })()
    SALTS.set(file, p)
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
 * Record one served request with a session key. Without a ledger and a salt path, not a SERVER
 * span, no `session.id`, or no matched route: nothing. A session at its row cap, or a new session
 * past the per-minute rate or the session cap, adds no row. The row is queued, not awaited by
 * ingest: the returned promise settles once it's written, and never rejects.
 */
export function recordSessionStep(
  ctx: IngestContext,
  span: ParsedSpan,
  route: string | undefined,
  time: string,
  env: string,
): Promise<boolean> {
  const ledger = ctx.sessionsPath
  const saltFile = ctx.sessionSaltPath
  if (!ledger || !saltFile || !route || span.kind !== WIRE_SPAN_KIND_SERVER) return Promise.resolve(false)
  const raw = span.attributes[SESSION_ID_ATTRIBUTE]
  if (typeof raw !== 'string' || raw.length === 0) return Promise.resolve(false)
  const method = span.httpMethod?.toUpperCase()
  if (!method) return Promise.resolve(false)
  const now = ctx.now?.() ?? Date.now()
  const key = path.resolve(ledger)
  // One ledger's admissions, appends and trims run one at a time, in arrival order.
  return serialized(key, async () => {
    const session = createHash('sha256').update(`${await salt(saltFile)}\u0000${raw}`).digest('hex').slice(0, 32)
    const byEnv = await ledgerState(key)
    let state = byEnv.get(env)
    if (!state) byEnv.set(env, (state = freshEnv()))
    if (!admit(state, session, now)) return false
    const row: SessionStep = { session, method, route, statusClass: statusClass(span), time, env }
    await appendLedgerRecords(key, [row])
    return true
  }).catch((err: unknown) => {
    console.warn(`neat: session ledger ${ledger}: ${(err as Error).message}`)
    return false
  })
}

function admit(state: EnvState, session: string, now: number): boolean {
  const held = state.sessions.get(session)
  if (held) {
    if (held.rows >= MAX_STEPS_PER_SESSION) return false
    held.rows++
    held.last = now
    return true
  }
  const minute = Math.floor(now / 60_000)
  if (minute !== state.minute) {
    state.minute = minute
    state.admittedThisMinute = 0
  }
  if (state.admittedThisMinute >= MAX_NEW_SESSIONS_PER_MINUTE) {
    state.refused.rate++
    return false
  }
  if (state.sessions.size >= MAX_SESSIONS_PER_ENV) {
    // Only age frees a place: a session whose newest row is past 7 days.
    for (const [id, h] of state.sessions) if (now - h.last > SESSION_LEDGER_AGE_MS) state.sessions.delete(id)
    if (state.sessions.size >= MAX_SESSIONS_PER_ENV) {
      state.refused.cap++
      return false
    }
  }
  state.admittedThisMinute++
  state.sessions.set(session, { rows: 1, first: now, last: now })
  return true
}
