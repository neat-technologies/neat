import type {
  DatabaseNode,
  GraphEdge,
} from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
} from '@neat.is/types'
import { canonicalEngine, databaseNameFromNamespace } from '../compat.js'
import { databaseIdentity, localDatabaseIdentity } from '../identity/database.js'
import { plainHost } from '../identity/host.js'
import { edgesInScope, nodeScope, type NeatGraph } from '../graph.js'
import type { SpanIngest } from './context.js'
import type { ParsedSpan } from '../otel.js'
import { collapseNestedDbSpan, type DbCallGroup } from './db-span-pair.js'
import { addErrorToObservedEdge, upsertObservedEdge } from './edges.js'
import { ensureInfraNode } from './service.js'
import { mergeObservedColumns } from './table-column.js'
import { pickAddress, pickAttrFrom } from './span.js'

// DatabaseNode resolution for database spans (ADR-118, ADR-141, ADR-276).
// Moved out of ingest.ts; ingest.ts re-exports the public names.

// Same shape for unseen db.system + host pairs. Engine comes off the OTel
// attribute as a string per Rule 8 — no hardcoded engine list. compatibleDrivers
// is empty until static extraction merges in the matrix-derived drivers.
// Keyed on (engine, host) (ADR-276), the engine canonicalized through the compat
// matrix so the id equals the one static extraction computes for the same store.
export function ensureDatabaseNode(graph: NeatGraph, host: string, rawEngine: string): string {
  const { id, engine } = databaseIdentity(rawEngine, host)
  if (graph.hasNode(id)) return id
  const node: DatabaseNode = {
    id,
    type: NodeType.DatabaseNode,
    name: host,
    engine,
    engineVersion: 'unknown',
    compatibleDrivers: [],
    host,
    discoveredVia: 'otel',
    observedVia: ['otel'],
  }
  graph.addNode(id, node)
  return id
}

// An in-process / embedded database (SQLite, better-sqlite3, an in-memory
// store) crosses no network boundary, so its span carries no peer host to key a
// DatabaseNode on. Key it on a service-scoped local identity instead so two
// services each reading their own `app.db` stay distinct nodes rather than
// collapsing onto one (ADR-118). `name` is the logical database from the span
// (db.name) when present, the engine string otherwise. `host` is intentionally
// omitted — an embedded database has no network host, and evidence is never
// fabricated (file-awareness.md §6); host-mismatch divergence skips a hostless
// DatabaseNode. Returns the node id so the caller can point the CONNECTS_TO edge
// at it. Idempotent — high-volume DB spans upsert, never grow the node set.
export function ensureLocalDatabaseNode(
  graph: NeatGraph,
  serviceName: string,
  name: string,
  engine: string,
): string {
  const { id } = localDatabaseIdentity(serviceName, name)
  if (graph.hasNode(id)) return id
  const node: DatabaseNode = {
    id,
    type: NodeType.DatabaseNode,
    name,
    engine,
    engineVersion: 'unknown',
    compatibleDrivers: [],
    discoveredVia: 'otel',
    observedVia: ['otel'],
  }
  graph.addNode(id, node)
  return id
}

// The database a failed raw transport connect was reaching (#1969). A span such as
// instrumentation-net's `tcp.connect` names only the peer host, and its parent
// (the driver span that knows the engine) ends later, so it is not yet known when
// the child arrives. The service's own OBSERVED edges say which database lives at
// that host: exactly one database it already reaches there is the target; none or
// several name nothing.
export function transportTarget(
  graph: NeatGraph,
  span: ParsedSpan,
  serviceNodeId: string,
): string | undefined {
  const attrs = span.attributes
  const transport = pickAttrFrom(attrs, 'network.transport', 'net.transport')
  const host = pickAttrFrom(attrs, 'server.address', 'net.peer.name')
  if (!transport || !host) return undefined
  const found = new Set<string>()
  for (const src of nodeScope(graph, serviceNodeId)) {
    for (const edgeId of edgesInScope(graph, serviceNodeId, src, 'out')) {
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (e.provenance !== Provenance.OBSERVED || !graph.hasNode(e.target)) continue
      const t = graph.getNodeAttributes(e.target) as DatabaseNode
      if (t.type === NodeType.DatabaseNode && t.host === host) found.add(e.target)
    }
  }
  return found.size === 1 ? [...found][0] : undefined
}

