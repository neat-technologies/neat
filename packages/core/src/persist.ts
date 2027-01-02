import { promises as fs } from 'node:fs'
import { withoutBuildOutputFiles } from './build-output.js'
import path from 'node:path'
import {
  ENV_UNKNOWN,
  EdgeType,
  NodeType,
  Provenance,
  databaseId,
  inferredEdgeId,
  infraId,
  isAgentSessionNodeId,
  legacyDatabaseId,
  normalizeEnv,
  observedEdgeId,
  parseEdgeId,
  parseServiceId,
  serviceId,
} from '@neat.is/types'
import { canonicalEngine } from './compat.js'
import { plainHost } from './identity/host.js'
import { scrubEdgeText } from './credential-scrub.js'
import type { NeatGraph } from './graph.js'
import { mutationCount } from './ref-registry.js'
import { cpuHold } from './cpu-hold.js'

export const SCHEMA_VERSION = 13

export interface PersistedGraph {
  schemaVersion: number
  exportedAt: string
  graph: ReturnType<NeatGraph['export']>
}

// v1 → v2: ServiceNode shed `pgDriverVersion` (ADR-019). Compat traversal reads
// `dependencies[driver]` instead. Strip the field from any v1 snapshot rather
// than hard-failing — a stale snapshot on disk shouldn't cost a re-extract.
function migrateV1ToV2(payload: PersistedGraph): PersistedGraph {
  const nodes = (payload.graph as { nodes?: Array<{ attributes?: Record<string, unknown> }> })
    .nodes
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      if (node.attributes && 'pgDriverVersion' in node.attributes) {
        delete node.attributes.pgDriverVersion
      }
    }
  }
  return { ...payload, schemaVersion: 2 }
}

// v2 → v3: Provenance enum shrinks to four values (ADR-068). Any edge whose
// provenance still carries the pre-v0.3.5 'FRONTIER' literal is rewritten to
// Provenance.OBSERVED on load. The target ref is unchanged — FrontierNodes
// remain placeholders for unresolved peers; only how the edge was labelled
// changes. If the edge id still carries the legacy provenance segment, it
// is re-keyed to the OBSERVED wire format so consumers that parse the id
// (traversal, divergence query, MCP) see the same shape downstream.
//
// The 'FRONTIER' string literal here is the only place in the codebase that
// recognises the legacy value; the Rule 1 contract scan exempts persist.ts
// for exactly this reason.
// v3 → v4: ServiceNode identity gains an optional env discriminator
// (ADR-074 §2). The v4 wire format reads as a superset of v3 — the
// env-less `service:<name>` form is preserved as the env=`'unknown'`
// node and the v3 → v4 migration is a version-only bump.
//
// Edges and node ids that pre-date the env discriminator remain valid v4
// ids; no rewrite is needed. Idempotent — re-running on a v4 snapshot
// produces an identical payload.
function migrateV3ToV4(payload: PersistedGraph): PersistedGraph {
  return { ...payload, schemaVersion: 4 }
}

// v4 → v5: the node union gains `SymbolNode` — a symbol under a file at
// definition-span grain (ADR-158). The v5 wire format is a strict superset of
// v4: a v4 snapshot simply carries no symbols, and re-extraction mints them on
// the next pass. There is no field to rewrite and nothing to backfill — an older
// snapshot's files and edges stay valid v5 verbatim — so this is a version-only
// bump, the same shape as the v3 → v4 env-discriminator migration. Idempotent.
function migrateV4ToV5(payload: PersistedGraph): PersistedGraph {
  return { ...payload, schemaVersion: 5 }
}

// v5 → v6: a table-grain InfraNode gains a `columns` attribute list (ADR-157 §1)
// — columns are provenanced attributes on the table node, observed from the
// `db.statement` production runs. The v6 wire format is a strict superset of v5:
// an older snapshot's table nodes simply carry no columns, and re-ingestion lands
// them on the next production statement. Backfill `columns: []` on every table
// InfraNode (`sql-table` / `supabase-table`) that lacks it, so a loaded snapshot
// reads uniform — present-and-empty rather than absent — the same shape the mint
// path grows thereafter. A non-table InfraNode is left untouched (it carries no
// columns). Idempotent — re-running on a v6 snapshot changes nothing.
function migrateV5ToV6(payload: PersistedGraph): PersistedGraph {
  const nodes = (payload.graph as {
    nodes?: Array<{ attributes?: Record<string, unknown> }>
  }).nodes
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      const attrs = node.attributes
      if (!attrs || attrs.type !== NodeType.InfraNode) continue
      if (attrs.kind !== 'sql-table' && attrs.kind !== 'supabase-table') continue
      if (!Array.isArray(attrs.columns)) attrs.columns = []
    }
  }
  return { ...payload, schemaVersion: 6 }
}

// v6 → v7: the node union gains `ServerActionNode` — a Next.js Server Action at
// (service, module, exportName) grain (ADR-168). The v7 wire format is a strict
// superset of v6: a v6 snapshot simply carries no actions, and re-extraction
// mints them on the next pass. There is no field to rewrite and nothing to
// backfill — an older snapshot's nodes and edges stay valid v7 verbatim — so this
// is a version-only bump, the same shape as the v4 → v5 SymbolNode migration.
// Idempotent — re-running on a v7 snapshot produces an identical payload.
function migrateV6ToV7(payload: PersistedGraph): PersistedGraph {
  return { ...payload, schemaVersion: 7 }
}

