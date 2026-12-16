import { z } from 'zod'
import { RECON_FINDING_CODES } from './recon-findings.js'
import { GateUnknownReasonSchema } from './gate.js'
import { QaRequestSchema } from './sandbox.js'

// The QA agent's explore pass, local path (recon-explore.md, Recon S1, neat-infra#502). The user's
// coding agent asks for a bounded session on the checkout's sandboxed app and acts on it only through
// these typed actions, which NEAT carries out from one container on the app's network.

/** A session's longest life in minutes, boot included, and its default (recon-explore.md section 2). */
export const RECON_EXPLORE_MAX_MINUTES = 30
export const RECON_EXPLORE_DEFAULT_MINUTES = 20
/** The most actions one session carries out. Proposed until a real pass measures it. */
export const RECON_EXPLORE_ACTIONS_LIMIT = 200
/**
 * The most response body bytes an action hands back. The body crosses from the action container as
 * base64 on one stdout line, which the sandbox's exec caps at 64 KiB, so 32 KiB (43.7 KiB encoded)
 * plus the headers' budget fits.
 */
export const RECON_EXPLORE_BODY_LIMIT = 32 * 1024
/** The most response headers an action hands back, the longest value, and their total characters. */
export const RECON_EXPLORE_HEADERS_LIMIT = 50
export const RECON_EXPLORE_HEADER_VALUE_LIMIT = 1024
export const RECON_EXPLORE_HEADERS_TOTAL_LIMIT = 12 * 1024
/** Ended sessions kept in memory per project, so a late `end` can still report. */
export const RECON_EXPLORE_ENDED_KEPT = 10

export const ReconExploreStartBodySchema = z
  .object({
    minutes: z.number().int().min(1).max(RECON_EXPLORE_MAX_MINUTES).optional(),
  })
  .strict()
export type ReconExploreStartBody = z.infer<typeof ReconExploreStartBodySchema>

/** A GET or HEAD carries no body, and a body is limited to 8000 characters (sandbox-qa.md section 4). */
const HttpRequestSchema = QaRequestSchema.superRefine((request, ctx) => {
  const { method = 'GET', body } = request
  if (body === undefined) return
  if (['GET', 'HEAD'].includes(method.toUpperCase())) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['body'], message: 'a GET or HEAD request cannot carry a body' })
  }
  if ((typeof body === 'string' ? body : JSON.stringify(body)).length > 8000) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['body'], message: 'a request body is limited to 8000 characters' })
  }
})

const Selector = z.string().min(1).max(500)

/** The actions an agent may take (recon-explore.md section 3). Only `http` is carried out in v1. */
export const ReconExploreActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('http'), request: HttpRequestSchema }).strict(),
  // The browser seam: declared so the surface has its final shape, refused `not-built` until recon-ui's
  // driver image carries them out from the same action container.
  z.object({ kind: z.literal('navigate'), path: z.string().startsWith('/') }).strict(),
  z.object({ kind: z.literal('click'), selector: Selector }).strict(),
  z.object({ kind: z.literal('type'), selector: Selector, text: z.string().max(8000) }).strict(),
  z.object({ kind: z.literal('back') }).strict(),
  z.object({ kind: z.literal('read') }).strict(),
])
export type ReconExploreAction = z.infer<typeof ReconExploreActionSchema>
export type ReconExploreHttpAction = Extract<ReconExploreAction, { kind: 'http' }>
export const RECON_EXPLORE_BROWSER_ACTIONS = ['navigate', 'click', 'type', 'back', 'read'] as const

/** What an `http` action handed back. Passed through to the agent and never stored. */
export const ReconExploreHttpResultSchema = z.object({
  kind: z.literal('http'),
  // The app's status, or null when it didn't answer within the request's time.
  status: z.number().int().nullable(),
  headers: z.array(z.tuple([z.string(), z.string()])),
  // Whether headers were left out or cut to stay inside the limits above.
  headersTruncated: z.boolean(),
  body: z.string(),
  encoding: z.enum(['utf8', 'base64']),
  // The body's bytes as read, and whether it was cut at RECON_EXPLORE_BODY_LIMIT.
  bodyBytes: z.number().int().min(0),
  truncated: z.boolean(),
  ms: z.number().int().min(0),
})
export type ReconExploreHttpResult = z.infer<typeof ReconExploreHttpResultSchema>

export const ReconExploreStatusSchema = z.enum(['booting', 'ready', 'ended'])
export const ReconExploreEndedBecauseSchema = z.enum(['ended', 'timeout', 'boot-failed', 'daemon-closed'])

/** Why a boot failed, as the session names it: the gate's reason where one fits, or a refusal of its own. */
export const ReconExploreBootReasonSchema = z.union([GateUnknownReasonSchema, z.literal('compose-not-built')])

export const ReconExploreSessionViewSchema = z
  .object({
    sessionId: z.string().regex(/^[0-9a-f]{16}$/),
    status: ReconExploreStatusSchema,
    startedAt: z.string(),
    expiresAt: z.string(),
    endedAt: z.string().optional(),
    endedBecause: ReconExploreEndedBecauseSchema.optional(),
    reason: ReconExploreBootReasonSchema.optional(),
    // NEAT's own sentence about a failed boot, never the app's output.
    detail: z.string().optional(),
    actions: z.object({ used: z.number().int().min(0), limit: z.number().int().min(1) }),
    bootMs: z.number().int().min(0).optional(),
  })
  .strict()
export type ReconExploreSessionView = z.infer<typeof ReconExploreSessionViewSchema>

export interface ReconExploreStartAnswer {
  started: boolean
  session: ReconExploreSessionView
}

export const ReconExploreRefusalSchema = z.enum(['destructive-get', 'limit'])

export interface ReconExploreEndAnswer {
  session: ReconExploreSessionView
  kept: Array<{ id: string; code: (typeof RECON_FINDING_CODES)[number] }>
  refused: Array<{ index: number; id: string; reason: z.infer<typeof ReconExploreRefusalSchema> }>
  // The project's findings as they now stand, and where the daemon keeps them. Absent when the daemon
  // has no data directory for the project, so nothing could be kept.
  total?: number
  findingsFile?: string
}
