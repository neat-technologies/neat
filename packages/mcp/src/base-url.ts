// Resolve the daemon URL the MCP server talks to.
//
// Under the per-project daemon model (ADR-096 / docs/contracts/project-daemon.md)
// each project runs its own daemon on its own ports. Like the CLI, MCP finds
// the cwd's registered project and its machine-wide daemon discovery record.
// Only an unregistered cwd walks up to the nearest `neat-out/daemon.json`.
// An explicit
// `NEAT_CORE_URL` / `NEAT_API_URL` still wins — that's how the hosted/prod
// substrate pins the MCP server at a fixed daemon — and the canonical loopback
// default catches the case where neither the env nor a daemon record is present.
//
// `NEAT_API_URL` is honored as an accepted alias so configs written by older
// `neat skill` versions — which emitted `NEAT_API_URL` — still reach the daemon
// (#488). `NEAT_CORE_URL` wins when both are set.
//
// Lives in its own module so the resolution is testable without importing
// index.ts, which starts the stdio transport on load.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import os from 'node:os'
import { discoverDaemonsSync, registeredDaemonForPathSync } from '@neat.is/core/registry'
import { bindingLine } from '@neat.is/core/project-identity'
import {
  LEGACY_ROUTING_NOTICE,
  TargetResolutionError,
  UNRESOLVED_LINE,
  resolveProjectTargetSync,
} from '@neat.is/core/project-resolve'

const DEFAULT_BASE_URL = 'http://localhost:8080'

// The slice of `neat-out/daemon.json` the MCP server depends on. The full record
// (pid, projectPath, otlp port, …) is owned by the daemon writer; the MCP
// server only needs the REST port and the liveness status. We read the file as
// plain JSON rather than importing the writer's type so this stays decoupled
// from the daemon package that owns the schema.
interface DaemonRecordShape {
  project?: unknown
  status?: unknown
  ports?: { rest?: unknown }
}

// Read the REST base URL out of a project's `neat-out/daemon.json`, walking up
// from `cwd` to the filesystem root to find the nearest one. Returns undefined
// for every failure mode — no file, unreadable, malformed JSON, a stopped
// daemon, or a missing/invalid REST port — so the caller falls through to the
// next precedence level rather than the MCP server failing to start.
function resolveFromDaemonRecord(cwd: string): string | undefined {
  let dir = cwd
  // Walk parents until the path stops changing (the filesystem root, where
  // dirname() is a fixed point).
  for (;;) {
    const url = readDaemonRecord(join(dir, 'neat-out', 'daemon.json'))
    if (url !== undefined) return url

    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function readDaemonRecord(path: string): string | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    // No daemon.json here (the common case while walking up). Keep looking.
    return undefined
  }

  let record: DaemonRecordShape
  try {
    record = JSON.parse(raw) as DaemonRecordShape
  } catch {
    // A daemon.json that exists but is garbage: a daemon caught mid-write, a
    // truncated file. Treat it as absent rather than crashing the MCP server.
    return undefined
  }

  if (record == null || typeof record !== 'object') return undefined
  // A daemon that has marked itself stopped no longer answers on its ports.
  if (record.status === 'stopped') return undefined

  const rest = record.ports?.rest
  if (typeof rest !== 'number' || !Number.isInteger(rest) || rest <= 0 || rest > 65535) {
    return undefined
  }

  return `http://localhost:${rest}`
}

// The MCP server can point at a hosted NEAT through `~/.neat/profiles.json`, the
// client profile store `@neat.is/core` owns (client-profiles.md §4). This
// profile read remains a plain JSON read for the fields MCP needs; project
// registry reads use core's registry entry point above. Home resolves the
// way core's does: NEAT_HOME, else ~/.neat.
function neatHomeDir(): string {
  const override = process.env.NEAT_HOME
  if (override && override.length > 0) return override
  return join(os.homedir(), '.neat')
}

// Match the CLI's cwd -> nearest registered ancestor -> project discovery
// lookup. A registration suppresses the legacy daemon.json walk even when its
// daemon is down: that file may be a stale record for a different port.
function resolveFromRegistry(cwd: string): { registered: boolean; url?: string } {
  try {
    const target = registeredDaemonForPathSync(cwd)
    return target.restPort
      ? { registered: true, url: `http://localhost:${target.restPort}` }
      : { registered: target.registered }
  } catch {
    // No usable registry: permit the older daemon.json discovery route.
    return { registered: false }
  }
}

interface SelectedProfile {
  url: string
  authToken?: string
}

