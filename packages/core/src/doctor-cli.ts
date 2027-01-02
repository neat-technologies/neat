// `neat doctor` — a read-only preflight that answers "why isn't this working?"
// in one command. Getting to a live graph takes a few separate things — the
// right Node, a project set up in this directory, the daemon actually up — and
// when one is missing nothing points at which. Doctor probes each and prints a
// line per check, with a fix on the ones that failed.
//
// It's a diagnostic command alongside the `connector` family (cli-surface.md),
// not one of the locked query verbs. Two properties set it apart from the query
// verbs and from `neat ps`: it is the command you reach for *because* something
// is down, so it must run even when the daemon is unreachable and never throw
// on the way; and it does a real HTTP `/health` round-trip rather than reading
// a pid, so it catches a daemon whose process is alive but whose REST surface
// isn't answering.
//
// Exit code is its own thing (cli-surface.md §neat doctor): 0 when every check
// passes, 1 when any check fails. It deliberately never exits 3 — a daemon
// being down is a normal finding doctor reports, not a fatal error that aborts
// the run.
//
// v1 checks the daemon path only: Node runtime, project-in-this-directory, and
// daemon reachability. The dashboard/web-port probe and an index-readiness line
// are held back for later (the readiness signal rides with the empty-result
// work). Handlers take their cwd, environment, `fetch`, and record reader as
// injected deps so the whole surface is testable without a live daemon.

import { bundledWorkspaceDrivers } from './installers/next-hook.js'
import { keptOutOfBundles } from './installers/javascript.js'
import type { ServiceCoverageResult } from '@neat.is/types'
import { formatGraphSize } from './graph-size.js'
import type { GraphSize } from '@neat.is/types'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { readDaemonRecord, type DaemonRecord } from './daemon.js'
import { resolveAuthToken } from './cli-client.js'
import { readConnectorHealth } from './connector-health.js'
import { legacyRoutingEnabled, resolveProjectSync, resolveProjectTargetSync } from './project-resolve.js'
import * as style from './style.js'
import { advisoryDisclosureFor } from './advisories/source.js'

// ── deps / injection ─────────────────────────────────────────────────────────

export interface DoctorCliDeps {
  cwd?: string
  env?: NodeJS.ProcessEnv
  // The running Node version. Defaults to this process's; a test overrides it to
  // exercise the below-floor branch without a second Node.
  nodeVersion?: string
  // Test seam for the daemon `/health` probe. Undefined → the platform `fetch`.
  fetchImpl?: typeof fetch
  // Test seam for the per-directory daemon record read. Undefined → the real
  // `neat-out/daemon.json` reader.
  readRecord?: (scanPath: string) => Promise<DaemonRecord | null>
  // Which project this directory means and where its daemon is (ADR-273, the
  // resolution every command shares). Undefined → resolveDoctorTarget.
  resolve?: (cwd: string, env: NodeJS.ProcessEnv) => DoctorTarget
  out?: (line: string) => void
  // The clock, for how long a service has been watched (#2645). Undefined → Date.now.
  now?: () => number
}

interface ResolvedDeps {
  cwd: string
  env: NodeJS.ProcessEnv
  nodeVersion: string
  fetchImpl: typeof fetch
  readRecord: (scanPath: string) => Promise<DaemonRecord | null>
  resolve: (cwd: string, env: NodeJS.ProcessEnv) => DoctorTarget
  out: (line: string) => void
  now: () => number
}

// What doctor checks against. `project` is absent when nothing resolves here;
// `endpoint` is absent when there is no daemon to probe, with `daemonDown`
// saying why (the resolver's own message).
export interface DoctorTarget {
  project?: { name: string; detail: string }
  endpoint?: string
  token?: string
  // The name the answering daemon serves the project under, for /projects/<name>.
  daemonProject?: string
  // How the endpoint was reached, for the daemon line: "local", "hosted@org", "pinned".
  via?: string
  projectError?: string
  daemonDown?: string
}

/**
 * Doctor's target from the shared resolver (project-identity.md §3–§4), so it
 * checks the project and daemon a query from this directory would use, never a
 * loopback guess: a hosted-bound project is probed at its hosted endpoint, a
 * subdirectory finds its project, and no project is a failed check.
 */
