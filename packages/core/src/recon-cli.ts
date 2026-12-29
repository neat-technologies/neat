import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { promisify } from 'node:util'
import { gateCoverageEmptyText, type GateRunRecord, type ReconRunView, type ReconScope, type ReconSubject } from '@neat.is/types'
import { runGateCommand } from './gate-cli.js'
import { projectBindingAtRoot } from './project-resolve.js'
import {
  HttpError,
  NotAGitCheckoutError,
  ReconSetupError,
  TransportError,
  isFinished,
  readReconRun,
  readShipAnswer,
  readSubject,
  reconTarget,
  startReconRun,
  viewOfGateRun,
  type ReconShipAnswer,
  type ReconShipKind,
  type ReconTarget,
} from './recon-run.js'
import { mergeBaseOf, resolveRevision } from './security-diff.js'

// `neat recon`: run Recon for the commit in front of it and exit with its verdict, so a CI job
// can block on it (cli-surface.md, `neat recon`; neat#1992). Hosted or local is decided once, by
// recon-run.ts. Local runs `neat gate --sandbox` in-process: CI has no daemon.

const run = promisify(execFile)

const USAGE = [
  'usage: neat recon [--wait [--timeout <minutes>]] [--local] [--base <ref>] [--scope blast-radius|full] [--trigger <kind>] [--json]',
  '',
  '  --wait              hosted: wait for the verdict (local runs always wait)',
  '  --timeout <min>     with --wait: give up after this many minutes (default 35; 65 for publish and deploy)',
  '  --local             run locally in Docker, whatever the project is bound to',
  '  --base <ref>        hosted: the base commit for a pull-request or push run',
  '  --scope <s>         blast-radius (default) or full; publish and deploy are always full',
  '  --trigger <kind>    hosted: what asked for the run (default: pull-request or push in CI, else agent)',
  '  --json              print the run as JSON',
  '',
  'exit codes: 0 passed, or overridden for a publish or deploy; 1 failed, unknown, cancelled or no verdict in time; 2 misuse or set-up;',
  '3 the control plane is down or refused the credentials; 4 started, no verdict yet (no --wait)',
  '',
  'in CI:',
  '  a pull request workflow checks out the pull request head with full history, so the run is keyed',
  '  on the commit the check reports on and the base is the merge base with GITHUB_BASE_REF:',
  '    actions/checkout with  fetch-depth: 0  and  ref: ${{ github.event.pull_request.head.sha }}',
  '  a shallow clone, or a checkout of GitHub\'s merge commit, exits 2 naming the setting it needs.',
  '  a push workflow passes --base ${{ github.event.before }}. On a new branch\'s first push that',
  '  is all zeros, which has no base, so it exits 2.',
  '  a push to the production branch passes --scope full.',
  '  before a publish or a deploy, pass --wait --trigger publish (or deploy). An old pass does not',
  '  count there, and an override by an owner or admin does.',
  '',
].join('\n')

/** The run's own budget (30 minutes, neat#1932 ruling 3) plus five. */
export const DEFAULT_WAIT_MINUTES = 35
/** A publish or a deploy waits for the full suite, whose hosted budget is 60 minutes, plus five. */
export const SHIP_WAIT_MINUTES = 65
const DEFAULT_POLL_MS = 10_000

export interface ReconCommandDeps {
  env?: NodeJS.ProcessEnv
  cwd?: string
  out?: (s: string) => void
  err?: (s: string) => void
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  pollMs?: number
  /** The local path: `neat gate` with its arguments, in-process. */
  gate?: (argv: string[], io: { out: (s: string) => void; err: (s: string) => void }) => Promise<number>
  /** The project's ADR-273 binding, when one resolves here. */
  binding?: (cwd: string) => Promise<'hosted' | 'local' | undefined>
  /** The git root of `cwd`. */
  gitRoot?: (cwd: string) => Promise<string>
  /** Reads the GitHub event file (GITHUB_EVENT_PATH). */
  readFile?: (file: string) => Promise<string>
}

const FULL_SHA = /^[0-9a-f]{40}$/

/** A GitHub pull_request event's head commit, or null when the event isn't one. */
export function pullRequestHead(eventJson: string): string | null {
  try {
    const sha = (JSON.parse(eventJson) as { pull_request?: { head?: { sha?: unknown } } })?.pull_request?.head?.sha
    return typeof sha === 'string' && FULL_SHA.test(sha) ? sha : null
  } catch {
    return null
  }
}

interface Parsed {
  wait: boolean
  timeout?: number
  local: boolean
  base?: string
  scope: ReconScope
  trigger?: string
  /** Set for a publish or a deploy, which ask the control plane their own question. */
  ship?: ReconShipKind
  json: boolean
}

