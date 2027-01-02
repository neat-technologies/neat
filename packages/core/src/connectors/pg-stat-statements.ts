// What the pg_stat_statements readers (Neon, Supabase) share: how a read that found nothing is told apart from a
// healthy one (connectors.md §8, #2637). A poll that connects and reads nothing it can count isn't healthy, and its
// warning says why.

// The text Postgres shows for another role's statement when the reading role lacks pg_read_all_stats. Its queryid is
// null too, so nothing about the statement can be attributed. The readers select these rows on purpose, to count them.
export const HIDDEN_STATEMENT_TEXT = '<insufficient privilege>'

// The where-clause term that picks the hidden rows. Readers count them in one aggregate row of their own, marked
// `hidden_count` with the count in `calls`, outside the limit on the statements they read.
export const HIDDEN_STATEMENT_TERM = `query = '${HIDDEN_STATEMENT_TEXT}'`

export interface StatementRowLike {
  query?: unknown
  calls?: unknown
  own_login?: unknown
  own_app?: unknown
  hidden_count?: unknown
  // The database's clock, as epoch seconds, on every row (STATEMENT_CLOCK_COLUMNS).
  stats_since?: unknown
  read_at?: unknown
  stats_reset?: unknown
}

// The columns every reader adds to each row so a poll can tell new calls from old ones (#2637), all as epoch seconds
// on the database's own clock:
// - `stats_since`: when this statement's counters started (Postgres 17 and later; null before). Read through
//   to_jsonb so the same query runs on older versions, which don't have the column.
// - `read_at`: when this read ran.
// - `stats_reset`: when pg_stat_statements was last reset (pg_stat_statements_info, Postgres 14 and later; both
//   readers' providers run 14 or later).
export function statementClockColumns(alias: string | null): string {
  const since = alias === null ? 'null::float8' : `extract(epoch from (to_jsonb(${alias})->>'stats_since')::timestamptz)::float8`
  return `${since} as stats_since,
    extract(epoch from statement_timestamp())::float8 as read_at,
    (select extract(epoch from stats_reset)::float8 from pg_stat_statements_info) as stats_reset`
}

export interface StatementRead<T> {
  // Rows to diff: text the role can read, run by a login other than NEAT's.
  visible: T[]
  // Rows whose text the role can't read.
  hidden: number
  // The app's statements run under NEAT's own login, which the reader skips so it never counts its own polling.
  ownLogin: number
}

/** Splits a read into what can be diffed, what is hidden, and what ran under NEAT's own login. */
export function splitStatementRead<T extends StatementRowLike>(rows: T[]): StatementRead<T> {
  const read: StatementRead<T> = { visible: [], hidden: 0, ownLogin: 0 }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    if (row.hidden_count === true) read.hidden += Number(row.calls) || 0
    else if (row.query === HIDDEN_STATEMENT_TEXT) read.hidden++
    else if (row.own_login === true) {
      // Only counted: the reader sends no text for these rows, and none is kept.
      if (row.own_app === true) read.ownLogin++
    } else read.visible.push(row)
  }
  return read
}

/**
 * The poll warning for a read that can't count the app's statements, or for a first read that only set a baseline;
 * undefined for a read that counts. `grant` names the role grant that fixes the hidden case on this provider.
 */
export function statementReadWarning(
  read: { visible: number; hidden: number; ownLogin?: number; first: boolean; sinceKnown?: boolean },
  grant: string,
): string | undefined {
  // A read that counts the app's statements is healthy, whatever else it can't see (other roles' hidden text, a
  // migration or backup login): only a read with nothing to count warns.
  if (read.visible === 0) {
    if (read.hidden > 0) {
      return `${read.hidden} statement${read.hidden === 1 ? '' : 's'} hidden from this role: it can't read other roles' query text, so they can't be counted (${grant})`
    }
    if ((read.ownLogin ?? 0) > 0) {
      return `the app's statements run under NEAT's own login, which the connector skips so it never counts its own polling: give NEAT a separate login (${read.ownLogin} skipped)`
    }
    return "connected, but pg_stat_statements has no statement from the app in this database: check that the connection string names the app's database and that pg_stat_statements is enabled"
  }
  if (read.first) {
    const later = read.sinceKnown
      ? 'a statement that first runs later is counted in full'
      : "before Postgres 17 the database doesn't say when a statement started, so one that first runs later is counted from the poll after it first shows up"
    return `first poll: read a baseline of ${read.visible} statement${read.visible === 1 ? '' : 's'}; calls are counted from the next poll, and ${later}`
  }
  return undefined
}