export function resolveDoctorTarget(cwd: string, env: NodeJS.ProcessEnv): DoctorTarget {
  try {
    const t = resolveProjectTargetSync({ cwd, env })
    const p = t.project
    const via = !p ? 'pinned' : p.binding === 'hosted' ? `hosted@${p.org ?? '?'}` : 'local'
    return {
      ...(p ? { project: { name: p.name, detail: t.line } } : {}),
      endpoint: t.endpoint.replace(/\/$/, ''),
      ...(t.authToken ? { token: t.authToken } : {}),
      ...(t.daemonProject ?? p?.name ? { daemonProject: t.daemonProject ?? p?.name } : {}),
      via,
    }
  } catch (err) {
    const message = (err as Error).message
    // The project may still resolve when only its daemon is missing.
    try {
      const p = resolveProjectSync({ cwd, env })
      return { project: { name: p.name, detail: `${p.name} (${p.projectId ?? 'no id yet'}) · binding=${p.binding === 'hosted' ? `hosted@${p.org}` : 'local'}` }, daemonDown: message }
    } catch {
      return { projectError: message }
    }
  }
}

function resolveDeps(deps: DoctorCliDeps): ResolvedDeps {
  return {
    cwd: deps.cwd ?? process.cwd(),
    env: deps.env ?? process.env,
    nodeVersion: deps.nodeVersion ?? process.versions.node,
    fetchImpl: deps.fetchImpl ?? fetch,
    readRecord: deps.readRecord ?? readDaemonRecord,
    resolve: deps.resolve ?? resolveDoctorTarget,
    out: deps.out ?? ((line: string) => console.log(line)),
    now: deps.now ?? Date.now,
  }
}

// ── check result shape ───────────────────────────────────────────────────────

export interface DoctorCheck {
  name: string
  ok: boolean
  detail: string
  // A one-line remediation, present only when the check failed or warns.
  fix?: string
  // Passed, but with something to look at (#2645): shown, never counted as a failure.
  warning?: boolean
}

const NODE_FLOOR = 20
const HEALTH_TIMEOUT_MS = 3000

// ── individual checks ────────────────────────────────────────────────────────

function checkNode(nodeVersion: string): DoctorCheck {
  const major = Number.parseInt(nodeVersion.split('.')[0] ?? '', 10)
  const ok = Number.isFinite(major) && major >= NODE_FLOOR
  return ok
    ? { name: 'node', ok, detail: `v${nodeVersion} (>= ${NODE_FLOOR} required)` }
    : {
        name: 'node',
        ok,
        detail: `v${nodeVersion} — NEAT needs Node ${NODE_FLOOR} or newer`,
        fix: `install Node ${NODE_FLOOR}.x (e.g. \`nvm install ${NODE_FLOOR}\`) and re-run`,
      }
}

// Does `<cwd>/neat-out/` exist? First run writes it and it survives across
// restarts, so it's the honest "is this a NEAT project" signal — independent of
// whether a daemon happens to be running right now.
async function neatOutExists(cwd: string): Promise<boolean> {
  try {
    const st = await fs.stat(path.join(cwd, 'neat-out'))
    return st.isDirectory()
  } catch {
    return false
  }
}

async function checkProject(
  cwd: string,
  record: DaemonRecord | null,
): Promise<DoctorCheck> {
  if (record) {
    return {
      name: 'project',
      ok: true,
      detail: `"${record.project}" — set up in this directory (daemon record on REST ${record.ports.rest})`,
    }
  }
  // No daemon.json (a stopped daemon clears its own on graceful exit), so lean
  // on neat-out/ to tell "set up but not running" from "not a project here".
  if (await neatOutExists(cwd)) {
    return {
      name: 'project',
      ok: true,
      detail: 'set up in this directory (no live daemon record — it may be stopped)',
    }
  }
  return {
    name: 'project',
    ok: false,
    detail: 'no NEAT project in this directory',
    fix: 'set one up: `neat .`',
  }
}

