// Agent-session family (ADR-287, agent-sessions.md §8): the opt-in `sessions`
// tools over the recorded agent-session layer. `get_file_sessions` reads which
// recorded sessions touched a file and what they did; `submit_session` hands the
// daemon an agent's own session, which the daemon scrubs and ingests. The server
// never mutates the graph itself: the submit POSTs to the daemon's REST route,
// the documented sibling of the connector tools' control-plane writes, so the
// no-graph-mutation invariant (mcp-tools.md) holds.

import { z } from 'zod'
import { HttpError, type HttpClient } from '../client.js'
import {
  formatErrorResponse,
  formatToolResponse,
  type ToolResponse,
} from '../format.js'
import { emptyWithReadiness, postJson, projectPath, withMissingNodeFallback } from './shared.js'
import { defineTool, projectField } from './registry.js'

interface TouchAction {
  action: 'read' | 'edited' | 'wrote'
  count: number
}

interface FileSessionSummary {
  sessionNodeId: string
  agent: string
  sessionId: string
  title?: string
  gitBranch?: string
  startedAt?: string
  endedAt?: string
  actions: TouchAction[]
}

function formatActions(actions: TouchAction[]): string {
  if (actions.length === 0) return 'touched'
  return actions.map((a) => `${a.action} ${a.count}`).join(', ')
}

function formatSessionLine(s: FileSessionSummary): string {
  const when = s.endedAt ? ` · ${s.endedAt}` : ''
  const branch = s.gitBranch ? ` · ${s.gitBranch}` : ''
  const title = s.title ? ` "${s.title}"` : ''
  return `  • ${s.agent}${title} (${formatActions(s.actions)})${branch}${when}`
}

export interface FileSessionsInput {
  nodeId: string
  project?: string
}

export async function getFileSessions(
  client: HttpClient,
  input: FileSessionsInput,
): Promise<ToolResponse> {
  const path = projectPath(input.project, `/graph/file-sessions/${encodeURIComponent(input.nodeId)}`)
  return withMissingNodeFallback(
    client,
    input.project,
    async () => {
      const result = await client.get<{ sessions: FileSessionSummary[] }>(path)
      const sessions = result.sessions ?? []
      if (sessions.length === 0) {
        return emptyWithReadiness(
          client,
          input.project,
          `No recorded agent session has touched ${input.nodeId}. Recording is opt-in (NEAT_RECORD_SESSIONS); a file no session has worked on also answers empty.`,
        )
      }
      const block = sessions.map(formatSessionLine).join('\n')
      return formatToolResponse({
        summary: `${sessions.length} agent session${sessions.length === 1 ? '' : 's'} touched ${input.nodeId}, most recent first.`,
        block,
        // The TOUCHED edge is read deterministically from a local transcript.
        provenance: 'EXTRACTED',
      })
    },
    `${input.nodeId} is not in the graph.`,
  )
}

const touchCount = z.number().int().min(0).max(1_000_000)

const submitSchema = {
  sessionId: z
    .string()
    .min(1)
    .max(512)
    .describe("The agent's own id for the session; recorded under the `mcp` agent as session:mcp:<sessionId>."),
  gitBranch: z.string().max(512).optional().describe('The git branch the session ran on, if any. Credential-scrubbed before storage.'),
  title: z
    .string()
    .max(2048)
    .optional()
    .describe('A short human title for the session. Scrubbed, and any absolute home path in it is rewritten to ~ before storage.'),
  startedAt: z.string().max(64).optional().describe('ISO 8601 timestamp of the first activity.'),
  endedAt: z.string().max(64).optional().describe('ISO 8601 timestamp of the last activity.'),
  messageCount: z.number().int().min(0).max(10_000_000).optional().describe('How many messages the session had.'),
  touches: z
    .array(
      z.object({
        absPath: z.string().min(1).max(4096).describe('Absolute path of a file the session touched, on this machine.'),
        counts: z
          .object({
            read: touchCount.optional(),
            edited: touchCount.optional(),
            wrote: touchCount.optional(),
          })
          .describe('Per-action tool-call counts for this file.'),
      }),
    )
    .max(20_000)
    .optional()
    .describe('The files the session touched, each with its read/edited/wrote tool-call counts.'),
}

interface SubmitResponse {
  project: string
  sessionNodeId: string
  agent: string
  sessionId: string
  filesLinked: number
  touchesOutsideGraph: number
}

export interface SubmitSessionInput {
  sessionId: string
  gitBranch?: string
  title?: string
  startedAt?: string
  endedAt?: string
  messageCount?: number
  touches?: Array<{ absPath: string; counts: { read?: number; edited?: number; wrote?: number } }>
  project?: string
}

export async function submitSession(
  client: HttpClient,
  input: SubmitSessionInput,
): Promise<ToolResponse> {
  const { project, ...session } = input
  const body = { ...session, touches: session.touches ?? [] }
  try {
    const result = await postJson<SubmitResponse>(client, projectPath(project, '/graph/sessions'), body)
    const outside =
      result.touchesOutsideGraph > 0
        ? `, ${result.touchesOutsideGraph} touch${result.touchesOutsideGraph === 1 ? '' : 'es'} to files outside the graph (no edge made)`
        : ''
    return formatToolResponse({
      summary: `Recorded session ${result.sessionId}: linked ${result.filesLinked} file${result.filesLinked === 1 ? '' : 's'} already in the graph${outside}.`,
      block: `  • node ${result.sessionNodeId}`,
      provenance: 'EXTRACTED',
    })
  } catch (err) {
    if (err instanceof HttpError && err.status === 403) {
      return formatErrorResponse(
        'Session recording is disabled on the daemon. It accepts submissions only when NEAT_RECORD_SESSIONS is set (agent-sessions.md §4).',
      )
    }
    if (err instanceof HttpError) {
      return formatErrorResponse(`Could not submit the session: ${err.message}`)
    }
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

export const sessionTools = [
  defineTool({
    name: 'get_file_sessions',
    description:
      'Which recorded agent coding sessions touched a file, and what they did to it (read, edited, wrote), most recent first. Opt-in: returns nothing unless session recording is on (NEAT_RECORD_SESSIONS). Read-only.',
    schema: {
      nodeId: z.string().describe('The FileNode id, e.g. file:<service>:<path>.'),
      project: projectField,
    },
    build:
      (ctx) =>
      async (input): Promise<ToolResponse> =>
        getFileSessions(ctx.client, { nodeId: input.nodeId, project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'submit_session',
    description:
      'Submit this agent session so NEAT records it as a graph source: the files it touched and what it did to each. The daemon scrubs credentials and ingests it locally under the `mcp` agent; it is stored only when recording is on (NEAT_RECORD_SESSIONS) and never leaves the machine. A touch to a file NEAT has not extracted is counted, not linked.',
    schema: { ...submitSchema, project: projectField },
    build:
      (ctx) =>
      async (input): Promise<ToolResponse> => {
        const { project: _p, ...session } = input
        return submitSession(ctx.client, { ...session, project: ctx.projectFor(input) })
      },
  }),
]