function parse(argv: string[]): Parsed | string {
  const seen = new Set<string>()
  const p: Parsed = { wait: false, local: false, scope: 'blast-radius', json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (seen.has(a)) return `${a} given twice`
    seen.add(a)
    const value = (): string | null => {
      const v = argv[++i]
      return v === undefined || v.startsWith('--') ? null : v
    }
    if (a === '--wait') p.wait = true
    else if (a === '--local') p.local = true
    else if (a === '--json') p.json = true
    else if (a === '--timeout') {
      const v = value()
      if (v === null || !/^\d+$/.test(v) || Number(v) < 1) return '--timeout takes a whole number of minutes'
      p.timeout = Number(v)
    } else if (a === '--base') {
      const v = value()
      if (v === null) return '--base takes a ref'
      p.base = v
    } else if (a === '--scope') {
      const v = value()
      if (v !== 'blast-radius' && v !== 'full') return '--scope is blast-radius or full'
      p.scope = v
    } else if (a === '--trigger') {
      const v = value()
      if (v === null || !/^[a-z][a-z-]*$/.test(v)) return '--trigger takes a kind, such as pull-request'
      p.trigger = v
    } else return `unknown argument ${a}`
  }
  if (p.timeout !== undefined && !p.wait) return '--timeout needs --wait'
  if (p.trigger === 'publish' || p.trigger === 'deploy') {
    if (!seen.has('--scope')) p.scope = 'full'
    p.ship = p.trigger
  }
  return p
}

/** pull-request when a GitHub pull request workflow says so, push in other CI, agent outside CI. */
export function defaultTrigger(env: NodeJS.ProcessEnv): string {
  if (!env['CI']) return 'agent'
  return env['GITHUB_BASE_REF'] ? 'pull-request' : 'push'
}

function render(view: ReconRunView): string {
  const lines = [`neat recon: ${view.where}${view.runId ? ` run ${view.runId}` : ''}: ${view.verdict}${view.reason ? ` (${view.reason})` : ''}`]
  for (const c of view.conditions) if (c.status !== 'pass') lines.push(`  ${c.status.padEnd(7)} ${c.name}${c.reason ? ` (${c.reason})` : ''}`)
  // A pass that checked nothing is named, so an all-empty run doesn't read as a plain pass (neat-infra#757).
  for (const c of view.conditions) if (c.status === 'pass' && c.empty) lines.push(`  ${'empty'.padEnd(7)} ${c.name} (${gateCoverageEmptyText(c.name, c.empty)})`)
  return lines.join('\n') + '\n'
}

const exitFor = (view: ReconRunView): number => (view.verdict === 'passed' && view.status === 'completed' ? 0 : 1)

/** A run as printed for a publish or deploy: the control plane's answer decides `blocks`, never the run. */
type ShipView = ReconRunView & { ship: Omit<ReconShipAnswer, 'runId'> }

function renderShip(view: ReconRunView, a: ReconShipAnswer): string {
  if (a.override && !a.blocks && a.verdict !== 'passed') return `neat recon: Overridden by an owner or admin. Recon did not pass (${a.verdict})\n`
  if (a.verdict === 'expired') return `neat recon: the pass on this commit is too old to count for a ${a.for}. Re-run it from Recon's page, then run this again\n`
  const shown = render(view)
  return a.blocks && view.verdict === 'passed' ? `${shown}neat recon: the run passed, but it does not count for this ${a.for} (${a.verdict})\n` : shown
}

/** `neat recon`. Returns the exit code; never calls process.exit. */
export async function runReconCommand(argv: string[], deps: ReconCommandDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => void process.stdout.write(s))
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE)
    return 0
  }
  const p = parse(argv)
  if (typeof p === 'string') {
    err(`neat recon: ${p}\n${USAGE}`)
    return 2
  }
  const env = deps.env ?? process.env
  const cwd = deps.cwd ?? process.cwd()
  const gitRoot = deps.gitRoot ?? (async (dir: string) => (await run('git', ['rev-parse', '--show-toplevel'], { cwd: dir })).stdout.trim())
  const bindingOf =
    deps.binding ??
    (async (dir: string) => {
      const b = await projectBindingAtRoot(await gitRoot(dir)).catch(() => null)
      return b && !b.absent ? (b.binding as 'hosted' | 'local') : undefined
    })
  const print = (view: ReconRunView): void => out(p.json ? JSON.stringify(view) + '\n' : render(view))

  const binding = p.local ? undefined : await bindingOf(cwd).catch(() => undefined)
  const target = reconTarget(env, { ...(p.local ? { force: 'local' as const } : {}), ...(binding ? { binding } : {}) })
  if (target.kind === 'local') return runLocal(p, cwd, deps, err, print)
  return runHosted(p, target, env, cwd, gitRoot, deps, out, err, print)
}

