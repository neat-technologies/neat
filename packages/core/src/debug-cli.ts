// `neat debug` (#878): the pilot-testing switch and the two ways to read what
// it records.
//
//   neat debug on | off | status   flip the machine-level switch (debug-mode.ts)
//   neat debug watch               a live terminal view: graph size, spans landing
//                                  on observed edges, query rates, blast-radius
//                                  policy severity, the latest queries and searches
//   neat debug report              how the agent used NEAT since `on`, and where
//                                  the answers came back empty, missing or failed
//
// Every number here is read from something NEAT already has: the daemon's graph
// over REST, its policy violations, and the debug log the daemon and the search
// hook write while the switch is on. Nothing is estimated. A config-style
// command, off the locked query allowlist, read-only towards the graph.

import type { GraphEdge, PolicyViolation } from '@neat.is/types'
import { Provenance } from '@neat.is/types'
import { createHttpClient, type HttpClient } from './cli-client.js'
import {
  debugLogPath,
  lastDebugOn,
  readDebugRecords,
  readDebugState,
  setDebugMode,
  type DaemonDebugRecord,
  type DebugRecord,
  type HookDebugRecord,
} from './debug-mode.js'

export interface DebugDaemonTarget {
  endpoint: string
  authToken?: string
  project?: string
}

export interface DebugCommandDeps {
  // Resolves the daemon the way the query verbs do. Lives in cli.ts (an entry
  // point), handed in so this surface never imports upward.
  resolveDaemon: (opts: { project?: string; profile?: string }) => Promise<DebugDaemonTarget | { error: string }>
  log?: (line: string) => void
  err?: (line: string) => void
  // Tests stop the watch loop after a number of ticks.
  maxTicks?: number
  signal?: AbortSignal
}

// ── Reading the graph ─────────────────────────────────────────────────────

export interface GraphSample {
  at: number
  nodes: number
  edges: number
  byProvenance: Record<string, number>
  // Spans counted on edges that runtime produced (OBSERVED, and STALE ones that
  // keep their count). This is what ingest folded into the graph, not every span
  // the receiver saw: a span that matched no edge is not in it.
  spans: number
}

const RUNTIME_PROVENANCE = new Set<string>([Provenance.OBSERVED, Provenance.STALE])

export function sampleGraph(graph: { nodes?: unknown[]; edges?: GraphEdge[] }, at: number): GraphSample {
  const edges = Array.isArray(graph.edges) ? graph.edges : []
  const byProvenance: Record<string, number> = {}
  let spans = 0
  for (const e of edges) {
    const p = typeof e.provenance === 'string' ? e.provenance : 'unknown'
    byProvenance[p] = (byProvenance[p] ?? 0) + 1
    if (RUNTIME_PROVENANCE.has(p)) spans += e.signal?.spanCount ?? e.callCount ?? 0
  }
  return {
    at,
    nodes: Array.isArray(graph.nodes) ? graph.nodes.length : 0,
    edges: edges.length,
    byProvenance,
    spans,
  }
}

const SEVERITY_ORDER = ['info', 'warning', 'error', 'critical'] as const

export interface BlastSeverity {
  // Highest severity among blast-radius policy violations, or null when none.
  highest: string | null
  bySeverity: Record<string, number>
}

// NEAT grades blast radius through policy: a `blast-radius` rule caps how many
// nodes a change may reach and carries a severity. This reads the violations of
// those rules; a project with no such rule has no severity to show.
export function blastSeverity(violations: PolicyViolation[]): BlastSeverity {
  const bySeverity: Record<string, number> = {}
  let rank = -1
  for (const v of violations) {
    if (v.ruleType !== 'blast-radius') continue
    bySeverity[v.severity] = (bySeverity[v.severity] ?? 0) + 1
    rank = Math.max(rank, SEVERITY_ORDER.indexOf(v.severity as (typeof SEVERITY_ORDER)[number]))
  }
  return { highest: rank >= 0 ? SEVERITY_ORDER[rank]! : null, bySeverity }
}

// ── Reading the log ───────────────────────────────────────────────────────

// Routes that walk edges from a node: the traversal queries.
const TRAVERSAL_ROUTES = new Set([
  '/graph/root-cause/:nodeId',
  '/graph/blast-radius/:nodeId',
  '/graph/dependencies/:nodeId',
  '/graph/observed-dependencies/:nodeId',
  '/graph/expand/:nodeId',
  '/graph/relate',
  '/graph/incident-card/:nodeId',
])

