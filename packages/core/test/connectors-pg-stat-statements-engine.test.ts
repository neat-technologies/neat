import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { fetchNeonStatements, NEON_STATEMENTS_QUERY, NeonConnector } from '../src/connectors/neon/index.js'
import { fetchPgStatStatements } from '../src/connectors/supabase/postgres-client.js'
import { HIDDEN_STATEMENT_TEXT } from '../src/connectors/pg-stat-statements.js'
import type { PgClientLike } from '../src/connectors/postgres-read.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'

// #1392: the readers' filters ran only against a fake client, so a `\b` (a backspace in Postgres regex, not a word
// boundary) shipped and matched nothing. These run the shipped statements in a real Postgres engine (PGlite), inside
// the same read-only transaction NEAT reads under. PGlite has no pg_stat_statements extension, so a table with the
// view's columns stands in for it; the regex, the database and role filters, and the transaction are Postgres's own.

let db: PGlite

// The part of `pg.Client` NEAT uses. A statement with no parameters goes over the simple protocol, as `pg` sends it,
// so the multi-statement BEGIN works the way it does against a server.
function client(): PgClientLike {
  return {
    async connect() {},
    async query<T>(text: string, values?: unknown[]) {
      if (!values || values.length === 0) {
        const results = await db.exec(text)
        return { rows: (results.at(-1)?.rows ?? []) as T[] }
      }
      const res = await db.query<T>(text, values)
      return { rows: res.rows }
    },
    async end() {},
  }
}

const APP_STATEMENTS = [
  'SELECT id, email FROM users WHERE id = $1',
  '  insert into orders (id, total) values ($1, $2)',
  'UPDATE projects SET name = $1 WHERE id = $2',
  'delete from api_keys where id = $1',
]
// Starts like a statement the filter wants, but not at a word boundary, or isn't one at all.
const NOT_APP_STATEMENTS = ['selectivity_probe()', 'CREATE TABLE t (id int)']

async function seed(rows: Array<{ role: string; db?: 'this' | 'other'; query: string | null; queryid: number | null; calls: number }>) {
  await db.exec('truncate pg_stat_statements')
  for (const r of rows) {
    await db.query(
      `insert into pg_stat_statements (userid, dbid, queryid, query, calls, total_exec_time, rows)
       values ((select oid from pg_roles where rolname = $1),
               ${r.db === 'other' ? '424242' : '(select oid from pg_database where datname = current_database())'},
               $2, $3, $4, 1.5, 1)`,
      [r.role, r.queryid, r.query, r.calls],
    )
  }
}

const SCHEMA = `
    create role app_user;
    create role cloud_admin;
    create table pg_stat_statements (
      userid oid, dbid oid, queryid bigint, query text, calls bigint, total_exec_time double precision, rows bigint
    );
    create table pg_stat_statements_info (dealloc bigint, stats_reset timestamptz);
    insert into pg_stat_statements_info values (0, now() - interval '1 day');
  `

beforeAll(async () => {
  db = new PGlite()
  await db.exec(SCHEMA)
})

afterAll(async () => {
  await db.close()
})

const seedDefault = () =>
  seed([
    ...APP_STATEMENTS.map((query, i) => ({ role: 'app_user', query, queryid: 100 + i, calls: 10 + i })),
    ...NOT_APP_STATEMENTS.map((query, i) => ({ role: 'app_user', query, queryid: 200 + i, calls: 50 })),
    // Left out by the Neon reader: its own polling, Neon's monitoring, and another database.
    { role: 'postgres', query: 'select queryid::text, query, calls from pg_stat_statements', queryid: 300, calls: 99 },
    { role: 'cloud_admin', query: 'SELECT * FROM pg_stat_activity', queryid: 301, calls: 98 },
    { role: 'app_user', db: 'other', query: 'SELECT 1 FROM elsewhere', queryid: 302, calls: 97 },
  ])

beforeEach(async () => {
  // Each test polls as the same project; the Neon junction's rate limit must not carry over from one to the next.
  resetJunctionRateLimiters()
  await seedDefault()
})