// The node a database span's OBSERVED edge targets, chosen in one place so the
// edge and an incident's `dependencyNode` (ADR-306) always name the same node.
// Read-only: the caller creates the node. A networked database keys on its peer
// host. With no peer host, the service's declared database of the same engine
// wins (ADR-141), so an ORM's host-less span confirms the static dependency
// instead of minting a divergent twin; otherwise a service-local node (ADR-118)
// for a genuinely embedded DB, named by its logical database (db.name) when the
// span carries one, the engine otherwise.
export type DatabaseTarget =
  | { id: string; host: string }
  | { id: string; declared: true }
  | { id: string; localName: string }

export function databaseTarget(
  graph: NeatGraph,
  span: ParsedSpan,
  serviceNodeId: string,
): DatabaseTarget | undefined {
  if (!span.dbSystem) return undefined
  // A peer address that isn't a plain host name or address names no database.
  const host = plainHost(pickAddress(span))
  if (host) return { id: databaseIdentity(span.dbSystem, host).id, host }
  const declared = findDeclaredDatabaseForService(graph, serviceNodeId, span.dbSystem)
  if (declared) return { id: declared, declared: true }
  const localName = span.dbName ?? databaseNameFromNamespace(span.dbSystem, span.dbNamespace) ?? span.dbSystem
  return { id: localDatabaseIdentity(span.service, localName).id, localName }
}

// ADR-141 — an ORM such as Prisma emits a `db.system` span with no peer host
// (its query engine backdates the span off the connection), so a host-less span
// would mint a fresh service-local DatabaseNode and leave the service's
// statically declared database — the one parsed from its connection string / ORM
// schema — with no OBSERVED twin: a false `missing-observed` divergence for a DB
// the service demonstrably hammers. Before minting a local node, fuse onto the
// service's already-declared database of the same engine when there is exactly
// one. Ambiguous (two-plus same-engine declared DBs) or none falls back to the
// ADR-118 service-local node — the fusion never guesses which of several it is.
export function findDeclaredDatabaseForService(
  graph: NeatGraph,
  serviceNodeId: string,
  engine: string,
): string | null {
  if (!graph.hasNode(serviceNodeId)) return null
  // A declared database CONNECTS_TO is file-grained by design — it originates
  // from the config file that named the connection (databases/index.ts,
  // file-awareness §7), not the service node. So scan the service node and every
  // file it CONTAINS for a same-engine EXTRACTED CONNECTS_TO target.
  const sources = nodeScope(graph, serviceNodeId)
  const matches = new Set<string>()
  for (const src of sources) {
    if (!graph.hasNode(src)) continue
    for (const edgeId of graph.outboundEdges(src)) {
      const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (edge.type !== EdgeType.CONNECTS_TO || edge.provenance !== Provenance.EXTRACTED) continue
      if (!graph.hasNode(edge.target)) continue
      const target = graph.getNodeAttributes(edge.target) as DatabaseNode
      if (target.type !== NodeType.DatabaseNode) continue
      if (canonicalEngine(target.engine) !== canonicalEngine(engine)) continue
      matches.add(edge.target)
    }
  }
  return matches.size === 1 ? [...matches][0]! : null
}