export function isTraversal(route: string): boolean {
  return TRAVERSAL_ROUTES.has(route)
}

// An answer that came back 200 with every list in it empty, or a blast radius
// of zero. Only answers the recorder could count are judged.
export function isEmptyAnswer(r: DaemonDebugRecord): boolean {
  if (r.status !== 200) return false
  if (r.totalAffected !== undefined) return r.totalAffected === 0
  if (!r.counts) return false
  const values = Object.values(r.counts)
  return values.length > 0 && values.every((n) => n === 0)
}

function daemonRows(records: DebugRecord[]): DaemonDebugRecord[] {
  return records.filter((r): r is DaemonDebugRecord => r.source === 'daemon')
}
function hookRows(records: DebugRecord[]): HookDebugRecord[] {
  return records.filter((r): r is HookDebugRecord => r.source === 'hook')
}

export interface ActivityWindow {
  queriesPerMin: number
  traversalsPerMin: number
  searchesPerMin: number
}

export function activityLastMinute(records: DebugRecord[], nowMs: number): ActivityWindow {
  const from = nowMs - 60_000
  const recent = records.filter((r) => {
    const t = Date.parse(r.ts)
    return t >= from && t <= nowMs
  })
  const daemon = daemonRows(recent)
  return {
    queriesPerMin: daemon.length,
    traversalsPerMin: daemon.filter((r) => isTraversal(r.route)).length,
    searchesPerMin: hookRows(recent).filter((r) => r.kind === 'search').length,
  }
}

// ── The watch view ────────────────────────────────────────────────────────

export interface WatchState {
  now: number
  debugOn: boolean
  endpoint?: string
  project?: string
  daemonError?: string
  first?: GraphSample
  current?: GraphSample
  // Spans per minute over the samples held (up to the last minute).
  spansPerMin?: number
  severity?: BlastSeverity
  activity: ActivityWindow
  lastBlast?: DaemonDebugRecord
  recent: DebugRecord[]
}

export function spansPerMinute(samples: GraphSample[]): number | undefined {
  if (samples.length < 2) return undefined
  const a = samples[0]!
  const b = samples[samples.length - 1]!
  const dt = b.at - a.at
  if (dt <= 0) return undefined
  return Math.max(0, Math.round(((b.spans - a.spans) * 60_000) / dt))
}

function hhmmss(ts: string): string {
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? ts : d.toISOString().slice(11, 19)
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n)
}

export function describeRecord(r: DebugRecord): string {
  if (r.source === 'hook') {
    const before = r.consulted ? 'after NEAT' : 'before NEAT'
    return `${hhmmss(r.ts)}  hook    ${r.kind.padEnd(6)} ${r.tool}  (${before}, ${r.action})`
  }
  const who = (r.client ?? 'other').padEnd(6)
  let note = ''
  if (r.status >= 400) note = `  ${r.status}${r.error ? ` ${r.error}` : ''}`
  else if (r.totalAffected !== undefined) note = `  ${r.totalAffected} affected`
  else if (isEmptyAnswer(r)) note = '  empty'
  return `${hhmmss(r.ts)}  ${who}  ${r.route}  ${r.ms}ms${note}`
}

