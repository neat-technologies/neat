// The gate family: the last `neat gate` run the daemon stored (ADR-282 decision 8,
// GET /gate/verdict), read-only, and `check_conditions`, which states the conditions a
// change keeps true (ADR-281 target 4). The gate itself runs in the CLI (`neat gate`), as
// a GitHub check (neat-action) and as the ship-gate hook.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  MAX_STATED_CONDITIONS,
  StatedConditionSchema,
  gateUntested,
  type ConditionPreview,
  type ConditionsCheckResponse,
  type GateRunRecord,
  type StatedConditionInput,
  BLAST_RADIUS_WARNS_TEXT,
  blastRadiusWarns,
  CODE_ONLY_TEXT,
  codeOnly,
  gateCoverageEmptyText,
  blockingConditions,
} from '@neat.is/types'
import type { HttpClient } from '../client.js'
import { HttpError, ProjectNotFoundError } from '../client.js'
import { formatEmptyResponse, formatErrorResponse, formatToolResponse, type ToolResponse } from '../format.js'
import { postJson, projectPath } from './shared.js'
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
  // Only the conditions that count: an advisory one is shown and never blocks (ADR-325).
  const notPassing = blockingConditions(v).filter((c) => c.status !== 'pass')
  // The wire name stays `security`; what an agent reads says what it measures (ADR-291).
  const label = (name: string): string => (name === 'security' ? 'security (dependency advisories only)' : name)
  // A pass that checked nothing says so before its detail (neat-infra#757).
  const statusWord = (c: (typeof v.conditions)[number]): string =>
    c.status === 'unknown' ? 'not run' : c.status === 'pass' && c.coverage?.empty ? `pass, ${gateCoverageEmptyText(c.name, c.coverage.empty)}` : c.status
  const lines = v.conditions.map((c) => `  • ${statusWord(c)}  ${label(c.name)}: ${c.detail}${blastRadiusWarns(v, c) ? ` ${BLAST_RADIUS_WARNS_TEXT}` : ''}`)
  if (v.findings.length > 0) lines.push(`  ${v.findings.length} finding(s) a fix can target.`)
  if (run.testsSource === 'attested') lines.push('  The tests outcome was attested by the caller (--tests), not run by NEAT.')
  if (codeOnly(run)) lines.push(`  ${CODE_ONLY_TEXT}`)
  // Only the count: a verdict may be posted on a public PR (ADR-310).
  if (v.stagedCount) lines.push(`  ${v.stagedCount} edge(s) this change proposed are staged, not settled; read them on the incident card, blast radius or divergences.`)
  const sections = (['sandbox', 'proofs', 'sessions'] as const).filter((k) => run[k] && Object.keys(run[k]!).length > 0)
  if (sections.length > 0) lines.push(`  Evidence recorded: ${sections.join(', ')}.`)
  if (run.sandbox && ('n8n-workflows' in run.sandbox || 'cases' in run.sandbox)) lines.push('  Per workflow, per node and per case: call recon_evidence.')
  const tier = evidenceTier(v)
  const untested = gateUntested(v)
  lines.push(`  ${tier.line}`)
  const head = `base ${short(run.baseSha)}, head ${run.headSha ? short(run.headSha) : 'the working tree'}${run.computedAt ? `, at ${run.computedAt}` : ''}`
  return formatToolResponse({
    summary: v.passed
      ? untested
        ? `${untested}. The rest of the last neat gate run passed (${head})${tier.production ? '' : ", but it wasn't checked against production traffic"}. Test that, or say it wasn't tested, before you call the change safe to ship.`
        : `The last neat gate run passed (${head}). It is clear to ship by the gate's conditions${tier.production ? '' : ", but it wasn't checked against production traffic, so it is not an all-clear against production"}.`
      : `The last neat gate run did not pass: ${notPassing.length} condition(s) not passing (${head}). Do not ship or merge until \`neat gate\` passes.`,
    block: lines.join('\n'),
    confidence: 1,
    provenance: 'the stored neat gate run (GET /gate/verdict)',
  })
}