describe('the pg_stat_statements readers in a real Postgres engine (#1392, #2637)', () => {
  it("Neon's shipped statement matches exactly the app's statements in this database", async () => {
    const rows = await fetchNeonStatements('postgres://unused', 'proj', 500, client)
    const counted = rows.filter((r) => !r.own_login && !r.hidden_count)
    // The hidden count is its own row, outside the limit: none here.
    expect(rows.filter((r) => r.hidden_count).map((r) => Number(r.calls))).toEqual([0])
    expect(counted.map((r) => r.query).sort()).toEqual([...APP_STATEMENTS].sort())
    expect(counted.map((r) => r.queryid).sort()).toEqual(['100', '101', '102', '103'])
    // Its own polling is read flagged and without text, so it is never counted.
    expect(rows.filter((r) => r.own_login).map((r) => [r.queryid, r.query, r.own_app])).toEqual([['300', null, false]])
  })

  it('the same statement with \\b matches nothing in Postgres, so the test can tell the two apart', async () => {
    const withBackspace = NEON_STATEMENTS_QUERY.replace('(select|insert|update|delete)\\y', '(select|insert|update|delete)\\b')
    expect(withBackspace).not.toBe(NEON_STATEMENTS_QUERY)
    const res = await db.query<{ own_login: boolean; hidden_count: boolean }>(withBackspace, [500])
    expect(res.rows.filter((r) => !r.own_login && !r.hidden_count)).toEqual([])
  })

  it("Supabase's shipped statement matches the read statements only", async () => {
    const rows = await fetchPgStatStatements('postgres://unused', 500, 'ref', client)
    const queries = rows.map((r) => r.query)
    expect(queries).toContain(APP_STATEMENTS[0])
    expect(queries).not.toContain(APP_STATEMENTS[1])
    expect(queries).not.toContain(APP_STATEMENTS[2])
    expect(queries).not.toContain('selectivity_probe()')
  })

  it('reads hidden rows too, so a role without the grant is reported, not shown as healthy', async () => {
    await seed([
      { role: 'app_user', query: HIDDEN_STATEMENT_TEXT, queryid: null, calls: 12 },
      { role: 'app_user', query: HIDDEN_STATEMENT_TEXT, queryid: null, calls: 7 },
    ])
    const connector = new NeonConnector(
      { projectId: 'proj', serviceName: 'web' },
      { fetchStatements: (cs, p, l) => fetchNeonStatements(cs, p, l, client) },
    )
    const signals = await connector.poll({ projectDir: '/x', credentials: { connectionString: 'postgres://unused' } })
    expect(signals).toEqual([])
    expect(connector.pollWarning()).toBe(
      "2 statements hidden from this role: it can't read other roles' query text, so they can't be counted (on Neon, GRANT pg_monitor TO the role)",
    )
    const supabase = await fetchPgStatStatements('postgres://unused', 500, 'ref', client)
    expect(supabase.filter((r) => (r as { hidden_count?: boolean }).hidden_count).map((r) => Number(r.calls))).toEqual([2])
  })

  it('says a first poll read a baseline, then nothing once it counts, and says so when it finds no statement', async () => {
    const connector = new NeonConnector(
      { projectId: 'proj', serviceName: 'web' },
      { fetchStatements: (cs, p, l) => fetchNeonStatements(cs, p, l, client) },
    )
    const ctx = { projectDir: '/x', credentials: { connectionString: 'postgres://unused' } }
    await connector.poll(ctx)
    expect(connector.pollWarning()).toBe("first poll: read a baseline of 4 statements; calls are counted from the next poll, and before Postgres 17 the database doesn't say when a statement started, so one that first runs later is counted from the poll after it first shows up")
    await connector.poll(ctx)
    expect(connector.pollWarning()).toBeUndefined()

    await seed([])
    await connector.poll(ctx)
    expect(connector.pollWarning()).toMatch(/^connected, but pg_stat_statements has no statement from the app in this database/)
  })

  it("names an app that shares NEAT's login, whose statements the connector skips", async () => {
    await seed([
      ...APP_STATEMENTS.map((query, i) => ({ role: 'postgres', query, queryid: 100 + i, calls: 10 })),
      { role: 'postgres', query: 'select queryid::text, query, calls from pg_stat_statements', queryid: 300, calls: 9 },
    ])
    const connector = new NeonConnector(
      { projectId: 'proj', serviceName: 'web' },
      { fetchStatements: (cs, p, l) => fetchNeonStatements(cs, p, l, client) },
    )
    const ctx = { projectDir: '/x', credentials: { connectionString: 'postgres://unused' } }
    await connector.poll(ctx)
    await db.exec('update pg_stat_statements set calls = calls + 3')
    const graphBefore = JSON.stringify(ctx)
    expect(await connector.poll(ctx)).toEqual([])
    const warning = connector.pollWarning()
    expect(warning).toBe(
      "the app's statements run under NEAT's own login, which the connector skips so it never counts its own polling: give NEAT a separate login (4 skipped)",
    )
    // Only the count survives: the skipped rows' text never leaves the database.
    const read = await fetchNeonStatements('postgres://unused', 'proj', 500, client)
    expect(read.every((r) => r.query === null)).toBe(true)
    expect(read.filter((r) => r.own_app).length).toBe(4)
    for (const text of [...APP_STATEMENTS, 'users', 'orders']) expect(warning).not.toContain(text)
    expect(JSON.stringify(ctx)).toBe(graphBefore)
  })

  it('a restart starts a new baseline: the first poll after it says so and counts nothing twice', async () => {
    const make = () =>
      new NeonConnector({ projectId: 'proj', serviceName: 'web' }, { fetchStatements: (cs, p, l) => fetchNeonStatements(cs, p, l, client) })
    const ctx = { projectDir: '/x', credentials: { connectionString: 'postgres://unused' } }
    const before = make()
    await before.poll(ctx)
    await db.exec('update pg_stat_statements set calls = calls + 2')
    expect((await before.poll(ctx)).map((s) => s.callCount)).toEqual([2, 2, 2, 2])
    // The daemon restarts: a new connector, no baselines. The calls already counted are not counted again.
    const after = make()
    expect(await after.poll(ctx)).toEqual([])
    expect(after.pollWarning()).toBe("first poll: read a baseline of 4 statements; calls are counted from the next poll, and before Postgres 17 the database doesn't say when a statement started, so one that first runs later is counted from the poll after it first shows up")
    await db.exec('update pg_stat_statements set calls = calls + 1')
    expect((await after.poll(ctx)).map((s) => s.callCount)).toEqual([1, 1, 1, 1])
  })

  it('a baseline then a second poll yields the call deltas of the app statements', async () => {
    const connector = new NeonConnector(
      { projectId: 'proj', serviceName: 'web' },
      { fetchStatements: (cs, p, l) => fetchNeonStatements(cs, p, l, client), now: () => new Date('2026-12-30T00:00:00Z') },
    )
    const ctx = { projectDir: '/x', credentials: { connectionString: 'postgres://unused' } }
    expect(await connector.poll(ctx)).toEqual([])
    await db.exec('update pg_stat_statements set calls = calls + 5')
    const signals = await connector.poll(ctx)
    expect(signals.map((s) => [s.targetName, s.callCount]).sort()).toEqual([
      ['api_keys', 5],
      ['orders', 5],
      ['projects', 5],
      ['users', 5],
    ])
  })
  it('hidden rows never take a slot: with more hidden rows than the limit, every app statement is still counted', async () => {
    await seed([
      ...APP_STATEMENTS.map((query, i) => ({ role: 'app_user', query, queryid: 100 + i, calls: 10 + i })),
      ...Array.from({ length: 12 }, (_, i) => ({ role: 'app_user', query: HIDDEN_STATEMENT_TEXT, queryid: null, calls: 1000 + i })),
    ])
    const limit = 4
    const neon = await fetchNeonStatements('postgres://unused', 'proj', limit, client)
    expect(neon.filter((r) => !r.hidden_count).map((r) => r.query).sort()).toEqual([...APP_STATEMENTS].sort())
    // The count isn't capped by the limit either.
    expect(neon.filter((r) => r.hidden_count).map((r) => Number(r.calls))).toEqual([12])

    await seed([
      ...Array.from({ length: 6 }, (_, i) => ({ role: 'app_user', query: `SELECT id FROM table_${i}`, queryid: 100 + i, calls: 10 + i })),
      ...Array.from({ length: 12 }, (_, i) => ({ role: 'app_user', query: HIDDEN_STATEMENT_TEXT, queryid: null, calls: 1000 + i })),
    ])
    const supabase = await fetchPgStatStatements('postgres://unused', 6, 'ref', client)
    const readable = supabase.filter((r) => !(r as { hidden_count?: boolean }).hidden_count)
    expect(readable).toHaveLength(6)
    expect(supabase.filter((r) => (r as { hidden_count?: boolean }).hidden_count).map((r) => Number(r.calls))).toEqual([12])
  })

  it('a healthy read with a few hidden rows from other roles stays quiet', async () => {
    await seed([
      ...APP_STATEMENTS.map((query, i) => ({ role: 'app_user', query, queryid: 100 + i, calls: 10 + i })),
      { role: 'app_user', query: HIDDEN_STATEMENT_TEXT, queryid: null, calls: 5 },
      { role: 'app_user', query: HIDDEN_STATEMENT_TEXT, queryid: null, calls: 6 },
    ])
    const connector = new NeonConnector(
      { projectId: 'proj', serviceName: 'web' },
      { fetchStatements: (cs, p, l) => fetchNeonStatements(cs, p, l, client) },
    )
    const ctx = { projectDir: '/x', credentials: { connectionString: 'postgres://unused' } }
    await connector.poll(ctx)
    expect(connector.pollWarning()).toMatch(/^first poll: read a baseline of 4 statements/)
    await db.exec("update pg_stat_statements set calls = calls + 1 where query <> '<insufficient privilege>'")
    expect((await connector.poll(ctx)).length).toBe(4)
    expect(connector.pollWarning()).toBeUndefined()
  })

  // #2637: which calls are new. The stub has no stats_since column until a test adds it, as before Postgres 17.
  describe('first calls, resets and returning grants (#2637)', () => {
    const neon = () =>
      new NeonConnector({ projectId: 'proj', serviceName: 'web' }, { fetchStatements: (cs, p, l) => fetchNeonStatements(cs, p, l, client) })
    const ctx = { projectDir: '/x', credentials: { connectionString: 'postgres://unused' } }
    const counts = async (c: NeonConnector) => (await c.poll(ctx)).map((s) => [s.targetName, s.callCount]).sort()
    const addStatement = (queryid: number, query: string, calls: number) =>
      db.query(
        `insert into pg_stat_statements (userid, dbid, queryid, query, calls, total_exec_time, rows${since ? ', stats_since' : ''})
         values ((select oid from pg_roles where rolname = 'app_user'), (select oid from pg_database where datname = current_database()),
                 $1, $2, $3, 1.5, 1${since ? ', clock_timestamp()' : ''})`,
        [queryid, query, calls],
      )
    let since = false
    // A fresh database for each test: one adds the Postgres 17 column, and a database is never altered back.
    let shared: PGlite
    beforeAll(() => {
      shared = db
    })
    beforeEach(async () => {
      db = new PGlite()
      await db.exec(SCHEMA)
      await seedDefault()
      since = false
    })
    afterEach(async () => {
      await db.close()
      // The file's own beforeEach seeds \`db\` before this block's replaces it, so it must find a live one.
      db = shared
    })
    afterAll(() => {
      db = shared
    })
    const withStatsSince = async () => {
      await db.exec("alter table pg_stat_statements add column stats_since timestamptz; update pg_stat_statements set stats_since = now() - interval '1 hour'")
      since = true
    }

    it('Postgres 17: a statement that first runs after the baseline is counted in full', async () => {
      await withStatsSince()
      const c = neon()
      await c.poll(ctx)
      expect(c.pollWarning()).toBe('first poll: read a baseline of 4 statements; calls are counted from the next poll, and a statement that first runs later is counted in full')
      await addStatement(150, 'SELECT id FROM invoices WHERE id = $1', 3)
      expect(await counts(c)).toEqual([['invoices', 3]])
    })

    it('before Postgres 17: the same statement sets a baseline and is counted from the next poll', async () => {
      const c = neon()
      await c.poll(ctx)
      await addStatement(150, 'SELECT id FROM invoices WHERE id = $1', 3)
      expect(await counts(c)).toEqual([])
      await db.exec('update pg_stat_statements set calls = calls + 2 where queryid = 150')
      expect(await counts(c)).toEqual([['invoices', 2]])
    })

    it('a reset since the last read counts every call after it, even past the old count', async () => {
      const c = neon()
      await c.poll(ctx)
      await db.exec("update pg_stat_statements_info set stats_reset = clock_timestamp(); update pg_stat_statements set calls = 100 where queryid = 100; update pg_stat_statements set calls = 2 where queryid in (101, 102, 103)")
      expect(await counts(c)).toEqual([['api_keys', 2], ['orders', 2], ['projects', 2], ['users', 100]])
      await db.exec('update pg_stat_statements set calls = calls + 1')
      expect(await counts(c)).toEqual([['api_keys', 1], ['orders', 1], ['projects', 1], ['users', 1]])
    })

    it('a count that went down without a recorded reset restarted after the last read: all its calls are new', async () => {
      const c = neon()
      await c.poll(ctx)
      await db.exec('update pg_stat_statements set calls = 1 where queryid = 100')
      expect(await counts(c)).toEqual([['users', 1]])
    })

    for (const shape of ['Postgres 17', 'before Postgres 17'] as const) {
      it(`${shape}: statements a returning grant shows set a baseline, never a burst of old calls`, async () => {
        if (shape === 'Postgres 17') await withStatsSince()
        await db.exec("update pg_stat_statements set query = '<insufficient privilege>' where queryid between 100 and 103")
        const c = neon()
        await c.poll(ctx)
        expect(c.pollWarning()).toMatch(/hidden from this role/)
        // The grant comes back: the same statements, with their whole history, become readable.
        await db.exec(`update pg_stat_statements set query = case queryid ${APP_STATEMENTS.map((q, i) => `when ${100 + i} then '${q.replace(/'/g, "''")}'`).join(' ')} else query end where queryid between 100 and 103`)
        expect(await counts(c)).toEqual([])
        await db.exec('update pg_stat_statements set calls = calls + 1 where queryid between 100 and 103')
        expect(await counts(c)).toEqual([['api_keys', 1], ['orders', 1], ['projects', 1], ['users', 1]])
      })
    }

    it('a second read with nothing new has a note, never a warning, and the connector stays healthy', async () => {
      const c = neon()
      await c.poll(ctx)
      expect(c.pollNote()).toBeUndefined()
      expect(await counts(c)).toEqual([])
      expect(c.pollWarning()).toBeUndefined()
      expect(c.pollNote()).toMatch(/^no statement ran since the last read \(\d{4}-\d\d-\d\dT/)
      await db.exec('update pg_stat_statements set calls = calls + 1 where queryid = 100')
      expect(await counts(c)).toEqual([['users', 1]])
      expect(c.pollNote()).toBeUndefined()
    })

    it('the Supabase reader reads the same clock', async () => {
      await withStatsSince()
      const rows = await fetchPgStatStatements('postgres://unused', 500, 'ref', client)
      const app = rows.filter((r) => !(r as { hidden_count?: boolean }).hidden_count)
      expect(app.length).toBeGreaterThan(0)
      for (const r of rows as Array<{ read_at?: unknown; stats_reset?: unknown; stats_since?: unknown; hidden_count?: boolean }>) {
        expect(typeof r.read_at).toBe('number')
        expect(typeof r.stats_reset).toBe('number')
        if (!r.hidden_count) expect(typeof r.stats_since).toBe('number')
      }
    })
  })
})
