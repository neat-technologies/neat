import { z } from 'zod'
import { isIsoTime } from './iso-time.js'
import { AgentKindSchema } from './nodes.js'

// The wire shapes of the agent-session surface (ADR-287, agent-sessions.md §8):
// the body `POST /graph/sessions` accepts, and the answers the two read routes
// give. They live here so the daemon validates against the same schema the MCP
// `submit_session` tool advertises, instead of two copies that can drift apart.

export const TouchActionSchema = z.enum(['read', 'edited', 'wrote'])
export type TouchAction = z.infer<typeof TouchActionSchema>

// A submission is bounded: a session touches a bounded set of files, and the
// strings it carries are short identifiers and a title. The caps keep a single
// POST from standing up an unbounded graph; the daemon route sets a body limit on
// top. A count is a tool-call tally, never negative.
export const SUBMITTED_SESSION_MAX_TOUCHES = 20_000
const TouchCountSchema = z.number().int().min(0).max(1_000_000)

// A timestamp is ISO 8601 with a time and a zone (`Z` or an offset). Anything
// else is refused at the boundary, because retention compares timestamps and a
// free-form string would sort wherever it happened to land. The daemon also
// clamps a timestamp in the future to the time it received the session, so a
// submission can't dodge the retention window by claiming a date years ahead.
const SessionTimestampSchema = z.string().refine(isIsoTime, 'must be an ISO 8601 time with a zone').meta({ format: 'date-time' })

export const SubmittedTouchSchema = z.object({
  absPath: z.string().min(1).max(4096).describe('Absolute path of a file the session touched, on this machine.'),
  counts: z
    .object({
      read: TouchCountSchema.optional(),
      edited: TouchCountSchema.optional(),
      wrote: TouchCountSchema.optional(),
    })
    .strict()
    .describe('Per-action tool-call counts for this file.'),
})
export type SubmittedTouch = z.infer<typeof SubmittedTouchSchema>

// The field set, kept apart from the object so the MCP tool can spread it into
// its own input schema (which adds the `project` selector) without redefining it.
export const SubmittedSessionShape = {
  sessionId: z
    .string()
    .min(1)
    .max(512)
    .describe("The agent's own id for the session; recorded under the `mcp` agent as session:mcp:<sessionId>."),
  gitBranch: z
    .string()
    .max(512)
    .optional()
    .describe('The git branch the session ran on, if any. Scrubbed before storage.'),
  title: z
    .string()
    .max(2048)
    .optional()
    .describe('A short human title for the session. Scrubbed (credentials, emails, home paths) before storage.'),
  startedAt: SessionTimestampSchema.optional().describe(
    'ISO 8601 timestamp of the first activity, with a zone (e.g. 2026-12-01T10:00:00Z).',
  ),
  endedAt: SessionTimestampSchema.optional().describe(
    'ISO 8601 timestamp of the last activity, with a zone. A future time is clamped to now.',
  ),
  messageCount: z.number().int().min(0).max(10_000_000).optional().describe('How many messages the session had.'),
  touches: z
    .array(SubmittedTouchSchema)
    .max(SUBMITTED_SESSION_MAX_TOUCHES)
    .default([])
    .describe('The files the session touched, each with its read/edited/wrote tool-call counts.'),
}

export const SubmittedSessionSchema = z.object(SubmittedSessionShape)
export type SubmittedSession = z.infer<typeof SubmittedSessionSchema>

// What `POST /graph/sessions` answers on a stored submission.
export const SubmitSessionResultSchema = z.object({
  project: z.string(),
  sessionNodeId: z.string(),
  agent: AgentKindSchema,
  sessionId: z.string(),
  filesLinked: z.number().int().nonnegative(),
  touchesOutsideGraph: z.number().int().nonnegative(),
})
export type SubmitSessionResult = z.infer<typeof SubmitSessionResultSchema>

const AgentActionCountSchema = z.object({ action: TouchActionSchema, count: z.number().int().positive() })

// One session that touched a file, as `GET /graph/file-sessions/:nodeId` lists it.
export const SessionTouchSummarySchema = z.object({
  sessionNodeId: z.string(),
  agent: z.string(),
  sessionId: z.string(),
  title: z.string().optional(),
  gitBranch: z.string().optional(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  actions: z.array(AgentActionCountSchema),
})
export type SessionTouchSummary = z.infer<typeof SessionTouchSummarySchema>

// One file a session touched, as `GET /graph/session-files/:nodeId` lists it.
export const SessionFileTouchSchema = z.object({
  fileNodeId: z.string(),
  path: z.string(),
  actions: z.array(AgentActionCountSchema),
})
export type SessionFileTouch = z.infer<typeof SessionFileTouchSchema>

export const FileSessionsResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  sessions: z.array(SessionTouchSummarySchema),
})
export type FileSessionsResponse = z.infer<typeof FileSessionsResponseSchema>

export const SessionFilesResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  files: z.array(SessionFileTouchSchema),
})
export type SessionFilesResponse = z.infer<typeof SessionFilesResponseSchema>
