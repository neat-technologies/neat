import { dbJunction } from '../junction.js'
import { openPostgresClient, readPostgres, type PgClientLike } from '../postgres-read.js'
import { HIDDEN_STATEMENT_TERM, statementClockColumns } from '../pg-stat-statements.js'
import type { NeonStatementRow } from './types.js'

export const DEFAULT_NEON_STATEMENT_LIMIT = 500

// `\y` is the word boundary in Postgres regex. `\b` there is a backspace, so a `\b` filter matches nothing
// (on a live Neon project: 0 of 97 statements with `\b`, 81 with `\y`).
//
// pg_stat_statements is cluster-wide, and on Neon most of it isn't the app: on the same live project 61 of 81
// statements (~9.8k calls) were Neon's own `cloud_admin` monitoring in the `postgres` database, which read as
// calls to "tables" like pg_stat_activity. So only statements in the database this credential connects to
// count, minus Neon's managed roles. Statements run under this connector's own login come back with no text, only
// flags (`own_login`, and `own_app` when the statement isn't NEAT's own polling), and are never counted: an app
// that shares NEAT's login is named in the warning, by count, instead of reading as healthy with 0 signals (#2637).
//
// Rows whose text Postgres hides from this role (without pg_monitor on Neon) come back as one extra row, a count
// (`hidden_count`), outside the limit: they never take a slot from the app's statements, and the count isn't capped.
export const NEON_MANAGED_ROLES = ['cloud_admin', 'neon_service', 'neon_auth'] as const
export const NEON_STATEMENTS_QUERY = `
  with app as (
    select * from pg_stat_statements
    where dbid = (select oid from pg_database where datname = current_database())
      and userid not in (
        select oid from pg_roles where rolname in (${NEON_MANAGED_ROLES.map((r) => `'${r}'`).join(', ')})
      )
  )
  (select queryid::text,
    case when userid = (select oid from pg_roles where rolname = current_user) then null else query end as query,
    calls,
    (userid = (select oid from pg_roles where rolname = current_user)) as own_login,
    (userid = (select oid from pg_roles where rolname = current_user) and query !~* '\\ypg_stat_statements\\y') as own_app,
    false as hidden_count,
    ${statementClockColumns('app')}
  from app
  where query ~* '^\\s*(select|insert|update|delete)\\y'
  order by calls desc
  limit $1)
  union all
  (select null, null, count(*), false, false, true, ${statementClockColumns(null)} from app where ${HIDDEN_STATEMENT_TERM})
`

export type NeonPgClientLike = PgClientLike

export async function fetchNeonStatements(
  connectionString: string,
  projectId: string,
  limit: number = DEFAULT_NEON_STATEMENT_LIMIT,
  clientFactory: (connectionString: string) => NeonPgClientLike = openPostgresClient,
): Promise<NeonStatementRow[]> {
  return dbJunction(
    () =>
      readPostgres<NeonStatementRow>(clientFactory(connectionString), NEON_STATEMENTS_QUERY, [
        Math.max(1, Math.trunc(limit) || DEFAULT_NEON_STATEMENT_LIMIT),
      ]),
    { provider: 'neon', accountKey: projectId },
  )
}