export function renderWatch(s: WatchState): string {
  const lines: string[] = []
  lines.push(`NEAT debug watch — ${new Date(s.now).toISOString().slice(0, 19)}Z   (Ctrl-C to stop)`)
  lines.push(`debug mode: ${s.debugOn ? 'on' : 'OFF (run `neat debug on` to record queries and searches)'}`)
  lines.push(`daemon: ${s.daemonError ? `unreachable — ${s.daemonError}` : `${s.endpoint ?? '?'}${s.project ? `  project=${s.project}` : ''}`}`)
  lines.push('')
  if (s.current && s.first) {
    const c = s.current
    const prov = Object.entries(c.byProvenance)
      .sort((a, b) => b[1] - a[1])
      .map(([p, n]) => `${p} ${n}`)
      .join(', ')
    lines.push(`graph        ${c.nodes} nodes (${signed(c.nodes - s.first.nodes)} since watch began), ${c.edges} edges (${signed(c.edges - s.first.edges)})`)
    lines.push(`edges by provenance   ${prov || 'none'}`)
    lines.push(
      `spans on observed edges   ${c.spans} total, ${signed(c.spans - s.first.spans)} since watch began` +
        (s.spansPerMin !== undefined ? `, ${s.spansPerMin}/min` : ''),
    )
  }
  if (s.severity) {
    const sev = s.severity
    const detail = Object.entries(sev.bySeverity)
      .map(([k, n]) => `${k} ${n}`)
      .join(', ')
    lines.push(
      `blast-radius policy   ${sev.highest ? `highest severity ${sev.highest} (${detail})` : 'no blast-radius violations'}`,
    )
  }
  lines.push('')
  lines.push(
    `last minute  ${s.activity.queriesPerMin} graph queries, ${s.activity.traversalsPerMin} traversals ` +
      `(root cause, blast radius, dependencies, expand, relate, incident card), ${s.activity.searchesPerMin} text searches seen by the hook`,
  )
  if (s.lastBlast) {
    const node = decodeURIComponent(s.lastBlast.path.split('?')[0]!.split('/').pop() ?? '')
    lines.push(
      `last blast radius     ${node}: ` +
        (s.lastBlast.totalAffected !== undefined ? `${s.lastBlast.totalAffected} affected` : `status ${s.lastBlast.status}`) +
        ` at ${hhmmss(s.lastBlast.ts)}`,
    )
  }
  lines.push('')
  lines.push('recent')
  if (s.recent.length === 0) lines.push('  nothing recorded yet')
  for (const r of s.recent) lines.push(`  ${describeRecord(r)}`)
  return lines.join('\n')
}

function debugHttpClient(target: DebugDaemonTarget): HttpClient {
  // Tag the watch's own reads so the recorder leaves them out of the log.
  const tagged: typeof fetch = (input, init) =>
    fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), 'x-neat-client': 'debug' } })
  return createHttpClient(target.endpoint, target.authToken, tagged)
}

function projectPath(project: string | undefined, suffix: string): string {
  return project ? `/projects/${encodeURIComponent(project)}${suffix}` : suffix
}

async function runWatch(
  target: DebugDaemonTarget | { error: string },
  intervalMs: number,
  json: boolean,
  deps: DebugCommandDeps,
): Promise<number> {
  const log = deps.log ?? ((l: string) => process.stdout.write(l + '\n'))
  const tty = !json && process.stdout.isTTY === true && deps.log === undefined
  const client = 'error' in target ? undefined : debugHttpClient(target)
  const samples: GraphSample[] = []
  let first: GraphSample | undefined
  let ticks = 0
  for (;;) {
    const now = Date.now()
    const state: WatchState = {
      now,
      debugOn: readDebugState().on,
      ...('error' in target ? { daemonError: target.error } : { endpoint: target.endpoint }),
      ...('error' in target || !target.project ? {} : { project: target.project }),
      activity: { queriesPerMin: 0, traversalsPerMin: 0, searchesPerMin: 0 },
      recent: [],
    }
    if (client && !('error' in target)) {
      try {
        const graph = await client.get<{ nodes?: unknown[]; edges?: GraphEdge[] }>(projectPath(target.project, '/graph'))
        const sample = sampleGraph(graph, now)
        first ??= sample
        samples.push(sample)
        while (samples.length > 2 && samples[0]!.at < now - 60_000) samples.shift()
        state.first = first
        state.current = sample
        const rate = spansPerMinute(samples)
        if (rate !== undefined) state.spansPerMin = rate
        const v = await client
          .get<{ violations?: PolicyViolation[] }>(projectPath(target.project, '/policies/violations'))
          .catch(() => ({ violations: [] as PolicyViolation[] }))
        state.severity = blastSeverity(Array.isArray(v.violations) ? v.violations : [])
      } catch (e) {
        state.daemonError = (e as Error).message
      }
    }
    // Only the last few minutes of the log matter to the view.
    const records = readDebugRecords({ since: new Date(now - 10 * 60_000).toISOString() })
    state.activity = activityLastMinute(records, now)
    const blasts = daemonRows(records).filter((r) => r.route === '/graph/blast-radius/:nodeId')
    if (blasts.length > 0) state.lastBlast = blasts[blasts.length - 1]!
    state.recent = records.slice(-8)

    if (json) log(JSON.stringify(state))
    else if (tty) log('\x1b[2J\x1b[H' + renderWatch(state))
    else log(renderWatch(state) + '\n')

    ticks++
    if (deps.maxTicks !== undefined && ticks >= deps.maxTicks) return 0
    const stopped = await new Promise<boolean>((resolve) => {
      if (deps.signal?.aborted) return resolve(true)
      const t = setTimeout(() => resolve(false), intervalMs)
      deps.signal?.addEventListener('abort', () => {
        clearTimeout(t)
        resolve(true)
      }, { once: true })
    })
    if (stopped) return 0
  }
}

