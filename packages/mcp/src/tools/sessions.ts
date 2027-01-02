// Agent-session family (ADR-287, agent-sessions.md §8): the opt-in `sessions`
// tools over the recorded agent-session layer. `get_file_sessions` reads which
// recorded sessions touched a file and what they did; `submit_session` hands the
// daemon an agent's own session, which the daemon scrubs and ingests. The server
// never mutates the graph itself: the submit POSTs to the daemon's REST route,
// the documented sibling of the connector tools' control-plane writes, so the
// no-graph-mutation invariant (mcp-tools.md) holds.

import { z } from 'zod'
import {
  Provenance,
  SubmittedSessionShape,
  type FileSessionsResponse,
  type SessionTouchSummary,
  type SubmitSessionResult,
  type SubmittedTouch,
  type TouchAction,
} from '@neat.is/types'
import { HttpError, type HttpClient } from '../client.js'
import {
  formatErrorResponse,
  formatToolResponse,
  type ToolResponse,
} from '../format.js'
import { emptyWithReadiness, postJson, projectPath, withMissingNodeFallback } from './shared.js'
import { defineTool, projectField, defineOp, isQueryOp, type QueryOpDef, type ToolDef } from './registry.js'

function formatActions(actions: Array<{ action: TouchAction; count: number }>): string {
  if (actions.length === 0) return 'touched'
  return actions.map((a) => `${a.action} ${a.count}`).join(', ')
}

function formatSessionLine(s: SessionTouchSummary): string {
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
      const result = await client.get<FileSessionsResponse>(path)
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
        provenance: Provenance.EXTRACTED,
      })
    },
    `${input.nodeId} is not in the graph.`,
  )
}

export interface SubmitSessionInput {
  sessionId: string
  gitBranch?: string
  title?: string
  startedAt?: string
  endedAt?: string
  messageCount?: number
  touches?: SubmittedTouch[]
  project?: string
}

export async function submitSession(
  client: HttpClient,
  input: SubmitSessionInput,
): Promise<ToolResponse> {
  const { project, ...session } = input
  const body = { ...session, touches: session.touches ?? [] }
  try {
    const result = await postJson<SubmitSessionResult>(client, projectPath(project, '/graph/sessions'), body)
    const outside =
      result.touchesOutsideGraph > 0
        ? `, ${result.touchesOutsideGraph} touch${result.touchesOutsideGraph === 1 ? '' : 'es'} to files outside the graph (no edge made)`
        : ''
    return formatToolResponse({
      summary: `Recorded session ${result.sessionId}: linked ${result.filesLinked} file${result.filesLinked === 1 ? '' : 's'} already in the graph${outside}.`,
      block: `  • node ${result.sessionNodeId}`,
      provenance: Provenance.EXTRACTED,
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

const sessionDefs: Array<ToolDef | QueryOpDef> = [
  defineOp({
    op: 'sessions',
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
    // The daemon validates the body against SubmittedSessionSchema, built from this
    // same shape in @neat.is/types, so the tool and the route can't disagree.
    schema: { ...SubmittedSessionShape, project: projectField },
    build:
      (ctx) =>
      async (input): Promise<ToolResponse> => {
        const { project: _p, ...session } = input
        return submitSession(ctx.client, { ...session, project: ctx.projectFor(input) })
      },
  }),
]

export const sessionTools: ToolDef[] = sessionDefs.filter((d): d is ToolDef => !isQueryOp(d))
// The reads `query` answers (query.ts).
export const sessionOps: QueryOpDef[] = sessionDefs.filter(isQueryOp)
