import { describe, it, expect } from 'vitest'
import { MAX_STATEMENT_CHARS, maskJsonStatement, maskSqlStatement } from '../src/sql-mask.js'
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
    for (const s of [big, quotes, dollars, brackets]) {
      const t0 = performance.now()
      const out = maskSqlStatement(s, 'postgresql')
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
