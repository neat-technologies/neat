import { databaseId, localDatabaseId } from '@neat.is/types'
import { canonicalEngine } from '../compat.js'

// One place that builds a DatabaseNode id, called by both the static extractor
// (extract/databases) and OTel ingest (ingest/database, ingest/peer), so the two
// sides cannot spell the id differently and twin the node (ADR-276, identity.md,
// #1641 option B). The canonicalisation it holds is engine aliasing; it reads the
// compat matrix through compat.ts (compat.json is core data, so this stays in
// core). Node creation and attribute merging stay with the callers (ADR-030).

// A networked DatabaseNode: the engine canonicalised through the compat matrix,
// then `database:<engine>:<host>`. Returns the canonical engine too, since the
// callers set it on the node.
export function databaseIdentity(engine: string | undefined, host: string): { id: string; engine: string } {
  const canonical = canonicalEngine(engine)
  return { id: databaseId(canonical, host), engine: canonical }
}

// A schema or config can name an engine while its url is an environment variable
// nothing in the code sets. The database still needs a node, so it is keyed on a
// stand-in host. Built and recognised here so nothing downstream reads it as an
// address the code gave (divergence-query.md §5d-1, #2670).
const STAND_IN_SOURCES = ['prisma', 'drizzle', 'knex'] as const
export type StandInSource = (typeof STAND_IN_SOURCES)[number]

export function standInHost(engine: string, source: StandInSource): string {
  return `${engine}-${source}`
}

/** The engine a stand-in host names, or undefined when `host` is not one. */
export function standInEngine(host: string): string | undefined {
  const source = STAND_IN_SOURCES.find((s) => host.endsWith(`-${s}`))
  return source ? canonicalEngine(host.slice(0, -source.length - 1)) : undefined
}

// An in-process / embedded DatabaseNode (SQLite, an in-memory store): service-
// scoped, with no engine in the id (ADR-118).
export function localDatabaseIdentity(service: string, name: string): { id: string } {
  return { id: localDatabaseId(service, name) }
}