// The daemon URL doctor probes. Resolution mirrors the query verbs' precedence
// without importing them (which would cycle through cli.ts): an explicit env
// pin wins, then the directory's own recorded REST port, then the loopback
// default.
function resolveHealthUrl(env: NodeJS.ProcessEnv, record: DaemonRecord | null): string {
  const explicit = env.NEAT_API_URL ?? env.NEAT_CORE_URL
  if (explicit && explicit.length > 0) return explicit.replace(/\/$/, '')
  if (record) return `http://localhost:${record.ports.rest}`
  return 'http://localhost:8080'
}

interface HealthBody {
  ok?: boolean
  project?: string
  projects?: Array<{ name?: string; nodeCount?: number; edgeCount?: number; size?: GraphSize }>
}

function summariseHealth(url: string, body: HealthBody): string {
  const projects = body.projects ?? []
  const nodes = projects.reduce((n, p) => n + (p.nodeCount ?? 0), 0)
  const edges = projects.reduce((n, p) => n + (p.edgeCount ?? 0), 0)
  const proj = body.project ?? projects[0]?.name
  // The shared breakdown (#2327) when the daemon reports it; an older daemon's total otherwise.
  const one = projects.find((p) => p.name === proj) ?? (projects.length === 1 ? projects[0] : undefined)
  const graph =
    projects.length === 0
      ? ''
      : one?.size
        ? `: ${formatGraphSize(one.size)}; ${one.edgeCount ?? 0} edges`
        : ` — ${nodes} nodes / ${edges} edges`
  return `up at ${url}${proj ? ` (project "${proj}"${graph})` : ''}`
}

