// pg_stat_statements direct-Postgres client (docs/connectors/supabase.md
// §Surfaces used #2). Read-only, ambient — a single SELECT against a system
// view Postgres already maintains; this connector never writes to the
// database it polls (connectors.md §2).

import { dbJunction } from '../junction.js'
import { openPostgresClient, readPostgres, type PgClientLike } from '../postgres-read.js'
import { HIDDEN_STATEMENT_TERM, statementClockColumns } from '../pg-stat-statements.js'
import type { PgStatStatementsRow } from './types.js'

// Defensive cap, not a documented Postgres limit — see types.ts's
// `statementLimit` doc comment for why (pg_stat_statements.max, default 5000
// distinct statements on a busy project).
export const DEFAULT_STATEMENT_LIMIT = 500

// Only ever SELECTs from pg_stat_statements, ordered by call volume so the
// busiest statements are never starved by the LIMIT. The `query ~* '^\s*select'`
// filter narrows to read statements — the shape supabase-js's `.from()`/`.rpc()`
// calls over PostgREST actually issue — rather than every INSERT/UPDATE/DDL
// statement pg_stat_statements also tracks, which this connector's read-call-
// count signal (supabase.md §Surfaces — "call count / total time") has no use
// for. `\y` is Postgres regex's word boundary; `\b` there is a backspace and would match nothing.
// Rows whose text is hidden from this role come back as one extra row, a count outside the limit (pg-stat-statements.ts,
// #2637), so they never take a slot from the app's statements.
export const STATEMENTS_QUERY = `
  (select queryid, query, calls, total_exec_time, rows, false as hidden_count, ${statementClockColumns('s')}
  from pg_stat_statements s
  where query ~* '^\\s*select\\y'
  order by calls desc
  limit $1)
  union all
  (select null, null, count(*), null, null, true, ${statementClockColumns(null)} from pg_stat_statements where ${HIDDEN_STATEMENT_TERM})
`

export type { PgClientLike }

/**
 * Opens one short-lived connection per poll, runs the read, closes it. Poll
 * cadence is at most once a minute (DEFAULT_POLL_INTERVAL_MS,
 * connectors/index.ts) against a single query — a pool would add lifecycle
 * complexity (idle-connection reaping, exhaustion under a misconfigured
 * interval) for no real benefit at this call rate.
 *
 * The read runs in one read-only transaction (`postgres-read.ts`), on top of
 * whatever grant the connection string's role already holds: a second guard for
 * the "never writes on the read path" rule (connectors.md §2), not a substitute
 * for a role scoped to `pg_read_all_stats` (supabase.md §Scope).
 *
 * `clientFactory` defaults to a real `pg.Client`; tests override it with a
 * fake `PgClientLike` to exercise the query/session-guard behavior without a
 * live Postgres connection.
 *
 * Routed through `dbJunction` (ADR-131) — the same timeout/retry/rate-limit
 * discipline `junctionFetch` gives every HTTP-based connector, adapted to
 * this connect/query/end sequence. `accountKey` defaults to `'unknown'` only
 * for a caller that genuinely has no project identity to hand in (there is
 * none in this codebase — supabase/index.ts always passes its own
 * `config.apiProjectRef`); the fallback exists so this function still works
 * standalone rather than requiring every caller to thread one through.
 */
export async function fetchPgStatStatements(
  connectionString: string,
  limit: number = DEFAULT_STATEMENT_LIMIT,
  accountKey: string = 'unknown',
  clientFactory: (connectionString: string) => PgClientLike = openPostgresClient,
): Promise<PgStatStatementsRow[]> {
  return dbJunction(
    () => readPostgres<PgStatStatementsRow>(clientFactory(connectionString), STATEMENTS_QUERY, [limit]),
    { provider: 'supabase-postgres', accountKey },
  )
}