// Return the profile named `want`, or the file's `active` profile when `want`
// is undefined. Returns undefined for every failure mode — no file, unreadable,
// malformed, no such profile, a missing endpoint — so resolution falls through
// rather than the server failing to start, the same never-throws discipline
// `resolveFromDaemonRecord` keeps.
function readProfile(want: string | undefined): SelectedProfile | undefined {
  let raw: string
  try {
    raw = readFileSync(join(neatHomeDir(), 'profiles.json'), 'utf8')
  } catch {
    return undefined
  }
  let parsed: { active?: unknown; profiles?: unknown }
  try {
    parsed = JSON.parse(raw) as { active?: unknown; profiles?: unknown }
  } catch {
    return undefined
  }
  if (parsed == null || typeof parsed !== 'object') return undefined
  const list = Array.isArray(parsed.profiles) ? parsed.profiles : []
  const targetName = want ?? (typeof parsed.active === 'string' ? parsed.active : undefined)
  if (targetName === undefined) return undefined
  const found = list.find(
    (p): p is { name: string; endpoint: string; authToken?: unknown } =>
      p != null && typeof p === 'object' && (p as { name?: unknown }).name === targetName,
  )
  if (!found || typeof found.endpoint !== 'string' || found.endpoint.length === 0) return undefined
  const authToken =
    typeof found.authToken === 'string' && found.authToken.length > 0 ? found.authToken : undefined
  return { url: found.endpoint, ...(authToken ? { authToken } : {}) }
}

// How `resolveBaseUrl` arrived at its URL. The startup endpoint check
// (index.ts / endpoint-check.ts) reads this to word a precise error when the
// resolved URL turns out to be a foreign service: the :8080 fallback landing on
// someone else's server reads very differently from an explicit NEAT_CORE_URL
// pointing at the wrong place, and the fix differs too.
export type BaseUrlSource =
  | 'profile'
  | 'env'
  | 'active'
  | 'daemon-record'
  | 'sole-daemon'
  | 'default'
  // ADR-273 — a named project, the nearest .neat/project.json, a legacy
  // registration, or nothing resolved.
  | 'project'
  | 'cwd'
  | 'legacy'
  | 'unresolved'

export interface ResolvedBaseUrl {
  url: string
  source: BaseUrlSource
  // The bearer to reach `url`: a profile's own token at the profile levels, else
  // NEAT_AUTH_TOKEN for the env pin / local daemon / loopback (ADR-073 §3).
  authToken?: string
}

// The client-profiles.md §3 precedence, resolved as one decision so a hosted
// profile's endpoint and token travel together (§6). The MCP server has no CLI
// flag, so level 1 is NEAT_PROFILE only. Same never-throws guarantee as
// `resolveBaseUrl`; it also reports which level won so the caller can explain
// itself, and carries the bearer for that level.
export function resolveBaseUrlWithSource(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ResolvedBaseUrl {
  const t = env.NEAT_AUTH_TOKEN
  const envToken = t && t.length > 0 ? t : undefined

  // Level 1 — an explicitly named profile (NEAT_PROFILE). A name that resolves
  // to nothing falls through rather than failing the server to start.
  const named = env.NEAT_PROFILE
  if (named && named.length > 0) {
    const p = readProfile(named)
    if (p)
      return { url: p.url, source: 'profile', ...(p.authToken ? { authToken: p.authToken } : {}) }
  }

  // Level 2 — the explicit env pin.
  const override = env.NEAT_CORE_URL ?? env.NEAT_API_URL
  if (override)
    return { url: override, source: 'env', ...(envToken ? { authToken: envToken } : {}) }

  // Level 3 — the persisted `active` profile (the `neat login` default).
  const active = readProfile(undefined)
  if (active) {
    return {
      url: active.url,
      source: 'active',
      ...(active.authToken ? { authToken: active.authToken } : {}),
    }
  }

  // Level 4 — the cwd's registered project and its daemon discovery record.
  const registered = resolveFromRegistry(cwd)
  if (registered.url) {
    return {
      url: registered.url,
      source: 'daemon-record',
      ...(envToken ? { authToken: envToken } : {}),
    }
  }
  if (registered.registered) {
    return {
      url: DEFAULT_BASE_URL,
      source: 'default',
      ...(envToken ? { authToken: envToken } : {}),
    }
  }

  // Legacy fallback only when the registry has no entry for this cwd.
  const fromRecord = resolveFromDaemonRecord(cwd)
  if (fromRecord !== undefined) {
    return {
      url: fromRecord,
      source: 'daemon-record',
      ...(envToken ? { authToken: envToken } : {}),
    }
  }

  // Level 4b (ADR-259, the CLI's #1381) — the cwd names no project and no
  // daemon.json sits above it. If exactly one local daemon is running, that is
  // the one to talk to: an agent session started from a scratch or workspace
  // directory still reaches the project's daemon instead of blind loopback. Zero
  // or several live daemons fall through, and the tool result names the fix.
  const live = liveDaemons()
  if (live.length === 1) {
    return {
      url: `http://localhost:${live[0]!.record.ports.rest}`,
      source: 'sole-daemon',
      ...(envToken ? { authToken: envToken } : {}),
    }
  }

  // Level 5 — loopback.
  return { url: DEFAULT_BASE_URL, source: 'default', ...(envToken ? { authToken: envToken } : {}) }
}

// The running local daemons, never throwing: discovery degrades to none.
export function liveDaemons(): ReturnType<typeof discoverDaemonsSync> {
  try {
    return discoverDaemonsSync().filter((d) => d.live)
  } catch {
    return []
  }
}

export function resolveBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  return resolveBaseUrlWithSource(env, cwd).url
}