// v7 → v8: the node union gains `DependencyNode`, a resolved third-party package
// version (ADR-274), and an edge gains the optional `dependency` facts a
// service's DEPENDS_ON edge to it carries. A v7 snapshot carries neither, and the
// next extract pass mints them from the lockfile, so this is a version-only bump,
// the same shape as v6 → v7. Idempotent.
function migrateV7ToV8(payload: PersistedGraph): PersistedGraph {
  return { ...payload, schemaVersion: 8 }
}

// v8 → v9: a networked DatabaseNode is keyed on (engine, host), not host alone
// (ADR-276): `database:<host>` becomes `database:<engine>:<host>`. Every such
// node carries its engine as an attribute, so the rewrite is deterministic: the
// node is re-keyed, and every edge into or out of it is re-pointed and re-keyed
// (an edge id ends in `<source>-><target>`). A node already at the new id, a
// service-local `database:<service>/<name>` node, and a node with no host are
// left alone. A host that held two engines before v9 was one node with the last
// engine written; it migrates as that engine, and the next observation of the
// other engine mints its own node. Idempotent.
function migrateV8ToV9(payload: PersistedGraph): PersistedGraph {
  const g = payload.graph as {
    nodes?: Array<{ key: string; attributes?: Record<string, unknown> }>
    edges?: Array<{ key?: string; source: string; target: string; attributes?: Record<string, unknown> }>
  }
  const nodes = Array.isArray(g.nodes) ? g.nodes : []
  const taken = new Set(nodes.map((n) => n.key))
  const renamed = new Map<string, string>()
  for (const node of nodes) {
    const a = node.attributes
    if (!a || a.type !== NodeType.DatabaseNode) continue
    const host = typeof a.host === 'string' ? a.host : undefined
    if (!host || node.key !== legacyDatabaseId(host)) continue
    const engine = canonicalEngine(typeof a.engine === 'string' ? a.engine : undefined)
    const next = databaseId(engine, host)
    if (taken.has(next)) continue
    renamed.set(node.key, next)
    taken.add(next)
    node.key = next
    a.id = next
    a.engine = engine
  }
  if (renamed.size > 0 && Array.isArray(g.edges)) {
    for (const edge of g.edges) {
      const source = renamed.get(edge.source) ?? edge.source
      const target = renamed.get(edge.target) ?? edge.target
      if (source === edge.source && target === edge.target) continue
      const tail = `${edge.source}->${edge.target}`
      const a = edge.attributes
      const oldId = typeof a?.id === 'string' ? a.id : edge.key
      const newId = oldId?.endsWith(tail) ? oldId.slice(0, -tail.length) + `${source}->${target}` : oldId
      edge.source = source
      edge.target = target
      if (a) {
        a.source = source
        a.target = target
        if (newId !== undefined) a.id = newId
      }
      if (edge.key !== undefined && newId !== undefined) edge.key = newId
    }
  }
  return { ...payload, schemaVersion: 9 }
}

// v9 → v10: a static node and an EXTRACTED edge record the repositories whose
// extraction pass declared them, `declaredBy` (#1698 slice zero, #1729). The one
// owner a v9 snapshot already records is a FileNode's `source` (ADR-233), so each
// FileNode with one is seeded `declaredBy: [source]`. Nothing else is inferred:
// every other element's declarers are absent, read as unknown, and stamped by the
// next pass that names a source. A node already carrying `declaredBy` is left
// alone. Idempotent.
function migrateV9ToV10(payload: PersistedGraph): PersistedGraph {
  const nodes = (payload.graph as { nodes?: Array<{ attributes?: Record<string, unknown> }> }).nodes
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      const a = node.attributes
      if (!a || a.type !== NodeType.FileNode || a.declaredBy !== undefined) continue
      if (typeof a.source === 'string' && a.source.length > 0) a.declaredBy = [a.source]
    }
  }
  return { ...payload, schemaVersion: 10 }
}

// v10 → v11: environment is a dimension of runtime evidence, not part of a code
// node's identity (ADR-280 decision 10). Runtime edge ids now carry their
// environment, and `unknown` keeps the env-less form, so every OBSERVED, INFERRED
// and STALE edge already on disk is the `unknown` edge under its existing id and
// needs no rewrite. Two things do change:
//
// - An env-tagged service twin (`service:<name>:<env>`) that an older daemon
//   minted beside a statically extracted service of the same name (compared
//   without case) is folded into the extracted node. Its edges move onto the
//   extracted node, and its runtime edges are re-keyed to the twin's environment,
//   which is where that evidence came from. An edge that lands on an id already
//   present is merged into it: counts are added and the later `lastObserved` kept.
//   The twin's own attributes go with it.
// - An OTel-only service whose id carries an environment that normalisation now
//   changes (`service:checkout:Prod`) moves to the normalised id, so the next span
//   from that environment lands on the same node.
//
// Past incidents with no `env` read as `unknown`; they live in the incident ledger,
// not the snapshot, and nothing is rewritten for them. Idempotent.
type SerializedNode = { key: string; attributes?: Record<string, unknown> }
type SerializedEdge = { key?: string; source: string; target: string; attributes?: Record<string, unknown> }

function mergeEdgeAttributes(into: Record<string, unknown>, from: Record<string, unknown>): void {
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0)
  if (into.callCount !== undefined || from.callCount !== undefined) into.callCount = num(into.callCount) + num(from.callCount)
  const a = into.signal as Record<string, unknown> | undefined
  const b = from.signal as Record<string, unknown> | undefined
  if (a && b) {
    a.spanCount = num(a.spanCount) + num(b.spanCount)
    a.errorCount = num(a.errorCount) + num(b.errorCount)
  } else if (!a && b) {
    into.signal = b
  }
  const la = typeof into.lastObserved === 'string' ? into.lastObserved : undefined
  const lb = typeof from.lastObserved === 'string' ? from.lastObserved : undefined
  if (lb && (!la || lb > la)) into.lastObserved = lb
  // A route's real use (production-comparison.md section 1): the newest of the two, watched since the earlier.
  if (from.useCount !== undefined) into.useCount = num(into.useCount) + num(from.useCount)
  const later = (k: string, newer: boolean): void => {
    const [x, y] = [into[k], from[k]]
    if (typeof y === 'string' && (typeof x !== 'string' || (newer ? y > x : y < x))) into[k] = y
  }
  later('lastUse', true)
  later('useSince', false)
}

