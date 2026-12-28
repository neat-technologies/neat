import { z } from 'zod'
import { GateStatusSchema } from './gate.js'

// A QA run made outside NEAT and posted to it (recon-external-runs.md, neat#2336): a simulator, device or
// browser runner says which build it tested and how each check went, with links to its own log and
// screenshot. It is that runner's claim. NEAT repeats it with the runner's name on it, writes nothing to the
// graph from it, and never opens a link.

/** One posted run, as JSON. Larger is refused. */
export const EXTERNAL_QA_RUN_MAX_BYTES = 256 * 1024
export const EXTERNAL_QA_CHECKS_LIMIT = 200
export const EXTERNAL_QA_LINK_MAX = 2048
export const EXTERNAL_QA_NOTE_MAX = 500
/** How far ahead of the daemon's clock a run's `ranAt` may be. */
export const EXTERNAL_QA_CLOCK_SKEW_MS = 10 * 60_000

// Control characters, and the format characters that hide text or change its direction.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

const label = (max: number) =>
  z
    .string()
    .trim()
    .min(1, 'must not be empty')
    .max(max, `must be at most ${max} characters`)
    .refine((s) => !UNPRINTABLE.test(s), 'must not hold control or invisible characters')

// Query and fragment parameters that carry a credential: tokens, keys, and presigned storage signatures.
const CREDENTIAL_PARAM =
  /^(?:.*[-_.])?(?:token|sig|signature|secret|password|passwd|pwd|auth|authorization|credentials?|api[-_]?key|access[-_]?key(?:[-_]?id)?|private[-_]?key|key|jwt|session(?:[-_]?id)?)$/i
const CREDENTIAL_PARAM_JOINED = /(?:token|signature|secret|password|apikey|accesskeyid|sessionid)$/i

/** Why a link is refused, in words that never quote it, or null when it is one NEAT will keep and show. */
export function externalLinkProblem(raw: string): string | null {
  if (raw.length > EXTERNAL_QA_LINK_MAX) return `must be at most ${EXTERNAL_QA_LINK_MAX} characters`
  // The URL parser drops tabs and newlines and folds backslashes, so what it checks would not be what is shown.
  if (/\s|\\/.test(raw) || UNPRINTABLE.test(raw)) return 'must not hold spaces, backslashes or control characters'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'must be a full https link'
  }
  if (url.protocol !== 'https:' || !/^https:\/\/[^/]/i.test(raw)) return 'must be a full https link'
  if (url.username !== '' || url.password !== '') return 'must not carry a user name or password'
  const params = [...url.searchParams.keys(), ...new URLSearchParams(url.hash.replace(/^#[^?]*\?|^#/, '')).keys()]
  if (params.some((k) => CREDENTIAL_PARAM.test(k) || CREDENTIAL_PARAM_JOINED.test(k))) {
    return 'must not carry a credential (a token, key or signature); post a page a signed-in teammate can open'
  }
  return null
}

export const ExternalQaLinkSchema = z.string().superRefine((raw, ctx) => {
  const problem = externalLinkProblem(raw)
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem })
})

/**
 * Why an outside runner's check is unknown. All of them are the runner's side, so the repo's: NEAT ran
 * nothing. Not gate reasons, because an external check is not a gate condition.
 */
export const ExternalQaUnknownReasonSchema = z.enum([
  'skipped',
  'timed-out',
  'stuck',
  'not-judged',
  'runner-error',
  // The run posted an unknown check and didn't say why.
  'not-said',
])
export type ExternalQaUnknownReason = z.infer<typeof ExternalQaUnknownReasonSchema>

