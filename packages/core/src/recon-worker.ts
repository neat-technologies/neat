// `neat recon worker`: the process inside a hosted Recon runner VM (recon-worker.md; neat-infra
// recon-runner rule 6, recon-runs rules 6-13, recon-artifacts rule 7, recon-test-data). It reads the
// dispatch the control plane wrote to the VM, clones base and head, runs `neat gate --sandbox` on
// them inside the run's deadline, uploads the scrubbed request evidence, and reports the gate's
// conditions with the run's own credential. It never asserts a verdict: the control plane derives
// it from the conditions (recon-runs rule 7). Every way it can fall short ends in a terminal
// callback with a reason, so a run is never left to read as a pass.
//
// Nothing here writes the credential, a test-data value or a clone token to a log, an error, a
// file or the gate's environment.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { GateRunRecordSchema, type GateRunRecord, type ReconSubject } from '@neat.is/types'
import { scrubRecord } from './credential-scrub.js'
import { parseReconSuite } from './sandbox/recon-suite.js'
import { readSubject as readSubjectDefault } from './recon-subject.js'

const sha = z.string().regex(/^[0-9a-f]{40}$/)
const repoPart = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).refine((s) => s !== '.' && s !== '..')

/** The fields of neat-infra's `ReconDispatch` the worker reads. Anything else is ignored. */
export const ReconDispatchSchema = z.object({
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
})
export type ReconDispatch = z.infer<typeof ReconDispatchSchema>

/** The reasons a worker may report (neat-infra `RECON_WORKER_REASONS`). */
export type WorkerReason = 'budget' | 'sandbox-unavailable' | 'teardown-failed'
export type WorkerPhase = 'plan' | 'boot' | 'exercise' | 'judge' | 'teardown'

export interface WorkerCondition {
  name: string
  status: 'pass' | 'fail' | 'unknown'
  source: 'oracle' | 'agent'
}

export interface TerminalCallback {
  completed: true
  reason?: WorkerReason
  conditions?: WorkerCondition[]
  directives?: Array<{ code: string; nodes: string[] }>
}

/** Time kept back from the deadline for the terminal callback after the gate is stopped. */
export const CALLBACK_RESERVE_MS = 60_000
/** recon-artifacts rule 6: an artifact over this is refused by the control plane, so it is never sent. */
export const ARTIFACT_MAX_BYTES = 25 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

export type ExecFn = (cmd: string, args: readonly string[], opts: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv }) => Promise<{ code: number | null; stdout: string; timedOut: boolean }>
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface WorkerDeps {
  fetch?: typeof fetch
  exec?: ExecFn
  now?: () => number
  tmpRoot?: string
  cliEntry?: string
  readSubject?: (dir: string) => Promise<ReconSubject>
  err?: (s: string) => void
}

/**
 * The gate's conditions as callback conditions. A condition the gate ran as required is an
 * `oracle` condition and a non-required one an `agent` one, so the control plane's rule 7 reads
 * the same verdict the gate computed (no-regression-gate.md section 5). Names the control plane
 * would refuse are dropped; the count of what was dropped never turns a run into a pass, since
 * an empty oracle set is `unknown` there.
 */
export function conditionsOf(record: GateRunRecord): WorkerCondition[] {
  const advisory = new Set(record.advisory ?? [])
  return record.verdict.conditions
    .filter((c) => /^[a-z0-9][a-z0-9._:-]{0,127}$/.test(c.name))
    .slice(0, 200)
    .map((c) => ({ name: c.name, status: c.status, source: advisory.has(c.name) ? ('agent' as const) : ('oracle' as const) }))
}

/** The test-data names base's suite asks for, and whether it asks for a database the control plane provides. */
export function testDataAsk(suiteText: string | null): { names: string[]; database: boolean } {
  if (suiteText === null) return { names: [], database: false }
  const suite = parseReconSuite(suiteText)
  if (!suite.ok) return { names: [], database: false }
  const t = suite.suite.testData
  const names = [...new Set([...(t?.accounts ?? []), ...(t?.seeds ?? [])])]
  return { names, database: t?.database === 'branch' || t?.database === 'staging' }
}

const execDefault: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = nodeSpawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'ignore'], shell: false })
    let stdout = ''
    let timedOut = false
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 64 * 1024 * 1024) stdout += d.toString('utf8')
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, Math.max(1, opts.timeoutMs))
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ code: null, stdout, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, timedOut })
    })
  })

function defaultCliEntry(): string | undefined {
  const entry = process.argv[1]
  if (!entry) return undefined
  const candidate = path.join(path.dirname(entry), 'cli.cjs')
  return existsSync(candidate) ? candidate : entry
}

