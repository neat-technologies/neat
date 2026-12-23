// `neat recon-hook <push|merge> --command <the Bash command>`: the ship-gate hook's Recon mode
// asks through this (cli-surface.md, the ship gate; neat#1991). It resolves the daemon the way
// every CLI command does, reads the checkout's subject, and asks for exactly this subject's
// verdict, never the newest run's (neat-infra recon-runs.md rules 2 and 5). With no verdict it
// starts a local run. It never runs Docker itself. It prints one JSON line and exits 0; the hook
// decides.
//
// A hosted-bound project asks hosted instead, through the read `recon_status` makes, and never
// starts a run there (Jed on #2294, 2026-12-22). Every hosted answer carries `where: 'hosted'`,
// and the hook lets the command through on all of them but a run on exactly this subject that
// didn't pass.

import { execFile } from 'node:child_process'
import {
  ReconRunViewSchema,
  ReconSubjectSchema,
  ReconVerdictAnswerSchema,
  type ReconRunView,
  type ReconScope,
  type ReconSubject,
  type ReconVerdictAnswer,
} from '@neat.is/types'
import { resolveCpCreds } from './cp-creds.js'
import { resolveProjectSync, resolveProjectTargetSync } from './project-resolve.js'
import { HttpError, NotAGitCheckoutError, readHostedSubjectRun, readSubject } from './recon-run.js'

/** Set on every answer about a hosted-bound project: the hook allows all of them but `not-passed`. */
type Hosted = { where?: 'hosted' }

export type ReconHookDecision =
  | ({ decision: 'passed'; scope: ReconScope; runId?: string } & Hosted)
  | ({ decision: 'in-flight'; scope: ReconScope; runId?: string } & Hosted)
  | ({ decision: 'not-passed'; scope: ReconScope; verdict: 'failed' | 'unknown'; runId?: string; view?: ReconRunView } & Hosted)
  | { decision: 'started'; scope: ReconScope; view: ReconRunView }
  | { decision: 'busy'; scope: ReconScope; view: ReconRunView }
  | ({ decision: 'could-not-run'; why: string } & Hosted)
  // Hosted only. Locally a subject with no verdict gets a run (`started`); hosted never starts one,
  // so "no verdict" (none, cancelled, or a run on another subject) is its own answer.
  | { decision: 'none'; where: 'hosted'; scope: ReconScope }
  // Hosted only: the subject isn't on hosted, since a hosted run checks out a clean, pushed commit.
  | { decision: 'not-on-hosted'; where: 'hosted'; scope: ReconScope; why: 'dirty' | 'unpushed' }

export interface ReconHookDeps {
  cwd?: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  out?: (s: string) => void
  /** The daemon for cwd; defaults to the CLI's own resolution (ADR-273). */
  daemonFor?: (cwd: string, env: NodeJS.ProcessEnv) => { endpoint: string; authToken?: string; binding?: string }
  git?: (cwd: string, args: string[]) => Promise<string>
  /** The checkout's subject, for a hosted-bound project; defaults to recon-run's readSubject. */
  readSubject?: (cwd: string) => Promise<ReconSubject>
}

const SEPARATORS = new Set([';', '&', '|', ')', '&&', '||'])

function gitDefault(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 10_000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())))
  })
}

/** The branch a `git push` in `command` targets, or null for the current branch. */
export function pushTarget(command: string): string | null {
  const m = /(?:^|[;&|(]\s*|\s)git\s+push(?=\s|$)/.exec(command)
  if (!m) return null
  const rest = command.slice(m.index + m[0].length).trim()
  const positionals: string[] = []
  for (const tok of rest.split(/\s+/)) {
    if (!tok) continue
    if (SEPARATORS.has(tok) || /^[;&|)]/.test(tok)) break
    if (tok.startsWith('-')) continue
    positionals.push(tok.replace(/[;&|)]+$/, ''))
  }
  if (positionals.length < 2) return null
  const refspec = positionals[1]!.replace(/^\+/, '')
  const dst = refspec.includes(':') ? refspec.slice(refspec.indexOf(':') + 1) : refspec
  const branch = dst.replace(/^refs\/heads\//, '')
  return branch === 'HEAD' || branch === '' ? null : branch
}

/**
 * The scope a ship asks for (cli-surface.md): `full` for a `gh pr merge` or a push to the
 * repository's default branch, `blast-radius` for any other push. A `full` pass answers both.
 */
