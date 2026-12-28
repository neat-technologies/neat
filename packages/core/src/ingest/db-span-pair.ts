import type { ParsedSpan } from '../otel.js'
import { dbStatementKey, statementPairKey } from '../otel-redact.js'
import { PARENT_SPAN_CACHE_SIZE, PARENT_SPAN_CACHE_TTL_MS, parentSpanKey } from './service.js'
import { WIRE_SPAN_KIND_CLIENT } from './span.js'

// One query, two CLIENT spans (otel-ingest.md, "A database span nested in a
// database span for the same statement is one call", #2270). An ORM's
// instrumentation that makes its span the active context gets the driver's span
// for the same query as its child: knex over pg, for one. Ingest counts the pair
// once. Whichever span arrives first is counted; the second finds it here.

// What the counted call of a pair reached, shared by every span that joined it,
// so a later span fills in only what the counted one lacked.
export interface DbCallGroup {
  table?: string
  // The OBSERVED edges the counted span upserted, and whether the call has
  // already been recorded as failing on them.
  edges: string[]
  errored: boolean
}

interface DbSpanEntry {
  service: string
  system: string
  statement: string
  parentKey?: string
  expiresAt: number
  // This span already took a nested child into its call: a second child with
  // the same statement is a real second query (an ORM retry) and counts.
  absorbedChild: boolean
  // This span already joined its parent's call.
  joinedParent: boolean
  group: DbCallGroup
}

const entries = new Map<string, DbSpanEntry>()
// parent key -> keys of the cached spans whose parent it is, so a parent that
// arrives after its child can find it.
const childrenByParent = new Map<string, Set<string>>()

function newGroup(span: ParsedSpan): DbCallGroup {
  return { ...(span.dbTable ? { table: span.dbTable } : {}), edges: [], errored: false }
}

export function resetDbSpanPairs(): void {
  entries.clear()
  childrenByParent.clear()
}

// The SQL text, under either semconv key (`db.statement` before 1.30,
// `db.query.text` after), the same order `parseOtlpRequest` reads them in.
function statementOf(span: ParsedSpan): string | undefined {
  const a = span.attributes
  if (typeof a['db.statement'] === 'string') return a['db.statement'] as string
  if (typeof a['db.query.text'] === 'string') return a['db.query.text'] as string
  return undefined
}

// The one rewrite the captured pairs need: knex writes `?` where pg writes `$1`
// for the same query. Everything else compares byte for byte, so two different
// queries never read as one. The key is hashed, and parseOtlpRequest takes it
// from the statement before ingest masks its literals (otel-redact.ts, #2384).
export { dbStatementKey }

function pairKeyOf(span: ParsedSpan, statement: string): string {
  return span.dbStatementKey ?? statementPairKey(statement)
}

function forget(key: string): void {
  const e = entries.get(key)
  if (!e) return
  entries.delete(key)
  if (e.parentKey) {
    const siblings = childrenByParent.get(e.parentKey)
    siblings?.delete(key)
    if (siblings && siblings.size === 0) childrenByParent.delete(e.parentKey)
  }
}

export interface DbSpanPairing {
  duplicate: boolean
  group: DbCallGroup
}

// Decide whether this database span is the second span of a nested pair. Only a
// CLIENT span with a database system and a statement takes part; a parent and
// its own child pair when service, trace, system and statement all match.
// Siblings never pair, and a span takes at most one child.
export function collapseNestedDbSpan(span: ParsedSpan, now: number): DbSpanPairing {
  const statement = statementOf(span)
  if (
    span.kind !== WIRE_SPAN_KIND_CLIENT ||
    !span.dbSystem ||
    statement === undefined ||
    !span.traceId ||
    !span.spanId
  ) {
    return { duplicate: false, group: newGroup(span) }
  }
  const system = span.dbSystem
  const key = parentSpanKey(span.traceId, span.spanId)
  const statementKey = pairKeyOf(span, statement)
  const matches = (e: DbSpanEntry | undefined): e is DbSpanEntry =>
    e !== undefined &&
    e.expiresAt > now &&
    e.service === span.service &&
    e.system === system &&
    e.statement === statementKey

  // A span seen again (an exporter retry) starts over as a new arrival.
  forget(key)

  const parentKey = span.parentSpanId ? parentSpanKey(span.traceId, span.parentSpanId) : undefined
  let group: DbCallGroup | undefined
  let joinedParent = false
  let absorbedChild = false

  const parent = parentKey ? entries.get(parentKey) : undefined
  if (matches(parent) && !parent.absorbedChild) {
    parent.absorbedChild = true
    joinedParent = true
    group = parent.group
  } else {
    for (const childKey of childrenByParent.get(key) ?? []) {
      const child = entries.get(childKey)
      if (matches(child) && !child.joinedParent) {
        child.joinedParent = true
        absorbedChild = true
        group = child.group
        break
      }
    }
  }

  const duplicate = group !== undefined
  const entry: DbSpanEntry = {
    service: span.service,
    system,
    statement: statementKey,
    ...(parentKey ? { parentKey } : {}),
    expiresAt: now + PARENT_SPAN_CACHE_TTL_MS,
    absorbedChild,
    joinedParent,
    group: group ?? newGroup(span),
  }
  entries.set(key, entry)
  if (parentKey) {
    let set = childrenByParent.get(parentKey)
    if (!set) childrenByParent.set(parentKey, (set = new Set()))
    set.add(key)
  }
  while (entries.size > PARENT_SPAN_CACHE_SIZE) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    forget(oldest)
  }
  return { duplicate, group: entry.group }
}