function migrateV10ToV11(payload: PersistedGraph): PersistedGraph {
  const g = payload.graph as { nodes?: SerializedNode[]; edges?: SerializedEdge[] }
  const nodes = Array.isArray(g.nodes) ? g.nodes : []
  const edges = Array.isArray(g.edges) ? g.edges : []

  // Statically extracted services by lower-cased name. Two with one name is an
  // ambiguity the fold does not resolve: neither is used.
  const extractedByName = new Map<string, string | null>()
  for (const n of nodes) {
    const a = n.attributes
    if (!a || a.type !== NodeType.ServiceNode || a.discoveredVia === 'otel') continue
    if (typeof a.name !== 'string') continue
    const k = a.name.toLowerCase()
    extractedByName.set(k, extractedByName.has(k) ? null : n.key)
  }
  const taken = new Set(nodes.map((n) => n.key))

  // old node id → { id it moves to, environment its runtime edges carry }
  const moves = new Map<string, { to: string; env: string }>()
  const dropped = new Set<string>()
  for (const n of nodes) {
    const a = n.attributes
    if (!a || a.type !== NodeType.ServiceNode) continue
    const parsed = parseServiceId(n.key)
    if (!parsed || parsed.env === ENV_UNKNOWN) continue
    const name = typeof a.name === 'string' ? a.name : parsed.name
    const extracted = extractedByName.get(name.toLowerCase())
    if (extracted && extracted !== n.key && a.discoveredVia === 'otel') {
      moves.set(n.key, { to: extracted, env: normalizeEnv(parsed.env) })
      dropped.add(n.key)
      continue
    }
    const env = normalizeEnv(parsed.env)
    const next = serviceId(parsed.name, env)
    if (next === n.key) continue
    if (taken.has(next)) {
      moves.set(n.key, { to: next, env: ENV_UNKNOWN })
      dropped.add(n.key)
      continue
    }
    moves.set(n.key, { to: next, env: ENV_UNKNOWN })
    taken.add(next)
    n.key = next
    a.id = next
    if (env === ENV_UNKNOWN) delete a.env
    else a.env = env
  }
  if (moves.size === 0) return { ...payload, schemaVersion: 11 }

  const keptNodes = nodes.filter((n) => !dropped.has(n.key))
  const byId = new Map<string, SerializedEdge>()
  for (const e of edges) {
    const id = typeof e.attributes?.id === 'string' ? e.attributes.id : e.key
    if (id) byId.set(id, e)
  }
  const keptEdges: SerializedEdge[] = []
  for (const e of edges) {
    const a = e.attributes ?? {}
    const oldId = typeof a.id === 'string' ? a.id : e.key
    const sm = moves.get(e.source)
    const tm = moves.get(e.target)
    if (!sm && !tm) {
      keptEdges.push(e)
      continue
    }
    const source = sm?.to ?? e.source
    const target = tm?.to ?? e.target
    const env = sm?.env !== undefined && sm.env !== ENV_UNKNOWN ? sm.env : tm?.env ?? ENV_UNKNOWN
    const parsed = oldId ? parseEdgeId(oldId) : null
    let newId: string | undefined
    if (parsed && parsed.provenance === 'OBSERVED') newId = observedEdgeId(source, target, parsed.type, env)
    else if (parsed && parsed.provenance === 'INFERRED') newId = inferredEdgeId(source, target, parsed.type, env)
    else {
      const tail = `${e.source}->${e.target}`
      newId = oldId?.endsWith(tail) ? oldId.slice(0, -tail.length) + `${source}->${target}` : oldId
    }
    if (oldId) byId.delete(oldId)
    const runtime = parsed && (parsed.provenance === 'OBSERVED' || parsed.provenance === 'INFERRED')
    if (runtime && env !== ENV_UNKNOWN) a.env = env
    const clash = newId ? byId.get(newId) : undefined
    if (clash && clash !== e) {
      if (clash.attributes) mergeEdgeAttributes(clash.attributes, a)
      continue
    }
    e.source = source
    e.target = target
    a.source = source
    a.target = target
    if (newId !== undefined) {
      a.id = newId
      if (e.key !== undefined) e.key = newId
      byId.set(newId, e)
    }
    e.attributes = a
    keptEdges.push(e)
  }
  g.nodes = keptNodes
  g.edges = keptEdges
  return { ...payload, schemaVersion: 11 }
}

function migrateV2ToV3(payload: PersistedGraph): PersistedGraph {
  const edges = (payload.graph as {
    edges?: Array<{
      key?: string
      attributes?: Record<string, unknown>
    }>
  }).edges
  if (Array.isArray(edges)) {
    for (const edge of edges) {
      const attrs = edge.attributes
      // 'FRONTIER' is the pre-v0.3.5 literal — read-only here, never written
      // by current producers. The rewrite swaps to Provenance.OBSERVED.
      if (!attrs || attrs.provenance !== 'FRONTIER') continue
      attrs.provenance = Provenance.OBSERVED
      const type = typeof attrs.type === 'string' ? attrs.type : undefined
      const source = typeof attrs.source === 'string' ? attrs.source : undefined
      const target = typeof attrs.target === 'string' ? attrs.target : undefined
      if (type && source && target) {
        const newId = observedEdgeId(source, target, type)
        attrs.id = newId
        if (edge.key) edge.key = newId
      }
    }
  }
  return { ...payload, schemaVersion: 3 }
}

