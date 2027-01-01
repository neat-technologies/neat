import pg from 'pg'

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
// A connection lost while idle is replaced on the next query.
pool.on('error', () => undefined)

export type Payload = Record<string, unknown>
export type Handler = (db: pg.PoolClient, payload: Payload) => Promise<void>

/** Adds a job for the worker. Give it the transaction's client, so the job exists only if the change does. */
export async function enqueue(db: pg.PoolClient, name: string, payload: Payload): Promise<void> {
  await db.query('INSERT INTO jobs (name, payload) VALUES ($1, $2)', [name, payload])
}

/** Runs `work` in one transaction. */
export async function transaction<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await work(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    db.release()
  }
}

/** Does the oldest waiting job, if there is one. A job nobody handles is set aside, so it can't hold up the rest. */
export async function workOne(handlers: Record<string, Handler>): Promise<boolean> {
  return transaction(async (db) => {
    const { rows } = await db.query<{ id: number; name: string; payload: Payload }>(
      'SELECT id, name, payload FROM jobs WHERE done_at IS NULL AND skipped_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED',
    )
    const job = rows[0]
    if (!job) return false
    const handler = handlers[job.name]
    if (!handler) {
      await db.query('UPDATE jobs SET skipped_at = now() WHERE id = $1', [job.id])
      return true
    }
    await handler(db, job.payload)
    await db.query('UPDATE jobs SET done_at = now() WHERE id = $1', [job.id])
    return true
  })
}
