// The dispatch a hosted Recon runner hands `neat recon worker` (recon-worker.md; neat-infra
// `ReconDispatch`). Only the fields the worker reads; the rest is ignored.

import { z } from 'zod'
import { BlastRadiusCeilingSchema } from './gate.js'

const sha = z.string().regex(/^[0-9a-f]{40}$/)
const repoPart = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).refine((s) => s !== '.' && s !== '..')

/** The fields of neat-infra's `ReconDispatch` that `neat recon worker` reads (recon-worker.md rule 1). Anything else is ignored. */
export const ReconWorkerDispatchSchema = z.object({
  runId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  attempt: z.number().int().positive(),
  repo: z.object({ owner: repoPart, name: repoPart }),
  commit: sha,
  subjectDigest: z.string().min(1),
  baseCommit: sha.optional(),
  scope: z.enum(['blast-radius', 'full']),
  budgets: z.object({ deadlineAt: z.string().refine((s) => Number.isFinite(Date.parse(s))) }),
  secrets: z.boolean(),
  testData: z.object({ database: z.string(), url: z.string().url() }),
  callbackUrl: z.string().url(),
  callbackToken: z.string().min(1).optional(),
  /** The run's revision when it was dispatched; the first callback's compare-and-swap names it. */
  revision: z.number().int().nonnegative().optional(),
  /** The project's own blast-radius ceilings, each present only when set (ADR-325), for `neat gate --sandbox`. */
  blastRadius: BlastRadiusCeilingSchema.optional(),
  /** An agent pass's findings the attempt holds, fetched from `url` with the run's credential (recon-worker.md rule 12). */
  findings: z.object({ count: z.number().int().nonnegative(), url: z.string().url() }).optional(),
  /** Where the routes production used are read, with the run's credential (recon-worker.md rule 13). Absent: no comparison. */
  // `privateRepository` is true only when the control plane knows it: anything else is a public repository, never a refused dispatch.
  production: z.object({ url: z.string().url(), privateRepository: z.boolean().optional().catch(undefined) }).optional(),
  // Present with any value, the run takes no relaxation from base's files (recon-worker.md rule 5). A
  // string, not an enum, so a value this worker doesn't know still parses and fails closed.
  suiteFrom: z.string().min(1).max(64).optional(),
})
export type ReconWorkerDispatch = z.infer<typeof ReconWorkerDispatchSchema>