const EVIDENCE_ABSENT_TEXT: Record<NonNullable<GateRunRecord['verdict']['evidenceAbsent']>, string> = {
  'no-live-graph': 'the verdict was built without a live graph',
  'environment-required': 'the project has runtime evidence in several environments and none is production',
}

/**
 * The verdict's evidence line in words (evidence-line.md; the tiers in action-hosted-seam.md). Checked
 * against production only when the line says its environment is production and it counted edges.
 * Static-only otherwise, naming a non-production environment. No line is unknown, never static-only.
 */
export function evidenceTier(v: GateRunRecord['verdict']): { production: boolean; line: string } {
  const e = v.evidence
  if (!e) {
    const why = v.evidenceAbsent ? `: ${EVIDENCE_ABSENT_TEXT[v.evidenceAbsent]}` : ''
    return { production: false, line: `Production evidence unknown${why}. That is not static-only; it is unverified.` }
  }
  const envName = e.env ?? 'unlabelled traffic'
  if (e.production === true && !e.staticOnly) {
    return { production: true, line: `Checked against production traffic: ${e.productionEdges} production edge(s) in scope (${envName}).` }
  }
  if (e.staticOnly) {
    return { production: false, line: `Static-only: no production traffic was in scope${e.env ? ` (${e.env})` : ''}, so nothing here was checked against production.` }
  }
  return {
    production: false,
    line: `Static-only: the ${e.productionEdges} edge(s) counted are from ${e.env ? `${envName}, which isn't the production environment` : 'unlabelled traffic, not production'}; shown for information only.`,
  }
}

// ── check_conditions (ADR-281 target 4, mcp-tools.md, formal-proofs.md section 6) ──
//
// The agent's one call for stating what its change keeps true. The daemon parses,
// resolves names to ids and previews each condition over its graph
// (POST /gate/conditions/check). With `dir`, this server writes the resolved list to
// `.neat/conditions.json` at the root of the git working tree holding `dir`, where
// `neat gate` reads it. That local write is the documented exception to MCP tools
// reaching state only over REST (ADR-281, amended 2026-12-04): the file is the agent's
// statement about its change, not graph state, and the server never mutates the graph.

export interface CheckConditionsInput {
  conditions: unknown[]
  dir?: string
  project?: string
  // The caller reaches this server over HTTP (ADR-296), so the server's disk is
  // not theirs: a dir is ignored and the file's contents come back instead.
  remote?: boolean
}

