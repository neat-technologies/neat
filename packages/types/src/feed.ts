// The project feed: one newest-first list across what NEAT recorded for a project,
// served by GET /feed for the hosted News page (read through the control plane's
// GET-only proxy). Items are built from the existing ledgers and carry identifiers,
// counts and kinds only, never messages, snippets or source.

import { z } from 'zod'

// One extraction pass, as the extractions ledger keeps it (extractions.ndjson).
export const ExtractionPassRowSchema = z
  .object({
    // ISO-8601, when the pass finished.
    at: z.string().datetime(),
    project: z.string().min(1).max(256),
    fileCount: z.number().int().nonnegative(),
    nodesAdded: z.number().int().nonnegative(),
    edgesAdded: z.number().int().nonnegative(),
    nodesRemoved: z.number().int().nonnegative(),
    edgesRemoved: z.number().int().nonnegative(),
  })
  .strict()
export type ExtractionPassRow = z.infer<typeof ExtractionPassRowSchema>

export const FeedItemTypeSchema = z.enum(['incident', 'finding', 'gate-verdict', 'extraction'])
export type FeedItemType = z.infer<typeof FeedItemTypeSchema>

export const FeedItemSchema = z.object({
  // Stable across reads: the same ledger row is always the same id.
  id: z.string().min(1),
  type: FeedItemTypeSchema,
  // ISO-8601, when the thing happened.
  at: z.string().datetime(),
  // One line for a person, built from identifiers and counts.
  summary: z.string(),
  // What the item points at: the affected node (incident), the finding id (finding),
  // the head or base sha (gate-verdict), or the project (extraction).
  ref: z.string(),
})
export type FeedItem = z.infer<typeof FeedItemSchema>

export const FeedPageSchema = z.object({
  // Newest first.
  items: z.array(FeedItemSchema),
  // An opaque cursor for the next (older) page, as `before`. Absent on the last page.
  next: z.string().optional(),
  // Sources that exist but could not be read (corrupt or oversized ledger). Their
  // items are missing from this page rather than failing the whole feed.
  unavailable: z.array(FeedItemTypeSchema).optional(),
})
export type FeedPage = z.infer<typeof FeedPageSchema>
