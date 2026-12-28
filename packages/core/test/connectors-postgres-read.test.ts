import { createServer, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { DbJunctionTimeoutError, JUNCTION_DEFAULT_DB_TIMEOUT_MS } from '../src/connectors/junction.js'
import { openPostgresClient, POSTGRES_IDLE_TIMEOUT_MS, POSTGRES_STATEMENT_TIMEOUT_MS, PostgresReadRefusedError, readPostgres, type PgClientLike } from '../src/connectors/postgres-read.js'

function recordingClient(fail?: { at: string; with: Error }) {
  const did: string[] = []
  const client: PgClientLike = {
    async connect() {
      did.push('connect')
    },
    async query<T>(text: string) {
      did.push(text)
      if (fail && text === fail.at) throw fail.with
      return { rows: [{ n: 1 }] as T[] }
    },
    async end() {
      did.push('end')
    },
  }
  return { client, did }
}
// One message: a NEAT frozen after a bare BEGIN would hold a pooled connection with no limit on it.
const BEGIN = `BEGIN READ ONLY; SET LOCAL statement_timeout = ${POSTGRES_STATEMENT_TIMEOUT_MS}; SET LOCAL idle_in_transaction_session_timeout = ${POSTGRES_IDLE_TIMEOUT_MS}`
const START = ['connect', BEGIN]

describe('reading a customer\'s Postgres (#2509)', () => {
  it('runs one statement in a read-only transaction and disconnects', async () => {
    const { client, did } = recordingClient()
    expect(await readPostgres(client, 'select 1', [])).toEqual([{ n: 1 }])
    expect(did).toEqual([...START, 'select 1', 'COMMIT', 'end'])
  })

  it('rolls back when the database refuses the statement', async () => {
    const refused = Object.assign(new Error('permission denied'), { code: '42501' })
    const { client, did } = recordingClient({ at: 'select 1', with: refused })
    await expect(readPostgres(client, 'select 1', [])).rejects.toBe(refused)
    expect(did).toEqual([...START, 'select 1', 'ROLLBACK', 'end'])
  })

  it.each(['42704', '42501', '0A000', '22023'])('reads nothing and leaves nothing open when the limits are refused (%s)', async (code) => {
    const { client, did } = recordingClient({ at: BEGIN, with: Object.assign(new Error('unrecognized configuration parameter'), { code }) })
    const err = await readPostgres(client, 'select 1', []).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PostgresReadRefusedError)
    expect((err as Error).message).toBe(`the database or its pooler refused the time limits NEAT reads under (${code}), so nothing was read`)
    expect(did).toEqual([...START, 'ROLLBACK', 'end'])
  })

  it('keeps the reason when the transaction fails to open for another cause', async () => {
    const starting = Object.assign(new Error('the database system is starting up'), { code: '57P03' })
    const { client, did } = recordingClient({ at: BEGIN, with: starting })
    await expect(readPostgres(client, 'select 1', [])).rejects.toBe(starting)
    expect(did).toEqual([...START, 'ROLLBACK', 'end'])
  })

  it('closes the connection when the database stops answering', async () => {
    const { client, did } = recordingClient({ at: 'select 1', with: new Error('Query read timeout') })
    await expect(readPostgres(client, 'select 1', [])).rejects.toThrow('Query read timeout')
    expect(did).toEqual([...START, 'select 1', 'end'])
  })

  it('has the database stop a statement before NEAT stops waiting', () => {
    expect(POSTGRES_STATEMENT_TIMEOUT_MS).toBeLessThan(JUNCTION_DEFAULT_DB_TIMEOUT_MS)
  })

  it('says a timeout in plain words, for the connector status', () => {
    expect(new DbJunctionTimeoutError(10_000).message).toBe('the database did not answer within 10 s')
  })

  it('rejects, and leaves no unhandled error event, when the server drops the connection', async () => {
    const server = createServer((socket: Socket) => {
      socket.on('error', () => {})
      socket.once('data', () => {
        // AuthenticationOk and ReadyForQuery, then hang up on the first query.
        socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]))
        socket.once('data', () => socket.destroy())
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const { port } = server.address() as AddressInfo
      const client = openPostgresClient(`postgresql://u:p@127.0.0.1:${port}/db`)
      expect((client as unknown as { listenerCount(e: string): number }).listenerCount('error')).toBeGreaterThan(0)
      await expect(readPostgres(client, 'select 1', [])).rejects.toThrow()
    } finally {
      server.close()
    }
  })
})