const service = label(200)
const routePath = label(500).refine((p) => p.startsWith('/') && !/[?#\s\\]/.test(p), 'must be a path starting with / and with no query or fragment')

export const ExternalQaTargetSchema = z.union(
  [
    z.object({ screen: label(200), file: label(500).optional(), service: service.optional() }).strict(),
    z.object({ route: routePath, method: z.string().regex(/^[A-Za-z]{1,10}$/, 'must be an HTTP method').transform((m) => m.toUpperCase()).optional(), service: service.optional() }).strict(),
    z.object({ service }).strict(),
  ],
  { error: 'must be { screen, file?, service? }, { route, method?, service? } or { service }, and a route is a path with no query' },
)
export type ExternalQaTarget = z.infer<typeof ExternalQaTargetSchema>

export const ExternalQaCheckSchema = z
  .object({
    name: label(300),
    // Runners write PASS and FAIL.
    status: z.preprocess((s) => (typeof s === 'string' ? s.toLowerCase() : s), GateStatusSchema),
    reason: ExternalQaUnknownReasonSchema.optional(),
    // The runner's own words. Cleaned to one line and scrubbed by the daemon before it is stored.
    note: z.string().max(4000, 'must be at most 4000 characters').optional(),
    on: ExternalQaTargetSchema.optional(),
    log: ExternalQaLinkSchema.optional(),
    screenshot: ExternalQaLinkSchema.optional(),
  })
  .strict()
  .refine((c) => c.reason === undefined || c.status === 'unknown', { message: 'is only for an unknown check', path: ['reason'] })
export type ExternalQaCheck = z.infer<typeof ExternalQaCheckSchema>

export const ExternalQaPlatformSchema = z.enum(['ios', 'android', 'web'])

// Seconds may be left out: a runner's clock often prints none.
const RanAt = z.union([z.iso.datetime({ offset: true }), z.iso.datetime({ offset: true, precision: -1 })])

export const ExternalQaRunSchema = z
  .object({
    runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'must be 1 to 128 letters, digits, dots, colons, dashes or underscores'),
    source: label(100),
    build: z
      .object({
        id: label(200),
        commit: z.string().regex(/^[0-9a-f]{40}$/, 'must be a full lowercase 40-character sha').optional(),
        app: label(200).optional(),
        platform: ExternalQaPlatformSchema.optional(),
      })
      .strict(),
    device: label(200).optional(),
    ranAt: z.string().max(40, 'must be a time').refine((t) => RanAt.safeParse(t).success, 'must be an ISO 8601 time with a zone'),
    link: ExternalQaLinkSchema.optional(),
    checks: z.array(ExternalQaCheckSchema).min(1).max(EXTERNAL_QA_CHECKS_LIMIT, `must be at most ${EXTERNAL_QA_CHECKS_LIMIT}`),
  })
  .strict()
export type ExternalQaRun = z.infer<typeof ExternalQaRunSchema>

/** A row of `external-qa-runs.ndjson`: the run as stored, and when it arrived. */
export const ExternalQaRunRowSchema = z.object({ receivedAt: z.string(), run: ExternalQaRunSchema }).strict()
export type ExternalQaRunRow = z.infer<typeof ExternalQaRunRowSchema>

/** Why a check is not on the graph, and whose side it is on (recon-external-runs.md section 3). */
export const ExternalQaUnplacedReasonSchema = z.enum(['not-in-graph', 'ambiguous', 'not-named'])
export type ExternalQaUnplacedReason = z.infer<typeof ExternalQaUnplacedReasonSchema>
export const EXTERNAL_QA_UNPLACED_SIDE: Readonly<Record<ExternalQaUnplacedReason, 'repo' | 'neat'>> = {
  'not-in-graph': 'neat',
  ambiguous: 'repo',
  'not-named': 'repo',
}

export const ExternalQaPlacementSchema = z.union([
  z.object({ node: z.string() }),
  z.object({ node: z.null(), reason: ExternalQaUnplacedReasonSchema, side: z.enum(['repo', 'neat']) }),
])
export type ExternalQaPlacement = z.infer<typeof ExternalQaPlacementSchema>

export type ExternalQaCheckView = ExternalQaCheck & { side?: 'repo'; placed: ExternalQaPlacement }
export interface ExternalQaRunView extends Omit<ExternalQaRun, 'checks'> {
  receivedAt: string
  /** A summary for a reader. No gate, verdict or grade reads it. */
  result: 'passed' | 'failed' | 'unknown'
  counts: { pass: number; fail: number; unknown: number }
  checks: ExternalQaCheckView[]
}

/** `GET /recon/external-runs`. */
export interface ExternalQaRunsAnswer {
  project: string
  count: number
  total: number
  runs: ExternalQaRunView[]
  /** Ledger rows that could not be read. */
  unreadable?: number
}

/** `POST /recon/external-runs`: `stored` is false when this same run was already there. */
export interface ExternalQaPostAnswer {
  stored: boolean
  project: string
  runId: string
  placed: number
  unplaced: number
}
