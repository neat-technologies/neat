// Statement literal masking (otel-ingest.md, NEAT's Node preload masks literals
// in database statements before export, #2386; Ingest redacts database error
// text and statement literals, #2384). One implementation for both sides: the
// preload's privacy strip and the daemon's OTLP parse call
// `maskStatementAttributes` with the span's attributes and its instrumentation
// scope name. The tokenizer itself is sql-mask.ts.
import { maskJsonStatement, maskSqlStatement } from './sql-mask.js'

const STATEMENT_KEYS = ['db.statement', 'db.query.text'] as const
// Systems whose statement is a JSON document rather than SQL.
const JSON_STATEMENT_SYSTEMS = new Set(['mongodb', 'mongoose', 'elasticsearch', 'opensearch'])
// Systems whose statement is a command line, not SQL. Redis keeps only its
// command name (the preload's own Redis rule); a memcached statement is its
// command and key, and keeps only the command.
const COMMAND_STATEMENT_SYSTEMS = new Set(['redis', 'memcached'])
// The memcached instrumentation puts the cache key in its own attribute, and a
// key is often built from a user id or an email. Ingest never reads it.
const MEMCACHED_KEY = 'db.memcached.key'

function systemOf(attrs: Record<string, unknown>, scope?: string): string {
  const sys = attrs['db.system'] ?? attrs['db.system.name']
  return typeof sys === 'string' && sys ? sys.toLowerCase() : scope === 'prisma' ? 'prisma' : ''
}

/** Whether a span's statements are masked at all. Redis's own instrumentation keeps only the command. */
export function statementsAreMasked(attrs: Record<string, unknown>, scope?: string): boolean {
  return systemOf(attrs, scope) !== 'redis'
}

/**
 * Mask the literals in a span's statement attributes, in place. Returns
 * whether anything changed. A span with no database system is read with the
 * conservative rules, except a Prisma query span (scope `prisma`), whose SQL
 * quotes identifiers with "". A statement the tokenizer can't read with any
 * verb left is removed.
 */
export function maskStatementAttributes(attrs: Record<string, unknown> | undefined, scope?: string): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  if (!statementsAreMasked(attrs, scope)) return false
  const system = systemOf(attrs, scope)
  let changed = false
  if (system === 'memcached' && MEMCACHED_KEY in attrs) {
    delete attrs[MEMCACHED_KEY]
    changed = true
  }
  for (const key of STATEMENT_KEYS) {
    const v = attrs[key]
    if (typeof v !== 'string') continue
    let next: string | undefined
    if (JSON_STATEMENT_SYSTEMS.has(system)) next = maskJsonStatement(v)
    else if (COMMAND_STATEMENT_SYSTEMS.has(system)) next = /^\s*([A-Za-z][A-Za-z0-9_.-]*)/.exec(v)?.[1]
    else next = maskSqlStatement(v, system)
    if (next === v) continue
    if (next) attrs[key] = next
    else delete attrs[key]
    changed = true
  }
  return changed
}
