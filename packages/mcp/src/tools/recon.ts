// The Recon family (mcp-tools.md, the Recon tools; neat#1991): run Recon for this change, read a
// run with its directives, read the suite, and propose (and apply) mined flows.
//
// Hosted or local is decided once, in core's recon-run module, which `neat recon` shares (Deniz on
// #1991, 2026-12-13: hosted when the project is connected to hosted, else local through `neat gate
// --sandbox`, with one verdict shape). Only `passed` reads as clear; every other verdict says it
// blocks and why. `recon_suite_propose` may write `.neat/qa.json` and `.neat/recon.yml` under
// check_conditions' guards, after a basis check; it never commits.

import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { GATE_UNKNOWN_REASON_SIDE, ReconScopeSchema, type FlowProposal, type ReconExploreEndAnswer, type ReconExploreHttpResult, type ReconExploreSessionView, type ReconExploreStartAnswer, type ReconDirective, type ReconRunView, type ReconSubject, type ReconSuiteReadAnswer } from '@neat.is/types'
import {
  HttpError as CoreHttpError,
  ReconSetupError,
  SuitePatchError,
  TransportError,
  patchSuiteFiles,
  readReconRun,
  reconTarget,
  selectPatch,
  startReconRun,
  suiteBasisOf,
  type ReconTarget,
} from '@neat.is/core/recon-run'
import type { HttpClient } from '../client.js'
import { HttpError } from '../client.js'
import { formatEmptyResponse, formatErrorResponse, formatToolResponse, type ToolResponse } from '../format.js'
import { projectPath } from './shared.js'
import { gitWorkingTreeRoot } from './gate.js'
import { defineTool, projectField } from './registry.js'
import type { ReconToolDeps, SuiteFs } from './recon-deps.js'

export type { ReconToolDeps, SuiteFs } from './recon-deps.js'

const FULL_SHA = /^[0-9a-f]{40}$/

function targetFor(deps: ReconToolDeps, project: string | undefined): ReconTarget {
  const daemon = deps.daemon ? { ...deps.daemon, endpoint: `${deps.daemon.endpoint.replace(/\/+$/, '')}${projectPath(project, '')}` } : undefined
  return reconTarget(deps.env, { ...(deps.binding ? { binding: deps.binding } : {}), ...(daemon ? { daemon } : {}) })
}

/** One line for an error the agent can act on, never a raw stack. */
function failure(err: unknown, what: string): ToolResponse {
  if (err instanceof ReconSetupError) return formatErrorResponse(`${what}: ${err.message}.`)
  if (err instanceof TransportError) return formatErrorResponse(`${what}: ${err.message}. The run's state is unknown; this is not a verdict.`)
  if (err instanceof CoreHttpError) {
    if (err.status === 401) return formatErrorResponse(`${what}: the credentials were refused (401). Check NEAT_API_KEY, or run \`neat login\`.`)
    const wait = err.retryAfterSeconds ? ` Try again in ${err.retryAfterSeconds} seconds.` : ''
    return formatErrorResponse(`${what}: ${err.message} (${err.status}).${wait}`)
  }
  return formatErrorResponse(`${what}: ${(err as Error).message}`)
}

// ── rendering ────────────────────────────────────────────────────────────────────

// incident-card.md section 7's codes, each with one fixed template: a directive carries no prose.
const DIRECTIVE_TEMPLATES: Record<ReconDirective['code'], string> = {
  'deploy-fault': 'A deploy is at fault. Check the deployment of',
  'connector-failing': 'A connector NEAT reads from is failing. Check the connection for',
  dns: "A host the app calls doesn't resolve. Check the DNS or the configured host for",
  auth: 'A dependency the repo does not own refused the credentials. Check the credentials for',
  billing: 'A dependency the repo does not own refused for billing. Check the account for',
  'config-mismatch': 'The configuration differs from what the code expects. Check',
  'dependency-unreachable': "A dependency outside the repo couldn't be reached. Check",
  'no-locus': 'The failure has no code locus NEAT can point to. Look at',
}

export function directiveLine(d: ReconDirective): string {
  const at = d.locus ? ` (${d.locus.file}${d.locus.lineStart !== undefined ? `:${d.locus.lineStart}` : ''})` : ''
  return `${DIRECTIVE_TEMPLATES[d.code]} ${d.nodes.join(', ')}${at}. [${d.code}]`
}

const reasonText = (reason: ReconRunView['reason']): string =>
  reason ? ` (${reason}, ${GATE_UNKNOWN_REASON_SIDE[reason] === 'neat' ? "NEAT's side: a re-run can pass" : "the repo's side"})` : ''