export async function shipScope(verb: 'push' | 'merge', command: string, cwd: string, git = gitDefault): Promise<ReconScope> {
  if (verb === 'merge') return 'full'
  const target = pushTarget(command) ?? (await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''))
  const remoteHead = await git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')
  const defaultBranch = remoteHead ? remoteHead.replace(/^origin\//, '') : (await git(cwd, ['rev-parse', '--verify', '--quiet', 'refs/heads/main']).then(() => 'main', () => 'master'))
  return target === defaultBranch ? 'full' : 'blast-radius'
}

function defaultDaemonFor(cwd: string, env: NodeJS.ProcessEnv): { endpoint: string; authToken?: string; binding?: string } {
  try {
    const t = resolveProjectTargetSync({ cwd, env })
    return { endpoint: t.endpoint, ...(t.authToken ? { authToken: t.authToken } : {}), ...(t.project?.binding ? { binding: t.project.binding } : {}) }
  } catch (err) {
    // A hosted project this machine has no hosted daemon login for. The hook never reads that
    // daemon anyway: it asks the control plane, and that read says what's missing.
    let binding: string | undefined
    try {
      binding = resolveProjectSync({ cwd, env }).binding
    } catch {
      binding = undefined
    }
    if (binding === 'hosted') return { endpoint: '', binding }
    throw err
  }
}

/** The run is exactly this subject, at a scope that answers the ship's (recon-runs.md rules 2, 3 and 5). */
function isThisSubject(run: ReconRunView, subject: ReconSubject, scope: ReconScope): boolean {
  const s = run.subject
  const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase()
  return (
    same(s.owner, subject.owner) &&
    same(s.name, subject.name) &&
    s.commit === subject.commit &&
    (s.subjectDigest === undefined || s.subjectDigest === subject.subjectDigest) &&
    (scope === 'blast-radius' || s.scope === 'full')
  )
}

/** Why hosted's verdict couldn't be read, in one line, naming `neat login` when the credentials are why. */
function hostedWhy(err: unknown): string {
  if (err instanceof HttpError && err.status === 401) return 'the control plane refused the credentials (401): run `neat login`, or check NEAT_API_KEY'
  if (err instanceof HttpError) return `the control plane answered ${err.status}: ${err.message}`
  if (err instanceof NotAGitCheckoutError) return 'this is not a git checkout with a commit'
  // A missing credential (ReconSetupError) already says to run `neat login`; an unreachable
  // control plane (TransportError) names the host.
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]!
}

/**
 * A hosted-bound project (cli-surface.md, the ship gate's hosted project): this subject's hosted
 * verdict, read and never started. Only `not-passed` stops the push; an error reading hosted is
 * `could-not-run`, which the hook lets through.
 */
