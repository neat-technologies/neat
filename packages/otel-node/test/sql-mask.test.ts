import { describe, it, expect } from 'vitest'
import { MAX_STATEMENT_CHARS, maskJsonStatement, maskSqlStatement } from '@neat.is/types/redact'
import { maskStatementAttributes, NeatQueryStripSpanProcessor, stripStatementsEnabled } from '../src/privacy.js'

// #2386: literals in database statements read `?` before export. Values here
// are synthetic canaries.

describe('maskSqlStatement', () => {
  const cases: Array<[string, string, string]> = [
    // [system, statement, masked]
    ['mysql', "SELECT `id`, `email` FROM `users` WHERE `email` = 'canary@example.com' AND `age` > 42", 'SELECT `id`, `email` FROM `users` WHERE `email` = ? AND `age` > ?'],
    ['mysql', "INSERT INTO users (email, token) VALUES ('a@example.com', X'DEADBEEF')", 'INSERT INTO users (email, token) VALUES (?)'],
    ['mysql', "INSERT INTO t (a, b) VALUES ('x', 1), ('y', 2), ('z', 3)", 'INSERT INTO t (a, b) VALUES (?)'],
    ['mysql', "INSERT INTO t (a, b, c) VALUES (1, \"x\", X'CAFE'), (2, 'y', NULL)", 'INSERT INTO t (a, b, c) VALUES (?)'],
    ['mysql', "SELECT * FROM t WHERE id IN (1, 2, 3) AND name = 'it\\'s'", 'SELECT * FROM t WHERE id IN (?) AND name = ?'],
    ['mysql', "SELECT * FROM t WHERE name = 'it''s' # trailing 'canary'\nAND x = 0x1F", 'SELECT * FROM t WHERE name = ?  \nAND x = ?'],
    ['mysql', 'SELECT * FROM t WHERE note = "double canary"', 'SELECT * FROM t WHERE note = ?'],
    ['mysql', "SELECT _utf8mb4'canary' , b'0101', x'ff'", 'SELECT ? , ?, ?'],
    ['postgresql', 'SELECT "id", "name" FROM "public"."users" WHERE "id" = $1 AND role = \'admin\'', 'SELECT "id", "name" FROM "public"."users" WHERE "id" = $1 AND role = ?'],
    ['postgresql', "SELECT E'canary\\'s' AS x, 'plain\\' AS y", 'SELECT ? AS x, ? AS y'],
    ['postgresql', 'SELECT $$canary $ money$$, $fn$ body \'x\' $fn$, $1', 'SELECT ?, ?, $1'],
    ['postgresql', "SELECT 1 /* outer /* nested 'canary' */ still */ FROM t -- 'canary'\n", 'SELECT ?   FROM t'],
    ['postgresql', 'SELECT tags[1], v::text FROM t WHERE a = :name AND b = @p1 AND c = ?', 'SELECT tags[?], v::text FROM t WHERE a = :name AND b = @p1 AND c = ?'],
    ['postgresql', "UPDATE t SET a = 1.5e-3, b = -7 WHERE id = 'x'; DELETE FROM u WHERE id = 9", 'UPDATE t SET a = ?, b = -? WHERE id = ?; DELETE FROM u WHERE id = ?'],
    ['mssql', "SELECT [id], [full name] FROM [dbo].[users] WHERE [email] = N'canary@example.com'", 'SELECT [id], [full name] FROM [dbo].[users] WHERE [email] = ?'],
    ['postgresql', 'SELECT id FROM t WHERE id IN ($1, $2, $3)', 'SELECT id FROM t WHERE id IN ($1, $2, $3)'],
    ['cassandra', "INSERT INTO ks.users (id, email) VALUES (uuid(), 'canary@example.com')", 'INSERT INTO ks.users (id, email) VALUES (uuid(), ?)'],
  ]
  for (const [system, sql, want] of cases) {
    it(`${system}: ${sql.slice(0, 60)}`, () => {
      expect(maskSqlStatement(sql, system)).toBe(want)
      // Masking is idempotent: the onStart and onEnd passes agree.
      expect(maskSqlStatement(want, system)).toBe(want)
    })
  }

  // The review probe of #2400: systems outside the named dialects, or none,
  // must not keep a value. SECRET is the value in each.
  describe('unknown and named non-core dialects never keep a value', () => {
    const probes: Array<[string | undefined, string]> = [
      [undefined, "SELECT a FROM t WHERE a = '\\'SECRET\\''"],
      ['clickhouse', "SELECT a FROM t WHERE a = '\\'SECRET\\''"],
      ['snowflake', "SELECT a FROM t WHERE a = '\\'SECRET\\''"],
      ['sqlite', 'SELECT id FROM users WHERE email = "SECRET@x.com"'],
      ['bigquery', 'SELECT id FROM users WHERE email = "SECRET"'],
      ['oracle', "SELECT a FROM t WHERE a = q'[a'b SECRET 'c]'"],
      // The same probes with no system set.
      [undefined, 'SELECT id FROM users WHERE email = "SECRET@x.com"'],
      [undefined, 'SELECT id FROM users WHERE email = "SECRET"'],
      [undefined, "SELECT a FROM t WHERE a = q'[a'b SECRET 'c]'"],
      // An unknown system name reads like none.
      ['somedb', "SELECT a FROM t WHERE a = '\\'SECRET\\''"],
      ['somedb', 'SELECT id FROM users WHERE email = "SECRET"'],
      ['somedb', "SELECT a FROM t WHERE a = q'{SECRET}'"],
      // More of each dialect's own quoting.
      ['oracle', "SELECT a FROM t WHERE a = q'{x SECRET}' AND b = Q'(SECRET)' AND c = nq'<SECRET>' AND d = q'!SECRET!'"],
      ['bigquery', "SELECT r'SECRET\\'', b\"SECRET\", '''SECRET ' x''', \"\"\"SECRET \" y\"\"\" FROM `p.d.t`"],
      ['snowflake', 'SELECT $$SECRET$$ FROM t'],
      ['clickhouse', "SELECT a FROM t WHERE a = 'SECRET' # SECRET"],
      ['sqlite', "SELECT [id] FROM [users] WHERE e = 'SECRET'"],
    ]
    for (const [system, sql] of probes) {
      it(`${system ?? 'no system'}: ${sql.slice(0, 70)}`, () => {
        const out = maskSqlStatement(sql, system) ?? ''
        expect(out).not.toContain('SECRET')
        expect(maskSqlStatement(sql, system) ?? '').toBe(out)
      })
    }

    it('pins the outputs', () => {
      expect(maskSqlStatement("SELECT a FROM t WHERE a = '\\'SECRET\\''")).toBe('SELECT a FROM t WHERE a = ?')
      expect(maskSqlStatement("SELECT a FROM t WHERE a = '\\'SECRET\\''", 'clickhouse')).toBe('SELECT a FROM t WHERE a = ?')
      expect(maskSqlStatement("SELECT a FROM t WHERE a = '\\'SECRET\\''", 'snowflake')).toBe('SELECT a FROM t WHERE a = ?')
      expect(maskSqlStatement('SELECT id FROM users WHERE email = "SECRET@x.com"', 'sqlite')).toBe('SELECT id FROM users WHERE email = ?')
      expect(maskSqlStatement('SELECT id FROM users WHERE email = "SECRET"', 'bigquery')).toBe('SELECT id FROM users WHERE email = ?')
      expect(maskSqlStatement("SELECT a FROM t WHERE a = q'[a'b SECRET 'c]'", 'oracle')).toBe('SELECT a FROM t WHERE a = ?')
      // With no system, q'' quoting fails closed to the verb and tables.
      expect(maskSqlStatement("SELECT a FROM t WHERE a = q'[a'b SECRET 'c]'")).toBe('SELECT FROM t')
      expect(maskSqlStatement('SELECT id FROM users WHERE email = "SECRET"')).toBe('SELECT id FROM users WHERE email = ?')
    })

    it('reads "x" as a literal on an unknown system, losing a quoted identifier rather than keeping a possible string', () => {
      expect(maskSqlStatement('SELECT "id" FROM "users"')).toBe('SELECT ? FROM ?')
      expect(maskSqlStatement('SELECT "id" FROM "users"', 'postgresql')).toBe('SELECT "id" FROM "users"')
      expect(maskSqlStatement('SELECT "id" FROM "users"', 'oracle')).toBe('SELECT "id" FROM "users"')
      // An ANSI string that ends in a backslash runs unterminated under the
      // conservative reading and falls back to the verb and tables.
      expect(maskSqlStatement("SELECT a FROM t WHERE p = 'C:\\'")).toBe('SELECT FROM t')
    })

    it('reads a Prisma query span (no db.system, scope prisma) with "x" as an identifier', () => {
      const attrs: Record<string, unknown> = {
        'db.statement': 'SELECT "public"."User"."id", "public"."User"."email" FROM "public"."User" WHERE "public"."User"."email" = $1 AND "public"."User"."note" = \'SECRET\'',
      }
      maskStatementAttributes(attrs, 'prisma')
      expect(attrs['db.statement']).toBe('SELECT "public"."User"."id", "public"."User"."email" FROM "public"."User" WHERE "public"."User"."email" = $1 AND "public"."User"."note" = ?')
      const other: Record<string, unknown> = { 'db.statement': 'SELECT "id" FROM "t" WHERE e = "SECRET"' }
      maskStatementAttributes(other, 'some-other-scope')
      expect(other['db.statement']).toBe('SELECT ? FROM ? WHERE e = ?')
    })
  })

  it('fails closed to the verb and the tables it read when a quote never ends', () => {
    expect(maskSqlStatement("SELECT a FROM users WHERE email = 'canary@example.com", 'mysql')).toBe('SELECT FROM users')
    expect(maskSqlStatement("UPDATE public.accounts SET x = 'canary", 'postgresql')).toBe('UPDATE public.accounts')
    expect(maskSqlStatement('SELECT $tag$ canary', 'postgresql')).toBe('SELECT')
    expect(maskSqlStatement("/* 'canary' never closed", 'postgresql')).toBeUndefined()
    expect(maskSqlStatement("'canary'", 'mysql')).toBe('?')
  })

  it('keeps what tableFromSqlStatement and columnsFromSqlStatement read', () => {
    // The same text ingest parses: table after FROM/INTO/UPDATE, the INSERT
    // column list, SET targets and WHERE columns are not literals.
    const m = maskSqlStatement("UPDATE `orders` SET `amount` = 12.5, `note` = 'canary' WHERE `id` = 7", 'mysql')
    expect(m).toBe('UPDATE `orders` SET `amount` = ?, `note` = ? WHERE `id` = ?')
  })

  it('caps the input and stays linear on a pathological statement', () => {
    const big = 'SELECT * FROM t WHERE a IN (' + Array.from({ length: 200_000 }, (_, i) => `'canary${i}'`).join(',') + ')'
    const quotes = "SELECT '" + "''".repeat(500_000)
    const dollars = 'SELECT ' + '$a'.repeat(500_000)
    const brackets = 'SELECT ' + '['.repeat(500_000)
    const triples = 'SELECT ' + "'".repeat(1_000_000)
    const qquotes = 'SELECT ' + "q'[".repeat(300_000)
    for (const [s, system] of [big, quotes, dollars, brackets, triples, qquotes].flatMap((x) =>
      ['postgresql', 'mysql', 'oracle', 'bigquery', undefined].map((sys) => [x, sys] as const),
    )) {
      const t0 = performance.now()
      const out = maskSqlStatement(s, system)
      const ms = performance.now() - t0
      expect(ms).toBeLessThan(500)
      expect(out ?? '').not.toContain('canary')
      expect((out ?? '').length).toBeLessThanOrEqual(MAX_STATEMENT_CHARS)
    }
  })
})