/** A git environment that never prompts and never reads a credential helper or the user's config. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? os.tmpdir(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
}

/** Run one dispatched attempt to its terminal callback. Resolves to the process's exit code. */
export async function runReconWorker(dispatch: ReconDispatch, token: string, deps: WorkerDeps = {}): Promise<number> {
  const doFetch = deps.fetch ?? fetch
  const exec = deps.exec ?? execDefault
  const now = deps.now ?? Date.now
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  const deadline = Date.parse(dispatch.budgets.deadlineAt)
  const auth = { Authorization: `Bearer ${token}` }
  let revision = dispatch.revision ?? 1
  const left = () => deadline - now()

  // One callback, compare-and-swapped on the run's revision (recon-runs rule 6). A 409 that names
  // the current revision (the run moved underneath, a proposal call) is retried once with it.
  const callback = async (body: Record<string, unknown>): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let res: Response
      try {
        res = await doFetch(dispatch.callbackUrl, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision, ...body }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
      } catch {
        err('neat recon worker: the control plane could not be reached\n')
        return false
      }
      const answer = (await res.json().catch(() => null)) as { revision?: unknown } | null
      if (typeof answer?.revision === 'number') revision = answer.revision
      if (res.ok) return true
      if (res.status !== 409 || typeof answer?.revision !== 'number') {
        err(`neat recon worker: the control plane answered ${res.status}\n`)
        return false
      }
    }
    err('neat recon worker: the run kept moving under the callback\n')
    return false
  }
  const phase = (p: WorkerPhase) => callback({ phase: p })
  const finish = async (t: TerminalCallback): Promise<number> => ((await callback(t as unknown as Record<string, unknown>)) ? 0 : 1)

  if (left() <= CALLBACK_RESERVE_MS) return finish({ completed: true, reason: 'budget' })
  await phase('plan')

  const work = await fs.mkdtemp(path.join(deps.tmpRoot ?? os.tmpdir(), 'neat-recon-worker-'))
  try {
    // Clone: one repository, the two commits, nothing else. Base is the dispatch's, else head's parent.
    const repo = path.join(work, dispatch.repo.name)
    const cloneUrl = await resolveCloneUrl(dispatch, auth, doFetch)
    const git = (args: string[], timeoutMs = Math.min(300_000, Math.max(1, left() - CALLBACK_RESERVE_MS))) => exec('git', args, { cwd: repo, timeoutMs, env: gitEnv() })
    await fs.mkdir(repo, { recursive: true })
    const wants = dispatch.baseCommit ? [dispatch.commit, dispatch.baseCommit] : [dispatch.commit]
    const cloned =
      (await git(['init', '--quiet'])).code === 0 &&
      (await git(['-c', 'protocol.version=2', 'fetch', '--quiet', '--no-tags', `--depth=${dispatch.baseCommit ? 1 : 2}`, cloneUrl, ...wants])).code === 0 &&
      (await git(['checkout', '--quiet', '--detach', dispatch.commit])).code === 0
    if (!cloned) {
      err('neat recon worker: the repository could not be cloned at the dispatched commits\n')
      return finish({ completed: true, reason: left() <= CALLBACK_RESERVE_MS ? 'budget' : 'sandbox-unavailable' })
    }
    const base = dispatch.baseCommit ?? `${dispatch.commit}~1`

    // The run is bound to one subject (recon-runs rule 1): a checkout whose digest differs from the
    // dispatched one is not the subject, so nothing is reported against it.
    const subject = await (deps.readSubject ?? readSubjectDefault)(repo).catch(() => null)
    if (!subject || subject.commit !== dispatch.commit || subject.subjectDigest !== dispatch.subjectDigest) {
      err('neat recon worker: the checkout is not the dispatched subject\n')
      return finish({ completed: true, conditions: [{ name: 'subject', status: 'unknown', source: 'oracle' }] })
    }

    // Test data (recon-test-data): only when the run may have it, and only what base's suite names.
    // The values are checked for and then dropped: the sandbox has no route out and no input for
    // them yet (recon-worker.md, "Test data"), so nothing here hands them to code under test.
    if (dispatch.secrets) {
      const baseSuite = await git(['show', `${base}:.neat/recon.yml`], 30_000)
      const ask = testDataAsk(baseSuite.code === 0 ? baseSuite.stdout : null)
      if (ask.names.length > 0 || ask.database) {
        const got = await fetchTestData(dispatch, auth, ask, doFetch)
        // A 422 is the control plane ending the run itself as `test-data-unavailable`: the run is
        // finished, so nothing more is sent (neat-infra recon-test-data).
        if (got === 'ended') {
          err('neat recon worker: the run\'s test data was not available, and the control plane ended the run\n')
          return 0
        }
        if (got === 'failed') {
          err('neat recon worker: the run\'s test data could not be fetched\n')
          return finish({ completed: true, reason: 'sandbox-unavailable' })
        }
      }
    }

    await phase('exercise')
    const cli = deps.cliEntry ?? defaultCliEntry()
    if (!cli) return finish({ completed: true, reason: 'sandbox-unavailable' })
    const budget = left() - CALLBACK_RESERVE_MS
    if (budget <= 0) return finish({ completed: true, reason: 'budget' })
    // Fixed arguments, no shell. The gate's environment carries no credential of the run.
    const env = { ...gitEnv(), ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}), NEAT_TELEMETRY: '0' }
    const gate = await exec(process.execPath, [cli, 'gate', '--sandbox', '--base', base, '--head', dispatch.commit, '--json'], { cwd: repo, timeoutMs: budget, env })
    if (gate.timedOut) return finish({ completed: true, reason: 'budget' })
    const line = gate.stdout.trim().split('\n').at(-1) ?? ''
    let parsed: GateRunRecord
    try {
      parsed = GateRunRecordSchema.parse(JSON.parse(line))
    } catch {
      err('neat recon worker: the gate gave no verdict\n')
      return finish({ completed: true, reason: 'sandbox-unavailable' })
    }

    await phase('judge')
    await uploadEvidence(dispatch, auth, parsed, doFetch, err)
    const directives = (parsed.directives ?? []).slice(0, 200).map((d) => ({ code: d.code, nodes: d.nodes.slice(0, 50) }))
    return finish({ completed: true, conditions: conditionsOf(parsed), ...(directives.length ? { directives } : {}) })
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Where to clone from. The control plane may hand a short-lived read-only clone URL for the run's
 * repository at `<callbackUrl>/clone` with the run's credential; with none (404), the public URL.
 */
