import type { Exec } from './docker.js'
import type { SeedTarget } from './seeded-postgres.js'

// Rows a case wrote to the run's seeded Postgres (sandbox-qa.md section 9, neat-infra#488). NEAT notes
// the database's transaction snapshot before the case, then counts the rows whose last writing
// transaction (`xmin`) that snapshot can't see: what the case inserted or updated and left there. So the
// seed, the app's migrations, an earlier case and a rolled-back write never count, and nothing is added
// to the repo's schema. psql runs inside the database's own container, with the query on stdin.

/** The run's database, as a case counts rows in it. */
export interface CaseDatabase {
  container: string
  target: SeedTarget
}

/** What one table held for the case: a count, or why it couldn't be counted. */
export type RowCount = number | 'no-table' | 'unreadable'

const SNAPSHOT = /^\d+:\d+:[\d,]*$/
const TABLE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/

/** `schema.name` as a quoted identifier, so it matches the name as Postgres stores it. Null for anything the schema wouldn't take. */
export function quotedTable(table: string): string | null {
  return TABLE.test(table) ? table.split('.').map((p) => `"${p}"`).join('.') : null
}

/** One value read from the database, or null when psql failed. Its errors are dropped: they can quote a row. */
async function readValue(exec: Exec, db: CaseDatabase, sql: string): Promise<string | null> {
  const r = await exec(
    'docker',
    ['exec', '-i', db.container, 'psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-U', db.target.user, '-d', db.target.database, '-f', '-'],
    { timeoutMs: 30_000, input: sql },
  )
  return r.code === 0 && !r.timedOut ? r.stdout.trim() : null
}

/** The database's transaction snapshot now, or null when it can't be read. */
export async function rowsSnapshot(exec: Exec, db: CaseDatabase): Promise<string | null> {
  const got = await readValue(exec, db, 'SELECT txid_current_snapshot();\n')
  return got !== null && SNAPSHOT.test(got) ? got : null
}

/** The rows of `table` written since `snapshot` and still there. The txid functions are in every Postgres the official image ships. */
export async function rowsWritten(exec: Exec, db: CaseDatabase, snapshot: string, table: string): Promise<RowCount> {
  const name = quotedTable(table)
  if (!name || !SNAPSHOT.test(snapshot)) return 'unreadable'
  const got = await readValue(exec, db, `SELECT count(*) FROM ${name} WHERE NOT txid_visible_in_snapshot(xmin::text::bigint, '${snapshot}'::txid_snapshot);\n`)
  if (got !== null && /^\d+$/.test(got)) return Number(got)
  return (await readValue(exec, db, `SELECT to_regclass('${name}') IS NULL;\n`)) === 't' ? 'no-table' : 'unreadable'
}