// A database span, dispatched from handleSpan when the span carries db.system.
export function ingestDatabaseSpan(s: SpanIngest): void {
  const {
    ctx,
    span,
    ts,
    sourceId,
    isError,
    durationMs,
    errorDetail,
    callSiteEvidence,
    observedSource,
    mintsFromCallerSide,
  } = s
  if (!span.dbSystem) return
  // Database span. A networked database resolves its DatabaseNode by peer
  // host; an in-process / embedded one (SQLite, better-sqlite3, an in-memory
  // store) crosses no network boundary and carries no peer address, so it
  // keys on a service-scoped local identity instead (ADR-118). Both mint the
  // same file-grained service→database CONNECTS_TO OBSERVED edge — the edge
  // that makes a leaf service's datastore reads legible (#576, #546).
  if (mintsFromCallerSide) {
    // The second span of an ORM-over-driver pair is the same query: it adds what
    // the counted span lacked and counts nothing (otel-ingest.md, #2270).
    const pairing = collapseNestedDbSpan(span, s.nowMs)
    if (pairing.duplicate) {
      fillPairedDbCall(s, pairing.group)
      return
    }
    // Engine comes off the OTel attribute as a string per Rule 8 — no
    // hardcoded engine list on either branch.
    const target = databaseTarget(ctx.graph, span, sourceId)!
    const targetId =
      'host' in target
        ? ensureDatabaseNode(ctx.graph, target.host, span.dbSystem)
        : 'localName' in target
          ? ensureLocalDatabaseNode(ctx.graph, span.service, target.localName, span.dbSystem)
          : target.id
    const counted = (r: { edge: { id: string } } | null): void => {
      if (r) pairing.group.edges.push(r.edge.id)
    }
    pairing.group.errored = isError
    counted(upsertObservedEdge(
      ctx.graph,
      EdgeType.CONNECTS_TO,
      observedSource(),
      targetId,
      ts,
      isError,
      { evidence: callSiteEvidence, durationMs, errorDetail, env: s.env, service: s.sourceId },
    ))

    // ADR-148 — a mongodb span also names the collection it operated on, one
    // grain finer than the database node above. Mint an additive OBSERVED
    // CALLS edge to `infra:mongodb-collection:<name>` — the same node id the
    // mongoose extractor emits (ensureInfraNode + infraId match calls/index.ts
    // exactly) — so the declared and observed collection edges fuse instead of
    // twinning. The collection is read straight off the span (dbCollection:
    // db.collection.name / db.mongodb.collection), so it is ground truth where
    // the extractor's Mongoose-pluralized derivation is quirk-wrong. Additive:
    // a mongodb span with no collection still mints only the db-grain edge
    // above.
    if (span.dbSystem === 'mongodb' && span.dbCollection) {
      const collectionId = ensureInfraNode(ctx.graph, 'mongodb-collection', span.dbCollection, 'self')
      counted(upsertObservedEdge(
        ctx.graph,
        EdgeType.CALLS,
        observedSource(),
        collectionId,
        ts,
        isError,
        { evidence: callSiteEvidence, durationMs, errorDetail, env: s.env, service: s.sourceId },
      ))
    }
    // A SQL span's table (ADR-152), recovered from `db.statement` because the
    // SQLAlchemy / dbapi instrumentation carries no table attribute. It mints
    // onto the same `infra:sql-table:<name>` node the SQLAlchemy extractor
    // produces, so the declared and observed table access fuse rather than
    // twin. `db.statement`-derived, so it is ground truth where the extractor's
    // model→table derivation is unresolved; additive to the db-grain edge.
    if (span.dbTable) {
      const tableId = ensureInfraNode(ctx.graph, 'sql-table', span.dbTable, 'self')
      counted(upsertObservedEdge(
        ctx.graph,
        EdgeType.CALLS,
        observedSource(),
        tableId,
        ts,
        isError,
        { evidence: callSiteEvidence, durationMs, errorDetail, env: s.env, service: s.sourceId },
      ))
      // ADR-157 — the same `db.statement` that named the table also names the
      // columns it touched. Merge them onto the table node as OBSERVED column
      // attributes (parsed in `parseOtlpRequest` via `columnsFromSqlStatement`).
      // A statement that recovers no columns (`SELECT *`, a join/subquery
      // degrade) grows nothing.
      mergeObservedColumns(ctx.graph, tableId, span.dbColumns)
    }
  }
}