async function ensureDir(filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
}

// How much serialized text to accumulate before flushing to the file handle.
// Big enough that a large graph costs few syscalls, small enough that the
// buffer never approaches V8's per-string ceiling (#1254).
const WRITE_FLUSH_CHARS = 4 * 1024 * 1024

// `JSON.stringify(value)` returns `undefined` for undefined/function/symbol,
// and the two containers disagree about what to do with that: an object omits
// the key, an array writes `null`. Both helpers below follow that so the
// streamed bytes match what `JSON.stringify(payload)` would have produced.
function jsonOrUndefined(value: unknown): string | undefined {
  return JSON.stringify(value)
}

function* serializeArray(items: readonly unknown[]): Generator<string> {
  yield '['
  for (let i = 0; i < items.length; i++) {
    if (i > 0) yield ','
    yield jsonOrUndefined(items[i]) ?? 'null'
  }
  yield ']'
}

// A plain object — the only thing worth descending into. A class instance or a
// Date has its own JSON representation and must be stringified whole.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// One object, descending into nested plain objects and streaming arrays element
// by element. Descending matters: the unbounded arrays are `nodes` and `edges`
// *inside* `payload.graph`, so stopping at the top level would stringify the
// whole graph in one call and stream nothing.
function* serializeObject(obj: Record<string, unknown>): Generator<string> {
  yield '{'
  let first = true
  for (const key of Object.keys(obj)) {
    const value = obj[key]
    const descend = Array.isArray(value) || isPlainObject(value)
    // Match JSON.stringify's object rule: a key whose value serializes to
    // undefined is omitted entirely, comma included.
    if (!descend && jsonOrUndefined(value) === undefined) continue
    if (!first) yield ','
    first = false
    yield `${JSON.stringify(key)}:`
    if (Array.isArray(value)) yield* serializeArray(value)
    else if (isPlainObject(value)) yield* serializeObject(value)
    else yield jsonOrUndefined(value)!
  }
  yield '}'
}

/**
 * The snapshot as a stream of chunks whose concatenation is byte-identical to
 * `JSON.stringify(payload)`.
 *
 * Exported for the test that asserts exactly that. Keys are walked in their own
 * insertion order rather than a hardcoded list, so graphology adding a key to
 * `export()` changes the output the same way it always would have, and the
 * on-disk shape stays whatever the readers already expect.
 */
export function* serializeGraphChunks(payload: PersistedGraph): Generator<string> {
  yield* serializeObject(payload as unknown as Record<string, unknown>)
}

/**
 * Write the snapshot, atomically, without ever holding it as one string.
 *
 * `JSON.stringify` on a whole large graph hits V8's ~2^29-character cap and
 * throws `RangeError: Invalid string length` (#1254) — extraction finishes and
 * the snapshot is simply lost. Streaming the two big arrays element by element
 * bounds the file by disk rather than by string length. The bytes are identical
 * to what the single-call version wrote, so `loadGraphFromDisk` and every other
 * reader are untouched.
 *
 * Note the read side still holds the file as one string, so a snapshot past the
 * same cap will write but not load back. That ceiling is real and separate.
 */
// Saves to one path run one at a time. Every save writes `<outPath>.tmp` and renames
// it into place, so two at once (the persist loop and a durable tenant's graph write,
// ADR-302) could interleave into the file that is renamed in.
const savesInFlight = new Map<string, Promise<void>>()

// What the last save to a path wrote, so the persist loop can tell a graph that
// needs saving from one whose snapshot already holds it: the graph's mutation
// count at the export, and the file that was renamed into place. Kept per graph,
// weakly, like the counter itself.
interface SavedSnapshot {
  mutation: number
  ino: number
  size: number
  mtimeMs: number
}
const lastSaves = new WeakMap<NeatGraph, Map<string, SavedSnapshot>>()

/**
 * Whether the snapshot at `outPath` already holds `graph` as it is now: the graph
 * has not changed since this process last saved it there, and the file that save
 * renamed into place is still the one on disk. A snapshot another process rewrote
 * or removed is not current, so the loop puts this graph back on its next tick.
 */
export async function snapshotIsCurrent(graph: NeatGraph, outPath: string): Promise<boolean> {
  const saved = lastSaves.get(graph)?.get(path.resolve(outPath))
  if (!saved || saved.mutation !== mutationCount(graph)) return false
  try {
    const onDisk = await fs.stat(outPath)
    return onDisk.ino === saved.ino && onDisk.size === saved.size && onDisk.mtimeMs === saved.mtimeMs
  } catch {
    return false
  }
}

export async function saveGraphToDisk(graph: NeatGraph, outPath: string): Promise<void> {
  const prior = savesInFlight.get(outPath) ?? Promise.resolve()
  const run = prior.catch(() => undefined).then(() => writeGraphToDisk(graph, outPath))
  const settled = run.catch(() => undefined)
  savesInFlight.set(outPath, settled)
  void settled.then(() => {
    if (savesInFlight.get(outPath) === settled) savesInFlight.delete(outPath)
  })
  return run
}