async function hostedDecision(verb: 'push' | 'merge', command: string, cwd: string, env: NodeJS.ProcessEnv, deps: ReconHookDeps): Promise<ReconHookDecision> {
  const where = 'hosted' as const
  try {
    const scope = await shipScope(verb, command, cwd, deps.git ?? gitDefault)
    const subject = await (deps.readSubject ?? readSubject)(cwd)
    if (!subject.clean) return { decision: 'not-on-hosted', where, scope, why: 'dirty' }
    if (!subject.pushed) return { decision: 'not-on-hosted', where, scope, why: 'unpushed' }
    const creds = resolveCpCreds(env)
    const target = { kind: 'hosted' as const, via: creds ? ('credentials' as const) : ('binding' as const), creds }
    const got = await readHostedSubjectRun(target, subject, scope, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
    if ('unavailable' in got) {
      const blockers = got.unavailable.length > 0 ? ` (${got.unavailable.join(', ')})` : ''
      return { decision: 'could-not-run', where, why: `hosted Recon can't answer right now${blockers}` }
    }
    const run = got.run
    // No run, or one on another subject: hosted has no verdict for this one.
    if (!run || !isThisSubject(run, subject, scope)) return { decision: 'none', where, scope }
    const runId = run.runId ? { runId: run.runId } : {}
    if (run.verdict === 'passed') return { decision: 'passed', where, scope, ...runId }
    if (run.verdict === 'in-flight') return { decision: 'in-flight', where, scope, ...runId }
    if (run.verdict === 'failed' || run.verdict === 'unknown') return { decision: 'not-passed', where, scope, verdict: run.verdict, ...runId, view: run }
    // `cancelled`, or `none`: the subject keeps no verdict (recon-runs.md rule 8).
    return { decision: 'none', where, scope }
  } catch (err) {
    return { decision: 'could-not-run', where, why: hostedWhy(err) }
  }
}

export async function reconHookDecision(verb: 'push' | 'merge', command: string, deps: ReconHookDeps = {}): Promise<ReconHookDecision> {
  const cwd = deps.cwd ?? process.cwd()
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetchImpl ?? fetch
  let daemon: { endpoint: string; authToken?: string; binding?: string }
  try {
    daemon = (deps.daemonFor ?? defaultDaemonFor)(cwd, env)
  } catch (err) {
    return { decision: 'could-not-run', why: (err as Error).message.split('\n')[0]! }
  }
  if (daemon.binding === 'hosted') return hostedDecision(verb, command, cwd, env, deps)
  const base = daemon.endpoint.replace(/\/+$/, '')
  const headers: Record<string, string> = daemon.authToken ? { authorization: `Bearer ${daemon.authToken}` } : {}
  const get = async (p: string): Promise<{ status: number; body: unknown }> => {
    const res = await fetchImpl(`${base}${p}`, { headers })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  try {
    const scope = await shipScope(verb, command, cwd, deps.git ?? gitDefault)
    const s = await get('/recon/subject')
    if (s.status !== 200) return { decision: 'could-not-run', why: `the daemon couldn't read this checkout's commit (HTTP ${s.status})` }
    const subject: ReconSubject = ReconSubjectSchema.parse(s.body)
    const q = new URLSearchParams({
      ...(subject.owner ? { owner: subject.owner } : {}),
      ...(subject.name ? { name: subject.name } : {}),
      commit: subject.commit,
      digest: subject.subjectDigest,
      scope,
    })
    const v = await get(`/recon/verdict?${q.toString()}`)
    if (v.status !== 200) return { decision: 'could-not-run', why: `the daemon couldn't answer this change's Recon verdict (HTTP ${v.status})` }
    const answer: ReconVerdictAnswer = ReconVerdictAnswerSchema.parse(v.body)
    const runId = answer.runId ? { runId: answer.runId } : {}
    if (answer.verdict === 'passed') return { decision: 'passed', scope, ...runId }
    if (answer.verdict === 'in-flight') return { decision: 'in-flight', scope, ...runId }
    if (answer.verdict === 'failed' || answer.verdict === 'unknown') {
      // The run's conditions and directives, when the newest run is this one.
      const c = await get('/recon/runs/current')
      const current = c.status === 200 ? ReconRunViewSchema.safeParse(c.body) : null
      const view = current?.success && answer.runId && current.data.runId === answer.runId ? { view: current.data } : {}
      return { decision: 'not-passed', scope, verdict: answer.verdict, ...runId, ...view }
    }
    // `none`, or `cancelled` (a cancelled run leaves the subject without a verdict): start one.
    const res = await fetchImpl(`${base}/recon/runs`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ scope }),
    })
    const body = (await res.json().catch(() => null)) as { run?: unknown } | null
    if (res.status === 202) return { decision: 'started', scope, view: ReconRunViewSchema.parse(body) }
    if (res.status === 409 && body?.run) {
      const view = ReconRunViewSchema.parse(body.run)
      const same = view.subject.commit === subject.commit && view.subject.subjectDigest === subject.subjectDigest
      return same ? { decision: 'in-flight', scope, ...(view.runId ? { runId: view.runId } : {}) } : { decision: 'busy', scope, view }
    }
    return { decision: 'could-not-run', why: `the daemon didn't start a Recon run (HTTP ${res.status})` }
  } catch (err) {
    return { decision: 'could-not-run', why: (err as Error).message.split('\n')[0]! }
  }
}

/** `neat recon-hook <push|merge> --command <cmd>`. Always exits 0 with one JSON line, or 2 on misuse. */
export async function runReconHookCommand(args: string[], deps: ReconHookDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => process.stdout.write(s))
  const verb = args[0]
  const at = args.indexOf('--command')
  if ((verb !== 'push' && verb !== 'merge') || at < 0 || args[at + 1] === undefined) {
    process.stderr.write('usage: neat recon-hook <push|merge> --command <the shipping command>\n')
    return 2
  }
  out(`${JSON.stringify(await reconHookDecision(verb, args[at + 1]!, deps))}\n`)
  return 0
}