// The deps the file write goes through, injectable so tests drive it in a temp dir.
export interface ConditionsFs {
  lstat(p: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean } | null>
  mkdir(p: string): Promise<void>
  writeFile(p: string, data: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  unlink(p: string): Promise<void>
}

const nodeConditionsFs: ConditionsFs = {
  lstat: async (p) => {
    try {
      return await fs.lstat(p)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  },
  mkdir: async (p) => {
    await fs.mkdir(p)
  },
  writeFile: (p, data) => fs.writeFile(p, data, { encoding: 'utf8', flag: 'wx' }),
  rename: (from, to) => fs.rename(from, to),
  unlink: (p) => fs.unlink(p),
}

/** The root of the git working tree holding `dir`: the nearest ancestor with a `.git` entry. Null outside one. */
export async function gitWorkingTreeRoot(dir: string, deps: ConditionsFs = nodeConditionsFs): Promise<string | null> {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (await deps.lstat(path.join(at, '.git'))) return at
    if (path.dirname(at) === at) return null
  }
}

/**
 * Write the resolved conditions to `.neat/conditions.json` under `root`: never through a
 * symbolic link, and atomically, to a temporary file in `.neat` renamed over the old one,
 * so the gate never reads half a file. Returns the path written, or why it refused.
 */
export async function writeConditionsFile(
  root: string,
  conditions: StatedConditionInput[],
  deps: ConditionsFs = nodeConditionsFs,
): Promise<{ path: string } | { refused: string }> {
  const neatDir = path.join(root, '.neat')
  const target = path.join(neatDir, 'conditions.json')
  const dirStat = await deps.lstat(neatDir)
  if (dirStat?.isSymbolicLink()) return { refused: `${neatDir} is a symbolic link; not writing through it` }
  if (dirStat && !dirStat.isDirectory()) return { refused: `${neatDir} exists and is not a directory` }
  if (!dirStat) await deps.mkdir(neatDir)
  const fileStat = await deps.lstat(target)
  if (fileStat?.isSymbolicLink()) return { refused: `${target} is a symbolic link; not writing through it` }
  const tmp = path.join(neatDir, `.conditions.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  await deps.writeFile(tmp, `${JSON.stringify(conditions, null, 2)}\n`)
  try {
    await deps.rename(tmp, target)
  } catch (err) {
    await deps.unlink(tmp).catch(() => {})
    throw err
  }
  return { path: target }
}

function witnessLines(p: ConditionPreview): string[] {
  if (!p.witness) return []
  const at = (e: { file?: string; line?: number }) => (e.file ? ` (${e.file}${e.line !== undefined ? `:${e.line}` : ''})` : '')
  if (p.witness.kind === 'path') return p.witness.edges.map((e) => `      ${e.from} -${e.edgeType}-> ${e.to}${at(e)}`)
  const e = p.witness.edge
  return [`      missing: ${e.from} -${e.edgeType}-> ${e.to}`]
}

const NEXT_STEP =
  'Commit `.neat/conditions.json` with the change so the GitHub check applies it too. It applies whenever it is there, so rewrite or delete it for the next change. Next step: `neat gate`, which the ship hook runs before a push.'

export async function checkConditions(
  client: HttpClient,
  input: CheckConditionsInput,
  deps: ConditionsFs = nodeConditionsFs,
): Promise<ToolResponse> {
  const ignoredDir = input.remote === true && input.dir !== undefined
  if (ignoredDir) {
    const { dir: _ignored, ...rest } = input
    input = rest
  }
  if (input.dir !== undefined && !path.isAbsolute(input.dir)) {
    return formatErrorResponse(`dir must be an absolute path inside your git working tree; got ${JSON.stringify(input.dir)}. Nothing was written.`)
  }
  let res: ConditionsCheckResponse
  try {
    res = await postJson<ConditionsCheckResponse>(client, projectPath(input.project, '/gate/conditions/check'), {
      conditions: input.conditions,
      ...(input.dir !== undefined ? { dir: input.dir } : {}),
    })
  } catch (err) {
    if (err instanceof HttpError) return formatErrorResponse(`The daemon refused the conditions: ${err.message}. Nothing was written.`)
    return formatErrorResponse(
      `Could not reach the NEAT daemon (${(err as Error).message}), so nothing was resolved or written. Start it with \`neat up\` in the project, then call check_conditions again.`,
    )
  }

  if (res.problems.length > 0 || !res.resolved) {
    const lines = res.problems.map((p) => {
      const cands = p.candidates?.length
        ? `\n      candidates: ${p.candidates.map((c) => `${c.id} (${c.type}${c.file ? `, ${c.file}` : ''})`).join('; ')}`
        : ''
      return `  • condition ${p.index}: ${p.field}: ${p.message}${cands}`
    })
    return formatErrorResponse(
      `${res.problems.length} problem(s) in the stated conditions, so nothing was written. Fix each one and call check_conditions again.\n${lines.join('\n')}`,
    )
  }

  const previewLines = res.previews.flatMap((p) => [
    `  • ${p.index}. ${p.status === 'gate' ? 'checked by neat gate' : p.status}: ${p.detail}`,
    ...witnessLines(p),
  ])
  const failing = res.previews.filter((p) => p.status === 'fails').length
  const preview = [
    'Preview over the daemon\'s graph, which can lag your working tree; `neat gate` decides.',
    ...previewLines,
  ]
  const contents = `${JSON.stringify(res.resolved, null, 2)}\n`