async function writeGraphToDisk(graph: NeatGraph, outPath: string): Promise<void> {
  await ensureDir(outPath)
  // Read in the same synchronous step as the export below, so it counts exactly
  // the changes this file will hold. A change made while the file is being written
  // moves the count on, and the next tick saves again.
  const mutation = mutationCount(graph)
  const payload: PersistedGraph = {
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    graph: withoutLiveOnlyAttributes(graph.export()),
  }
  // The agent-session layer never enters graph.json (agent-sessions.md §6): it is
  // split off here and kept in its own local file, written below.
  const sessions = splitAgentSessionLayer(payload.graph)
  payload.graph = sessions.rest
  // Atomic write: drop into <name>.tmp first, then rename. A crash mid-write
  // leaves the previous snapshot intact instead of a half-truncated file.
  const tmp = `${outPath}.tmp`
  const handle = await fs.open(tmp, 'w')
  let written: { ino: number; size: number; mtimeMs: number }
  try {
    let buffered = ''
    for (const chunk of serializeGraphChunks(payload)) {
      buffered += chunk
      if (buffered.length >= WRITE_FLUSH_CHARS) {
        await handle.write(buffered, null, 'utf8')
        buffered = ''
      }
    }
    if (buffered.length > 0) await handle.write(buffered, null, 'utf8')
    // Taken from the open file, which the rename then moves into place unchanged,
    // so it is this save's file and never one another process put there since.
    written = await handle.stat()
  } finally {
    await handle.close()
  }
  await fs.rename(tmp, outPath)
  await saveAgentSessionLayer(graph, sessions.layer, outPath)
  // Recorded last: a save that failed anywhere above leaves the snapshot not
  // current, and the next tick tries again.
  let saves = lastSaves.get(graph)
  if (!saves) {
    saves = new Map()
    lastSaves.set(graph, saves)
  }
  saves.set(path.resolve(outPath), {
    mutation,
    ino: written.ino,
    size: written.size,
    mtimeMs: written.mtimeMs,
  })
}

/**
 * Bring a snapshot forward to the current schema, or say why it can't be.
 *
 * The chain used to live inside `loadGraphFromDisk`, which meant only a snapshot
 * read off disk got migrated. `POST /snapshot` had the same payload and no way
 * to reach the migrations, so it compared versions for exact equality and
 * rejected anything else — and a `neat sync --to` from any CLI older than the
 * daemon answered 400 (#1307). One schema bump is enough to break every already
 * published client's push, which is not a cost a version-only bump should carry.
 *
 * Throws on a version this build can't reach: a snapshot newer than the daemon
 * (nothing to migrate *down*), or older than the first migration.
 */
// Node attributes that live on the running graph only and never enter a snapshot,
// in either direction. A faulted workload's redacted env/args/process log (ADR-243)
// is live runtime state under the connectors.md §6 carve-out from Rule 13: it is
// read through the graph by every surface, but it is never written to graph.json,
// pushed by `neat sync`, or accepted from an incoming snapshot. The k8s poll puts
// it back on the node after a restart while the fault is still live.
export const LIVE_ONLY_NODE_ATTRIBUTES: readonly string[] = ['observedDeployContext']

export function withoutLiveOnlyAttributes<T>(exported: T): T {
  const nodes = (exported as { nodes?: Array<{ attributes?: Record<string, unknown> }> })?.nodes
  if (!Array.isArray(nodes)) return exported
  for (const node of nodes) {
    if (!node.attributes) continue
    for (const key of LIVE_ONLY_NODE_ATTRIBUTES) delete node.attributes[key]
  }
  return exported
}

// The credential scrub over a snapshot's edges (#1759): the free text an edge
// carries, `evidence.snippet` and `signal.lastError.message`, through the same
// value redaction every ledger row gets. The producers scrub as they write; this
// catches an edge written before they did, in a snapshot read off disk or pushed
// over POST /snapshot. Rewrites the edges in place and returns how many changed.
function scrubSnapshotEdges(exported: PersistedGraph['graph']): number {
  const edges = (exported as { edges?: Array<{ attributes?: unknown }> })?.edges
  if (!Array.isArray(edges)) return 0
  let scrubbed = 0
  for (const edge of edges) {
    if (!edge.attributes) continue
    const clean = scrubEdgeText(edge.attributes)
    if (clean !== edge.attributes) {
      edge.attributes = clean
      scrubbed++
    }
  }
  return scrubbed
}