async function checkDaemon(deps: ResolvedDeps, url: string, token: string | undefined, via?: string): Promise<DoctorCheck> {
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
  try {
    const res = await deps.fetchImpl(`${url}/health`, {
      headers,
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    if (res.status === 401 || res.status === 403) {
      return {
        name: 'daemon',
        ok: false,
        detail: `up at ${url}, but rejected the request (${res.status})`,
        fix: 'set NEAT_AUTH_TOKEN to the daemon\'s token',
      }
    }
    if (!res.ok) {
      return {
        name: 'daemon',
        ok: false,
        detail: `reachable at ${url} but /health returned ${res.status}`,
        fix: 'check the daemon logs',
      }
    }
    const body = (await res.json().catch(() => ({}))) as HealthBody
    return { name: 'daemon', ok: true, detail: `${summariseHealth(url, body)}${via ? ` · ${via}` : ''}` }
  } catch {
    // Connection refused, DNS, or the 3s timeout — the daemon isn't answering.
    // This is a finding, not a crash: report it and keep going.
    return {
      name: 'daemon',
      ok: false,
      detail: `down — nothing answering at ${url}`,
      fix: via?.startsWith('hosted') ? 'check your hosted login: `neat login`' : 'start it: `neat up`',
    }
  }
}

// Only asked when the daemon answered: a connector the daemon skipped (an unset
// credential) or whose polls fail is a failed check, not "all good" (#5).
async function checkConnectors(deps: ResolvedDeps, url: string, project: string, token: string | undefined): Promise<DoctorCheck | undefined> {
  const health = await readConnectorHealth(url, project, {
    fetchImpl: deps.fetchImpl,
    ...(token ? { token } : {}),
  })
  if (!health || health.total === 0) return undefined
  if (health.problems.length === 0) {
    return { name: 'connectors', ok: true, detail: `${health.total} configured, none failing` }
  }
  return {
    name: 'connectors',
    ok: false,
    detail: health.problems.map((p) => p.line).join('; '),
    fix: 'set the credential (or `neat connector remove <id>`), then restart the daemon',
  }
}

// A service whose traffic is seen while a data store its code uses isn't (#2645): the same fact GET /graph/coverage
// serves (serviceCoverage), so doctor, the API and the hosted setup page agree. Nothing to say without traffic.
const DATA_WHY: Record<string, (store: string, library?: string) => string> = {
  'not-reached': (store) => `requests are seen but none reached ${store}: a bundled driver, a missing loader hook, or a code path not run yet`,
  'client-not-covered': (store, library) => `${library ?? 'its client'} isn't traced by NEAT, so calls to ${store} can't be seen`,
  unknown: (store) => `NEAT hasn't seen ${store} used yet`,
}

async function checkData(deps: ResolvedDeps, url: string, project: string, token: string | undefined): Promise<DoctorCheck | undefined> {
  let body: ServiceCoverageResult
  try {
    const res = await deps.fetchImpl(`${url.replace(/\/$/, '')}/projects/${encodeURIComponent(project)}/graph/coverage`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    if (!res.ok) return undefined
    body = (await res.json()) as ServiceCoverageResult
  } catch {
    return undefined
  }
  const lines: string[] = []
  const watching: string[] = []
  let watched = 0
  const now = deps.now()
  for (const svc of body.services ?? []) {
    if (!svc.observed || !svc.data || svc.data.state === 'none-declared' || svc.data.state === 'cannot-tell') continue
    watched++
    // A store NEAT can't tell about from the traffic gets no line at all (#2645).
    const pending = svc.data.declared.filter((d) => !d.cannotTell && !svc.data!.observed.includes(d.id))
    for (const store of pending) {
      const name = store.engine ? `${store.name} (${store.engine})` : store.name
      if (store.why) lines.push(`${svc.name}: ${DATA_WHY[store.why]!(name, store.library)}`)
    }
    // Not reached yet and too early to say why: watching, not failing.
    if (pending.length > 0 && pending.every((d) => !d.why) && svc.firstObserved) {
      const minutes = Math.max(1, Math.round((now - Date.parse(svc.firstObserved)) / 60_000))
      watching.push(`${svc.name} for ${minutes} min`)
    }
  }
  if (watched === 0) return undefined
  // A store not reached is a warning, never a failure: some code paths run once a month.
  if (lines.length > 0) {
    return {
      name: 'data',
      ok: true,
      warning: true,
      detail: lines.join('; '),
      fix: 'for a Next.js app re-run `neat init --apply`, install and redeploy, then send a request that reads the database',
    }
  }
  if (watching.length > 0) return { name: 'data', ok: true, detail: `watching ${watching.join(', ')}; no data store reached yet` }
  return { name: 'data', ok: true, detail: 'every data store the running services use is reached' }
}

// Where the dependency list goes when vulnerabilities are looked up
// (advisory-cache.md §2). Information, not a failure: it passes whatever the
// source, and says plainly when the names and versions go to OSV.
function checkAdvisories(env: NodeJS.ProcessEnv): DoctorCheck {
  return { name: 'advisories', ok: true, detail: advisoryDisclosureFor(env).line }
}

// ── run + render ─────────────────────────────────────────────────────────────

export async function runDoctorChecks(deps: DoctorCliDeps = {}): Promise<DoctorCheck[]> {
  const d = resolveDeps(deps)
  const record = await d.readRecord(d.cwd).catch(() => null)
  if (legacyRoutingEnabled(d.env)) {
    // NEAT_LEGACY_ROUTING=1 keeps the pre-ADR-273 probe (project-identity.md §7).
    const url = resolveHealthUrl(d.env, record)
    const token = resolveAuthToken(d.env)
    const daemon = await checkDaemon(d, url, token)
    const checks = [checkNode(d.nodeVersion), await checkProject(d.cwd, record), daemon]
    const connectors = daemon.ok && record ? await checkConnectors(d, url, record.project, token) : undefined
    return [...(connectors ? [...checks, connectors] : checks), checkAdvisories(d.env)]
  }

  const t = d.resolve(d.cwd, d.env)
  const node = checkNode(d.nodeVersion)
  // Read from the checkout, so it needs no daemon (neat#2692).
  const bundling = await checkBundledDrivers(d.cwd)
  const local = bundling ? [bundling] : []
  if (!t.project && !t.endpoint) {
    return [node, { name: 'project', ok: false, detail: t.projectError ?? 'no NEAT project here', fix: 'set one up: `neat init .`, or run from inside a project' }, ...local, checkAdvisories(d.env)]
  }
  const project: DoctorCheck = t.project
    ? { name: 'project', ok: true, detail: t.project.detail }
    : { name: 'project', ok: true, detail: `none resolved — pinned to ${t.endpoint} by NEAT_API_URL / NEAT_CORE_URL / --profile` }
  if (!t.endpoint) {
    return [node, project, { name: 'daemon', ok: false, detail: t.daemonDown ?? 'no daemon to check', fix: 'start it: `neat up`' }, ...local, checkAdvisories(d.env)]
  }
  const daemon = await checkDaemon(d, t.endpoint, t.token, t.via)
  const connectors = daemon.ok && t.daemonProject ? await checkConnectors(d, t.endpoint, t.daemonProject, t.token) : undefined
  const data = daemon.ok && t.daemonProject ? await checkData(d, t.endpoint, t.daemonProject, t.token) : undefined
  return [node, project, daemon, ...(connectors ? [connectors] : []), ...(data ? [data] : []), ...local, checkAdvisories(d.env)]
}

/**
 * A database driver a Next app in this pnpm workspace gets only through a workspace package, which webpack will bundle
 * so its calls go unseen (installers/next-hook.ts bundledWorkspaceDrivers, neat#2692). A warning, never a failure;
 * nothing when there is none or the check isn't sure.
 */
export async function checkBundledDrivers(cwd: string): Promise<DoctorCheck | undefined> {
  let root = path.resolve(cwd)
  for (;;) {
    if (await fs.access(path.join(root, 'pnpm-workspace.yaml')).then(() => true, () => false)) break
    const up = path.dirname(root)
    if (up === root) return undefined
    root = up
  }
  const { monorepoGlobs } = await import('./sandbox/package-files.js')
  const { expandWorkspaceGlobs } = await import('./extract/services.js')
  const globs = await monorepoGlobs(root).catch(() => null)
  if (!globs) return undefined
  const sentences: string[] = []
  for (const dir of await expandWorkspaceGlobs(root, globs).catch(() => [])) {
    for (const d of await bundledWorkspaceDrivers(root, dir, keptOutOfBundles).catch(() => [])) sentences.push(d.sentence)
  }
  if (sentences.length === 0) return undefined
  return { name: 'bundling', ok: true, warning: true, detail: sentences.join(' '), fix: '`neat init --apply`, then install and rebuild' }
}

// Longest check name, for aligning the human table.
const NAME_COL = 'connectors'.length

function renderHuman(checks: DoctorCheck[], out: (line: string) => void): void {
  out(style.heading('neat doctor') + style.dim(" — checking this project's setup"))
  out('')
  for (const c of checks) {
    const mark = !c.ok ? style.error(style.sym.fail) : c.warning ? style.warn('!') : style.ok(style.sym.ok)
    out(`  ${mark}  ${style.dim(c.name.padEnd(NAME_COL))}  ${c.detail}`)
    if ((!c.ok || c.warning) && c.fix) out(`  ${' '.repeat(NAME_COL + 3)}${style.dim('fix:')} ${style.warn(c.fix)}`)
  }
  out('')
  const failed = checks.filter((c) => !c.ok).length
  out(failed === 0 ? style.ok('all good.') : style.warn(`${failed} check${failed === 1 ? '' : 's'} failed.`))
}

// The whole command: parse `--json`, run the checks, print, return the exit
// code (0 = all pass, 1 = any fail). Unknown flags are a misuse — exit 2,
// matching the rest of the CLI — handled before any probe runs.
export async function runDoctorCommand(argv: string[], deps: DoctorCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line))
  let json = false
  for (const arg of argv) {
    if (arg === '--json') json = true
    else if (arg === '-h' || arg === '--help') {
      out('usage: neat doctor [--json]')
      out('  Probe this directory\'s NEAT setup: Node version, project, daemon,')
      out('  and where vulnerability lookups send your dependency list.')
      out('  Exit 0 when every check passes, 1 when any fails.')
      return 0
    } else {
      out(`neat doctor: unknown argument "${arg}"`)
      return 2
    }
  }

  const checks = await runDoctorChecks(deps)
  if (json) out(JSON.stringify({ ok: checks.every((c) => c.ok), checks }, null, 2))
  else renderHuman(checks, out)

  return checks.every((c) => c.ok) ? 0 : 1
}