/** The one rendering of a Recon run, hosted or local. Only `passed` reads as clear. */
export function renderRun(v: ReconRunView, headline?: string): ToolResponse {
  const where = v.where === 'hosted' ? 'hosted' : 'local'
  const id = v.runId ? ` ${v.runId}` : ''
  const subject = [v.subject.owner && v.subject.name ? `${v.subject.owner}/${v.subject.name}` : null, v.subject.commit ? v.subject.commit.slice(0, 12) : null, v.subject.subjectDigest ? `digest ${v.subject.subjectDigest.slice(0, 12)}` : null, `scope ${v.subject.scope}`]
    .filter(Boolean)
    .join(', ')
  let summary: string
  switch (v.verdict) {
    case 'passed':
      summary = `Recon passed (${where} run${id}; ${subject}). This change is clear by Recon's checks.`
      break
    case 'in-flight':
      summary = `Recon is still running (${where} run${id}, ${v.status}; ${subject}). It blocks until it finishes: call recon_status again in a minute or two. Don't call the change done yet.`
      break
    case 'failed':
      summary = `Recon failed (${where} run${id}; ${subject}). It blocks: fix what's listed below, then run Recon again.`
      break
    case 'cancelled':
      summary = `The Recon run was cancelled${reasonText(v.reason)} (${where} run${id}). It blocks: the change has no verdict, so run Recon again.`
      break
    case 'none':
      summary = 'No Recon run for this change yet. It blocks until one passes: call recon_run.'
      break
    default:
      summary = `Recon's verdict is unknown${reasonText(v.reason)} (${where} run${id || ' (none started)'}; ${subject}). Unknown blocks like a failure, and is never a pass.`
  }
  if (headline) summary = `${headline} ${summary}`
  const lines: string[] = []
  const notPassing = v.conditions.filter((c) => c.status !== 'pass')
  for (const c of notPassing) {
    lines.push(`  • ${c.status === 'unknown' ? 'not run' : c.status}  ${c.name}${c.source === 'agent' ? ' (advisory)' : ''}${c.reason ? `: ${c.reason}${GATE_UNKNOWN_REASON_SIDE[c.reason] === 'neat' ? " (NEAT's side)" : " (the repo's side)"}` : ''}`)
  }
  const passing = v.conditions.length - notPassing.length
  if (passing > 0) lines.push(`  ${passing} condition(s) passed.`)
  if (v.blockers?.length) lines.push(`  Hosted Recon isn't available: ${v.blockers.join('; ')}.`)
  if (v.directives.length > 0) {
    lines.push('', "For the user to fix on the repo's side (Recon can't fix these):")
    for (const d of v.directives) lines.push(`  • ${directiveLine(d)}`)
  }
  if (v.counts) {
    const parts = Object.entries(v.counts).map(([k, n]) => `${n} ${k}`)
    if (parts.length) lines.push(`  Counts: ${parts.join(', ')}.`)
  }
  return formatToolResponse({
    summary,
    block: lines.join('\n'),
    confidence: 1,
    provenance: v.where === 'hosted' ? 'the hosted control plane (Recon run API)' : 'the local daemon (neat gate --sandbox runs)',
  })
}

// ── recon_run ────────────────────────────────────────────────────────────────────

export interface ReconRunInput {
  scope?: 'blast-radius' | 'full'
  commit?: string
  project?: string
  remote?: boolean
}

