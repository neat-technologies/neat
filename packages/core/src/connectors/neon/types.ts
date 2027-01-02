export const NEON_SQL_TABLE_TARGET_KIND = 'sql-table'

export interface NeonConnectorConfig {
  projectId: string
  serviceName: string
  statementLimit?: number
}

export interface NeonCredentials {
  connectionString: string
}

export interface NeonStatementRow {
  queryid: string | null
  query: string | null
  calls: string | number
  // Run under the connector's own login: never counted, and read with no text (query is null).
  own_login?: boolean
  // Run under the connector's own login and not its own polling: an app statement it had to skip.
  own_app?: boolean
  // The one row that carries the number of hidden statements in `calls` (pg-stat-statements.ts).
  hidden_count?: boolean
  // The database's clock as epoch seconds (statementClockColumns): when this statement's counters started (Postgres
  // 17+, null before), when the read ran, and when pg_stat_statements was last reset.
  stats_since?: number | string | null
  read_at?: number | string | null
  stats_reset?: number | string | null
}

export function readNeonCredentials(input: Record<string, unknown>): NeonCredentials {
  const connectionString = input.connectionString
  if (typeof connectionString !== 'string' || connectionString.length === 0) {
    throw new Error('neon connector: credentials.connectionString is required')
  }
  return { connectionString }
}
