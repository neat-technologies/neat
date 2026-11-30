// The gate family: the last `neat gate` run the daemon stored (ADR-282 decision 8,
// GET /gate/verdict). Read-only. The gate itself runs in the CLI (`neat gate`), as a
// GitHub check (neat-action) and as the ship-gate hook; this tool reads its result.

import type { GateRunRecord } from '@neat.is/types'
import type { HttpClient } from '../client.js'
import { HttpError, ProjectNotFoundError } from '../client.js'
import { formatEmptyResponse, formatErrorResponse, formatToolResponse, type ToolResponse } from '../format.js'
import { projectPath } from './shared.js'
import { defineTool, projectField } from './registry.js'

export interface GateVerdictInput {
  project?: string
}

const short = (sha: string | undefined): string => (sha ? sha.slice(0, 7) : 'the working tree')

export async function gateVerdict(client: HttpClient, input: GateVerdictInput): Promise<ToolResponse> {
  let run: GateRunRecord
  try {
    run = await client.get<GateRunRecord>(projectPath(input.project, '/gate/verdict'))
  } catch (err) {
    if (err instanceof HttpError && !(err instanceof ProjectNotFoundError) && err.status === 404) {
      return formatEmptyResponse(
        'No gate has run for this project yet. Run `neat gate` in the checkout (it compares this branch with where it forked and stores the run here); a run is stored only when the daemon for that directory is reachable.',
      )
    }
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
  const v = run.verdict
  const notPassing = v.conditions.filter((c) => c.status !== 'pass')
  const lines = v.conditions.map((c) => `  • ${c.status === 'unknown' ? 'not run' : c.status}  ${c.name}: ${c.detail}`)
  if (v.findings.length > 0) lines.push(`  ${v.findings.length} finding(s) a fix can target.`)
  if (run.testsSource === 'attested') lines.push('  The tests outcome was attested by the caller (--tests), not run by NEAT.')
  const sections = (['sandbox', 'proofs', 'sessions'] as const).filter((k) => run[k] && Object.keys(run[k]!).length > 0)
  if (sections.length > 0) lines.push(`  Evidence recorded: ${sections.join(', ')}.`)
  const head = `base ${short(run.baseSha)}, head ${run.headSha ? short(run.headSha) : 'the working tree'}${run.computedAt ? `, at ${run.computedAt}` : ''}`
  return formatToolResponse({
    summary: v.passed
      ? `The last neat gate run passed (${head}). It is clear to ship by the gate's conditions.`
      : `The last neat gate run did not pass: ${notPassing.length} condition(s) not passing (${head}). Do not ship or merge until \`neat gate\` passes.`,
    block: lines.join('\n'),
    confidence: 1,
    provenance: 'the stored neat gate run (GET /gate/verdict)',
  })
}

export const gateTools = [
  defineTool({
    name: 'gate_verdict',
    description:
      'Did this project\'s last `neat gate` run pass? Returns the stored run: pass or fail, each condition (blast radius, tests, no new divergence, security, and any added checks) with its evidence, the base and head it compared, and when it ran. Read-only; to gate a change now, run `neat gate` in the checkout. Answers "no gate has run" when none is stored.',
    schema: { project: projectField },
    build: (ctx) => async (input) => gateVerdict(ctx.client, { project: ctx.projectFor(input) }),
  }),
]