const epoch = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

/** What a reader remembers between reads, beside its per-statement counts: the last read's clock (#2637). */
export interface StatementReadClock {
  // When the last read ran, on the database's clock (epoch seconds).
  lastReadAt?: number
  // pg_stat_statements' reset time at the last read.
  statsReset?: number
}

/** How this read relates to the last one: what decides whether a statement's calls are new (#2637). */
export interface StatementReadContext {
  // No earlier read: every count is history, so this read only sets a baseline.
  first: boolean
  // pg_stat_statements was reset since the last read: every count now ran after it.
  reset: boolean
  // The last read's time on the database's clock, when known.
  lastReadAt?: number
  // Whether the database reports when each statement's counters started (Postgres 17 and later).
  sinceKnown: boolean
  // A read whose time is at or before the last read's (two reads arriving out of order): it counts nothing, and
  // moves neither the clock nor the baselines back (#2722 review).
  stale?: true
}

/** Reads this read's clock off its rows and advances `clock` to it. */
export function advanceStatementClock(rows: StatementRowLike[], clock: StatementReadClock): StatementReadContext {
  let readAt: number | undefined
  let statsReset: number | undefined
  let sinceKnown = false
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    readAt ??= epoch(row.read_at)
    statsReset ??= epoch(row.stats_reset)
    if (row.hidden_count !== true && epoch(row.stats_since) !== undefined) sinceKnown = true
  }
  // A read older than the last one counts nothing and leaves the clock where it is.
  if (readAt !== undefined && clock.lastReadAt !== undefined && clock.lastReadAt > 0 && readAt <= clock.lastReadAt) {
    return { first: false, reset: false, sinceKnown, lastReadAt: clock.lastReadAt, stale: true }
  }
  const first = clock.lastReadAt === undefined
  const reset = !first && statsReset !== undefined && clock.statsReset !== undefined && statsReset !== clock.statsReset
  const ctx: StatementReadContext = { first, reset, sinceKnown, ...(clock.lastReadAt !== undefined ? { lastReadAt: clock.lastReadAt } : {}) }
  // A read with no clock (a reader or test without the columns) still counts as a read.
  clock.lastReadAt = readAt ?? clock.lastReadAt ?? 0
  if (statsReset !== undefined) clock.statsReset = statsReset
  return ctx
}

/**
 * How many of a statement's calls ran since the last read (#2637). pg_stat_statements counts from when a statement's
 * entry started, so:
 * - the first read only sets a baseline;
 * - after a reset, or for an entry that started after the last read (`stats_since`, Postgres 17+), every call is new;
 * - a count that went down means the entry restarted after the last read, so every call is new;
 * - a statement NEAT hadn't seen whose entry is older than the last read (a grant that came back, a statement that
 *   rose into the read's limit) sets a baseline; before Postgres 17 nothing tells a new statement from one of those,
 *   so a new statement sets a baseline too and is counted from its next read.
 */
export function callsSinceLastRead(calls: number, prior: { calls: number } | undefined, statsSince: unknown, ctx: StatementReadContext): number {
  if (ctx.first || ctx.stale) return 0
  if (ctx.reset) return calls
  const since = epoch(statsSince)
  if (since !== undefined && ctx.lastReadAt !== undefined && since > ctx.lastReadAt) return calls
  if (!prior) return 0
  return calls < prior.calls ? calls : calls - prior.calls
}

/** What a read that counted nothing found, when nothing is wrong: for a manual poll's answer (#2637). */
export function statementReadNote(counted: number, ctx: StatementReadContext, visible: number): string | undefined {
  if (counted > 0 || ctx.first || ctx.stale || visible === 0) return undefined
  const when = ctx.lastReadAt ? ` (${new Date(ctx.lastReadAt * 1000).toISOString()})` : ''
  return `no statement ran since the last read${when}`
}