export async function reconRun(client: HttpClient, deps: ReconToolDeps, input: ReconRunInput): Promise<ToolResponse> {
  const scope = input.scope ?? 'blast-radius'
  const target = targetFor(deps, input.project)
  try {
    if (target.kind === 'local') {
      const v = await startReconRun(target, { scope }, { ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
      return renderRun(v, 'Started a local Recon run (neat gate --sandbox in your Docker).')
    }
    // Hosted: a run checks out a commit, so it needs a clean, pushed HEAD, or, over HTTP, a commit.
    if (input.commit !== undefined && !FULL_SHA.test(input.commit)) {
      return formatErrorResponse('commit must be a full 40-character lowercase SHA. Nothing was started.')
    }
    if (input.remote && !input.commit) {
      return formatErrorResponse("This NEAT is reached over HTTP, so it can't see your working tree: pass commit, a full SHA you have pushed. Nothing was started.")
    }
    let subject: ReconSubject
    try {
      subject = await client.get<ReconSubject>(projectPath(input.project, '/recon/subject'))
    } catch (err) {
      return formatErrorResponse(`Could not read this checkout's commit and repository from the daemon (${(err as Error).message}). Nothing was started.`)
    }
    if (!input.commit && (!subject.clean || !subject.pushed)) {
      return formatErrorResponse(
        `A hosted Recon run checks out a commit, and ${!subject.clean ? 'your working tree has changes that are not committed' : `HEAD (${subject.commit.slice(0, 12)}) isn't pushed`}. Commit and push, then call recon_run again, or run locally (\`neat recon --local\`). Nothing was started.`,
      )
    }
    const v = await startReconRun(
      target,
      { scope, subject: { owner: subject.owner, name: subject.name, commit: input.commit ?? subject.commit } },
      { ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) },
    )
    return renderRun(v, v.runId ? 'Started a hosted Recon run.' : undefined)
  } catch (err) {
    return failure(err, 'Recon did not start')
  }
}

// ── recon_status ─────────────────────────────────────────────────────────────────

export async function reconStatus(deps: ReconToolDeps, input: { runId?: string; project?: string }): Promise<ToolResponse> {
  const target = targetFor(deps, input.project)
  try {
    const v = await readReconRun(target, input.runId, { ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
    if (!v) {
      return formatEmptyResponse(
        input.runId
          ? `Run ${input.runId} is not the newest Recon run any more, so its state isn't served here. It blocks until a run on this change passes: call recon_status without runId for the newest, or recon_run.`
          : 'No Recon run yet for this project. It blocks until one passes: call recon_run.',
      )
    }
    return renderRun(v)
  } catch (err) {
    return failure(err, "Could not read the Recon run")
  }
}

// ── recon_suite_get ──────────────────────────────────────────────────────────────

export async function reconSuiteGet(client: HttpClient, input: { project?: string }): Promise<ToolResponse> {
  let read: ReconSuiteReadAnswer
  try {
    read = await client.get<ReconSuiteReadAnswer>(projectPath(input.project, '/recon/suite'))
  } catch (err) {
    if (err instanceof HttpError) return formatErrorResponse(`The daemon refused the suite read: ${err.message}.`)
    return formatErrorResponse(`Could not reach the NEAT daemon (${(err as Error).message}). Start it with \`neat up\` in the project.`)
  }
  const preset = "Keys the file leaves out come from Recon's default preset (recon-suite.md section 4), which each run resolves."
  if (read.malformed) {
    return formatToolResponse({
      summary: `.neat/recon.yml is malformed, so Recon's suite is unknown and every run blocks until it's fixed: ${read.malformed}.`,
      provenance: 'GET /recon/suite',
    })
  }
  if (!read.present) {
    return formatToolResponse({ summary: `This project has no .neat/recon.yml, so Recon runs the default preset. ${preset}`, block: `reconFileHash ${read.reconFileHash}`, provenance: 'GET /recon/suite' })
  }
  return formatToolResponse({
    summary: `.neat/recon.yml as committed. ${preset}`,
    block: [JSON.stringify(read.suite ?? {}, null, 2), `reconFileHash ${read.reconFileHash}`].join('\n'),
    provenance: 'GET /recon/suite',
  })
}

// ── recon_suite_propose ──────────────────────────────────────────────────────────

const nodeSuiteFs: SuiteFs = {
  lstat: async (p) => {
    try {
      return await fs.lstat(p)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  },
  readFile: async (p) => {
    try {
      return await fs.readFile(p)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  },
  mkdir: async (p) => {
    await fs.mkdir(p)
  },
  writeFile: (p, data) => fs.writeFile(p, data, typeof data === 'string' ? { encoding: 'utf8', flag: 'wx' } : { flag: 'wx' }),
  rename: (from, to) => fs.rename(from, to),
  unlink: (p) => fs.unlink(p),
}

function renderProposal(p: FlowProposal): string[] {
  const lines: string[] = []
  for (const f of p.add) {
    lines.push(`  • ${f.ref}, walked by ${f.sessions} session(s): ${f.steps.map((s) => `${s.method} ${s.template} (${s.statusClass})`).join(' → ')}`)
  }
  if (p.listed.length) lines.push(`  Already listed in flows.add or flows.skip, so not proposed again: ${p.listed.length}.`)
  if (p.deferred.length) lines.push(`  Deferred to keep qa.json within 100 steps: ${p.deferred.map((d) => d.ref).join(', ')}.`)
  if (p.cut.length) {
    lines.push(`  Cut at an unsafe step: ${p.cutCounts.method} at a method that isn't GET or HEAD, ${p.cutCounts['destructive-get']} at a destructive GET.`)
  }
  if (p.refusedSessions.rate || p.refusedSessions.cap) lines.push(`  Sessions the ledger's bounds refused: ${p.refusedSessions.rate} by rate, ${p.refusedSessions.cap} by cap.`)
  return lines
}

export interface ReconSuiteProposeInput {
  apply?: boolean
  refs?: string[]
  dir?: string
  project?: string
  remote?: boolean
}

export async function reconSuitePropose(client: HttpClient, input: ReconSuiteProposeInput, deps: SuiteFs = nodeSuiteFs): Promise<ToolResponse> {
  if (input.remote && input.dir !== undefined) {
    const { dir: _ignored, ...rest } = input
    input = rest
  }
  if (input.dir !== undefined && !path.isAbsolute(input.dir)) {
    return formatErrorResponse(`dir must be an absolute path inside your git working tree; got ${JSON.stringify(input.dir)}. Nothing was written.`)
  }
  let proposal: FlowProposal
  try {
    proposal = await client.get<FlowProposal>(projectPath(input.project, '/recon/flows/proposal'))
  } catch (err) {
    if (err instanceof HttpError) return formatErrorResponse(`The daemon can't propose flows: ${err.message}.`)
    return formatErrorResponse(`Could not reach the NEAT daemon (${(err as Error).message}). Start it with \`neat up\` in the project.`)
  }
  const provenance = 'GET /recon/flows/proposal (mined from OBSERVED session sequences)'
  const explained = renderProposal(proposal)
  if (proposal.add.length === 0) {
    return formatToolResponse({
      summary:
        proposal.sessions < 3
          ? `No flows to propose yet: ${proposal.sessions} session(s) recorded in ${proposal.env}, and a flow needs at least 3.`
          : `No new flows to propose from ${proposal.sessions} session(s) in ${proposal.env}.`,
      block: explained.join('\n'),
      provenance,
    })
  }
  let picked: { steps: FlowProposal['patch']['qa']['steps']; refs: string[] }
  try {
    picked = selectPatch(proposal, input.refs)
  } catch (err) {
    return formatErrorResponse(`${(err as Error).message}. Nothing was written.`)
  }
  const head = `${proposal.add.length} flow(s) proposed from ${proposal.sessions} session(s) in ${proposal.env}.`
  if (!input.apply) {
    return formatToolResponse({
      summary: `${head} Nothing was written. To accept them, call recon_suite_propose with apply (and dir, an absolute path in your checkout), optionally naming refs; a flow is declined by listing it under flows.skip.`,
      block: explained.join('\n'),
      provenance,
    })
  }

  // The new contents, built from the files as they are now (or as the proposal assumed, without dir).
  if (input.dir !== undefined) {
    let inProject: boolean | undefined
    try {
      inProject = (await client.get<ReconSuiteReadAnswer>(projectPath(input.project, `/recon/suite?dir=${encodeURIComponent(input.dir)}`))).dirInProject
    } catch (err) {
      return formatErrorResponse(`Could not check ${input.dir} against the daemon's project (${(err as Error).message}). Nothing was written.`)
    }
    if (inProject !== true) {
      return formatErrorResponse(`${input.dir} is outside the daemon's project, so nothing was written. Pass a dir inside the project this daemon serves.`)
    }
  }
  const root = input.dir !== undefined ? await gitWorkingTreeRoot(input.dir, deps) : null
  if (input.dir !== undefined && !root) return formatErrorResponse(`${input.dir} is not inside a git working tree, so nothing was written.`)
  const neatDir = root ? path.join(root, '.neat') : null
  const reconPath = neatDir ? path.join(neatDir, 'recon.yml') : null
  const qaPath = neatDir ? path.join(neatDir, 'qa.json') : null
  let reconYml: string | null = null
  let qaJson: string | null = null
  // The bytes read, to put qa.json back exactly if recon.yml can't be replaced after it.
  let qaOriginal: Buffer | null = null
  if (neatDir && reconPath && qaPath) {
    for (const p of [neatDir, reconPath, qaPath]) {
      const st = await deps.lstat(p)
      if (st?.isSymbolicLink()) return formatErrorResponse(`${p} is a symbolic link; not writing through it. Nothing was written.`)
      if (p === neatDir && st && !st.isDirectory()) return formatErrorResponse(`${neatDir} exists and is not a directory. Nothing was written.`)
    }
    reconYml = (await deps.readFile(reconPath))?.toString('utf8') ?? null
    qaOriginal = await deps.readFile(qaPath)
    qaJson = qaOriginal?.toString('utf8') ?? null
    let basis: { qaSteps: number; reconFileHash: string }
    try {
      basis = suiteBasisOf(reconYml, qaJson)
    } catch (err) {
      return formatErrorResponse(`${(err as Error).message}. Nothing was written.`)
    }
    if (basis.reconFileHash !== proposal.basis.reconFileHash || basis.qaSteps !== proposal.basis.qaSteps) {
      return formatErrorResponse(
        'The files changed since this proposal was made: its basis no longer matches .neat/recon.yml or .neat/qa.json. Nothing was written: call recon_suite_propose again.',
      )
    }
  }
  let next: { reconYml: string; qaJson: string }
  try {
    next = patchSuiteFiles({ reconYml, qaJson, steps: picked.steps, refs: picked.refs })
  } catch (err) {
    if (err instanceof SuitePatchError) return formatErrorResponse(`${err.message}. Nothing was written.`)
    throw err
  }
  const commitNote = 'Commit both files with your change: accepted flows run from the commit, and NEAT never commits them for you.'

  if (!neatDir || !reconPath || !qaPath) {
    const why = input.remote ? 'This NEAT is reached over HTTP, so nothing was written on its machine' : 'No dir was given, so nothing was written'
    return formatToolResponse({
      summary: `${head} ${why}. Write these to .neat/qa.json and .neat/recon.yml at the root of your git working tree (built on the files the proposal read). ${commitNote}`,
      block: [...explained, '', '--- .neat/qa.json', next.qaJson.trimEnd(), '', '--- .neat/recon.yml', next.reconYml.trimEnd()].join('\n'),
      provenance,
    })
  }

  // Both temporary files first; only when both are written are they renamed over the originals.
  if (!(await deps.lstat(neatDir))) await deps.mkdir(neatDir)
  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const tmpQa = path.join(neatDir, `.qa.json.${suffix}`)
  const tmpRecon = path.join(neatDir, `.recon.yml.${suffix}`)
  try {
    await deps.writeFile(tmpQa, next.qaJson)
    await deps.writeFile(tmpRecon, next.reconYml)
    await deps.rename(tmpQa, qaPath)
  } catch (err) {
    await deps.unlink(tmpQa).catch(() => {})
    await deps.unlink(tmpRecon).catch(() => {})
    return formatErrorResponse(`Could not write the suite files under ${neatDir}: ${(err as Error).message}. Nothing was changed.`)
  }
  try {
    await deps.rename(tmpRecon, reconPath)
  } catch (err) {
    await deps.unlink(tmpRecon).catch(() => {})
    // qa.json is already replaced: put back exactly what was read (or remove it, if it was absent).
    const why = (err as Error).message
    const tmpRestore = path.join(neatDir, `.qa.json.restore.${suffix}`)
    try {
      if (qaOriginal === null) {
        await deps.unlink(qaPath)
      } else {
        await deps.writeFile(tmpRestore, qaOriginal)
        await deps.rename(tmpRestore, qaPath)
      }
    } catch {
      await deps.unlink(tmpRestore).catch(() => {})
      const fix =
        qaOriginal === null
          ? 'qa.json did not exist before, so delete .neat/qa.json'
          : 'restore it with `git checkout -- .neat/qa.json`, or from your own copy if it was not committed'
      return formatErrorResponse(
        `Could not write ${reconPath} (${why}), and could not put ${qaPath} back: qa.json now has the ${picked.steps.length} new step(s) and recon.yml is unchanged, so the QA file is malformed until they agree. To undo it, ${fix}; or add the refs to flows.add by hand.`,
      )
    }
    return formatErrorResponse(`Could not write ${reconPath} (${why}). ${qaPath} was put back as it was, so nothing was changed.`)
  }
  const digest = createHash('sha256').update(next.reconYml).digest('hex').slice(0, 12)
  return formatToolResponse({
    summary: `Accepted ${picked.refs.length} flow(s): appended ${picked.steps.length} step(s) to ${qaPath} and ${picked.refs.length} ref(s) to flows.add in ${reconPath} (now ${digest}). ${commitNote}`,
    block: explained.join('\n'),
    provenance,
  })
}

// ── recon_explore_* (recon-explore.md, neat-infra#502) ─────────────────────────

// The explore pass's tools: a bounded session on the checkout's app in the local sandbox, one typed
// action at a time, ended with findings. The model is the caller's; NEAT carries each action out from
// one container on the app's network and keeps nothing it returns.

export interface ExploreDeps {
  sleep?: (ms: number) => Promise<void>
  /** How long recon_explore_start waits for the boot before answering that it's still booting. */
  waitMs?: number
  remote?: boolean
}

const EXPLORE_WAIT_MS = 45_000
const EXPLORE_POLL_MS = 2_000
const EXPLORE_PROVENANCE = 'the local daemon (an explore session in your Docker)'
const notLocal = (): ToolResponse =>
  formatErrorResponse('An explore session runs on the local daemon, in your Docker. This NEAT is reached over HTTP, and the hosted explore path is not built yet, so nothing was started.')

/** The daemon's JSON error body out of an HttpError's message, when it carries one. */
function daemonError(err: unknown): { error?: string; code?: string; session?: ReconExploreSessionView } {
  const message = (err as Error).message ?? ''
  const at = message.indexOf(': {')
  if (at < 0) return {}
  try {
    return JSON.parse(message.slice(at + 2)) as { error?: string; code?: string; session?: ReconExploreSessionView }
  } catch {
    return {}
  }
}

function exploreFailure(err: unknown, what: string): ToolResponse {
  if (err instanceof HttpError) {
    const body = daemonError(err)
    return formatErrorResponse(`${what}: ${body.error ?? err.message} (${err.status}).`)
  }
  return formatErrorResponse(`${what}: could not reach the NEAT daemon (${(err as Error).message}). Start it with \`neat up\` in the project.`)
}

function sessionLine(v: ReconExploreSessionView): string {
  return `session ${v.sessionId}, ${v.status}, ${v.actions.used} of ${v.actions.limit} actions used, ends by ${v.expiresAt}`
}

export function renderExploreSession(v: ReconExploreSessionView, started: boolean): ToolResponse {
  if (v.status === 'ended') {
    const why =
      v.endedBecause === 'boot-failed'
        ? `the app could not be booted${v.reason ? ` (${v.reason})` : ''}${v.detail ? `: ${v.detail}` : ''}`
        : v.endedBecause === 'timeout'
          ? 'it reached its time limit'
          : v.endedBecause === 'daemon-closed'
            ? 'the daemon closed'
            : 'it was ended'
    return formatToolResponse({
      summary: `The explore session ${v.sessionId} has ended: ${why}. Everything it booted is removed. Call recon_explore_start for a new one, or recon_explore_end with this session id to report findings.`,
      provenance: EXPLORE_PROVENANCE,
      ...(v.endedBecause === 'boot-failed' ? { isError: true } : {}),
    })
  }
  const head = started ? 'Started an explore session' : 'An explore session is already live for this project'
  if (v.status === 'booting') {
    return formatToolResponse({
      summary: `${head} (${v.sessionId}). NEAT is still building and booting the app in the sandbox. Call recon_explore_start again in a minute to check; it answers this same session.`,
      block: sessionLine(v),
      provenance: EXPLORE_PROVENANCE,
    })
  }
  return formatToolResponse({
    summary: `${head} (${v.sessionId}), and the app is up in the sandbox with no route out. Act on it with recon_explore_http (one request a call, paths only, as a user or client would). When done, call recon_explore_end with your findings: each a code, the graph ids it concerns, and the requests that show it as QA steps with what a correct answer looks like. NEAT replays every finding on base and head with no model in each later local Recon run.`,
    block: sessionLine(v),
    provenance: EXPLORE_PROVENANCE,
  })
}

export async function reconExploreStart(client: HttpClient, input: { minutes?: number; project?: string }, deps: ExploreDeps = {}): Promise<ToolResponse> {
  if (deps.remote) return notLocal()
  if (!client.post) return formatErrorResponse('This MCP client cannot POST to the daemon.')
  let answer: ReconExploreStartAnswer
  try {
    answer = await client.post<ReconExploreStartAnswer>(projectPath(input.project, '/recon/explore'), input.minutes !== undefined ? { minutes: input.minutes } : {})
  } catch (err) {
    return exploreFailure(err, 'The explore session did not start')
  }
  let session = answer.session
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = Date.now() + (deps.waitMs ?? EXPLORE_WAIT_MS)
  while (session.status === 'booting' && Date.now() < deadline) {
    await sleep(EXPLORE_POLL_MS)
    try {
      session = await client.get<ReconExploreSessionView>(projectPath(input.project, `/recon/explore/${session.sessionId}`))
    } catch (err) {
      return exploreFailure(err, 'Could not read the explore session')
    }
  }
  return renderExploreSession(session, answer.started)
}

export interface ExploreHttpInput {
  sessionId: string
  method?: string
  path: string
  headers?: Record<string, string>
  body?: unknown
  project?: string
}

export async function reconExploreHttp(client: HttpClient, input: ExploreHttpInput, deps: ExploreDeps = {}): Promise<ToolResponse> {
  if (deps.remote) return notLocal()
  if (!client.post) return formatErrorResponse('This MCP client cannot POST to the daemon.')
  const request = {
    ...(input.method !== undefined ? { method: input.method } : {}),
    path: input.path,
    ...(input.headers !== undefined ? { headers: input.headers } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
  }
  let answer: { result: ReconExploreHttpResult; session: ReconExploreSessionView }
  try {
    answer = await client.post(projectPath(input.project, `/recon/explore/${encodeURIComponent(input.sessionId)}/actions`), { kind: 'http', request })
  } catch (err) {
    return exploreFailure(err, 'The request was not carried out')
  }
  const r = answer.result
  const method = (input.method ?? 'GET').toUpperCase()
  if (r.status === null) {
    return formatToolResponse({
      summary: `${method} ${input.path}: the app did not answer within 10 seconds (no status). ${answer.session.actions.used} of ${answer.session.actions.limit} actions used.`,
      provenance: EXPLORE_PROVENANCE,
    })
  }
  const size = `${r.bodyBytes} byte${r.bodyBytes === 1 ? '' : 's'}${r.truncated ? ', cut at the limit' : ''}`
  const lines = [
    ...r.headers.map(([k, v]) => `${k}: ${v}`),
    ...(r.headersTruncated ? ['(some headers were left out or cut)'] : []),
    '',
    r.encoding === 'base64' ? `(body is not text; base64)\n${r.body}` : r.body,
  ]
  return formatToolResponse({
    summary: `${method} ${input.path} answered ${r.status} in ${r.ms} ms (${size}). ${answer.session.actions.used} of ${answer.session.actions.limit} actions used. NEAT keeps none of this answer.`,
    block: lines.join('\n'),
    provenance: EXPLORE_PROVENANCE,
  })
}

export async function reconExploreEnd(client: HttpClient, input: { sessionId: string; findings?: unknown[]; project?: string }, deps: ExploreDeps = {}): Promise<ToolResponse> {
  if (deps.remote) return notLocal()
  if (!client.post) return formatErrorResponse('This MCP client cannot POST to the daemon.')
  let answer: ReconExploreEndAnswer
  try {
    answer = await client.post<ReconExploreEndAnswer>(projectPath(input.project, `/recon/explore/${encodeURIComponent(input.sessionId)}/end`), { findings: input.findings ?? [] })
  } catch (err) {
    return exploreFailure(err, 'The session was not ended')
  }
  const lines: string[] = []
  for (const k of answer.kept) lines.push(`  kept     ${k.id} (${k.code})`)
  for (const r of answer.refused) {
    lines.push(`  refused  finding ${r.index} ${r.id}: ${r.reason === 'limit' ? 'the project already holds the most findings Recon replays' : 'a step is a destructive GET under the deny list'}`)
  }
  const where = answer.findingsFile
    ? ` The project now holds ${answer.total} finding(s) in ${answer.findingsFile}. Every later local Recon run (recon_run) replays them on base and head with no model: one that passes on base and fails on head blocks until it's fixed, and one that fails on both is pre-existing and never blocks. Delete that file to drop them.`
    : answer.kept.length === 0 && answer.refused.length === 0
      ? ''
      : ' This daemon has no data directory for the project, so nothing was kept.'
  return formatToolResponse({
    summary: `Ended explore session ${answer.session.sessionId}; everything it booted is removed. ${answer.kept.length} finding(s) kept, ${answer.refused.length} refused.${where}`,
    block: lines.join('\n'),
    provenance: EXPLORE_PROVENANCE,
  })
}

// ── registration ─────────────────────────────────────────────────────────────────

const notConfigured = (): ToolResponse => formatErrorResponse('The Recon tools are not configured on this server.')

export const reconTools = [
  defineTool({
    name: 'recon_run',
    description:
      "Run Recon, NEAT's end-to-end QA, for this change. After you change code, call this, then recon_status until it finishes; a change isn't done until Recon passes. Runs locally (neat gate --sandbox in Docker). Hosted Recon isn't available yet: on a hosted project the run reports that, never a pass. Answers at once with the run; it never waits it out.",
    schema: {
      scope: ReconScopeSchema.optional().describe('blast-radius (the default) checks the flows the change reaches; full runs the whole suite, as a merge to production, a publish or a deploy does.'),
      commit: z.string().optional().describe('Hosted only: a full commit SHA you have pushed. Required when this server is reached over HTTP; otherwise the checkout\'s clean, pushed HEAD is used.'),
      project: projectField,
    },
    build: (ctx) => async (input) =>
      ctx.recon ? reconRun(ctx.client, ctx.recon, { ...input, ...(ctx.remote ? { remote: true } : {}) }) : notConfigured(),
  }),
  defineTool({
    name: 'recon_status',
    description:
      "Read a Recon run: its verdict and whether it blocks, why it isn't passing, each condition, and the directives, which are what the user must fix on the repo's side (a deploy, a credential, a dependency). Only `passed` is clear; in-flight, unknown, cancelled and none all block.",
    schema: {
      runId: z.string().optional().describe('The run to read. Omit for the newest run.'),
      project: projectField,
    },
    build: (ctx) => async (input) => (ctx.recon ? reconStatus(ctx.recon, input) : notConfigured()),
  }),
  defineTool({
    name: 'recon_suite_get',
    description: "Read the project's Recon suite, .neat/recon.yml as committed: budgets, personas, platforms, flows, checks and test data, any malformed entry, and the file's hash.",
    schema: { project: projectField },
    build: (ctx) => async (input) => reconSuiteGet(ctx.client, input),
  }),
  defineTool({
    name: 'recon_suite_propose',
    description:
      'Propose user flows NEAT mined from real sessions for Recon to walk, and why others were left out. With apply and dir (an absolute path in your checkout), writes the accepted flows into .neat/qa.json and .neat/recon.yml, only if the files still match what the proposal was built from. Never commits.',
    schema: {
      apply: z.boolean().optional().describe('Write the accepted flows. Without dir, or over HTTP, the files\' new contents are returned instead.'),
      refs: z.array(z.string()).optional().describe('Accept only these proposed flow refs (flow:<12 hex>). Omit to accept every proposed flow.'),
      dir: z.string().optional().describe('An absolute path inside your git working tree, where the files are written.'),
      project: projectField,
    },
    build: (ctx) => async (input) => reconSuitePropose(ctx.client, { ...input, ...(ctx.remote ? { remote: true } : {}) }, ctx.recon?.fs),
  }),
  defineTool({
    name: 'recon_explore_start',
    description:
      "Start an explore pass: NEAT boots this checkout's app in the local sandbox (no route out, external hosts stubbed) for a bounded session, so you can test what you built as a user or client would. Use it only after a substantial feature or redesign, not on every change. Answers with the session id; asking again answers the live session. Then act with recon_explore_http and finish with recon_explore_end.",
    schema: {
      minutes: z.number().int().min(1).max(30).optional().describe('How long the session may live, boot included. Default 20, at most 30.'),
      project: projectField,
    },
    build: (ctx) => async (input) => reconExploreStart(ctx.client, input, { ...(ctx.remote ? { remote: true } : {}) }),
  }),
  defineTool({
    name: 'recon_explore_http',
    description:
      "Send one HTTP request to the app in an explore session and get back its status, headers and body (capped at 32 KiB). The request goes from a container on the app's own network; a destructive GET (delete, logout, reset and the like) is refused. NEAT keeps nothing the app returns.",
    schema: {
      sessionId: z.string().describe('The session recon_explore_start answered.'),
      method: z.string().optional().describe('GET by default.'),
      path: z.string().describe('The path and query, starting with /. Never a full URL: the request only ever goes to the app in the sandbox.'),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.unknown().optional().describe('A string is sent as is; anything else as JSON. At most 8000 characters, and none on GET or HEAD.'),
      project: projectField,
    },
    build: (ctx) => async (input) => reconExploreHttp(ctx.client, input as ExploreHttpInput, { ...(ctx.remote ? { remote: true } : {}) }),
  }),
  defineTool({
    name: 'recon_explore_end',
    description:
      "End an explore session, tearing down everything it booted, and report what you found. Each finding is { code, nodes, steps }: a code (server-error, unexpected-client-error, page-broken, not-saved, duplicate-side-effect, wrong-access, dead-end), the graph ids it concerns, and the requests that show it as QA steps ({ name, request, expect } with what a correct answer looks like). NEAT replays them on base and head with no model in every later local Recon run; only that replay can block.",
    schema: {
      sessionId: z.string().describe('The session to end.'),
      findings: z.array(z.unknown()).optional().describe('At most 20 findings, 50 steps each. Omit or pass [] when you found nothing.'),
      project: projectField,
    },
    build: (ctx) => async (input) => reconExploreEnd(ctx.client, input, { ...(ctx.remote ? { remote: true } : {}) }),
  }),
]
