import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// connectors.md §2: a customer's connection string may go through a transaction pooler, where the server connection
// outlives NEAT's and serves the app next. So nothing NEAT sends may last longer than its own transaction (#2509).

const PACKAGES = join(__dirname, '../../..')
const READER = 'core/src/connectors/postgres-read.ts'

const POSTGRES_DRIVER =
  /(?:from\s*|import\s*\(?\s*|require\(\s*)['"](?:pg|pg-pool|pg-native|pg-cursor|pg-promise|postgres|@neondatabase\/serverless|@vercel\/postgres|drizzle-orm\/[\w-]*(?:postgres|neon)[\w-]*)(?:\/[^'"]*)?['"]/

// NEAT_, OTEL_ and NODE_ names are environment variables in a message to the user, not database settings.
// What lasts for the whole session: a setting, a lock, a subscription, a temporary table, a prepared statement or a cursor.
const SESSION_WIDE: RegExp[] = [
  /['"`;]\s*SET\s+(?!LOCAL\b|TRANSACTION\b|(?:NEAT|OTEL|NODE)_)(?:SESSION\s+)?(?:\w+(?:\.\w+)?|"[^"]+"|\$\{[^}]*\})\s*(?:=|\bTO\b|\bAS\b)/i,
  /['"`;]\s*SET\s+(?:SESSION\s+)?['"`]\s*\+/i,
  /['"`;]\s*SET\s+(?:SESSION\s+CHARACTERISTICS|ROLE|SESSION\s+AUTHORIZATION|TIME\s+ZONE)\b/i,
  /\bset_config\s*\((?![^)]*,\s*true\s*\))/i,
  /\bpg_(?:try_)?advisory_lock(?:_shared)?\s*\(/i,
  /['"`;]\s*LISTEN\s+["\w]+\s*;?\s*['"`]/,
  /\bCREATE\s+(?:LOCAL\s+|GLOBAL\s+)?TEMP(?:ORARY)?\s/i,
  /['"`;]\s*PREPARE\s+\w+\s*(?:\([^)]*\)\s*)?AS\b/i,
  /\bCURSOR\s+WITH\s+HOLD\b/i,
  // Settings a client sends as it connects, which last as long as the session.
  /\b(?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout)['"]?\s*:/,
  /\boptions['"]?\s*:\s*['"`]\s*-/,
]

const withoutComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const offences = (src: string): string[] => SESSION_WIDE.map((re) => withoutComments(src).match(re)?.[0]).filter((m) => m !== undefined)

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.[cm]?ts$/.test(e.name) ? [join(dir, e.name)] : [],
  )
}
const files = ['core/src', 'mcp/src'].flatMap((d) => sources(join(PACKAGES, d))).map((f) => ({ file: relative(PACKAGES, f), src: readFileSync(f, 'utf8') }))

describe('a Postgres read leaves nothing behind on a pooled connection', () => {
  it('only postgres-read.ts opens a Postgres connection', () => {
    expect(files.length).toBeGreaterThan(100)
    expect(files.filter((f) => POSTGRES_DRIVER.test(withoutComments(f.src))).map((f) => f.file)).toEqual([READER])
  })

  it.each([
    `import pg from 'pg'`,
    `import 'pg'`,
    `import Client from 'pg/lib/client.js'`,
    `await import("pg-pool")`,
    `require('postgres')`,
    `import { drizzle } from 'drizzle-orm/node-postgres'`,
  ])('knows %s opens one', (src) => expect(src).toMatch(POSTGRES_DRIVER))

  it('no statement in core or mcp outlives its transaction', () => {
    expect(files.flatMap((f) => offences(f.src).map((m) => `${f.file}: ${m}`))).toEqual([])
  })

  it('a prepared statement is never named', () => {
    const named = /\.query\s*(?:<[^>]*>)?\(\s*\{[^}]*\bname\s*:/
    expect(files.filter((f) => named.test(withoutComments(f.src))).map((f) => f.file)).toEqual([])
    expect(named.test(`client.query({ name: 'x', text: 'select 1' })`)).toBe(true)
  })

  it.each([
    `query('SET default_transaction_read_only = on')`,
    'query(`SET statement_timeout = ${ms}`)',
    `query("set session search_path to app")`,
    `query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY')`,
    `query('SET ROLE reader')`,
    `query("select set_config('a.b', $1, false)")`,
    `query('select pg_advisory_lock(1)')`,
    `query('select pg_try_advisory_lock(1)')`,
    `query('LISTEN changes')`,
    `query('CREATE TEMP TABLE t (i int)')`,
    `query('PREPARE q AS select 1')`,
    `query('BEGIN; SET statement_timeout = 5')`,
    `query('SET "statement_timeout" = 5')`,
    'query(`SET ${name} = 5`)',
    'query(`SET ${name} TO ${value}`)',
    `query('SET ' + name + ' = 5')`,
    `new Client({ connectionString, statement_timeout: 5000 })`,
    `new Client({ connectionString, options: '-c default_transaction_read_only=on' })`,
  ])('catches %s', (src) => expect(offences(src)).not.toEqual([]))

  it.each([
    'query(`SET LOCAL statement_timeout = ${ms}`)',
    `query('SET TRANSACTION READ ONLY')`,
    `query("select set_config('a.b', $1, true)")`,
    `query('select pg_advisory_xact_lock(1)')`,
    `log('set NEAT_AUTH_TOKEN to the token')`,
  ])('allows %s', (src) => expect(offences(src)).toEqual([]))
})
