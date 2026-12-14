// `neat recon-hook <push|merge> --command <the Bash command>`: the ship-gate hook's Recon mode
// asks through this (cli-surface.md, the ship gate; neat#1991). It resolves the daemon the way
// every CLI command does, reads the checkout's subject, and asks for exactly this subject's
// verdict, never the newest run's (neat-infra recon-runs.md rules 2 and 5). With no verdict it
// starts a run. It never runs Docker itself. It prints one JSON line and exits 0; the hook decides.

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
import { resolveProjectTargetSync } from './project-resolve.js'

export type ReconHookDecision =
  | { decision: 'passed'; scope: ReconScope; runId?: string }
  | { decision: 'in-flight'; scope: ReconScope; runId?: string }
  | { decision: 'not-passed'; scope: ReconScope; verdict: 'failed' | 'unknown'; runId?: string; view?: ReconRunView }
  | { decision: 'started'; scope: ReconScope; view: ReconRunView }
  | { decision: 'busy'; scope: ReconScope; view: ReconRunView }
  | { decision: 'could-not-run'; why: string }
  // A hosted-bound project: hosted Recon verdicts can't be read yet (neat-infra K1), so the hook
  // runs the plain ship gate (`neat gate`) and says so. Once K1's verdict read exists, the hook
  // asks hosted for this subject instead (cli-surface.md, the ship gate).
  | { decision: 'hosted' }

export interface ReconHookDeps {
  cwd?: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  out?: (s: string) => void
  /** The daemon for cwd; defaults to the CLI's own resolution (ADR-273). */
  daemonFor?: (cwd: string, env: NodeJS.ProcessEnv) => { endpoint: string; authToken?: string; binding?: string }
  git?: (cwd: string, args: string[]) => Promise<string>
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
  const t = resolveProjectTargetSync({ cwd, env })
  return { endpoint: t.endpoint, ...(t.authToken ? { authToken: t.authToken } : {}), ...(t.project?.binding ? { binding: t.project.binding } : {}) }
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
  if (daemon.binding === 'hosted') return { decision: 'hosted' }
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