// ── The report ────────────────────────────────────────────────────────────

export interface RouteUsage {
  route: string
  calls: number
  errors: number
  empty: number
  avgMs: number
}

export interface DebugReport {
  since?: string
  until: string
  totals: {
    queries: number
    byClient: Record<string, number>
    traversals: number
    errors: number
    empty: number
  }
  routes: RouteUsage[]
  shortfalls: {
    notFound: { path: string; count: number }[]
    serverErrors: { route: string; status: number; error?: string; count: number }[]
    emptyAnswers: { route: string; count: number }[]
    slow: { path: string; ms: number }[]
  }
  hook: {
    recorded: boolean
    sessions: number
    neatQueries: number
    searches: number
    searchesBeforeNeat: number
    searchesAfterNeat: number
    opsProbesBeforeNeat: number
    denied: number
    sessionsSearchingWithoutNeat: number
  }
}

const SLOW_MS = 2000

function bump<K>(m: Map<K, number>, k: K): void {
  m.set(k, (m.get(k) ?? 0) + 1)
}

export function buildReport(records: DebugRecord[], opts: { since?: string; now?: Date } = {}): DebugReport {
  const daemon = daemonRows(records)
  const hook = hookRows(records)

  const byClient: Record<string, number> = {}
  const routes = new Map<string, { calls: number; errors: number; empty: number; ms: number }>()
  const notFound = new Map<string, number>()
  const serverErrors = new Map<string, { route: string; status: number; error?: string; count: number }>()
  const empty = new Map<string, number>()
  const slow: { path: string; ms: number }[] = []
  let errors = 0
  let emptyTotal = 0
  let traversals = 0
  for (const r of daemon) {
    const who = r.client ?? 'other'
    byClient[who] = (byClient[who] ?? 0) + 1
    const u = routes.get(r.route) ?? { calls: 0, errors: 0, empty: 0, ms: 0 }
    u.calls++
    u.ms += r.ms
    if (isTraversal(r.route)) traversals++
    if (r.status >= 400) {
      u.errors++
      errors++
      if (r.status === 404) bump(notFound, r.path)
      else {
        const key = `${r.route} ${r.status} ${r.error ?? ''}`
        const e = serverErrors.get(key) ?? { route: r.route, status: r.status, ...(r.error ? { error: r.error } : {}), count: 0 }
        e.count++
        serverErrors.set(key, e)
      }
    } else if (isEmptyAnswer(r)) {
      u.empty++
      emptyTotal++
      bump(empty, r.route)
    }
    if (r.ms >= SLOW_MS) slow.push({ path: r.path, ms: r.ms })
    routes.set(r.route, u)
  }

  const sessions = new Set(hook.map((h) => h.session))
  const consultedSessions = new Set(hook.filter((h) => h.kind === 'neat' || h.consulted).map((h) => h.session))
  const searchingSessions = new Set(hook.filter((h) => h.kind === 'search').map((h) => h.session))
  const searches = hook.filter((h) => h.kind === 'search')

  return {
    ...(opts.since ? { since: opts.since } : {}),
    until: (opts.now ?? new Date()).toISOString(),
    totals: { queries: daemon.length, byClient, traversals, errors, empty: emptyTotal },
    routes: [...routes.entries()]
      .map(([route, u]) => ({ route, calls: u.calls, errors: u.errors, empty: u.empty, avgMs: Math.round(u.ms / u.calls) }))
      .sort((a, b) => b.calls - a.calls),
    shortfalls: {
      notFound: [...notFound.entries()].map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count).slice(0, 10),
      serverErrors: [...serverErrors.values()].sort((a, b) => b.count - a.count).slice(0, 10),
      emptyAnswers: [...empty.entries()].map(([route, count]) => ({ route, count })).sort((a, b) => b.count - a.count),
      slow: slow.sort((a, b) => b.ms - a.ms).slice(0, 10),
    },
    hook: {
      recorded: hook.length > 0,
      sessions: sessions.size,
      neatQueries: hook.filter((h) => h.kind === 'neat').length,
      searches: searches.length,
      searchesBeforeNeat: searches.filter((h) => !h.consulted).length,
      searchesAfterNeat: searches.filter((h) => h.consulted).length,
      opsProbesBeforeNeat: hook.filter((h) => h.kind === 'ops' && !h.consulted).length,
      denied: hook.filter((h) => h.action === 'deny').length,
      sessionsSearchingWithoutNeat: [...searchingSessions].filter((s) => !consultedSessions.has(s)).length,
    },
  }
}