// A password holding an unencoded `@` could leave part of itself in a database's
// host (`postgres://user:p@ss@db.internal/app` read as host `ss@db.internal`),
// and so in its node id, before the host was read by identity/host.ts. No plain
// host holds an `@`, and the real host is what follows the last one, so such a
// DatabaseNode, or Redis InfraNode, moves to the id its clean host gives, with
// every edge into or out of it re-keyed onto the new id. Its OBSERVED history
// comes with it. When a node is already at the clean id, the two merge: that
// node's attributes stay, and an edge landing on an id already present is merged
// into it (counts added, the later `lastObserved` kept). A node whose clean host
// can't be worked out is dropped with its edges. Runs on every snapshot read;
// returns how many nodes and edges changed, so a load that changed any saves the
// snapshot again.
function cleanCredentialHosts(exported: PersistedGraph['graph']): number {
  const g = exported as { nodes?: SerializedNode[]; edges?: SerializedEdge[] }
  if (!Array.isArray(g?.nodes)) return 0
  const moved = new Map<string, string | null>()
  const byKey = new Map(g.nodes.map((n) => [n.key, n]))
  for (const node of g.nodes) {
    const a = node.attributes
    if (a?.type === NodeType.DatabaseNode && typeof a.host === 'string' && a.host.includes('@')) {
      const host = plainHost(a.host.slice(a.host.lastIndexOf('@') + 1))
      moved.set(node.key, host ? databaseId(canonicalEngine(typeof a.engine === 'string' ? a.engine : undefined), host) : null)
    } else if (a?.type === NodeType.InfraNode && node.key.startsWith('infra:redis:') && node.key.includes('@')) {
      const host = plainHost(node.key.slice(node.key.lastIndexOf('@') + 1))
      moved.set(node.key, host ? infraId('redis', host) : null)
    }
  }
  if (moved.size === 0) return 0
  let changed = 0
  const nodes: SerializedNode[] = []
  for (const node of g.nodes) {
    if (!moved.has(node.key)) {
      nodes.push(node)
      continue
    }
    changed++
    const next = moved.get(node.key)
    // No clean host, or a node already at the clean id (whose attributes stay): this one goes.
    if (!next || (byKey.has(next) && !moved.has(next))) continue
    const a = node.attributes!
    const oldHost = typeof a.host === 'string' ? a.host : undefined
    const host = next.slice(next.lastIndexOf(':') + 1)
    node.key = next
    a.id = next
    if (a.type === NodeType.DatabaseNode) a.host = host
    if (typeof a.name === 'string' && (a.name === oldHost || a.name.includes('@'))) a.name = host
    byKey.set(next, node)
    nodes.push(node)
  }
  g.nodes = nodes
  if (Array.isArray(g.edges)) {
    const edges: SerializedEdge[] = []
    const byEdge = new Map<string, SerializedEdge>()
    for (const edge of g.edges) {
      const key = edge.key ?? (typeof edge.attributes?.id === 'string' ? edge.attributes.id : undefined)
      if (key !== undefined) byEdge.set(key, edge)
    }
    for (const edge of g.edges) {
      const from = moved.has(edge.source) ? moved.get(edge.source) : edge.source
      const to = moved.has(edge.target) ? moved.get(edge.target) : edge.target
      if (from === edge.source && to === edge.target) {
        edges.push(edge)
        continue
      }
      changed++
      if (!from || !to) continue
      const a = edge.attributes
      const oldKey = edge.key ?? (typeof a?.id === 'string' ? a.id : undefined)
      let newKey = oldKey
      for (const [was, now] of moved) if (now && newKey) newKey = newKey.split(was).join(now)
      const present = newKey !== undefined ? byEdge.get(newKey) : undefined
      if (present && present !== edge) {
        if (present.attributes && a) mergeEdgeAttributes(present.attributes, a)
        continue
      }
      edge.source = from
      edge.target = to
      if (a) {
        a.source = from
        a.target = to
        if (newKey !== undefined) a.id = newKey
      }
      if (edge.key !== undefined && newKey !== undefined) edge.key = newKey
      if (newKey !== undefined) byEdge.set(newKey, edge)
      edges.push(edge)
    }
    g.edges = edges
  }
  return changed
}

// v11 → v12: the node union gains `AgentSessionNode`, a recorded agent coding
// session (ADR-287), and an edge gains the optional `agentActions` a session→file
// TOUCHED edge carries. A v11 snapshot carries neither, and the session ingest
// mints them when recording is on, so this is a version-only bump, the same shape
// as the v6 → v7 ServerActionNode migration. Idempotent.
function migrateV11ToV12(payload: PersistedGraph): PersistedGraph {
  return { ...payload, schemaVersion: 12 }
}

// v12 → v13: the node union gains `WorkflowNode`, an automation workflow
// (ADR-293), and `SymbolKind` gains `workflow-step`. A v12 snapshot carries
// neither and re-extraction mints them on the next pass, so this is a
// version-only bump, the same shape as ADR-158's v4 → v5. Idempotent.
function migrateV12ToV13(payload: PersistedGraph): PersistedGraph {
  return { ...payload, schemaVersion: 13 }
}

export function migrateSnapshot(input: PersistedGraph): PersistedGraph {
  return migrateAndScrub(input).payload
}

function migrateAndScrub(input: PersistedGraph): { payload: PersistedGraph; scrubbed: number } {
  let payload = input
  if (payload.schemaVersion === 1) {
    payload = migrateV1ToV2(payload)
  }
  if (payload.schemaVersion === 2) {
    payload = migrateV2ToV3(payload)
  }
  if (payload.schemaVersion === 3) {
    payload = migrateV3ToV4(payload)
  }
  if (payload.schemaVersion === 4) {
    payload = migrateV4ToV5(payload)
  }
  if (payload.schemaVersion === 5) {
    payload = migrateV5ToV6(payload)
  }
  if (payload.schemaVersion === 6) {
    payload = migrateV6ToV7(payload)
  }
  if (payload.schemaVersion === 7) {
    payload = migrateV7ToV8(payload)
  }
  if (payload.schemaVersion === 8) {
    payload = migrateV8ToV9(payload)
  }
  if (payload.schemaVersion === 9) {
    payload = migrateV9ToV10(payload)
  }
  if (payload.schemaVersion === 10) {
    payload = migrateV10ToV11(payload)
  }
  if (payload.schemaVersion === 11) {
    payload = migrateV11ToV12(payload)
  }
  if (payload.schemaVersion === 12) {
    payload = migrateV12ToV13(payload)
  }
  if (payload.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `persist: unsupported snapshot schemaVersion ${payload.schemaVersion} (expected ${SCHEMA_VERSION})`,
    )
  }
  // Every snapshot read (disk load and POST /snapshot) drops live-only state and
  // has the credential scrub applied to its edge text.
  const graph = withoutLiveOnlyAttributes(payload.graph)
  const scrubbed = scrubSnapshotEdges(graph) + cleanCredentialHosts(graph)
  return { payload: { ...payload, graph }, scrubbed }
}

export interface LoadGraphOptions {
  // Load the agent-session layer from its own file beside the snapshot. Off by
  // default, so a caller that doesn't record sessions never reads it; the daemon
  // turns it on only when NEAT_RECORD_SESSIONS is set (agent-sessions.md §4, §6).
  agentSessions?: boolean
}

