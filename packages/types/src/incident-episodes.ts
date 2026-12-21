import { z } from 'zod'

// Incident episodes and their mitigation state (ADR-317, incident-mitigation.md).
// An episode groups ledger rows that share a trace, or share a failure key within
// the reopen window. `mitigated` comes from evidence only: the failing edges carry
// healthy traffic again, or the k8s poll sees the workload Ready. An unconfirmed
// episode carries a reason and a side, like every unknown (ADR-315).

export const IncidentEpisodeStateSchema = z.enum(['open', 'mitigated', 'unconfirmed'])
export type IncidentEpisodeState = z.infer<typeof IncidentEpisodeStateSchema>

export const IncidentEpisodeReasonSchema = z.enum(['quiet', 'no-runtime-evidence', 'connector-cannot-confirm'])
export type IncidentEpisodeReason = z.infer<typeof IncidentEpisodeReasonSchema>

// Whose side an unconfirmed episode is on: `repo`, the system's own (too little
// traffic to show the path works), or `neat`, what NEAT can't observe.
export const INCIDENT_EPISODE_REASON_SIDE: Record<IncidentEpisodeReason, 'repo' | 'neat'> = {
  quiet: 'repo',
  'no-runtime-evidence': 'neat',
  'connector-cannot-confirm': 'neat',
}

export const IncidentEpisodeEdgeSchema = z.object({
  id: z.string(),
  okSinceError: z.number().int().nonnegative(),
  lastErrorAt: z.string(),
  lastObserved: z.string().optional(),
})
export type IncidentEpisodeEdge = z.infer<typeof IncidentEpisodeEdgeSchema>

export const IncidentEpisodeSchema = z
  .object({
    id: z.string(),
    firstAt: z.string(),
    lastAt: z.string(),
    rows: z.number().int().positive(),
    // The episode's first 20 ledger row ids, oldest first (ADR-319), so a fix named by a row id can be found in it.
    rowIds: z.array(z.string()).max(20).optional(),
    source: z.enum(['spans', 'connector']),
    nodes: z.array(z.string()),
    services: z.array(z.string()),
    state: IncidentEpisodeStateSchema,
    reason: IncidentEpisodeReasonSchema.optional(),
    side: z.enum(['repo', 'neat']).optional(),
    evidence: z.object({
      quietMs: z.number().nonnegative(),
      edges: z.array(IncidentEpisodeEdgeSchema),
      ready: z.boolean().optional(),
    }),
  })
  .refine((e) => (e.state === 'unconfirmed') === (e.reason !== undefined && e.side !== undefined), {
    message: 'an unconfirmed episode carries a reason and a side, and only an unconfirmed one does',
  })
export type IncidentEpisode = z.infer<typeof IncidentEpisodeSchema>

export const IncidentEpisodesSchema = z.object({
  thresholds: z.object({
    minHealthySpans: z.number().int().positive(),
    quietMs: z.number().int().positive(),
    reopenMs: z.number().int().positive(),
  }),
  total: z.number().int().nonnegative(),
  episodes: z.array(IncidentEpisodeSchema),
})
export type IncidentEpisodes = z.infer<typeof IncidentEpisodesSchema>