export function renderReport(r: DebugReport): string {
  const out: string[] = []
  out.push(`NEAT debug report — ${r.since ? `since ${r.since}` : 'whole log'} to ${r.until}`)
  out.push('')
  const clients = Object.entries(r.totals.byClient)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ')
  out.push('How NEAT was used')
  if (r.totals.queries === 0) {
    out.push('  No graph queries were recorded in this window.')
  } else {
    out.push(`  ${r.totals.queries} graph queries (${clients}); ${r.totals.traversals} were traversals.`)
    out.push(`  ${r.totals.errors} came back as errors and ${r.totals.empty} came back empty.`)
    out.push('')
    out.push('  calls  errors  empty  avg ms  route')
    for (const u of r.routes) {
      out.push(`  ${String(u.calls).padStart(5)}  ${String(u.errors).padStart(6)}  ${String(u.empty).padStart(5)}  ${String(u.avgMs).padStart(6)}  ${u.route}`)
    }
  }
  out.push('')
  out.push('Where it fell short')
  const s = r.shortfalls
  const none = s.notFound.length + s.serverErrors.length + s.emptyAnswers.length + s.slow.length === 0
  if (none) out.push('  Nothing recorded: no missing nodes, server errors, empty answers or slow queries.')
  if (s.notFound.length > 0) {
    out.push('  Asked about something the graph does not hold (404):')
    for (const n of s.notFound) out.push(`    ${n.count}x ${n.path}`)
  }
  if (s.serverErrors.length > 0) {
    out.push('  Errors from the daemon:')
    for (const e of s.serverErrors) out.push(`    ${e.count}x ${e.status} ${e.route}${e.error ? ` — ${e.error}` : ''}`)
  }
  if (s.emptyAnswers.length > 0) {
    out.push('  Answered with nothing (every list empty, or a blast radius of 0):')
    for (const e of s.emptyAnswers) out.push(`    ${e.count}x ${e.route}`)
  }
  if (s.slow.length > 0) {
    out.push(`  Slower than ${SLOW_MS / 1000}s:`)
    for (const q of s.slow) out.push(`    ${q.ms}ms ${q.path}`)
  }
  out.push('')
  out.push('Search behaviour (from the Claude Code search hook)')
  const h = r.hook
  if (!h.recorded) {
    out.push('  No hook rows. The hook records only when it is installed (`neat hooks --apply`')
    out.push('  or `neat skill --apply`, re-run after upgrading) and the agent is Claude Code.')
  } else {
    out.push(`  ${h.sessions} session(s): ${h.neatQueries} NEAT queries, ${h.searches} text searches.`)
    out.push(`  ${h.searchesBeforeNeat} searches ran before the session had asked NEAT anything; ${h.searchesAfterNeat} ran after.`)
    if (h.opsProbesBeforeNeat > 0) out.push(`  ${h.opsProbesBeforeNeat} ops probes (kubectl, curl, ...) ran before NEAT was asked.`)
    if (h.denied > 0) out.push(`  The hook denied ${h.denied} call(s).`)
    if (h.sessionsSearchingWithoutNeat > 0) {
      out.push(`  ${h.sessionsSearchingWithoutNeat} session(s) searched text and never asked NEAT.`)
    }
  }
  return out.join('\n')
}

// ── Dispatch ──────────────────────────────────────────────────────────────

export function debugUsage(): string {
  return [
    'usage: neat debug <on|off|status|watch|report> [flags]',
    '',
    'A switch for pilot testing. While it is on, the daemon records each graph query',
    'it answers and the search hook records each search it steers, to',
    '~/.neat/debug/events.ndjson. Off by default; when off nothing is recorded.',
    '',
    '  on        turn debug mode on (reaches a running daemon within seconds)',
    '  off       turn it off; the log is kept',
    '  status    whether it is on, since when, and how many rows are logged',
    '  watch     live view: nodes and edges, spans on observed edges per minute,',
    '            queries and traversals per minute, blast-radius policy severity,',
    '            and the latest queries and searches. Run it in its own terminal.',
    '              --interval <seconds>   refresh period (default 5)',
    '              --project <name>, --profile <name>   which daemon to read',
    '              --json                 one JSON object per refresh',
    '  report    how the agent used NEAT since `on` last ran, and where answers came back',
    '            missing, failed, empty or slow',
    '              --since <iso time>     start of the window (default: when `on` ran)',
    '              --all                  the whole log',
    '              --json                 the report as JSON',
    '',
    'Exit codes: 0 success, 2 misuse.',
    '',
    'example: neat debug on && neat debug watch',
  ].join('\n')
}

function flagValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === name) return args[i + 1]
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1)
  }
  return undefined
}

const KNOWN_FLAGS = new Set(['--json', '--all', '--interval', '--since', '--project', '--profile'])
const VALUE_FLAGS = new Set(['--interval', '--since', '--project', '--profile'])

function unknownFlag(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith('--')) return a
    const name = a.includes('=') ? a.slice(0, a.indexOf('=')) : a
    if (!KNOWN_FLAGS.has(name)) return a
    if (VALUE_FLAGS.has(name) && !a.includes('=')) {
      if (args[i + 1] === undefined) return a
      i++
    }
  }
  return undefined
}

export async function runDebugCommand(argv: string[], deps: DebugCommandDeps): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l))
  const err = deps.err ?? ((l: string) => console.error(l))
  const sub = argv[0]
  const rest = argv.slice(1)
  if (sub === undefined) {
    err(debugUsage())
    return 2
  }
  if (argv.includes('-h') || argv.includes('--help')) {
    log(debugUsage())
    return 0
  }
  const bad = unknownFlag(rest)
  if (bad !== undefined) {
    err(`neat debug ${sub}: unexpected argument "${bad}"`)
    err(debugUsage())
    return 2
  }
  const json = rest.includes('--json')

  switch (sub) {
    case 'on': {
      const state = setDebugMode(true)
      if (json) log(JSON.stringify(state))
      else {
        log(`debug mode on since ${state.since}.`)
        log(`Graph queries and hook searches are recorded to ${debugLogPath()}.`)
        log('See it live with `neat debug watch`; summarise it with `neat debug report`.')
        if (process.env.NEAT_DEBUG_MODE === '0') log('NEAT_DEBUG_MODE=0 is set in this shell and overrides the switch here.')
      }
      return 0
    }
    case 'off': {
      setDebugMode(false)
      if (json) log(JSON.stringify(readDebugState()))
      else log(`debug mode off. The log stays at ${debugLogPath()}.`)
      return 0
    }
    case 'status': {
      const state = readDebugState()
      const rows = state.on && state.since ? readDebugRecords({ since: state.since }).length : readDebugRecords().length
      if (json) log(JSON.stringify({ ...state, log: debugLogPath(), rows }))
      else {
        log(`debug mode ${state.on ? 'on' : 'off'}${state.since ? ` since ${state.since}` : ''}${state.source === 'env' ? ' (NEAT_DEBUG_MODE)' : ''}.`)
        log(`${rows} row(s) in ${debugLogPath()}${state.on && state.since ? ' since then' : ''}.`)
      }
      return 0
    }
    case 'watch': {
      const raw = flagValue(rest, '--interval')
      const seconds = raw === undefined ? 5 : Number(raw)
      if (!Number.isFinite(seconds) || seconds < 1) {
        err('neat debug watch: --interval takes a number of seconds, 1 or more')
        return 2
      }
      const project = flagValue(rest, '--project')
      const profile = flagValue(rest, '--profile')
      const target = await deps.resolveDaemon({
        ...(project ? { project } : {}),
        ...(profile ? { profile } : {}),
      })
      return runWatch(target, seconds * 1000, json, deps)
    }
    case 'report': {
      const sinceFlag = flagValue(rest, '--since')
      if (sinceFlag !== undefined && Number.isNaN(Date.parse(sinceFlag))) {
        err('neat debug report: --since takes an ISO time, e.g. 2026-12-06T09:00:00Z')
        return 2
      }
      const state = readDebugState()
      const since = rest.includes('--all') ? undefined : (sinceFlag ?? state.since ?? lastDebugOn())
      const records = readDebugRecords(since ? { since } : {})
      const report = buildReport(records, since ? { since } : {})
      log(json ? JSON.stringify(report, null, 2) : renderReport(report))
      return 0
    }
    default:
      err(`neat debug: unknown subcommand "${sub}"`)
      err(debugUsage())
      return 2
  }
}