async function runLocal(
  p: Parsed,
  cwd: string,
  deps: ReconCommandDeps,
  err: (s: string) => void,
  print: (view: ReconRunView) => void,
): Promise<number> {
  const gate = deps.gate ?? ((argv, io) => runGateCommand(argv, { cwd, out: io.out, err: io.err }))
  let captured = ''
  const code = await gate(['--sandbox', '--json', ...(p.base ? ['--base', p.base] : [])], { out: (s) => void (captured += s), err })
  if (code === 2) return 2
  let record: GateRunRecord
  try {
    record = JSON.parse(captured.trim().split('\n').pop() ?? '') as GateRunRecord
    if (!record?.verdict) throw new Error('no verdict')
  } catch {
    err('neat recon: the local run gave no verdict, so it did not pass\n')
    return 1
  }
  const view = viewOfGateRun(record)
  print(view)
  return exitFor(view)
}

async function runHosted(
  p: Parsed,
  target: ReconTarget,
  env: NodeJS.ProcessEnv,
  cwd: string,
  gitRoot: (cwd: string) => Promise<string>,
  deps: ReconCommandDeps,
  out: (s: string) => void,
  err: (s: string) => void,
  print: (view: ReconRunView) => void,
): Promise<number> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = deps.now ?? Date.now
  const fetchDeps = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}

  if (p.ship && p.scope !== 'full') {
    err(`neat recon: a ${p.ship} is held to the full suite; leave --scope out, or pass --scope full\n`)
    return 2
  }

  // The subject: one read, shared with the daemon and the hook (recon-run.ts readSubject).
  let subject: ReconSubject
  try {
    subject = await readSubject(cwd)
  } catch (e) {
    err(`neat recon: ${e instanceof NotAGitCheckoutError ? 'not inside a git checkout with a commit' : 'could not read the checkout'}\n`)
    return 2
  }
  if (!subject.clean) {
    err('neat recon: the working tree has uncommitted changes; commit and push first, or run with --local\n')
    return 2
  }
  // A pull request workflow keys its check on the pull request's head, so the run must be too:
  // never GitHub's synthetic merge commit, which actions/checkout gives by default.
  if (env['GITHUB_EVENT_PATH']) {
    const event = await (deps.readFile ?? ((f: string) => fs.readFile(f, 'utf8')))(env['GITHUB_EVENT_PATH']).catch(() => '')
    const prHead = pullRequestHead(event)
    if (prHead && prHead !== subject.commit) {
      err('neat recon: HEAD is not the pull request head (actions/checkout gives a merge commit by default); check out with  ref: ${{ github.event.pull_request.head.sha }}\n')
      return 2
    }
  }
  if (!subject.pushed) {
    err('neat recon: HEAD is not on the remote; push first, or run with --local\n')
    return 2
  }

  // The base commit (recon-runs.md rule 1): --base, else a GitHub pull request's base branch.
  const trigger = p.trigger ?? defaultTrigger(env)
  let baseCommit: string | undefined
  const root = await gitRoot(cwd).catch(() => cwd)
  if (p.base) {
    baseCommit = /^0{40}$/.test(p.base) ? undefined : await resolveRevision(root, p.base).catch(() => undefined)
    if (!baseCommit) {
      err(`neat recon: --base ${p.base} does not resolve to a commit\n`)
      return 2
    }
  } else if (env['GITHUB_BASE_REF']) {
    baseCommit = (await mergeBaseOf(root, 'HEAD', `origin/${env['GITHUB_BASE_REF']}`).catch(() => null)) ?? undefined
    if (!baseCommit) {
      const shallow = await run('git', ['rev-parse', '--is-shallow-repository'], { cwd: root }).then((r) => r.stdout.trim() === 'true', () => false)
      err(
        shallow
          ? `neat recon: a shallow clone has no merge base with origin/${env['GITHUB_BASE_REF']}; check out with  fetch-depth: 0\n`
          : `neat recon: no merge base with origin/${env['GITHUB_BASE_REF']}; fetch it, or pass --base <ref>\n`,
      )
      return 2
    }
  }
  if (!baseCommit && (trigger === 'pull-request' || trigger === 'push')) {
    err(`neat recon: a ${trigger} run needs a base commit; pass --base <ref>\n`)
    return 2
  }

  const failed = (e: unknown): number => {
    if (e instanceof TransportError) {
      err('neat recon: the control plane could not be reached\n')
      return 3
    }
    if (e instanceof HttpError) {
      if (e.status === 401) {
        err('neat recon: the control plane refused the credentials\n')
        return 3
      }
      if (e.status === 409) {
        err('neat recon: the control plane is not running for this project\n')
        return 3
      }
      if (e.status === 404) {
        err('neat recon: this repository is not bound to the project\n')
        return 2
      }
      err(`neat recon: the control plane answered ${e.status}: ${e.message}\n`)
      return 1
    }
    if (e instanceof ReconSetupError) {
      err(`neat recon: ${e.message}\n`)
      return 2
    }
    err('neat recon: the run could not be started\n')
    return 1
  }

  // A publish or a deploy (cli-surface.md, "A publish or a deploy asks its own question"): the
  // control plane's answer decides the exit code, and the run is only what it is about.
  const { ship } = p
  const ask = async (): Promise<ReconShipAnswer | null> => {
    if (!ship || target.kind !== 'hosted') return null
    const a = await readShipAnswer(target, subject, ship, fetchDeps)
    return 'unavailable' in a ? null : a
  }
  const conclude = async (a: ReconShipAnswer, known?: ReconRunView): Promise<number> => {
    // What the run found is shown beside the answer. It never changes it, so a failed read is left out.
    const run = known ?? (a.runId ? await readReconRun(target, a.runId, fetchDeps).catch(() => null) : null)
    const about: ReconRunView = run ?? {
      where: 'hosted',
      status: a.verdict === 'in-flight' ? 'running' : a.verdict === 'cancelled' ? 'cancelled' : 'completed',
      verdict: a.verdict === 'expired' ? 'none' : a.verdict, blocks: a.blocks,
      subject: { owner: subject.owner, name: subject.name, commit: subject.commit, scope: 'full' }, conditions: [], directives: [],
    }
    const shown: ShipView = { ...about, blocks: a.blocks, ship: { for: a.for, verdict: a.verdict, blocks: a.blocks, ...(a.override ? { override: a.override } : {}) } }
    out(p.json ? JSON.stringify(shown) + '\n' : renderShip(about, a))
    return a.blocks ? 1 : 0
  }
  /** The exit for a finished run: its own verdict, or the control plane's answer for a publish or deploy. */
  const settle = async (finished: ReconRunView): Promise<number> => {
    if (!ship) {
      print(finished)
      return exitFor(finished)
    }
    try {
      const a = await ask()
      if (a) return await conclude(a, finished)
    } catch (e) {
      return failed(e)
    }
    err(`neat recon: the control plane could not say whether this commit may ${ship}, so it did not pass\n`)
    print({ ...finished, blocks: true })
    return 1
  }

  let view: ReconRunView
  try {
    const first = await ask()
    // An `expired` answer is about the newest finished attempt, so it goes on: a re-run already
    // going is joined below, and without one the old run is, and `settle` says so.
    if (first && !first.blocks) return await conclude(first)
    view = await startReconRun(
      target,
      { scope: p.scope, subject: { owner: subject.owner, name: subject.name, commit: subject.commit }, ...(baseCommit ? { baseCommit } : {}), trigger },
      fetchDeps,
    )
  } catch (e) {
    return failed(e)
  }

  if (!p.wait) {
    if (isFinished(view) || !view.runId) {
      // Hosted Recon that couldn't take the run answers at once: that's its verdict.
      return settle(view)
    }
    out(p.json ? JSON.stringify(view) + '\n' : `neat recon: started hosted run ${view.runId}; no verdict yet\n`)
    return 4
  }

  const deadline = now() + (p.timeout ?? (p.ship ? SHIP_WAIT_MINUTES : DEFAULT_WAIT_MINUTES)) * 60_000
  const runId = view.runId
  while (!isFinished(view)) {
    let wait = deps.pollMs ?? DEFAULT_POLL_MS
    if (now() + wait > deadline) {
      // No verdict within the run's budget plus five minutes (or --timeout): unknown, `budget`.
      const late: ReconRunView = { ...view, verdict: 'unknown', blocks: true, reason: 'budget' }
      err('neat recon: no verdict in time; the run is left running\n')
      print(late)
      return 1
    }
    await sleep(wait)
    try {
      const next = await readReconRun(target, runId, fetchDeps)
      // A 503 mid-poll reads as hosted Recon unavailable, with no run id: keep polling.
      if (next && !(next.reason === 'sandbox-unavailable' && !next.runId)) view = next
      if (!isFinished(view)) {
        // An owner or admin may override the block while this waits.
        const a = await ask()
        if (a?.override && !a.blocks) return await conclude(a)
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 429) {
        // Honour Retry-After, but never past the deadline: the loop then times out.
        wait = Math.min((e.retryAfterSeconds ?? 0) * 1000, Math.max(0, deadline - now()))
        if (wait > 0) await sleep(wait)
        continue
      }
      return failed(e)
    }
  }
  return settle(view)
}