  if (input.dir === undefined) {
    const why = ignoredDir
      ? 'This NEAT is reached over HTTP, so nothing was written on its machine'
      : 'No dir was given, so nothing was written'
    return formatToolResponse({
      summary: `${res.resolved.length} condition(s) resolved${failing ? `, ${failing} failing in the preview` : ''}. ${why}: put this in \`.neat/conditions.json\` at the root of your git working tree. ${NEXT_STEP}`,
      block: [...preview, '', contents.trimEnd()].join('\n'),
      provenance: 'POST /gate/conditions/check (no Lean; neat gate proves)',
    })
  }

  if (res.dirInProject !== true) {
    return formatErrorResponse(
      res.dirInProject === false
        ? `${input.dir} is outside the daemon's project, so nothing was written. Pass a dir inside the project this daemon serves.`
        : `The daemon has no project directory to check ${input.dir} against, so nothing was written. Call without dir to get the file's contents.`,
    )
  }
  const root = await gitWorkingTreeRoot(input.dir, deps)
  if (!root) return formatErrorResponse(`${input.dir} is not inside a git working tree, so nothing was written.`)
  let written: { path: string } | { refused: string }
  try {
    written = await writeConditionsFile(root, res.resolved, deps)
  } catch (err) {
    return formatErrorResponse(`Could not write .neat/conditions.json under ${root}: ${(err as Error).message}`)
  }
  if ('refused' in written) return formatErrorResponse(`${written.refused}. Nothing was written.`)
  return formatToolResponse({
    summary: `Wrote ${res.resolved.length} condition(s) to ${written.path}${failing ? `; ${failing} fail in the preview and are written anyway, since neat gate decides` : ''}. ${NEXT_STEP}`,
    block: preview.join('\n'),
    provenance: 'POST /gate/conditions/check (no Lean; neat gate proves)',
  })
}

export const gateTools = [
  defineTool({
    name: 'gate_verdict',
    description:
      'Did this project\'s last `neat gate` run pass? Returns the stored run: pass or fail, each condition (blast radius, no new divergence, security, and any added checks) with its evidence, whether an app was run or only the code was checked, the base and head it compared, when it ran, and its evidence line: checked against production only when the counted environment is production (`production: true`) with production edges in scope; static-only when none were, or the count is from staging or unlabelled traffic; unknown when there is no line, which is never static-only. A static-only pass is not an all-clear against production. Read-only; to gate a change now, run `neat gate` in the checkout. Answers "no gate has run" when none is stored.',
    schema: { project: projectField },
    build: (ctx) => async (input) => gateVerdict(ctx.client, { project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'check_conditions',
    description:
      "State the conditions your change keeps true, check them now, and save them for `neat gate`. Kinds: no-path (no CALLS path, or the edgeTypes given, from one node to another), no-path-avoiding (every such path visits one of the through nodes), keeps-edge (an edge stays), no-new-edge (no new edge matching a pattern), no-new-node-of-type. Name nodes by id or exact name; a name must match exactly one node. Returns a preview over the daemon's graph: no-path, no-path-avoiding and keeps-edge say holds or fails, with the path or the missing edge. With dir (an absolute path in your git working tree) it writes .neat/conditions.json at the tree's root, only when every condition resolves. Commit that file with the change; `neat gate` and the GitHub check hold the change to it.",
    schema: {
      conditions: z.array(StatedConditionSchema).min(1).max(MAX_STATED_CONDITIONS).describe('1 to 50 conditions in the --conditions shape.'),
      dir: z
        .string()
        .optional()
        .describe('Absolute path inside your git working tree. With it, the file is written at the tree root; without it, its contents are returned.'),
      project: projectField,
    },
    build: (ctx) => async (input) =>
      checkConditions(ctx.clientFor?.(input) ?? ctx.client, {
        conditions: input.conditions,
        ...(input.dir !== undefined ? { dir: input.dir } : {}),
        project: ctx.projectFor(input),
        ...(ctx.remote ? { remote: true } : {}),
      }),
  }),
]
