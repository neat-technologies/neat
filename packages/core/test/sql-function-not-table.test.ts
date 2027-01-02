// A set-returning function after FROM is a call, never a table (#2651). Observed spans, the static SQL-literal
// extractors and the Neon/PlanetScale statement readers all run tableFromSqlStatement, so this one function decides
// for all of them.

import { describe, expect, it } from 'vitest'
import { tableFromSqlStatement } from '../src/identity/sql-table.js'

describe('tableFromSqlStatement and function calls', () => {
  it.each([
    ['SELECT * FROM app.claim_job()'],
    ['SELECT * FROM generate_series(1, 5)'],
    ['SELECT * FROM "app"."claim_job"()'],
    ['SELECT * FROM claim_job ()'],
    ['SELECT * FROM LATERAL fn(x)'],
    ['SELECT * FROM `fn`(1)'],
    ['select id from unnest($1::int[]) as t(id)'],
  ])('gives no table for a function call: %s', (sql) => {
    expect(tableFromSqlStatement(sql)).toBeNull()
  })

  it.each([
    ['INSERT INTO audit_events (a, b) VALUES ($1, $2)', 'audit_events'],
    ['INSERT INTO "app"."audit_events"(a) VALUES ($1)', 'audit_events'],
    ['SELECT * FROM jobs WHERE id = $1', 'jobs'],
    ['UPDATE jobs SET a = $1 WHERE id = $2', 'jobs'],
    ['DELETE FROM jobs WHERE id = $1', 'jobs'],
    ['SELECT * FROM "Lateral_log"', 'Lateral_log'],
  ])('keeps a real table: %s', (sql, table) => {
    expect(tableFromSqlStatement(sql)).toBe(table)
  })

  it('gives no table for a joined statement, as before, whatever the join holds', () => {
    // The reviewer's three shapes, which a join rule once named wrongly: main gives none for each, and so does this.
    expect(tableFromSqlStatement('UPDATE t SET x = 1 FROM fn() f JOIN u ON u.id = f.id WHERE t.id = u.id')).toBeNull()
    expect(tableFromSqlStatement('INSERT INTO a (x) SELECT b.y FROM fn() f JOIN b ON b.id = f.id')).toBeNull()
    expect(tableFromSqlStatement('SELECT * FROM generate_series(1,3) g, orders o JOIN items i ON i.order_id = o.id')).toBeNull()
    expect(tableFromSqlStatement('SELECT * FROM claim_job() c JOIN jobs j ON j.id = c.id')).toBeNull()
    expect(tableFromSqlStatement('SELECT * FROM jobs JOIN job_runs ON true')).toBeNull()
    expect(tableFromSqlStatement('WITH x AS (SELECT * FROM jobs) SELECT * FROM x')).toBeNull()
  })

  it('reads ONLY as a keyword before the table', () => {
    expect(tableFromSqlStatement('SELECT * FROM ONLY jobs WHERE id = $1')).toBe('jobs')
    expect(tableFromSqlStatement('UPDATE ONLY jobs SET a = $1')).toBe('jobs')
    expect(tableFromSqlStatement('DELETE FROM ONLY "app"."jobs" WHERE id = $1')).toBe('jobs')
  })
})
