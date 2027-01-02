import type {
  InfraNode,
} from '@neat.is/types'
import {
  NodeType,
  Provenance,
  type ProvenanceValue,
} from '@neat.is/types'
import { foldColumns, OBSERVED_COLUMN_CONFIDENCE } from '../columns.js'
import type { NeatGraph } from '../graph.js'

// Column-grain merges onto table-bearing infra nodes (ADR-157).
// Moved out of ingest.ts; ingest.ts re-exports the public names.

// InfraNode kinds that carry columns — a database table read at column grain
// (ADR-157 §1). `sql-table` is the canonical table node the OTel `db.statement`
// mint and the Neon connector both land on; `supabase-table` is the same table
// grain on the Supabase pull path. A project-level or non-table InfraNode (a
// `supabase` project node, a `mongodb-collection`, a queue/route node) carries no
// columns, so a merge onto one is a no-op. `hubspot-object` is a HubSpot CRM object
// type read at column grain, one column per property (ADR-295 decision 7,
// docs/connectors/hubspot.md); it carries only the observed side, so column drift
// (which needs both sides) never fires on it.
export const COLUMN_BEARING_INFRA_KINDS = new Set(['sql-table', 'supabase-table', 'hubspot-object'])

// Fold columns onto a table InfraNode at the given provenance (ADR-157 §1-2).
// Columns are provenanced attributes on the table node, never their own nodes. A
// column records each side it has been seen with in its `provenances` set — a
// declared column production also touches ends up `[EXTRACTED, OBSERVED]`, not one
// side clobbering the other — so column drift (ADR-157 §4) can read the declared
// set and the observed set off one node. A no-op for a non-table node or an empty
// column set, so a wildcard / join / DDL statement (which recovers no columns)
// grows nothing. Mutation lives here in ingest.ts per the lifecycle authority
// (ADR-030); the pure fold is columns.ts so extract/* can call it without a cycle.
export function mergeColumnsAt(
  graph: NeatGraph,
  tableNodeId: string,
  columns: readonly string[] | undefined,
  provenance: ProvenanceValue,
  confidence: number,
  observedAt?: string,
): void {
  if (!columns || columns.length === 0 || !graph.hasNode(tableNodeId)) return
  const node = graph.getNodeAttributes(tableNodeId) as InfraNode
  if (node.type !== NodeType.InfraNode || !node.kind || !COLUMN_BEARING_INFRA_KINDS.has(node.kind)) {
    return
  }
  graph.replaceNodeAttributes(tableNodeId, {
    ...node,
    columns: foldColumns(node.columns, columns, provenance, confidence, observedAt),
  })
}

// Merge the columns a production statement touched onto a table InfraNode as
// OBSERVED (ADR-157 §1-2), with when it did (#2743). OTel ingest and the connector mint path both call in.
export function mergeObservedColumns(
  graph: NeatGraph,
  tableNodeId: string,
  columns: readonly string[] | undefined,
  observedAt: string,
): void {
  mergeColumnsAt(graph, tableNodeId, columns, Provenance.OBSERVED, OBSERVED_COLUMN_CONFIDENCE, observedAt)
}

// Merge the columns a schema/ORM declares onto a table InfraNode as EXTRACTED
// (ADR-157 §3). The declared side of column grain: the static extractor recovers
// each column at database-name fidelity and calls in from extract/calls/*.
export function mergeDeclaredColumns(
  graph: NeatGraph,
  tableNodeId: string,
  columns: readonly string[] | undefined,
  confidence: number,
): void {
  mergeColumnsAt(graph, tableNodeId, columns, Provenance.EXTRACTED, confidence)
}

/** What the code names of a table's columns: surely, and as a bare word that may be SQL's own. */
export interface TableNames {
  names: ReadonlySet<string>
  words: ReadonlySet<string>
}

/**
 * After a code read: date the columns production touched that the code named, or may have, `before` and doesn't `now`, and
 * clear the date of one it names again (divergence-query.md section 5c-1, #2743).
 */
export function dateUnnamedColumns(
  graph: NeatGraph,
  before: ReadonlyMap<string, TableNames>,
  now: ReadonlyMap<string, TableNames>,
  at: string,
): void {
  for (const [id, { names, words }] of now) {
    const was = before.get(id)
    const node = graph.getNodeAttributes(id) as InfraNode
    let changed = false
    const columns = (node.columns ?? []).map((c) => {
      const named = names.has(c.name)
      if (named ? c.unnamedSince === undefined : c.unnamedSince !== undefined || !(was?.names.has(c.name) || (was?.words.has(c.name) && !words.has(c.name)))) return c
      changed = true
      const { unnamedSince: _was, ...rest } = c
      return named ? rest : { ...rest, unnamedSince: at }
    })
    if (changed) graph.replaceNodeAttributes(id, { ...node, columns })
  }
}