export async function loadGraphFromDisk(
  graph: NeatGraph,
  outPath: string,
  opts: LoadGraphOptions = {},
): Promise<void> {
  let raw: string
  try {
    raw = await fs.readFile(outPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  const { payload, scrubbed } = migrateAndScrub(JSON.parse(raw) as PersistedGraph)
  graph.clear()
  // A snapshot never carries the session layer; one written before the split
  // existed has it dropped here rather than loaded from a file that may be synced.
  const split = splitAgentSessionLayer(payload.graph)
  // Build chunks an older NEAT made into file nodes, with what was seen through them moved to their service (neat#2674).
  const cleaned = withoutBuildOutputFiles(split.rest)
  const chunks = cleaned.dropped
  graph.import(cleaned.graph)
  if (opts.agentSessions) await loadAgentSessionLayer(graph, outPath)
  // A snapshot written before the edge scrub existed still holds the raw text on
  // disk. Save it back once so the file at rest is clean too, not only the graph
  // in memory; a clean snapshot is left untouched.
  if (scrubbed > 0 || split.layer.nodes.length > 0 || chunks > 0) await saveGraphToDisk(graph, outPath)
}

export interface PersistLoopOptions {
  // How often the loop checks whether the graph needs saving. Defaults to 60s.
  intervalMs?: number
  // Whether a SIGTERM/SIGINT should flush the graph and then exit the process.
  // Defaults to true, which is what the standalone owners (`neat serve`,
  // `neat watch`) want: the persist loop is the only thing holding the process
  // open, so it owns the shutdown — flush, then exit.
  //
  // The daemon owns its own orderly shutdown (it closes its listeners, flushes
  // every slot, clears its `daemon.json` + the machine-wide discovery copy, and
  // removes its pid file before exiting). It runs many persist loops, one per
  // project, and an exiting signal handler inside any of them would end the
  // process out from under that teardown — leaving the discovery copy and pid
  // file behind. So the daemon passes `false`: each loop still saves on its
  // interval and unhooks cleanly on teardown, but the daemon decides when the
  // process exits.
  exitOnSignal?: boolean
}

// Periodic save + (optionally) a best-effort save-and-exit on SIGTERM/SIGINT.
// Returns a cleanup that clears the interval and unhooks any signal handlers —
// important for tests so they don't keep the process alive, and for the daemon
// so a torn-down slot's loop stops reacting to signals.
//
// A tick writes only when there is something to write: the graph has changed
// since the last save to this path, or the snapshot that save left is no longer
// the file on disk. Exporting and serializing a whole graph every minute to
// rewrite the same snapshot was most of an idle daemon's CPU (#2011). The first
// tick always saves, and so does the signal handler.
export function startPersistLoop(
  graph: NeatGraph,
  outPath: string,
  opts: PersistLoopOptions = {},
): () => void {
  const intervalMs = opts.intervalMs ?? 60_000
  const exitOnSignal = opts.exitOnSignal ?? true
  let stopped = false

  // One tick at a time. A tick that fired while the last one was still writing
  // could not yet see that save, and would queue a second one behind it.
  let ticking = false
  // A save to this path that is already under way, from a durable graph write
  // say, may be the one that makes the snapshot current. Ask once it has landed.
  // With none under way there is no wait, so the check and the save that follows
  // it are one synchronous step and a save cannot start unseen between them.
  const upToDate = async (): Promise<boolean> => {
    let underWay = savesInFlight.get(outPath)
    while (underWay) {
      await underWay
      underWay = savesInFlight.get(outPath)
    }
    return snapshotIsCurrent(graph, outPath)
  }
  const tick = async (): Promise<void> => {
    if (stopped || ticking) return
    ticking = true
    try {
      if (await upToDate()) return
      // A tick that writes is work between requests (cpu-hold.ts). Waiting for the
      // CPU is a wait like any other, so the question is asked again after it.
      const done = cpuHold.begin('save')
      try {
        if (cpuHold.enabled) {
          await done.ready
          if (await upToDate()) return
        }
        await saveGraphToDisk(graph, outPath)
      } finally {
        done()
      }
    } catch (err) {
      console.error('persist: periodic save failed', err)
    } finally {
      ticking = false
    }
  }

  const interval = setInterval(() => {
    void tick()
  }, intervalMs)

  const onSignal = exitOnSignal
    ? (signal: NodeJS.Signals): void => {
        void (async () => {
          try {
            await saveGraphToDisk(graph, outPath)
          } catch (err) {
            console.error(`persist: ${signal} save failed`, err)
          } finally {
            process.exit(0)
          }
        })()
      }
    : null

  if (onSignal) {
    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)
  }

  return () => {
    stopped = true
    clearInterval(interval)
    if (onSignal) {
      process.off('SIGTERM', onSignal)
      process.off('SIGINT', onSignal)
    }
  }
}

// Snapshot merge (ADR-074 §1) lives in ingest.ts — that's the mutation-
// authority boundary per the lifecycle contract (Rule 3 / ADR-030). The
// merge is a form of ingestion: an external snapshot lands on the live graph
// the same way an OTel span does, preserving the EXTRACTED + OBSERVED
// coexistence contract along the way.

// The agent-session layer's own store (ADR-287, agent-sessions.md §6). Session
// nodes and their TOUCHED edges are local only, so they never go into graph.json,
// which sits in neat-out/ where it can be pushed by `neat sync`, copied, or
// mounted into a hosted volume. They live in a sibling file instead,
// `<snapshot>.agent-sessions.json` (`graph.agent-sessions.json` for the default
// project), written with owner-only permissions, never pushed and never read by
// anything but loadGraphFromDisk when the caller asks for the layer.

interface ExportedLayer {
  nodes: Array<{ key: string; attributes?: Record<string, unknown> }>
  edges: Array<{ key?: string; source: string; target: string; attributes?: Record<string, unknown> }>
}

const AGENT_SESSIONS_FILE_VERSION = 1

// Graphs that have held the session layer this process: loaded it from its file
// or had a session ingested. Saving such a graph rewrites the session file even
// when the layer is now empty, so an expired session leaves the file too. A graph
// that never held one (a fresh extract, a CLI run) leaves an existing file alone.
const SESSION_GRAPHS = new WeakSet<object>()

/** Note that `graph` holds the agent-session layer, so its saves keep the session file in step. */
export function markAgentSessionGraph(graph: NeatGraph): void {
  SESSION_GRAPHS.add(graph)
}

/** The session layer's file for a snapshot path: `<dir>/<name>.agent-sessions.json`. */
export function agentSessionsPath(snapshotPath: string): string {
  const parsed = path.parse(snapshotPath)
  return path.join(parsed.dir, `${parsed.name}.agent-sessions.json`)
}

function isSessionLayerNode(id: string, attributes?: Record<string, unknown>): boolean {
  return isAgentSessionNodeId(id) || attributes?.type === NodeType.AgentSessionNode
}

/**
 * Split a serialized graph into the agent-session layer and everything else. A
 * node is in the layer by its id or its type; an edge is in it when either end is
 * a session node or it is a TOUCHED edge. Returns a new top-level object for the
 * rest, with everything but the node and edge arrays carried through.
 */
export function splitAgentSessionLayer<T>(exported: T): { rest: T; layer: ExportedLayer } {
  const src = exported as { nodes?: ExportedLayer['nodes']; edges?: ExportedLayer['edges'] }
  const layer: ExportedLayer = { nodes: [], edges: [] }
  if (!src || typeof src !== 'object') return { rest: exported, layer }
  const sessionIds = new Set<string>()
  const nodes = Array.isArray(src.nodes)
    ? src.nodes.filter((n) => {
        if (!isSessionLayerNode(n.key, n.attributes)) return true
        sessionIds.add(n.key)
        layer.nodes.push(n)
        return false
      })
    : src.nodes
  const edges = Array.isArray(src.edges)
    ? src.edges.filter((e) => {
        const inLayer =
          sessionIds.has(e.source) ||
          sessionIds.has(e.target) ||
          isAgentSessionNodeId(e.source) ||
          isAgentSessionNodeId(e.target) ||
          e.attributes?.type === EdgeType.TOUCHED
        if (inLayer) layer.edges.push(e)
        return !inLayer
      })
    : src.edges
  return { rest: { ...src, nodes, edges } as T, layer }
}

async function saveAgentSessionLayer(graph: NeatGraph, layer: ExportedLayer, snapshotPath: string): Promise<void> {
  if (layer.nodes.length === 0 && !SESSION_GRAPHS.has(graph)) return
  const target = agentSessionsPath(snapshotPath)
  const tmp = `${target}.tmp`
  const body = JSON.stringify({ version: AGENT_SESSIONS_FILE_VERSION, savedAt: new Date().toISOString(), ...layer })
  await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 })
  await fs.rename(tmp, target)
}

