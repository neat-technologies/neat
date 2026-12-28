// The one way NEAT reads a customer's Postgres (connectors.md §2): a single statement in its own read-only
// transaction, with a time limit the database enforces. Both settings belong to the transaction. A `SET` for the whole
// session would outlive it behind a transaction pooler: the pooler hands the server connection to its next client with
// the setting still on, so an app sharing the pool would find its own writes refused (#2509).

import pg from 'pg'
import { JUNCTION_DEFAULT_DB_TIMEOUT_MS } from './junction.js'

const { Client } = pg

// Shorter than the junction's own timeout, so the database stops the statement itself. NEAT giving up doesn't.
export const POSTGRES_STATEMENT_TIMEOUT_MS = 8_000

// How long the database lets the transaction sit between statements. A NEAT that is frozen, not dead, keeps its socket
// open, and an idle transaction would hold a pooled connection the app needs until NEAT woke up.
export const POSTGRES_IDLE_TIMEOUT_MS = 10_000

// One message, so NEAT can't stop between opening the transaction and limiting it.
const BEGIN_READ = [
  'BEGIN READ ONLY',
  `SET LOCAL statement_timeout = ${POSTGRES_STATEMENT_TIMEOUT_MS}`,
  `SET LOCAL idle_in_transaction_session_timeout = ${POSTGRES_IDLE_TIMEOUT_MS}`,
].join('; ')

/** The server or its pooler won't take the limits a read runs under, so NEAT doesn't read. */
export class PostgresReadRefusedError extends Error {
  constructor(cause: { code: string }) {
    super(`the database or its pooler refused the time limits NEAT reads under (${cause.code}), so nothing was read`, { cause })
    this.name = 'PostgresReadRefusedError'
  }
}

/** The part of a `pg.Client` a read needs, so a test can pass its own. */
export interface PgClientLike {
  connect(): Promise<void>
  query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }>
  end(): Promise<void>
}

/** A client that closes its own socket when connecting or a query gets no answer, instead of leaving it open. */
export function openPostgresClient(connectionString: string): PgClientLike {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: JUNCTION_DEFAULT_DB_TIMEOUT_MS,
    query_timeout: JUNCTION_DEFAULT_DB_TIMEOUT_MS,
  })
  // A connection lost mid-read already rejects the read. `pg` also emits it as an event, and one nobody listens for
  // stops the process.
  client.on('error', () => {})
  return client as unknown as PgClientLike
}

// The database refused a statement and the connection still works: Postgres errors carry a five-character code.
const isServerError = (err: unknown): err is Error & { code: string } =>
  /^[0-9A-Z]{5}$/.test(String((err as { code?: unknown } | null)?.code))

// Unsupported, invalid value, or unknown setting and not allowed: the answers a refused limit gives. Others keep their own meaning.
const isRefusedLimit = (err: unknown): err is Error & { code: string } => isServerError(err) && /^(?:0A|22|42)/.test(err.code)

/** Connects, runs one statement read-only, and disconnects. Whatever happens, the transaction doesn't outlive the call. */
export async function readPostgres<T>(client: PgClientLike, statement: string, values: unknown[]): Promise<T[]> {
  await client.connect()
  try {
    await client.query(BEGIN_READ).catch((err: unknown) => {
      throw isRefusedLimit(err) ? new PostgresReadRefusedError(err) : err
    })
    const { rows } = await client.query<T>(statement, values)
    await client.query('COMMIT')
    return rows
  } catch (err) {
    // Without an answer from the database there is nobody to ask for a rollback; closing the connection ends it.
    if (isServerError(err) || err instanceof PostgresReadRefusedError) await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    await client.end()
  }
}