async function resolveCloneUrl(dispatch: ReconDispatch, auth: Record<string, string>, doFetch: typeof fetch): Promise<string> {
  const publicUrl = `https://github.com/${dispatch.repo.owner}/${dispatch.repo.name}.git`
  try {
    const res = await doFetch(`${dispatch.callbackUrl}/clone`, { method: 'POST', headers: auth, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) return publicUrl
    const body = (await res.json().catch(() => null)) as { cloneUrl?: unknown } | null
    const url = typeof body?.cloneUrl === 'string' ? body.cloneUrl : ''
    return /^https:\/\/[^/]+\//.test(url) ? url : publicUrl
  } catch {
    return publicUrl
  }
}

async function fetchTestData(dispatch: ReconDispatch, auth: Record<string, string>, ask: { names: string[]; database: boolean }, doFetch: typeof fetch): Promise<'ok' | 'ended' | 'failed'> {
  try {
    const res = await doFetch(dispatch.testData.url, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ names: ask.names, database: ask.database }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    // Read and dropped (see the caller): only whether it was delivered is kept.
    await res.arrayBuffer().catch(() => undefined)
    return res.ok ? 'ok' : res.status === 422 ? 'ended' : 'failed'
  } catch {
    return 'failed'
  }
}

/** The run's request evidence (recon-artifacts rule 1), scrubbed (rule 6), under the size cap. Best effort. */
async function uploadEvidence(dispatch: ReconDispatch, auth: Record<string, string>, record: GateRunRecord, doFetch: typeof fetch, err: (s: string) => void): Promise<void> {
  if (!record.sandbox || Object.keys(record.sandbox).length === 0) return
  const body = Buffer.from(JSON.stringify(scrubRecord(record.sandbox)), 'utf8')
  if (body.length > ARTIFACT_MAX_BYTES) {
    err('neat recon worker: the request evidence is over the artifact cap, so it was not uploaded\n')
    return
  }
  try {
    const res = await doFetch(`${dispatch.callbackUrl}/artifacts`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'x-neat-artifact-kind': 'request-evidence' },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS * 4),
    })
    if (!res.ok) err(`neat recon worker: the evidence upload was answered ${res.status}\n`)
  } catch {
    err('neat recon worker: the evidence upload could not reach the control plane\n')
  }
}

const USAGE = [
  'usage: neat recon worker --dispatch <file> --token-file <file>',
  '',
  '  The process inside a hosted Recon runner VM. Reads the control plane\'s dispatch, runs',
  '  `neat gate --sandbox` on base and head within the run\'s deadline, and reports the',
  '  conditions to the run\'s callback with the run\'s own credential.',
  '',
].join('\n')

/** `neat recon worker` argv (after `recon worker`). Exit 0 when the terminal callback was taken. */
export async function runReconWorkerCommand(argv: string[], deps: WorkerDeps = {}): Promise<number> {
  const out = (s: string) => void process.stdout.write(s)
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE)
    return 0
  }
  const flag = (name: string) => {
    const i = argv.indexOf(name)
    return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1] : undefined
  }
  const dispatchFile = flag('--dispatch')
  const tokenFile = flag('--token-file')
  if (!dispatchFile) {
    err(USAGE)
    return 2
  }
  let dispatch: ReconDispatch
  try {
    dispatch = ReconDispatchSchema.parse(JSON.parse(await fs.readFile(dispatchFile, 'utf8')))
  } catch {
    // Never echo the file: it may hold the credential.
    err('neat recon worker: the dispatch could not be read\n')
    return 64
  }
  const token = tokenFile ? (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim() : (dispatch.callbackToken ?? '')
  if (!token) {
    err('neat recon worker: no run credential\n')
    return 64
  }
  return runReconWorker(dispatch, token, { ...deps, err })
}