// The second span of a nested pair, after the first was counted. A failure on it
// is the call's failure: when the counted span was clean, each edge it reached
// gains the error without gaining a call, once per pair. Its columns merge onto
// the table the call reached; when the counted span resolved no table and this
// one names it, the table edge is minted now, once. The database edge the
// counted span minted stays where it is.
function fillPairedDbCall(s: SpanIngest, group: DbCallGroup): void {
  const { ctx, span, ts, isError, durationMs, errorDetail, callSiteEvidence, observedSource } = s
  if (isError && !group.errored) {
    group.errored = true
    for (const id of group.edges) addErrorToObservedEdge(ctx.graph, id, ts, errorDetail)
  }
  if (!span.dbTable || (group.table !== undefined && group.table !== span.dbTable)) return
  const tableId = ensureInfraNode(ctx.graph, 'sql-table', span.dbTable, 'self')
  if (group.table === undefined) {
    group.table = span.dbTable
    const r = upsertObservedEdge(ctx.graph, EdgeType.CALLS, observedSource(), tableId, ts, group.errored, {
      evidence: callSiteEvidence,
      durationMs,
      errorDetail,
      env: s.env, service: s.sourceId,
    })
    if (r) group.edges.push(r.edge.id)
  }
  mergeObservedColumns(ctx.graph, tableId, span.dbColumns)
}

// A Prisma engine query span with no `db.system` (otel-ingest.md, #2271). Prisma
// before 6 names neither the engine nor the host on its spans, but static
// extraction already read both from the service's schema datasource: the
// DatabaseNode an EXTRACTED CONNECTS_TO from a `.prisma` file targets. Exactly
// one such database gets the OBSERVED edge; none or several get nothing, and the
// gap is logged once per service.
export function findPrismaDatasourceForService(
  graph: NeatGraph,
  serviceNodeId: string,
): { id: string } | { missing: 'none' | 'ambiguous'; count: number } {
  const matches = new Set<string>()
  if (graph.hasNode(serviceNodeId)) {
    for (const src of nodeScope(graph, serviceNodeId)) {
      if (!graph.hasNode(src)) continue
      for (const edgeId of graph.outboundEdges(src)) {
        const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
        if (edge.type !== EdgeType.CONNECTS_TO || edge.provenance !== Provenance.EXTRACTED) continue
        if (!edge.evidence?.file?.endsWith('.prisma')) continue
        if (!graph.hasNode(edge.target)) continue
        const target = graph.getNodeAttributes(edge.target) as DatabaseNode
        if (target.type !== NodeType.DatabaseNode) continue
        matches.add(edge.target)
      }
    }
  }
  if (matches.size === 1) return { id: [...matches][0]! }
  return { missing: matches.size === 0 ? 'none' : 'ambiguous', count: matches.size }
}

export const prismaUnmatchedWarnedServices = new Set<string>()

export function resetPrismaUnmatchedWarnings(): void {
  prismaUnmatchedWarnedServices.clear()
}

function warnPrismaUnmatched(service: string, missing: 'none' | 'ambiguous', count: number): void {
  if (prismaUnmatchedWarnedServices.has(service)) return
  prismaUnmatchedWarnedServices.add(service)
  const why =
    missing === 'none'
      ? 'no Prisma datasource was extracted for it'
      : `${count} Prisma datasources were extracted for it and the span names none of them`
  console.warn(`[neat] ${service}: Prisma query spans carry no db.system and ${why}, so they mint no database edge.`)
}

export function ingestPrismaQuerySpan(s: SpanIngest): void {
  const { ctx, span, ts, sourceId, isError, durationMs, errorDetail, callSiteEvidence, observedSource } = s
  if (!span.prismaQuery || span.dbSystem) return
  const found = findPrismaDatasourceForService(ctx.graph, sourceId)
  if (!('id' in found)) {
    warnPrismaUnmatched(span.service, found.missing, found.count)
    return
  }
  const opts = { evidence: callSiteEvidence, durationMs, errorDetail, env: s.env, service: s.sourceId }
  upsertObservedEdge(ctx.graph, EdgeType.CONNECTS_TO, observedSource(), found.id, ts, isError, opts)
  if (span.dbTable) {
    const tableId = ensureInfraNode(ctx.graph, 'sql-table', span.dbTable, 'self')
    upsertObservedEdge(ctx.graph, EdgeType.CALLS, observedSource(), tableId, ts, isError, opts)
    mergeObservedColumns(ctx.graph, tableId, span.dbColumns)
  }
}