describe('maskJsonStatement', () => {
  it('keeps keys and masks every scalar value', () => {
    expect(maskJsonStatement('{"find":"users","filter":{"email":"canary@example.com","age":{"$gt":42}},"tags":["a",1,null,true]}')).toBe(
      '{"find":"?","filter":{"email":"?","age":{"$gt":"?"}},"tags":["?","?",null,"?"]}',
    )
    expect(maskJsonStatement('not json canary')).toBeUndefined()
  })
})

describe('maskStatementAttributes', () => {
  it('masks db.statement and db.query.text for any SQL system, and leaves Redis to its own rule', () => {
    const a: Record<string, unknown> = { 'db.system': 'mysql', 'db.statement': "SELECT 1 FROM t WHERE e = 'canary'" }
    expect(maskStatementAttributes(a)).toBe(true)
    expect(a['db.statement']).toBe('SELECT ? FROM t WHERE e = ?')
    const b: Record<string, unknown> = { 'db.system.name': 'postgresql', 'db.query.text': "SELECT 'canary'" }
    maskStatementAttributes(b)
    expect(b['db.query.text']).toBe('SELECT ?')
    const r: Record<string, unknown> = { 'db.system': 'redis', 'db.statement': 'GET canary' }
    expect(maskStatementAttributes(r)).toBe(false)
    const mc: Record<string, unknown> = { 'db.system': 'memcached', 'db.statement': 'get canary-key', 'db.memcached.key': 'canary-key', 'db.operation': 'get' }
    maskStatementAttributes(mc)
    expect(mc).toEqual({ 'db.system': 'memcached', 'db.statement': 'get', 'db.operation': 'get' })
    const none: Record<string, unknown> = { 'db.statement': "select * from t where x = 'canary'" }
    maskStatementAttributes(none)
    expect(none['db.statement']).toBe('select * from t where x = ?')
  })

  it('is on by default and switched off by NEAT_OTEL_STRIP_STATEMENTS=0', () => {
    expect(stripStatementsEnabled({})).toBe(true)
    for (const off of ['0', 'false', 'off', 'no']) expect(stripStatementsEnabled({ NEAT_OTEL_STRIP_STATEMENTS: off })).toBe(false)
    const span = { kind: 2, attributes: { 'db.system': 'mysql', 'db.statement': "SELECT 'canary'" } as Record<string, unknown> }
    new NeatQueryStripSpanProcessor({ statements: false }).onEnd(span)
    expect(span.attributes['db.statement']).toBe("SELECT 'canary'")
    new NeatQueryStripSpanProcessor().onEnd(span)
    expect(span.attributes['db.statement']).toBe('SELECT ?')
  })
})