async function loadAgentSessionLayer(graph: NeatGraph, snapshotPath: string): Promise<void> {
  markAgentSessionGraph(graph)
  let raw: string
  try {
    raw = await fs.readFile(agentSessionsPath(snapshotPath), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  let parsed: Partial<ExportedLayer>
  try {
    parsed = JSON.parse(raw) as Partial<ExportedLayer>
  } catch {
    // A torn or hand-edited file costs the recorded sessions, never the boot. The
    // recorder rebuilds the layer from the transcripts on its next pass.
    return
  }
  // The layer goes back in through graph.import, the same door the snapshot itself
  // uses, so persistence stays out of the per-node mutation methods (ADR-030). Each
  // entry is checked first, so the import can only bring back session nodes and
  // TOUCHED edges between nodes the graph holds.
  const nodes = new Map<string, ExportedLayer['nodes'][number]>()
  for (const n of Array.isArray(parsed.nodes) ? parsed.nodes : []) {
    // Only session nodes come back from this file, so it can't plant anything else.
    if (!n || typeof n.key !== 'string' || !isSessionLayerNode(n.key, n.attributes)) continue
    if (n.attributes?.type !== NodeType.AgentSessionNode) continue
    // The last entry for a key wins, as a replace would.
    nodes.set(n.key, { key: n.key, attributes: n.attributes })
  }
  const edges = new Map<string, ExportedLayer['edges'][number]>()
  for (const e of Array.isArray(parsed.edges) ? parsed.edges : []) {
    if (!e || typeof e.source !== 'string' || typeof e.target !== 'string') continue
    if (!isAgentSessionNodeId(e.source) || e.attributes?.type !== EdgeType.TOUCHED) continue
    // A TOUCHED edge links only to a file still in the graph; one whose file is gone
    // since the last save is dropped rather than minting the file back.
    const sourceKnown = nodes.has(e.source) || graph.hasNode(e.source)
    if (!sourceKnown || !graph.hasNode(e.target)) continue
    const key = e.key ?? (e.attributes?.id as string | undefined)
    if (!key || graph.hasEdge(key) || edges.has(key)) continue
    edges.set(key, { key, source: e.source, target: e.target, attributes: e.attributes })
  }
  // loadGraphFromDisk clears the graph and strips any session node before this runs,
  // so merge only matters to a caller that loads twice; there it updates in place.
  graph.import({ nodes: [...nodes.values()], edges: [...edges.values()] } as never, true)
}