// ── ADR-273: the server's target ─────────────────────────────────────────────

export interface ServerTarget extends ResolvedBaseUrl {
  // project · binding · daemon (project-identity.md §6), for every tool result.
  line: string
  // Something to say on stderr at start (a legacy project, an absent binding).
  notices: string[]
  // Set when no project resolved: every tool call reports it instead of querying
  // whatever answers on loopback.
  error?: string
  // The project's ADR-273 binding when one resolved: the Recon tools run hosted for a
  // `hosted` project (neat#1991, recon-run.ts).
  binding?: 'hosted' | 'local'
}

/**
 * The directory whose project this server serves (ADR-321): the agent's project
 * directory when the client names it, else the process's cwd. Claude Code sets
 * `CLAUDE_PROJECT_DIR` in every MCP server it spawns, whatever cwd it starts the
 * process in, so a server registered once in the user's config still serves the
 * session's own project.
 */
export function projectDirOf(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_PROJECT_DIR
  return dir && dir.length > 0 ? dir : process.cwd()
}

/**
 * What this MCP server talks to, resolved once at start the way the CLI resolves
 * (core project-resolve.ts, ADR-273): an env pin or NEAT_PROFILE, NEAT_PROJECT,
 * the nearest .neat/project.json above the cwd, a legacy registration, else
 * unresolved. Routed by the project's binding; the logged-in profile never moves
 * a local project. Never throws: an unresolved target still lets the server start
 * and answer every tool with the reason. NEAT_LEGACY_ROUTING=1 keeps the
 * pre-ADR-273 chain (`resolveBaseUrlWithSource`) for one minor release.
 */
export function resolveServerTarget(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = projectDirOf(env),
): ServerTarget {
  const t = env.NEAT_AUTH_TOKEN
  const envToken = t && t.length > 0 ? t : undefined
  if (env.NEAT_LEGACY_ROUTING === '1') {
    const r = resolveBaseUrlWithSource(env, cwd)
    return {
      ...r,
      line: bindingLine({ name: env.NEAT_PROJECT ?? '(legacy routing)', binding: 'pinned', daemon: r.url }),
      notices: [LEGACY_ROUTING_NOTICE],
    }
  }
  try {
    const target = resolveProjectTargetSync({ cwd, env })
    // A local daemon records no token; one set in the environment still rides
    // along, as it did before (ADR-073 §3).
    const authToken = target.authToken ?? envToken
    return {
      url: target.endpoint,
      source: target.source,
      ...(authToken ? { authToken } : {}),
      line: target.line,
      notices: target.notices,
      ...(target.project?.binding === 'hosted' || target.project?.binding === 'local' ? { binding: target.project.binding } : {}),
    }
  } catch (err) {
    if (!(err instanceof TargetResolutionError)) throw err
    // A resolved-but-unreachable project (daemon down, or hosted + not logged in)
    // carries its own §6 line; only a truly unresolved target falls back to the
    // `(none)` line. So neat://status and every tool error still name the project.
    // No project at all: name the running ones and how to aim at one (ADR-321).
    const error = err.line ? err.message : unresolvedProjectHint(err.message)
    return { url: DEFAULT_BASE_URL, source: 'unresolved', line: err.line ?? UNRESOLVED_LINE, notices: [], error }
  }
}

// How an agent reaches the right project (ADR-321): the MCP server serves the project
// its session starts in, so the fix is where the session starts, or naming the project.
// Never a pinned address, which would send every repo to one daemon.
export const PROJECT_FIX =
  'Fix: start the agent session from the project\'s directory (the MCP server serves the project it starts in), ' +
  'or set NEAT_PROJECT=<name> in mcpServers.neat.env to name one'

/**
 * The error for a server that resolved no project (ADR-321, ADR-273 rule 5): the
 * resolver's reason, the projects whose daemons are running, and how to aim at one.
 * Never a silent route to some running daemon.
 */
export function unresolvedProjectHint(reason: string): string {
  const live = liveDaemons()
  const running =
    live.length > 0
      ? ` Running: ${live.map((d) => d.record.project).join(', ')}.`
      : ' No NEAT daemon is running; start one with `npx neat.is` in the project directory.'
  return `${reason.split('\n')[0]}${running} ${PROJECT_FIX}, then restart the agent session.`
}
