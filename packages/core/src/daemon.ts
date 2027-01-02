/**
 * Multi-project daemon (ADR-049).
 *
 * Single long-lived process watching every project in the machine-level registry.
 * Per-project graph isolation: each registered project owns its own
 * `MultiDirectedGraph` slot keyed by name (ADR-026), and a failure during
 * one project's bootstrap is logged + marked `broken` without taking down
 * the rest of the daemon.
 *
 * MVP scope (v0.2.5):
 *  - Read registry; refuse to boot when it's missing.
 *  - Write PID at `~/.neat/neatd.pid` for external supervisors.
 *  - Per project: load any existing snapshot, run initial extraction,
 *    start a per-project persist loop.
 *  - SIGHUP triggers a reload — re-reads the registry, picks up new
 *    projects, drops removed ones, leaves untouched ones in place.
 *  - Provide `routeSpanToProject(serviceName, projects)` for OTel ingest
 *    to dispatch by `service.name` across registered projects, falling
 *    back to `default` for unknown services per ADR-033.
 *
 * Out of MVP scope (deferred):
 *  - Live OTel listener wiring per project — daemon exposes the routing
 *    primitive; the actual receiver attachment lands alongside v0.2.6.
 *  - Auto-restart on crash. PID file is the supervisor handoff.
 */

import { graphChangeLine, graphHoldings, isQuiet, trackGraphChanges } from './graph-changes.js'
import { daemonLocalToken } from './local-token.js'
import { projectIdentityAtRoot } from './project-resolve.js'
import {
  promises as fs,
  watch,
  renameSync,
  unlinkSync,
  writeFileSync,
  type FSWatcher,
} from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import type { FastifyInstance } from 'fastify'
import { DEFAULT_PROJECT, getGraph, resetGraph, type NeatGraph } from './graph.js'
import { extractFromDirectory } from './extract.js'
import { loadGraphFromDisk, saveGraphToDisk, startPersistLoop } from './persist.js'
import { Projects, pathsForProject, type ProjectPaths } from './projects.js'
import { buildApi } from './api.js'
import { resolveDaemonBindingLine } from './daemon-binding.js'
import { buildOtelReceiver, listenSteppingOtlp, type OtelReceiverApp } from './otel.js'
import { scrubLedgerAtRest, scrubLedgerThroughSidecar } from './ledger-scrub.js'
import { attachGraphToEventBus } from './events.js'
import { handleSpan, makeErrorSpanWriter, startStalenessLoop } from './ingest.js'
import { incidentRetry } from './incident-retry.js'
import { reconcileFrontierSurfaces } from './hang-sensor.js'
import { sessionSaltPath, trimSessionLedger } from './ingest/session-sequence.js'
import type { ConnectorRegistration } from './connectors/index.js'
import { maybeStartRepoSync, repoSyncConfigured, type RepoSyncRequestResult } from './connectors/hosted-repos.js'
import {
  declaredNamespacesByProject,
  namespaceAllowed,
  readK8sSubstrateConfig,
} from './connectors/kubernetes/substrate.js'
import { startDependencyCodeLoop } from './dependency-code-loop.js'
import { startSessionRecorderLoop } from './sessions/recorder-loop.js'
import { sessionRecordingEnabled } from './sessions/config.js'
import { startFindingsLoop } from './findings-ledger.js'
import { startPolicyTriggers, suppliedFromMerged } from './policy-triggers.js'
import { HostedPolicySources, type MergedPolicySet } from './policy-union.js'
import { startExtractionLedger } from './extraction-ledger.js'
import { startProjectConnectorsPlane } from './daemon-project-plane.js'
import { startMachinePlane } from './daemon-machine-plane.js'
import {
  listProjects,
  pruneRegistry,
  registryPath,
  setStatus,
  touchLastSeen,
  writeAtomically,
} from './registry.js'
import { assertBindAuthority, readAuthEnv } from './auth.js'
import { configureCpuHold, cpuHold, cpuHoldOptionsFromEnv } from './cpu-hold.js'
import {
  appendUnroutedSpan,
  buildUnroutedSpanRecord,
  unroutedErrorsPath,
} from './unrouted.js'
import { NodeType, type RegistryEntry, type ServiceNode } from '@neat.is/types'
import { createSpanMeter, METER_FLUSH_MS } from './span-meter.js'
import { meterPushFromEnv, SHUTDOWN_PUSH_TIMEOUT_MS } from './meter-push.js'
import {
  clearFinalSaveMarker,
  closeWithin,
  finalSaveMarkerEnabled,
  saveThenMarkFinal,
  STOP_CLOSE_TIMEOUT_MS,
} from './final-save.js'
import { episodesPushFromEnv } from './episodes-push.js'

// ── Per-project daemon self-description (ADR-096 / project-daemon contract) ──
//
// A project's daemon owns one file — `<project>/neat-out/daemon.json` — that
// records where it bound and what it is serving. This is the single source of
// truth for "where is this project's daemon," read by the instrumentation (to
// resolve its OTLP endpoint), the MCP config, the dashboard, and `neat ps`.
//
// The shape is pinned: the orchestrator persists `ports` here on first spawn
// and reuses them on restart (§3), and the generated otel-init reads
// `ports.otlp` to build its exporter endpoint. Anything that drifts from this
// shape breaks the OBSERVED layer silently, so the read/write helpers live in
// one place and every producer/consumer goes through them.

export interface DaemonPorts {
  rest: number
  otlp: number
}

export interface DaemonRecord {
  project: string
  // .neat/project.json's id (ADR-273), when the project has one.
  projectId?: string
  projectPath: string
  pid: number
  status: 'running' | 'stopped'
  ports: DaemonPorts
  startedAt: string
  neatVersion: string
}

// `<project>/neat-out/daemon.json` — the authoritative per-project record.
// The most stop() waits for spans the receiver accepted but hasn't applied.
// The wait also shares STOP_CLOSE_TIMEOUT_MS (2 s) with closing the listeners,
// so it gets only what that deadline has left, and the final graph save starts
// about 2 s after SIGTERM at worst. The control-plane pushes come after the
// save and its marker, up to SHUTDOWN_PUSH_TIMEOUT_MS (3 s) each, so Cloud
// Run's SIGKILL at about 10 s can cut one short without costing the graph
// (persistence.md). NEAT_STOP_FLUSH_TIMEOUT_MS lowers the bound; it can't
// raise it past the shared deadline.
export const DEFAULT_STOP_FLUSH_TIMEOUT_MS = 2_000

export function stopFlushTimeoutMs(): number {
  const raw = process.env.NEAT_STOP_FLUSH_TIMEOUT_MS
  if (!raw) return DEFAULT_STOP_FLUSH_TIMEOUT_MS
  const n = Number.parseInt(raw, 10)
  if (Number.isFinite(n) && n >= 0) return n
  console.warn(
    `[neatd] NEAT_STOP_FLUSH_TIMEOUT_MS could not be parsed (${raw}); using default ${DEFAULT_STOP_FLUSH_TIMEOUT_MS}ms`,
  )
  return DEFAULT_STOP_FLUSH_TIMEOUT_MS
}

/**
 * Wait up to `timeoutMs` for the receiver to apply what it accepted. Past that,
 * drop what's still queued, log one line with the count, and return it, so a
 * handler that never settles can't hold shutdown. Returns 0 when it all applied.
 */
export async function flushReceiverBounded(
  receiver: Pick<OtelReceiverApp, 'flushPending' | 'dropPending'>,
  timeoutMs: number,
): Promise<number> {
  let timer: NodeJS.Timeout | undefined
  const timedOut = await Promise.race([
    receiver.flushPending().then(() => false, () => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs)
    }),
  ])
  clearTimeout(timer)
  if (!timedOut) return 0
  const dropped = receiver.dropPending()
  console.warn(
    `[neatd] stop: ${dropped} span(s) still pending after ${timeoutMs}ms were dropped; shutting down without them`,
  )
  return dropped
}

export function daemonJsonPath(scanPath: string): string {
  return path.join(scanPath, 'neat-out', 'daemon.json')
}

// Machine-wide discovery directory. Honors NEAT_HOME exactly as registry.ts /
// neatHomeFor do so tests sandboxing under a temp home land here too.
export function daemonsDiscoveryDir(home?: string): string {
  const base = home && home.length > 0 ? home : neatHomeFromEnv()
  return path.join(base, 'daemons')
}

// `~/.neat/daemons/<project>.json` — a lock-free discovery copy (§6). Each
// daemon owns only its own file; losing the directory costs `neat ps`
// convenience, never correctness.
export function daemonDiscoveryPath(project: string, home?: string): string {
  return path.join(daemonsDiscoveryDir(home), `${sanitizeDiscoveryName(project)}.json`)
}

// The discovery copy is filed under the project's id when it has one (ADR-273,
// daemon.md), else under its name, so a legacy project keeps its record.
export function discoveryKey(record: DaemonRecord): string {
  return record.projectId ?? record.project
}

// Keep the discovery filename to a safe single path segment. Project names are
// basenames in practice, but a name carrying a separator must never escape the
// daemons/ directory.
function sanitizeDiscoveryName(project: string): string {
  return project.replace(/[^A-Za-z0-9._-]/g, '_')
}

function neatHomeFromEnv(): string {
  const env = process.env.NEAT_HOME
  if (env && env.length > 0) return path.resolve(env)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  return path.join(home, '.neat')
}

// Best-effort read of a project's daemon.json. Returns null when the file is
// absent or malformed — callers treat that as "no daemon recorded here" rather
// than failing, so a corrupt record never wedges spawn-vs-reuse.
export async function readDaemonRecord(scanPath: string): Promise<DaemonRecord | null> {
  try {
    const raw = await fs.readFile(daemonJsonPath(scanPath), 'utf8')
    const parsed = JSON.parse(raw) as Partial<DaemonRecord>
    if (
      typeof parsed.project === 'string' &&
      parsed.ports &&
      typeof parsed.ports.rest === 'number' &&
      typeof parsed.ports.otlp === 'number'
    ) {
      return parsed as DaemonRecord
    }
    return null
  } catch {
    return null
  }
}

// Resolve the running @neat.is/core version for the daemon.json stamp. Mirrors
// neatd.ts#localVersion — NEAT_LOCAL_VERSION overrides for tests, else the
// bundled package.json, else a safe sentinel.
export function resolveNeatVersion(): string {
  if (process.env.NEAT_LOCAL_VERSION && process.env.NEAT_LOCAL_VERSION.length > 0) {
    return process.env.NEAT_LOCAL_VERSION
  }
  try {
    const req = createRequire(import.meta.url)
    const pkg = req('../package.json') as { version?: string }
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

// Write the authoritative record + the machine-wide discovery copy, both
// atomically (tmp + rename, §2). Best-effort on the discovery copy: it is a
// read-optimization, so a failure to write it is logged but never aborts the
// daemon. The neat-out/ record is the one that matters and bubbles its error.
export async function writeDaemonRecord(record: DaemonRecord, home?: string): Promise<void> {
  const body = JSON.stringify(record, null, 2) + '\n'
  await writeAtomically(daemonJsonPath(record.projectPath), body)
  try {
    await writeAtomically(daemonDiscoveryPath(discoveryKey(record), home), body)
  } catch (err) {
    console.warn(
      `neatd: could not write discovery copy for "${record.project}" — ${(err as Error).message}`,
    )
  }
}

// Mark the record stopped (neat-out/) and clear the discovery copy on graceful
// shutdown (§2/§6). The neat-out/ record is kept with status:"stopped" so a
// later read can tell "shut down cleanly" from "never ran"; the discovery copy
// is removed so `neat ps` stops listing a dead daemon. Both best-effort —
// shutdown must not throw on a missing file.
export async function clearDaemonRecord(record: DaemonRecord, home?: string): Promise<void> {
  try {
    const stopped: DaemonRecord = { ...record, status: 'stopped' }
    await writeAtomically(daemonJsonPath(record.projectPath), JSON.stringify(stopped, null, 2) + '\n')
  } catch {
    // best-effort
  }
  try {
    await fs.unlink(daemonDiscoveryPath(discoveryKey(record), home))
  } catch {
    // best-effort — already gone is fine.
  }
}

// Reconcile a daemon's self-description synchronously on an unsupervised exit
// (project-daemon contract §2). The graceful `stop()` path already marks the
// record stopped and clears the discovery copy; this is the backstop for a
// crash or a fatal signal, where there's no chance to await async fs. A
// process-exit handler runs synchronously, so we mark the neat-out/ record
// `stopped` (tmp + renameSync keeps it atomic) and remove the discovery copy
// with sync calls. Best-effort throughout: a missing or already-reconciled
// file is fine, and a failure here must never throw out of an exit handler.
export function reconcileDaemonRecordSync(record: DaemonRecord, home?: string): void {
  try {
    const stopped: DaemonRecord = { ...record, status: 'stopped' }
    const target = daemonJsonPath(record.projectPath)
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(stopped, null, 2) + '\n')
    renameSync(tmp, target)
  } catch {
    // best-effort
  }
  try {
    unlinkSync(daemonDiscoveryPath(discoveryKey(record), home))
  } catch {
    // best-effort — already gone is fine.
  }
}

export interface DaemonOptions {
  // Defaults to `~/.neat/`. Honors NEAT_HOME the same way registry.ts does.
  // Tests override via NEAT_HOME and don't pass this directly.
  neatHome?: string
  // ADR-096 — when set, this daemon is scoped to exactly one project. It serves
  // only that project, mounts a bare `/v1/traces` route that assigns every
  // incoming span to it (no service.name routing), and writes its
  // `daemon.json` self-description on start. `projectPath` is the project root
  // (the directory whose `neat-out/` holds the record). Absent → the legacy
  // multi-project daemon behaviour.
  project?: string
  projectPath?: string
  // ADR-063 — bind targets. Defaults to PORT (8080) / OTEL_PORT (4318) env
  // vars, matching server.ts. Tests pass 0 to get ephemeral ports.
  restPort?: number
  otlpPort?: number
  // ADR-063 — bind host. Defaults to HOST env (0.0.0.0).
  host?: string
  // ADR-063 — opt out of binding entirely (e.g. integration tests that
  // exercise daemon slots without needing the listeners). Production
  // `neatd start` never sets this.
  bindListeners?: boolean
  // Connectors plane (docs/contracts/connectors.md, ADR-124) — pull-based
  // OBSERVED connectors polled on an interval alongside every project this
  // daemon bootstraps, the same way every project gets the staleness loop.
  // These are applied to every project slot programmatically; on top of them,
  // each slot also loads its own project-matched connectors from
  // `~/.neat/connectors.json` at bootstrap (ADR-130, connector-config.md §6 —
  // resolved through the dispatch table in connectors/registry.ts). The two
  // sources merge: file-configured connectors join whatever a caller passes
  // here.
  connectors?: ConnectorRegistration[]
}

export interface ProjectSlot {
  entry: RegistryEntry
  graph: NeatGraph
  outPath: string
  paths: ProjectPaths
  stopPersist: () => void
  // Stops the OBSERVED→STALE clock-decay loop for this slot. Runs on the same
  // 60s cadence as `neat watch`, so the daemon keeps the STALE provenance state
  // current: once OBSERVED traffic quiets, edges past their threshold decay to
  // STALE instead of sitting live forever. Must be stopped alongside
  // stopPersist so no interval leaks when the slot is torn down or replaced.
  stopStaleness: () => void
  // Stops every connector poll loop registered for this slot (connectors/
  // index.ts's startConnectorPollLoop, one per opts.connectors entry). Same
  // lifecycle as stopStaleness — must run alongside it wherever the slot is
  // torn down or replaced.
  stopConnectors: () => void
  // Stops every hosted-profile connector poll loop for this slot (connectors/
  // hosted.ts, INFRA-ADR-011) — the connectors the control plane brokers, active
  // only when the hosted env is set. No-op on a local daemon. Same lifecycle as
  // stopConnectors.
  stopHostedConnectors: () => void
  // Stops every k8s deployment-substrate poll loop for this slot (ADR-224) —
  // the observed cluster-state reader, enabled off `~/.neat/k8s.json` rather than
  // the `neat connector` vendor surface. Same lifecycle as stopConnectors.
  stopK8sSubstrate: () => void
  stopFlagStores: () => void
  stopDependencyCode: () => void
  // Stops the findings evaluation for this slot (findings-ledger.ts, ADR-279):
  // its bus listener and any evaluation waiting on the debounce. An evaluation
  // already running writes and emits nothing more once this is called.
  stopFindings: () => void
  // The slot's policy loop (policy-triggers.ts, ADR-297): evaluates policy.json on
  // the boot extraction, each stale tick, spans and repo-sync passes, and reloads
  // it when the file changes. schedulePolicies is the span path's coalesced ask.
  stopPolicies: () => void
  schedulePolicies: () => void
  // Stops the hosted repo-sync loop for this slot (connectors/hosted-repos.ts,
  // INFRA-ADR-011 / #19) — the GitHub repos the control plane says are bound to
  // this project, cloned + extracted into the graph. No-op on a local daemon.
  // Same lifecycle as stopHostedConnectors.
  stopRepoSync: () => void
  // Runs a repo-sync pass now instead of waiting for the timer (#1293). Present
  // only on a hosted daemon — the REST `repo-sync` route answers from it.
  syncRepos?: () => RepoSyncRequestResult
  // A hosted slot's policy set: the merged policies of its bound repos, as the
  // repo sync last read them (#2230). Absent on a local daemon, whose policies
  // are the project's policy.json. The REST policy routes answer from it.
  hostedPolicies?: () => MergedPolicySet
  // Stops the agent-session recorder loop for this slot (sessions/recorder-loop.ts,
  // ADR-287): the loop that reads local Claude Code transcripts into the graph
  // when NEAT_RECORD_SESSIONS is set. A no-op when recording is off (the loop never
  // started). Same lifecycle as the loops above; teardownSlot stops it.
  stopSessionRecorder: () => void
  // #475 — removes the event-bus listeners attachGraphToEventBus installed
  // on this slot's graph. No-op for broken slots. Must run wherever the slot
  // is torn down or replaced, or a reloaded slot's old graph keeps emitting.
  detachEvents: () => void
  status: 'active' | 'broken'
  errorReason?: string
}

// Best-effort slot teardown — stop the persist loop and detach the slot's
// graph from the event bus (#475). Every path that drops or replaces a slot
// (registry removal, daemon stop, bind-failure rollback, broken-slot
// recovery) goes through here so no path leaks listeners.
function teardownSlot(slot: ProjectSlot): void {
  try {
    slot.stopPersist()
  } catch {
    // best-effort
  }
  try {
    slot.stopStaleness()
  } catch {
    // best-effort
  }
  try {
    slot.stopConnectors()
  } catch {
    // best-effort
  }
  try {
    slot.stopHostedConnectors()
  } catch {
    // best-effort
  }
  try {
    slot.stopK8sSubstrate()
    slot.stopFlagStores()
    slot.stopDependencyCode()
  } catch {
    // best-effort
  }
  try {
    slot.stopFindings()
  } catch {
    // best-effort
  }
  try {
    slot.stopPolicies()
  } catch {
    // best-effort
  }
  try {
    slot.stopRepoSync()
  } catch {
    // best-effort
  }
  try {
    slot.stopSessionRecorder()
  } catch {
    // best-effort
  }
  try {
    slot.detachEvents()
  } catch {
    // best-effort
  }
}

// Issue #340 — per-project bootstrap state surface. The REST listener
// flips to live the moment `app.listen()` returns; per-project routes
// branch on this rather than waiting for every registered project's
// extractFromDirectory pass to finish.
export type BootstrapPhase = 'bootstrapping' | 'active' | 'broken'

/**
 * neatd's start line. Projects bootstrap after the daemon is up, so at this point
 * none has finished: count the registered ones and say they're starting, rather
 * than the zero finished slots, which read as "no projects" right before each one
 * logs itself active (#1975).
 */
export function daemonStartedLine(pid: number, bootstrap: Pick<BootstrapTracker, 'list'>): string {
  const n = bootstrap.list().length
  return `neatd: started, PID ${pid}, ${n} project${n === 1 ? '' : 's'} registered${n > 0 ? ', starting' : ''}`
}

export interface BootstrapTracker {
  status: (name: string) => BootstrapPhase | undefined
  list: () => Array<{ name: string; status: BootstrapPhase; elapsedMs: number }>
}

export interface DaemonHandle {
  // The slots currently being managed, keyed by project name. Tests inspect
  // this to assert isolation properties.
  slots: Map<string, ProjectSlot>
  // Re-read the registry. New entries get bootstrapped, removed ones get
  // their persist loops stopped, existing ones stay running.
  reload: () => Promise<void>
  // Graceful shutdown — stop every project's persist loop and remove the
  // PID file.
  stop: () => Promise<void>
  // Path to the PID file the daemon owns. Useful for test assertions.
  pidPath: string
  // ADR-063 — addresses where consumers reach the daemon. Empty string when
  // bindListeners is false. REST is the Fastify app's listening address;
  // OTLP is the receiver's.
  restAddress: string
  otlpAddress: string
  // Issue #340 — per-project bootstrap status, surfaced for orchestrator
  // poll loops and tests.
  bootstrap: BootstrapTracker
  // Resolves when the daemon's initial bootstrap pass has settled. Tests
  // that probe project-scoped routes immediately after startDaemon await
  // this; production callers use /health.
  initialBootstrap: Promise<void>
  // ADR-096 — the per-project self-description this daemon wrote, or null in
  // the legacy multi-project mode. Tests assert the persisted ports + status.
  daemonRecord: DaemonRecord | null
  // The resolved NEAT_HOME this daemon discovers under. The entrypoint needs it
  // to clear the right discovery copy when it reconciles daemon.json on an
  // unsupervised exit (project-daemon contract §2).
  neatHome: string
}

function neatHomeFor(opts: DaemonOptions): string {
  if (opts.neatHome && opts.neatHome.length > 0) return path.resolve(opts.neatHome)
  const env = process.env.NEAT_HOME
  if (env && env.length > 0) return path.resolve(env)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  return path.join(home, '.neat')
}

/**
 * Resolve which project's graph an OTel span belongs to. Looks up the
 * `service.name` against the registry and returns the matching project's
 * name, or `DEFAULT_PROJECT` for unknown services so the FrontierNode
 * auto-creation flow keeps working per ADR-033.
 *
 * Pure function. Daemon callers pass a snapshot of the registry to avoid
 * per-span fs reads.
 *
 * Matching order (ADR-072 — real-world `service.name` rarely equals project
 * name; monorepos publish per-package names like `brief-api` under a
 * project named `brief`):
 *
 *   1. Exact: `entry.name === serviceName`.
 *   2. Hyphen/underscore-separated prefix: `entry.name` is a leading token
 *      of `serviceName` (`brief` matches `brief-api`, `brief_worker`).
 *      Longest-match wins so `brief-api` beats `brief` when both are
 *      registered.
 *   3. Containment as a separator-delimited token (`api` inside
 *      `brief-api-staging`).
 *
 * Routing eligibility (ADR-071):
 * - `active` matches at every pass (the steady-state path).
 * - `broken` also matches — the daemon needs the span to reach the broken
 *   slot so the ingest-time auto-recover path can attempt a bootstrap and
 *   lift the project back to `active`. The router only chooses the target;
 *   whether the span actually lands is the ingest handler's decision.
 * - `paused` is intentionally not routed; the operator paused it on
 *   purpose, so the span falls through to the default-project flow.
 *
 * Falls back to `DEFAULT_PROJECT` when nothing matches.
 */
export function routeSpanToProject(
  serviceName: string | undefined,
  projects: ReadonlyArray<RegistryEntry>,
): string {
  if (!serviceName) return DEFAULT_PROJECT
  // Pass 1 — exact match, case-insensitive. `OTEL_SERVICE_NAME` is frequently a
  // lower-cased or differently-cased form of the registered project name (a
  // package name vs a display name), and a case-only mismatch used to fall all
  // the way through to the default/unrouted path — the span silently discarded
  // on a by-the-book install (#879). The registered `entry.name` is still what
  // we return, so the canonical casing is preserved downstream.
  for (const entry of projects) {
    if (entry.status === 'paused') continue
    if (entry.name.toLowerCase() === serviceName.toLowerCase()) return entry.name
  }
  // Pass 2 — hyphen/underscore-separated prefix. Longest project name wins
  // so a registered `brief-api` outranks a registered `brief` when the
  // span's service.name is `brief-api-staging`.
  const candidates: RegistryEntry[] = []
  for (const entry of projects) {
    if (entry.status === 'paused') continue
    if (isTokenPrefix(entry.name, serviceName)) candidates.push(entry)
  }
  if (candidates.length > 0) {
    candidates.sort((a, b) => b.name.length - a.name.length)
    return candidates[0]!.name
  }
  // Pass 3 — containment as a separator-delimited token. Last-resort match
  // for `api` inside `brief-api-staging` when only `api` is registered.
  for (const entry of projects) {
    if (entry.status === 'paused') continue
    if (isTokenContained(entry.name, serviceName)) return entry.name
  }
  return DEFAULT_PROJECT
}

// True when `prefix` matches the first hyphen/underscore-separated token(s)
// of `full`. `brief` matches `brief-api`, `brief_worker`, but not `briefcase`.
// Case-insensitive (#879) — a span's service.name and the project name routinely
// differ only in case.
function isTokenPrefix(prefix: string, full: string): boolean {
  const p = prefix.toLowerCase()
  const f = full.toLowerCase()
  if (p.length >= f.length) return false
  if (!f.startsWith(p)) return false
  const sep = f.charAt(p.length)
  return sep === '-' || sep === '_'
}

// True when `needle` appears in `haystack` bordered by separators on both
// sides (so it's a complete token, not a substring of a longer word).
// Case-insensitive (#879), same reasoning as isTokenPrefix.
function isTokenContained(needle: string, haystack: string): boolean {
  const n = needle.toLowerCase()
  const h = haystack.toLowerCase()
  if (!h.includes(n)) return false
  const tokens = h.split(/[-_]/)
  return tokens.includes(n)
}

// Does this span's `service.name` belong to the single project this daemon
// hosts? Single-project mode (ADR-096) binds the bare `/v1/traces` route to one
// project, but the OS-default OTLP endpoint (`localhost:4318`) is shared: a
// sibling service from a *different* project that exports with default settings
// lands here too. Merging its spans would mint that service's ServiceNode +
// incidents into this project's graph — cross-project contamination. We scope
// delivery to the project's owned services and quarantine the rest.
//
// A span is owned when:
//   - it carries no `service.name` (SDK misconfig in this project's own app;
//     handleSpan routes it to `service:unidentified`, refs #374), or
//   - its `service.name` matches the project name the same way the multi-
//     project router matches (exact / token-prefix / token-contained — covers
//     the monorepo case where `brief` owns `brief-api`, `brief-worker`), or
//   - a ServiceNode with that name already exists in the project's graph
//     (statically extracted, or observed-and-adopted on an earlier span).
//
// Everything else is foreign and gets quarantined to the unrouted ledger rather
// than merged. The trade is deliberate: a brand-new service of this project that
// NEAT can't statically read and whose name doesn't echo the project name has
// its first spans quarantined until extraction registers it — a far smaller
// failure than an entire sibling project bleeding into this graph.
function serviceNameMatchesProject(serviceName: string, project: string): boolean {
  if (serviceName.toLowerCase() === project.toLowerCase()) return true
  if (isTokenPrefix(project, serviceName)) return true
  if (isTokenContained(project, serviceName)) return true
  return false
}

function spanBelongsToSingleProject(
  graph: NeatGraph,
  project: string,
  serviceName: string | undefined,
): boolean {
  if (!serviceName) return true
  if (serviceNameMatchesProject(serviceName, project)) return true
  return graph.someNode(
    (_id, attrs) =>
      attrs.type === NodeType.ServiceNode &&
      (attrs as ServiceNode).name === serviceName,
  )
}

async function bootstrapProject(
  entry: RegistryEntry,
  connectors: ConnectorRegistration[] = [],
  neatHome?: string,
): Promise<ProjectSlot> {
  const paths = {
    ...pathsForProject(entry.name, path.join(entry.path, 'neat-out')),
    sessionSaltPath: sessionSaltPath(neatHome ?? neatHomeFromEnv(), entry.name),
  }

  // Path missing on disk → mark broken and surface the reason. Daemon
  // continues with the rest of the registry.
  try {
    const stat = await fs.stat(entry.path)
    if (!stat.isDirectory()) {
      throw new Error(`registered path ${entry.path} is not a directory`)
    }
  } catch (err) {
    await setStatus(entry.name, 'broken').catch(() => {})
    return {
      entry,
      // Empty graph is fine — `slots` keeps the entry visible in `status`
      // output; nothing routes to it because it's not 'active'.
      graph: getGraph(`__broken__:${entry.name}`),
      outPath: '',
      paths,
      stopPersist: () => {},
      stopStaleness: () => {},
      stopConnectors: () => {},
      stopHostedConnectors: () => {},
      stopK8sSubstrate: () => {},
      stopFlagStores: () => {},
      stopDependencyCode: () => {},
      stopFindings: () => {},
      stopPolicies: () => {},
      schedulePolicies: () => {},
      stopRepoSync: () => {},
      stopSessionRecorder: () => {},
      detachEvents: () => {},
      status: 'broken',
      errorReason: (err as Error).message,
    }
  }

  // Use the project name as the in-memory graph key. Any prior contents
  // are wiped because the daemon owns the slot for the lifetime of this
  // bootstrap (ADR-030 — mutation authority).
  resetGraph(entry.name)
  const graph = getGraph(entry.name)
  const outPath = paths.snapshotPath

  // Scrub the incident ledger at rest once (ledger-scrub.ts), before extract,
  // connectors, or OTLP routing can write to it for this slot. On a hosted
  // tenant the durable sidecar owns the ledger and its archive, so the rewrite
  // goes to the sidecar's verified replace instead of a rename (neat-infra
  // #273). A failure is logged and never blocks the slot.
  {
    const durableToken = process.env.NEAT_INCIDENT_DURABLE_TOKEN
    try {
      const scrub = durableToken === undefined
        ? await scrubLedgerAtRest(paths.errorsPath)
        : await scrubLedgerThroughSidecar(paths.errorsPath, entry.name, { token: durableToken })
      if (scrub.status === 'rewritten') {
        console.log(
          `neatd: removed credentials from ${scrub.scrubbed} of ${scrub.records} stored record(s) for project "${entry.name}"`,
        )
      } else if (scrub.status === 'skipped-busy') {
        console.warn(`neatd: incident ledger for project "${entry.name}" changed during the credential scrub; retrying on next start`)
      } else if (scrub.status === 'too-large') {
        console.warn(
          `neatd: incident ledger for project "${entry.name}" is too large to rewrite; ${scrub.scrubbed} of ${scrub.records} stored record(s) still hold credentials`,
        )
      }
    } catch (err) {
      console.warn(`neatd: credential scrub of the incident ledger for project "${entry.name}" failed: ${(err as Error).message}`)
    }
  }

  // The agent-session layer comes back from its own local file only when
  // recording is on (agent-sessions.md §4, §6); with it off the layer is not read.
  // A daemon is starting on this graph file, so a marker left by the last one no longer holds (final-save.ts).
  if (finalSaveMarkerEnabled()) await clearFinalSaveMarker(outPath).catch(() => {})
  await loadGraphFromDisk(graph, outPath, { agentSessions: sessionRecordingEnabled() })
  // What the graph holds as loaded, and from here on what each moment adds and removes, as counts (#2742).
  console.log(graphChangeLine(entry.name, 'after loading', null, graphHoldings(graph)))
  const changes = trackGraphChanges(graph)
  const report = (moment: string, always = false): void => {
    const c = changes.take()
    if (always || !isQuiet(c)) console.log(graphChangeLine(entry.name, moment, c, graphHoldings(graph)))
  }
  // #475 — wire graph mutations into the event bus (ADR-051) before extract
  // begins so the initial pass also produces node/edge events, mirroring
  // startWatch. Without this the daemon's SSE stream carries heartbeats and
  // nothing else: handleSse subscribes to a bus no producer feeds, and the
  // dashboard only catches up on a manual refresh.
  const detachEvents = attachGraphToEventBus(graph, { project: entry.name })
  // Set once the findings loop is running, so a bootstrap that dies after that
  // point takes its bus listener down with it.
  let stopFindings: () => void = () => {}
  let stopPolicies: () => void = () => {}
  try {
    // The boot pass names the project as its source (ADR-233). On a hosted
    // tenant `entry.path` holds no code — the source lives in bound repos that
    // re-sync *after* boot — so a pass with no source found nothing here and
    // retired the whole restored EXTRACTED layer (#1291). Naming one keeps the
    // sweep to files this pass owns, which on a tenant is none of them.
    // errorsPath is this slot's own ledger, so the pass writes the coverage
    // sidecar under the name the per-project /health reads (#883). Without it a
    // named project's /health carried no coverage and every MCP answer said the
    // index was still building (#1973).
    await extractFromDirectory(graph, entry.path, {
      source: entry.name,
      errorsPath: paths.errorsPath,
    })
    report("after the start's reading", true)
    // The policy loop (policy-evaluation.md, Triggers). Its first evaluation is
    // the boot extraction's post-extract trigger, so the slot's violations are on
    // disk before the receiver opens; after that it runs on each stale tick, each
    // span (coalesced), each repo-sync pass and each change to policy.json.
    const policyWarnings = new Set<string>()
    // A hosted slot's policies are its bound repos', read from each clone by the
    // repo sync below; it has no policy.json of its own (policy-evaluation.md).
    const hostedPolicies = repoSyncConfigured() ? new HostedPolicySources() : undefined
    const policyLoop = await startPolicyTriggers({
      project: entry.name,
      graph,
      ...(hostedPolicies
        ? { sources: () => suppliedFromMerged(hostedPolicies.merged()) }
        : { policyPath: path.join(entry.path, 'policy.json') }),
      violationsPath: paths.policyViolationsPath,
      onLoaded: (state) => {
        if (state.status === 'loaded' && state.policies.length > 0) {
          console.log(`neatd: ${state.policies.length} policies loaded for project "${entry.name}"`)
        }
      },
      onError: (err) => {
        // Said once per distinct failure: a broken policy.json fails every evaluation the same way.
        if (policyWarnings.has(err.message)) return
        policyWarnings.add(err.message)
        console.warn(`neatd: policies for project "${entry.name}": ${err.message}`)
      },
    })
    const stopHostedPolicies = hostedPolicies?.onChange(() => void policyLoop.reload())
    stopPolicies = () => {
      stopHostedPolicies?.()
      policyLoop.stop()
    }
    // The daemon owns shutdown, so the persist loop must not exit the process
    // on a signal — that would end us before `stop()` clears the daemon.json,
    // discovery copy, and pid file. `stop()` flushes this graph one last time
    // as it tears the slot down (see below).
    const stopPersist = startPersistLoop(graph, outPath, { exitOnSignal: false, afterSave: () => report('at a save') })
    // Keep the STALE provenance state maintained on the shipped daemon path,
    // the same way `neat watch` does. Once OBSERVED traffic quiets, this loop
    // ticks markStaleEdges so edges past their threshold decay to STALE and the
    // transition lands in this slot's stale-events.ndjson — exactly where the
    // REST `/stale-events` route reads them back from.
    const stopStaleness = startStalenessLoop(graph, {
      staleEventsPath: paths.staleEventsPath,
      project: entry.name,
      onPolicyTrigger: policyLoop.trigger,
      // Graduate FRONTIER surfaces whose OBSERVED twin has arrived + stage surfaces
      // for current hangs (ADR-226), each post-ingest tick — the periodic point
      // where OBSERVED state has settled and the errors ledger is current.
      onReconcile: async (g) => {
        await reconcileFrontierSurfaces(g, paths.errorsPath)
        // The sequence ledger's trim runs here, off the ingest path (recon-flows.md section 2).
        if (paths.sessionsPath) await trimSessionLedger(paths.sessionsPath).catch((err: unknown) => console.warn(`neatd: session ledger trim: ${(err as Error).message}`))
      },
    })
    // Two planes, each in its own module (#1373), started in the order the loops
    // had: the per-project plane (connectors + hosted connectors), which resolves
    // the binding at the project root once and feeds the connector loops, then the
    // machine-home plane (k8s substrate + flag store), enabled off this machine's
    // ~/.neat. Same cadence, same skip logs as before; teardownSlot stops each
    // handle the same way.
    const connectorsPlane = await startProjectConnectorsPlane({
      project: entry.name,
      graph,
      projectDir: entry.path,
      errorsPath: paths.errorsPath,
      extra: connectors,
    })
    const machinePlane = await startMachinePlane({
      project: entry.name,
      graph,
      projectDir: entry.path,
      errorsPath: paths.errorsPath,
      ...(neatHome ? { neatHome } : {}),
    })
    // The dependency-code loop (ADR-274): keeps the code of every dependency version
    // that matches a known advisory in this slot's graph, so security cards can walk
    // a call path into the package. Its own cadence, like the loops above, because it
    // needs the advisory match; NEAT_ADVISORIES=off makes it a no-op.
    //
    // The findings loop (ADR-279, finding-triggers.md §4) starts first so the
    // dependency loop's tick can ask it for an evaluation. It records the first
    // time a divergence or a reachable vulnerability is present at a commit, in
    // this slot's findings.ndjson, and emits each as a `finding` event. It wakes
    // on this project's extraction-complete, stale-transition and OBSERVED
    // edge-added events, on each dependency-loop tick and on each repo-sync
    // extraction, debounced. It reads the graph and never writes to it.
    let warnedFindings = false
    const findings = startFindingsLoop({
      project: entry.name,
      graph,
      findingsPath: paths.findingsPath ?? path.join(entry.path, 'neat-out', 'findings.ndjson'),
      // The same incident ledger the REST divergences route reads for this project.
      errorsPath: paths.errorsPath,
      onError: (err) => {
        // Said once per slot: a hosted sink that is down fails every evaluation the same way.
        if (warnedFindings) return
        warnedFindings = true
        console.warn(`neatd: findings for project "${entry.name}" not recorded: ${err.message}`)
      },
    })
    // The extractions ledger (persistence.md): one row per extraction pass of this
    // slot, so the project feed has pass history on a cold load.
    let warnedExtractions = false
    const extractionLedger = startExtractionLedger({
      project: entry.name,
      ledgerPath: paths.extractionsPath ?? path.join(entry.path, 'neat-out', 'extractions.ndjson'),
      onError: (err) => {
        if (warnedExtractions) return
        warnedExtractions = true
        console.warn(`neatd: extraction passes for project "${entry.name}" not recorded: ${err.message}`)
      },
    })
    stopFindings = () => {
      findings.stop()
      extractionLedger.stop()
    }
    const stopDependencyCode = startDependencyCodeLoop({
      project: entry.name,
      graph,
      projectDir: entry.path,
      onTick: () => findings.schedule(),
    })
    // Hosted repo source (connectors/hosted-repos.ts, INFRA-ADR-011 / #19) — the
    // GitHub repos the control plane says are bound to this project. Active only
    // when the hosted env is present (same NEAT_CP_URL + NEAT_CP_PROJECT_ID +
    // NEAT_AUTH_TOKEN as the hosted connectors); a no-op on a local daemon, which
    // extracts its mounted /workspace instead. Each bound repo is shallow-cloned
    // and extracted into this slot's graph, then its status reported back.
    const stopRepoSync = await maybeStartRepoSync({
      project: entry.name,
      graph,
      onSkip: (repo, reason) =>
        console.warn(`neatd: repo-sync "${repo}" skipped for project "${entry.name}" — ${reason}`),
      onError: (repo, err) =>
        console.warn(`neatd: repo-sync "${repo}" failed for project "${entry.name}" — ${err.message}`),
      // A repo-sync pass announces its extraction under no project name, so the
      // findings loop and the policy loop are told here that the graph may have moved.
      onExtracted: () => {
        // No repository named: the tenant and the time already say which.
        report('after a repository sync', true)
        findings.schedule()
        policyLoop.schedule()
      },
      ...(hostedPolicies
        ? {
            onPolicySources: (repo, sources) => hostedPolicies.set(repo, sources),
            onBoundRepos: (repos) => hostedPolicies.retain(repos),
          }
        : {}),
    })
    // The agent-session recorder (ADR-287, agent-sessions.md): reads this machine's
    // local Claude Code transcripts into the slot's graph as a skipped layer, on its
    // own cadence like the loops above. Opt-in and local only: a no-op unless
    // NEAT_RECORD_SESSIONS is set, in which case the hosted-snapshot exclusion that
    // §6 requires is already in place (snapshotForGraph strips the layer from every
    // push), so a recorded session cannot reach a remote daemon.
    const stopSessionRecorder = startSessionRecorderLoop({
      project: entry.name,
      graph,
      projectDir: entry.path,
    })
    await touchLastSeen(entry.name).catch(() => {})

    return {
      entry,
      graph,
      outPath,
      paths,
      stopPersist,
      stopStaleness,
      stopConnectors: connectorsPlane.stopConnectors,
      stopHostedConnectors: connectorsPlane.stopHostedConnectors,
      stopK8sSubstrate: machinePlane.stopK8sSubstrate,
      stopFlagStores: machinePlane.stopFlagStores,
      stopDependencyCode,
      stopFindings,
      stopPolicies,
      schedulePolicies: policyLoop.schedule,
      stopRepoSync,
      ...(stopRepoSync.syncNow ? { syncRepos: stopRepoSync.syncNow } : {}),
      ...(hostedPolicies ? { hostedPolicies: () => hostedPolicies.merged() } : {}),
      stopSessionRecorder,
      detachEvents,
      status: 'active',
    }
  } catch (err) {
    // Bootstrap died after the attach — detach before surfacing so a failed
    // slot can't leave listeners behind on its orphaned graph.
    detachEvents()
    stopFindings()
    stopPolicies()
    throw err
  }
}

function resolveRestPort(opts: DaemonOptions): number {
  if (typeof opts.restPort === 'number') return opts.restPort
  const env = process.env.PORT
  if (env && env.length > 0) {
    const n = Number.parseInt(env, 10)
    if (Number.isFinite(n)) return n
  }
  return 8080
}

function resolveOtlpPort(opts: DaemonOptions): number {
  if (typeof opts.otlpPort === 'number') return opts.otlpPort
  const env = process.env.OTEL_PORT
  if (env && env.length > 0) {
    const n = Number.parseInt(env, 10)
    if (Number.isFinite(n)) return n
  }
  return 4318
}

// Read the real bound port off a Fastify listen address (`http://host:port`).
// When the requested port was 0 the kernel chose one, and daemon.json must
// record what the app should actually reach — not the 0 we asked for. Falls
// back to the requested port if the address can't be parsed.
export function portFromListenAddress(address: string, fallback: number): number {
  try {
    const port = new URL(address).port
    const n = Number.parseInt(port, 10)
    if (Number.isFinite(n) && n > 0) return n
  } catch {
    // fall through
  }
  return fallback
}

export function resolveHost(opts: DaemonOptions, authTokenSet: boolean): string {
  if (opts.host && opts.host.length > 0) return opts.host
  const env = process.env.HOST
  if (env && env.length > 0) return env
  // Issue #341 — loopback-only default when the operator hasn't set a token.
  // Public-bind on a clean install demanded one before binding could
  // succeed, so the npx-`neat .` first-touch path used to refuse to come up;
  // pinning to 127.0.0.1 lets that path bind cleanly. Anyone wanting a
  // public bind sets `NEAT_AUTH_TOKEN` (and `HOST=0.0.0.0` if they want it
  // spelled out). `assertBindAuthority` stays exactly as it is — the
  // contract is right; the default was wrong.
  if (!authTokenSet) return '127.0.0.1'
  return '0.0.0.0'
}

// How long loading the projects may keep the CPU on a host that only gives it during requests.
const BOOT_HOLD_MAX_MS = 30 * 60_000

export async function startDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const home = neatHomeFor(opts)
  const regPath = registryPath()

  // ADR-096 — single-project mode. The orchestrator spawns a daemon scoped to
  // one project, passing its name + root. In that mode the daemon serves only
  // that project: it bootstraps the one slot, mounts a bare `/v1/traces` route
  // that assigns every span to it, and writes its `daemon.json`
  // self-description. The legacy multi-project path (no opts.project) is left
  // intact so nothing on main breaks while Wave 2 retires the registry.
  //
  // The mode resolves from explicit opts first (the production path: neatd
  // reads NEAT_PROJECT/NEAT_PROJECT_PATH and passes them through), falling
  // back to the env directly so a bare `NEAT_PROJECT=… neatd start` works too.
  const projectArg =
    typeof opts.project === 'string' && opts.project.length > 0
      ? opts.project
      : process.env.NEAT_PROJECT && process.env.NEAT_PROJECT.length > 0
        ? process.env.NEAT_PROJECT
        : null
  const projectPathArg =
    opts.projectPath && opts.projectPath.length > 0
      ? opts.projectPath
      : process.env.NEAT_PROJECT_PATH && process.env.NEAT_PROJECT_PATH.length > 0
        ? process.env.NEAT_PROJECT_PATH
        : null
  const singleProject = projectArg
  const singleProjectPath =
    singleProject && projectPathArg ? path.resolve(projectPathArg) : null
  if (singleProject && !singleProjectPath) {
    throw new Error(
      `neatd: project "${singleProject}" given without a projectPath; pass NEAT_PROJECT_PATH alongside NEAT_PROJECT.`,
    )
  }

  // Graceful degradation per ADR-049 #6: missing registry refuses to boot
  // with a clear error rather than silently coming up empty. A single-project
  // daemon takes its project from spawn args, not the registry, so it doesn't
  // gate on the registry file existing.
  if (!singleProject) {
    try {
      await fs.access(regPath)
    } catch {
      throw new Error(
        `neatd: registry not found at ${regPath}. Run \`neat init <path>\` to register a project before starting the daemon.`,
      )
    }
  }

  const pidPath = path.join(home, 'neatd.pid')
  await writeAtomically(pidPath, `${process.pid}\n`)

  const slots = new Map<string, ProjectSlot>()
  // The span meter (ADR-316): one per daemon, counting each span a slot accepts.
  const spanMeter = createSpanMeter({ fileFor: (project) => slots.get(project)?.paths.spanMeterPath })
  // On a hosted tenant the meter also goes to the control plane after each flush (ADR-318).
  const meterPush = meterPushFromEnv(spanMeter, singleProject)
  // And the project's incident episodes that changed, on the same tick (ADR-319).
  const episodesPush = episodesPushFromEnv(
    singleProject,
    () => (singleProject ? slots.get(singleProject)?.graph : undefined),
    () => (singleProject ? slots.get(singleProject)?.paths.errorsPath : undefined),
  )
  const spanMeterTimer = setInterval(() => {
    void spanMeter
      .flush()
      .then(() => meterPush?.push())
      .then(() => episodesPush?.push())
      .catch(() => {})
  }, METER_FLUSH_MS)
  spanMeterTimer.unref()
  // Projects registry mirrors slots for the REST listener (ADR-063). buildApi
  // reads from this; we keep it in sync as slots come and go.
  const registry = new Projects()
  // Issue #340 — per-project bootstrap status. Populated from the registry
  // before the listener binds so the REST handlers can return 503 instead of
  // 404 for projects still extracting.
  const bootstrapStatus = new Map<string, BootstrapPhase>()
  const bootstrapStartedAt = new Map<string, number>()

  // Rate-limit the dropped-span warning to one log line per project per
  // 60 seconds. OTel exporters retry on a tight cadence; without this we
  // flood the console with the same line per batch when a broken project
  // is sitting in the registry.
  const DROP_WARN_INTERVAL_MS = 60_000
  const lastDropWarnAt = new Map<string, number>()

  // #1485 — scope OTel ingest to each project's declared k8s namespaces (from
  // k8s.json). On a collector shared by several apps (the SREGym bench runs all ten
  // through one), a span whose resource names a namespace outside the routed
  // project's declared set is a neighbour app's span; dropping it keeps one app's
  // errors out of another's incident cards. A project with no declared namespace, or
  // a span with no `k8s.namespace.name`, is unaffected. Built once at start from
  // k8s.json; a config change is picked up on daemon restart.
  const declaredNsByProject = declaredNamespacesByProject(
    await readK8sSubstrateConfig(home),
    singleProject ?? undefined,
  )
  const namespaceDropCounts = new Map<string, number>()
  const lastNsDropWarnAt = new Map<string, number>()
  function recordNamespaceDrop(project: string, namespace: string): void {
    const n = (namespaceDropCounts.get(project) ?? 0) + 1
    namespaceDropCounts.set(project, n)
    const now = Date.now()
    const prev = lastNsDropWarnAt.get(project) ?? 0
    if (now - prev < DROP_WARN_INTERVAL_MS) return
    lastNsDropWarnAt.set(project, now)
    console.warn(
      `[neatd] dropping span — k8s.namespace.name "${namespace}" is outside project "${project}"'s declared namespaces (${n} dropped so far). A neighbour app on a shared collector; declare the namespace in k8s.json to ingest it.`,
    )
  }
  // A span may be ingested into `project` unless it names a namespace outside that
  // project's declared set. Records + logs the drop for visibility when it doesn't.
  function spanAllowedInProjectNamespace(project: string, k8sNamespace: string | undefined): boolean {
    if (namespaceAllowed(declaredNsByProject.get(project), k8sNamespace)) return true
    recordNamespaceDrop(project, k8sNamespace!)
    return false
  }

  function warnDroppedSpan(project: string, reason: string): void {
    const now = Date.now()
    const prev = lastDropWarnAt.get(project) ?? 0
    if (now - prev < DROP_WARN_INTERVAL_MS) return
    lastDropWarnAt.set(project, now)
    console.warn(
      `[neatd] dropping span for project "${project}" — project status: broken (${reason}). Run \`neatd reload\` to retry bootstrap.`,
    )
  }

  // v0.4.1 / refs #339 — when a span's `service.name` doesn't match any
  // registered project AND no `default` project is registered, the span has
  // nowhere to land. We still return 200 on the receiver (OTel spec) but the
  // event lands in <NEAT_HOME>/errors.ndjson so the next operator can see
  // what happened instead of the daemon's stderr being the only signal.
  // Same rate limit as the broken-project warning, keyed by service.name.
  const unroutedPath = unroutedErrorsPath(home)
  const lastUnroutedWarnAt = new Map<string, number>()
  async function recordUnroutedSpan(
    serviceName: string | undefined,
    traceId: string | undefined,
  ): Promise<void> {
    const key = serviceName ?? '<missing>'
    const now = Date.now()
    try {
      await appendUnroutedSpan(home, buildUnroutedSpanRecord(serviceName, traceId, new Date(now)))
    } catch {
      // best-effort — failing to log shouldn't cascade into receiver failure.
    }
    const prev = lastUnroutedWarnAt.get(key) ?? 0
    if (now - prev < DROP_WARN_INTERVAL_MS) return
    lastUnroutedWarnAt.set(key, now)
    console.warn(
      `[neatd] dropping span — service.name "${key}" matches no registered project and no \`default\` project exists. See ${unroutedPath}.`,
    )
  }

  function upsertRegistryFromSlot(slot: ProjectSlot): void {
    if (slot.status !== 'active') return
    registry.set(slot.entry.name, {
      scanPath: slot.entry.path,
      paths: slot.paths,
      graph: slot.graph,
    })
  }

  // Attempt to bring a broken slot back online. Used both on SIGHUP reload
  // and inline on ingest when a span arrives for a broken project. Returns
  // the new slot status so callers can decide whether to deliver the span.
  async function tryRecoverSlot(entry: RegistryEntry): Promise<ProjectSlot> {
    try {
      const fresh = await bootstrapProject(entry, opts.connectors ?? [], home)
      // The slot being replaced must release its graph's bus listeners
      // (#475) — a stale attach on the prior graph would double-emit.
      const prior = slots.get(entry.name)
      if (prior) teardownSlot(prior)
      slots.set(entry.name, fresh)
      upsertRegistryFromSlot(fresh)
      if (fresh.status === 'active') {
        await setStatus(entry.name, 'active').catch(() => {})
        console.log(
          `neatd: project "${entry.name}" recovered from broken — active`,
        )
      }
      return fresh
    } catch (err) {
      console.warn(
        `neatd: project "${entry.name}" still broken after recovery attempt — ${(err as Error).message}`,
      )
      // Leave the existing broken slot in place; nothing changed.
      return slots.get(entry.name)!
    }
  }

  async function bootstrapOne(entry: RegistryEntry): Promise<void> {
    bootstrapStatus.set(entry.name, 'bootstrapping')
    bootstrapStartedAt.set(entry.name, Date.now())
    try {
      const slot = await bootstrapProject(entry, opts.connectors ?? [], home)
      // Same replacement rule as tryRecoverSlot (#475).
      const prior = slots.get(entry.name)
      if (prior) teardownSlot(prior)
      slots.set(entry.name, slot)
      upsertRegistryFromSlot(slot)
      bootstrapStatus.set(entry.name, slot.status === 'broken' ? 'broken' : 'active')
      if (slot.status === 'broken') {
        console.warn(`neatd: project "${entry.name}" broken — ${slot.errorReason}`)
      } else {
        console.log(`neatd: project "${entry.name}" active (${entry.path})`)
      }
    } catch (err) {
      bootstrapStatus.set(entry.name, 'broken')
      console.warn(
        `neatd: project "${entry.name}" failed to bootstrap — ${(err as Error).message}`,
      )
      await setStatus(entry.name, 'broken').catch(() => {})
    }
  }

  // The set of projects this daemon manages. Single-project mode (ADR-096)
  // takes its one project from spawn args and never reads the registry for the
  // project list; the legacy daemon enumerates every registered project.
  async function enumerateProjects(): Promise<RegistryEntry[]> {
    if (singleProject && singleProjectPath) {
      return [
        {
          name: singleProject,
          path: singleProjectPath,
          registeredAt: new Date().toISOString(),
          languages: [],
          status: 'active',
        },
      ]
    }
    return listProjects()
  }

  async function loadAll(): Promise<void> {
    // #463 — drop long-dead entries before bootstrapping the rest. An entry
    // whose path is gone (definite ENOENT) and that's been quiet past the TTL
    // gets removed instead of marked `broken` and logged forever. Conservative
    // by design: a transient stat error or a fresh ENOENT entry stays, and the
    // staleness TTL is the safety margin. Best-effort — a prune failure never
    // blocks the daemon from coming up. A single-project daemon owns no
    // registry coordination, so it skips the prune entirely.
    if (!singleProject) {
      try {
        const pruned = await pruneRegistry()
        for (const entry of pruned) {
          console.log(
            `neatd: pruned project "${entry.name}" — registered path ${entry.path} is gone`,
          )
          slots.delete(entry.name)
          bootstrapStatus.delete(entry.name)
          bootstrapStartedAt.delete(entry.name)
        }
      } catch (err) {
        console.warn(`neatd: registry prune skipped — ${(err as Error).message}`)
      }
    }

    const projects = await enumerateProjects()
    const seen = new Set<string>()
    const pending: Promise<void>[] = []
    for (const entry of projects) {
      seen.add(entry.name)
      const existing = slots.get(entry.name)
      if (existing) {
        if (existing.status === 'broken') {
          pending.push(tryRecoverSlot(entry).then(() => {}))
        }
        continue
      }
      pending.push(bootstrapOne(entry))
    }
    for (const [name, slot] of [...slots.entries()]) {
      if (seen.has(name)) continue
      teardownSlot(slot)
      slots.delete(name)
      bootstrapStatus.delete(name)
      bootstrapStartedAt.delete(name)
      console.log(`neatd: project "${name}" removed from registry — stopped`)
    }
    await Promise.allSettled(pending)
  }

  // Issue #340 — pre-populate bootstrap status from the registry so the REST
  // listener can answer 503 for projects whose slot hasn't loaded yet. Actual
  // bootstrap moves to the background after `listen()` returns.
  const initialEntries = await enumerateProjects().catch(() => [] as RegistryEntry[])
  for (const entry of initialEntries) {
    bootstrapStatus.set(entry.name, 'bootstrapping')
    bootstrapStartedAt.set(entry.name, Date.now())
  }

  // ADR-063 — bind the REST host and the OTLP HTTP receiver. One listener
  // each, multi-tenant by project name in the URL (REST) and by service.name
  // dispatch (OTLP). Failure on either listen aborts startDaemon with a
  // surfacing error rather than letting the supervisor sit half-up.
  const bind = opts.bindListeners !== false
  let restApp: FastifyInstance | null = null
  let otlpApp: OtelReceiverApp | null = null
  let restAddress = ''
  let otlpAddress = ''
  // ADR-096 — the self-description this daemon owns, filled once it binds in
  // single-project mode. Null in legacy multi-project mode and when listeners
  // are skipped (bindListeners:false).
  let daemonRecord: DaemonRecord | null = null

  if (bind) {
    // ADR-073 §3 — fail-loud before binding. Loopback-only without a token is
    // fine (laptop dev); a public bind without one is not. Resolved here
    // ahead of the host so the loopback-default branch (issue #341) reads
    // the same token state the bind-authority gate does.
    const auth = readAuthEnv()
    const host = resolveHost(opts, Boolean(auth.authToken))
    const restPort = resolveRestPort(opts)
    const otlpPort = resolveOtlpPort(opts)

    assertBindAuthority(host, auth.authToken)

    try {
      // §6 — resolve this daemon's binding line once, from the identity it was
      // started with (hosted env or the committed .neat/ of its project), so
      // every REST response below carries the `neat-binding` header.
      const bindingHeader = await resolveDaemonBindingLine({
        singleProject,
        singleProjectPath,
        daemonAddr: `pid:${process.pid}:${restPort}`,
      })
      restApp = await buildApi({
        projects: registry,
        spanMeter,
        authToken: auth.authToken,
        trustProxy: auth.trustProxy,
        publicRead: auth.publicRead,
        localToken: daemonLocalToken(auth),
        bindingHeader,
        bootstrap: {
          status: (name) => bootstrapStatus.get(name),
          list: () => {
            const now = Date.now()
            return [...bootstrapStatus.entries()].map(([name, status]) => ({
              name,
              status,
              elapsedMs: now - (bootstrapStartedAt.get(name) ?? now),
            }))
          },
        },
        // ADR-096 §4/§5/§7 — hand the daemon's identity to buildApi so the REST
        // surface reflects "the daemon is the project": `GET /projects` reports
        // only this project (the dashboard pins to it), and the daemon-wide
        // `/health` carries it at the top level for the spawn-reuse identity
        // check. Absent for the legacy multi-project daemon.
        singleProject:
          singleProject && singleProjectPath
            ? { name: singleProject, path: singleProjectPath }
            : undefined,
        // #1293 — "sync this project's repos now". Looked up per request: the
        // slot, and with it the trigger, appears once bootstrap has run.
        repoSync: (name) => slots.get(name)?.syncRepos,
        // #2230: a hosted project's merged policy set, looked up per request the same way.
        hostedPolicies: (name) => slots.get(name)?.hostedPolicies,
        // OTLP answers on this listener too, so a host that routes a single
        // port still delivers a tenant app's spans. Bound late: the receiver
        // is built below, once the REST bind has succeeded.
        otlpReceiver: () => otlpApp ?? undefined,
      })
      restAddress = await restApp.listen({ port: restPort, host })
      // Fastify reports a 0.0.0.0 bind back as http://127.0.0.1:port, so the
      // raw listen address hides a wildcard bind behind a loopback URL. Log the
      // host we actually asked for so the line matches what the port allocator
      // probed (the orchestrator threads this same host into its free check).
      console.log(
        `neatd: REST listening on http://${host}:${portFromListenAddress(restAddress, restPort)}`,
      )
    } catch (err) {
      // Roll back anything we started so far before surfacing the error.
      for (const slot of slots.values()) {
        teardownSlot(slot)
      }
      if (restApp) await restApp.close().catch(() => {})
      await fs.unlink(pidPath).catch(() => {})
      throw new Error(
        `neatd: failed to bind REST on port ${restPort} — ${(err as Error).message}`,
      )
    }

    // Resolve a span's target slot — running the broken-state recovery
    // when the routed slot is currently broken. Returns null when the span
    // can't be delivered after the recovery attempt; the caller drops with
    // a rate-limited warning. v0.4.1 / refs #339 — when nothing matches and
    // no default slot exists, the no-project-match event lands in
    // <NEAT_HOME>/errors.ndjson before we return null.
    //
    // ADR-096 single-project mode short-circuits all of that: the daemon hosts
    // exactly one project, so every span on the bare `/v1/traces` route is its
    // span. The 3-pass `routeSpanToProject` heuristic and the unrouted-span
    // drop are moot here — assigning by service.name could only ever mis-route
    // or drop a span the daemon definitionally owns, which is precisely the
    // silent-dark-OBSERVED failure §1 exists to kill. We assign directly,
    // recovering the slot if it's broken, and never write to errors.ndjson on
    // the no-match path.
    async function resolveTargetSlot(
      serviceName: string | undefined,
      traceId: string | undefined,
    ): Promise<ProjectSlot | null> {
      if (singleProject) {
        let slot = slots.get(singleProject)
        if (!slot) {
          // The sole slot hasn't bootstrapped yet (span arrived during the
          // initial extraction window). Build it on demand from spawn args so
          // the span isn't dropped — the OBSERVED layer must not go dark.
          slot = await tryRecoverSlot({
            name: singleProject,
            path: singleProjectPath!,
            registeredAt: new Date().toISOString(),
            languages: [],
            status: 'active',
          })
        } else if (slot.status === 'broken') {
          slot = await tryRecoverSlot(slot.entry)
        }
        if (!slot || slot.status !== 'active') {
          warnDroppedSpan(singleProject, slot?.errorReason ?? 'unknown')
          return null
        }
        // Scope to this project's owned services — quarantine a sibling
        // project's spans that reached our shared OTLP port instead of merging
        // them (cross-project contamination). The unrouted ledger records what
        // we dropped so it isn't silently dark.
        if (!spanBelongsToSingleProject(slot.graph, singleProject, serviceName)) {
          await recordUnroutedSpan(serviceName, traceId)
          return null
        }
        return slot
      }
      const liveEntries = await listProjects().catch(() => [])
      const target = routeSpanToProject(serviceName, liveEntries)
      let slot = slots.get(target) ?? slots.get(DEFAULT_PROJECT)
      if (!slot) {
        await recordUnroutedSpan(serviceName, traceId)
        return null
      }
      if (slot.status === 'broken') {
        const entry = liveEntries.find((e) => e.name === slot!.entry.name)
        if (entry) {
          slot = await tryRecoverSlot(entry)
        }
        if (slot.status !== 'active') {
          warnDroppedSpan(slot.entry.name, slot.errorReason ?? 'unknown')
          return null
        }
      }
      return slot.status === 'active' ? slot : null
    }

    // #881 — pure routability classifier for the bare `/v1/traces` route.
    // Answers "does a slotted project own this span?" using the SAME rules
    // resolveTargetSlot routes by, but without recovering slots, mutating the
    // graph, or writing the unrouted ledger — those stay on the async drain, so
    // this adds no I/O to the reply path. The receiver calls it before replying
    // so an unroutable batch comes back as a 200 with partialSuccess.rejectedSpans
    // set, rather than an empty partialSuccess that reads as full acceptance. The
    // async onSpan path still drops the span and records it, exactly as before.
    function bareSpanIsRoutable(serviceName: string | undefined): boolean {
      if (singleProject) {
        const slot = slots.get(singleProject)
        // Cold start (the sole slot isn't built yet): the daemon definitionally
        // owns its one project, so mirror spanBelongsToSingleProject against an
        // empty graph — a span with no service.name, or one whose name matches
        // the project, is routable; only a clearly foreign name is rejected.
        if (!slot) {
          return !serviceName || serviceNameMatchesProject(serviceName, singleProject)
        }
        return spanBelongsToSingleProject(slot.graph, singleProject, serviceName)
      }
      // Multi-project: routable when service.name resolves to a slotted project,
      // or a DEFAULT_PROJECT slot exists to catch the remainder — mirroring
      // resolveTargetSlot's `slots.get(target) ?? slots.get(DEFAULT_PROJECT)`.
      // Routes over the in-memory slot entries rather than a fresh registry read
      // so the reply path stays disk-free; a registered-but-not-yet-slotted
      // project can only make this under-report (call an unroutable span
      // routable), never falsely reject a good span.
      const entries = [...slots.values()].map((s) => s.entry)
      const target = routeSpanToProject(serviceName, entries)
      return slots.has(target) || slots.has(DEFAULT_PROJECT)
    }

    // Resolve a project slot by its registered name — the path the
    // project-scoped OTLP route (issue #367) takes. URL-extracted project
    // names sidestep the service.name heuristic; we still want the broken
    // -slot recovery + unrouted-span logging so the route's failure modes
    // match the legacy path's.
    async function resolveSlotByName(
      project: string,
      serviceName: string | undefined,
      traceId: string | undefined,
    ): Promise<ProjectSlot | null> {
      const liveEntries = await listProjects().catch(() => [])
      let slot = slots.get(project)
      if (!slot) {
        // Single-project daemon: the sole slot may not have finished its initial
        // extraction when the app's first project-scoped span arrives (the
        // receiver binds before loadAll runs). Build it on demand so the
        // project-scoped route keeps the same OBSERVED-never-dark guarantee the
        // bare route has (ADR-096 / #879) instead of dropping the span. The URL
        // already asserts this project, so no service.name ownership gate
        // applies — a span on `/projects/<sole>/v1/traces` is definitionally its.
        if (singleProject && project === singleProject) {
          slot = await tryRecoverSlot({
            name: singleProject,
            path: singleProjectPath!,
            registeredAt: new Date().toISOString(),
            languages: [],
            status: 'active',
          })
          if (!slot || slot.status !== 'active') {
            warnDroppedSpan(singleProject, slot?.errorReason ?? 'unknown')
            return null
          }
          return slot
        }
        await recordUnroutedSpan(serviceName, traceId)
        return null
      }
      if (slot.status === 'broken') {
        const entry = liveEntries.find((e) => e.name === slot!.entry.name)
        if (entry) {
          slot = await tryRecoverSlot(entry)
        }
        if (slot.status !== 'active') {
          warnDroppedSpan(slot.entry.name, slot.errorReason ?? 'unknown')
          return null
        }
      }
      return slot.status === 'active' ? slot : null
    }

    try {
      otlpApp = await buildOtelReceiver({
        authToken: auth.otelToken,
        previousAuthToken: auth.otelTokenPrevious,
        trustProxy: auth.trustProxy,
        onSpan: async (span) => {
          // ADR-049 OTel routing — dispatch by service.name. Broken slots
          // get a single inline recovery attempt before the span is dropped
          // with a rate-limited log line. Unknown services route to
          // DEFAULT_PROJECT so the FrontierNode auto-creation flow keeps
          // working (ADR-033); when DEFAULT_PROJECT isn't registered either,
          // resolveTargetSlot writes a no-project-match event to
          // <NEAT_HOME>/errors.ndjson (refs #339).
          const slot = await resolveTargetSlot(span.service, span.traceId)
          if (!slot) return
          if (!spanAllowedInProjectNamespace(slot.entry.name, span.k8sNamespace)) return
          spanMeter.count(slot.entry.name)
          await handleSpan(
            {
              graph: slot.graph,
              errorsPath: slot.paths.errorsPath,
              ...(slot.paths.sessionsPath ? { sessionsPath: slot.paths.sessionsPath } : {}),
              ...(slot.paths.sessionSaltPath ? { sessionSaltPath: slot.paths.sessionSaltPath } : {}),
              scanPath: slot.entry.path,
              project: slot.entry.name,
              // Receiver already wrote the error event synchronously below.
              writeErrorEventInline: false,
              // Post-ingest (policy-evaluation.md): coalesced, so a burst evaluates once.
              onPolicyTrigger: slot.schedulePolicies,
            },
            span,
          )
        },
        onErrorSpanSync: async (span) => {
          const slot = await resolveTargetSlot(span.service, span.traceId)
          if (!slot) return
          // Namespace-foreign error spans are dropped too, silently — the async
          // onSpan path records the drop so the count isn't doubled (#1485).
          if (!namespaceAllowed(declaredNsByProject.get(slot.entry.name), span.k8sNamespace)) return
          await makeErrorSpanWriter(
            slot.paths.errorsPath,
            slot.graph,
            slot.entry.path,
            slot.entry.name,
          )(span)
        },
        // Project-scoped route (issue #367) — the URL already named the
        // project. Resolution is a direct slot lookup; service.name resolves
        // the ServiceNode inside the slot's graph instead of which project
        // owns the span.
        onProjectSpan: async (project, span) => {
          const slot = await resolveSlotByName(project, span.service, span.traceId)
          if (!slot) return
          if (!spanAllowedInProjectNamespace(slot.entry.name, span.k8sNamespace)) return
          spanMeter.count(slot.entry.name)
          await handleSpan(
            {
              graph: slot.graph,
              errorsPath: slot.paths.errorsPath,
              ...(slot.paths.sessionsPath ? { sessionsPath: slot.paths.sessionsPath } : {}),
              ...(slot.paths.sessionSaltPath ? { sessionSaltPath: slot.paths.sessionSaltPath } : {}),
              scanPath: slot.entry.path,
              project: slot.entry.name,
              writeErrorEventInline: false,
              onPolicyTrigger: slot.schedulePolicies,
            },
            span,
          )
        },
        onProjectErrorSpanSync: async (project, span) => {
          const slot = await resolveSlotByName(project, span.service, span.traceId)
          if (!slot) return
          await makeErrorSpanWriter(
            slot.paths.errorsPath,
            slot.graph,
            slot.entry.path,
            slot.entry.name,
          )(span)
        },
        // #881 — 404 a project-scoped POST for a project this daemon doesn't
        // host, rather than accepting it and dropping the batch. `slots` covers
        // active/recovering projects, `bootstrapStatus` the ones still
        // extracting; a foreign or wrong-cased project name matches neither.
        // A single-project daemon owns exactly one project by definition, so its
        // own name always counts as registered even before loadAll populates the
        // slot — otherwise a scoped span arriving during cold-start would 404 and
        // be lost (OTLP does not retry 4xx). resolveSlotByName then builds it (#879).
        isProjectRegistered: (project) =>
          slots.has(project) ||
          bootstrapStatus.has(project) ||
          (singleProject !== undefined && project === singleProject),
        // #881 — the bare `/v1/traces` route replies before the span is routed
        // (off the queue), so tell the receiver, per batch, how many spans will
        // land on no project. It keeps the 200 but reports those as
        // partialSuccess.rejectedSpans instead of an empty partialSuccess that an
        // exporter reads as full acceptance. Pure — the drop + unrouted-ledger
        // write still happen on the async onSpan path.
        classifyBareRoutability: (spans) => {
          let rejected = 0
          for (const span of spans) {
            if (!bareSpanIsRoutable(span.service)) rejected++
          }
          if (rejected === 0) return { rejected: 0 }
          const noun = rejected === 1 ? 'span' : 'spans'
          const verb = rejected === 1 ? 'was' : 'were'
          return {
            rejected,
            message:
              `${rejected} ${noun} matched no project on this daemon and ${verb} dropped. ` +
              `Export to /projects/<project>/v1/traces, or check the exporter's service.name.`,
          }
        },
      })
      // A held OTLP port steps to the next free one rather than crashing the
      // daemon (daemon.md §Binding). The recorded daemon.json port below reads
      // back from otlpAddress, so a stepped port is what otel-init resolves.
      otlpAddress = await listenSteppingOtlp(otlpApp, otlpPort, host)
      // As with REST above, log the host that was asked for: Fastify reports a
      // wildcard bind back as 127.0.0.1, which reads as loopback-only when it isn't.
      console.log(
        `neatd: OTLP listening on http://${host}:${portFromListenAddress(otlpAddress, otlpPort)}/v1/traces (also at /v1/traces on the REST port)`,
      )
    } catch (err) {
      for (const slot of slots.values()) {
        teardownSlot(slot)
      }
      if (restApp) await restApp.close().catch(() => {})
      if (otlpApp) await otlpApp.close().catch(() => {})
      await fs.unlink(pidPath).catch(() => {})
      throw new Error(
        `neatd: failed to bind OTLP on port ${otlpPort} — ${(err as Error).message}`,
      )
    }

    // ADR-096 §2 — write the self-description now that both listeners are up
    // and we know the real bound ports. Reading them back from the listen
    // addresses (rather than the requested ports) is what makes ephemeral-port
    // tests and the orchestrator's allocation agree: when the requested port
    // was 0, the kernel chose one, and the generated otel-init must read THAT.
    if (singleProject && singleProjectPath) {
      const ports: DaemonPorts = {
        rest: portFromListenAddress(restAddress, restPort),
        otlp: portFromListenAddress(otlpAddress, otlpPort),
      }
      const projectIdentity = await projectIdentityAtRoot(singleProjectPath)
      daemonRecord = {
        project: singleProject,
        ...(projectIdentity ? { projectId: projectIdentity.projectId } : {}),
        projectPath: singleProjectPath,
        pid: process.pid,
        status: 'running',
        ports,
        startedAt: new Date().toISOString(),
        neatVersion: resolveNeatVersion(),
      }
      try {
        await writeDaemonRecord(daemonRecord, home)
        console.log(
          `neatd: project "${singleProject}" → REST ${ports.rest} / OTLP ${ports.otlp} (daemon.json written)`,
        )
      } catch (err) {
        // The neat-out/ record is load-bearing — without it the instrumented
        // app can't resolve its OTLP endpoint and the OBSERVED layer goes
        // dark. Fail loud, rolling back the listeners + pid like the bind
        // failures above.
        for (const slot of slots.values()) teardownSlot(slot)
        if (restApp) await restApp.close().catch(() => {})
        if (otlpApp) await otlpApp.close().catch(() => {})
        await fs.unlink(pidPath).catch(() => {})
        throw new Error(
          `neatd: failed to write daemon.json for "${singleProject}" — ${(err as Error).message}`,
        )
      }
    }
  }

  // On a host that only runs the daemon while it is answering a request, the
  // work below happens between requests, so the daemon holds one to itself while
  // it has any (cpu-hold.ts, ADR-309). The listener the request comes back in on
  // is up by now. Off unless the environment names the address.
  if (bind) {
    const hold = cpuHoldOptionsFromEnv()
    configureCpuHold(hold)
    if (hold) console.log(`neatd: holding CPU through ${hold.url} while there is work between requests`)
  }
  // Loading the projects is the first of that work: a start nobody asked for,
  // a new revision say, has no request of its own to run on.
  const booted = cpuHold.begin('boot', { maxMs: BOOT_HOLD_MAX_MS })

  // Issue #340 — listeners are live; kick off per-project bootstrap in the
  // background. Polled callers watch /health for transitions.
  const initialBootstrap = loadAll().catch((err) => {
    console.warn(`neatd: initial bootstrap pass failed — ${(err as Error).message}`)
  }).finally(booted)

  let reloading: Promise<void> | null = initialBootstrap
  const reload = async (): Promise<void> => {
    if (reloading) return reloading
    reloading = (async () => {
      try {
        await loadAll()
      } finally {
        reloading = null
      }
    })()
    return reloading
  }
  void initialBootstrap.finally(() => {
    if (reloading === initialBootstrap) reloading = null
  })

  const tracker: BootstrapTracker = {
    status: (name) => bootstrapStatus.get(name),
    list: () => {
      const now = Date.now()
      return [...bootstrapStatus.entries()].map(([name, status]) => ({
        name,
        status,
        elapsedMs: now - (bootstrapStartedAt.get(name) ?? now),
      }))
    },
  }

  // SIGHUP — external "reload your config" signal. ADR-049 #2.
  const sighupHandler = (): void => {
    void reload().catch((err) => {
      console.warn(`neatd: SIGHUP reload failed — ${(err as Error).message}`)
    })
  }
  process.on('SIGHUP', sighupHandler)

  // Issue #382 — registry watcher. The orchestrator writes new projects to
  // the registry file while the daemon is already running; without an explicit
  // `neatd reload`, the slot map stays stale and every span for the freshly-
  // registered project gets rejected as no-project-match. Watching the
  // registry's directory (more robust against the tmp+rename atomic-write
  // pattern from ADR-048 than file-path watches on some platforms) and
  // filtering by basename catches every change. Debounce collapses the 2-3
  // events the rename pattern fires per write into a single reload.
  const REGISTRY_RELOAD_DEBOUNCE_MS = 500
  let registryWatcher: FSWatcher | null = null
  let reloadTimer: NodeJS.Timeout | null = null
  // A single-project daemon takes its one project from spawn args and never
  // reads the machine registry for its project list, so there's nothing for
  // the registry watcher to react to — skip it (ADR-096 §6: no machine-wide
  // coordination surface).
  if (!singleProject) try {
    const regDir = path.dirname(regPath)
    const regBase = path.basename(regPath)
    registryWatcher = watch(regDir, (_eventType, filename) => {
      // filename can be null on some platforms — fall back to firing every
      // event, the debounce + reload's idempotency cover any over-fire.
      if (filename !== null && filename !== regBase) return
      if (reloadTimer) clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => {
        reloadTimer = null
        void reload().catch((err) => {
          console.warn(
            `neatd: registry-watch reload failed — ${(err as Error).message}`,
          )
        })
      }, REGISTRY_RELOAD_DEBOUNCE_MS)
    })
  } catch (err) {
    // Watching the registry is a best-effort optimisation over SIGHUP — if
    // the kernel refuses (e.g. inotify quota exhausted) we surface the
    // failure but let the daemon keep running.
    console.warn(
      `neatd: failed to watch registry at ${regPath} — ${(err as Error).message}. ` +
        `Run \`neatd reload\` (or send SIGHUP) after registering new projects.`,
    )
  }

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    process.off('SIGHUP', sighupHandler)
    if (reloadTimer) {
      clearTimeout(reloadTimer)
      reloadTimer = null
    }
    if (registryWatcher) {
      try {
        registryWatcher.close()
      } catch {
        // best-effort
      }
      registryWatcher = null
    }
    // End the daemon's own held request first: the listener below waits for
    // every open response before it closes.
    if (bind) configureCpuHold(null)
    // Closing both listeners and applying the receiver's accepted spans share one
    // deadline from here, so neither a slow read nor a stuck span handler holds
    // the shutdown save back past about 2 s (neat-infra#686, persistence.md).
    const stopBy = Date.now() + STOP_CLOSE_TIMEOUT_MS
    if (otlpApp) {
      if (!(await closeWithin(otlpApp, stopBy))) {
        console.warn(`neatd: OTLP listener still had open requests after ${STOP_CLOSE_TIMEOUT_MS}ms at shutdown; ended them`)
      }
      // The receiver answers before it applies a batch, so spans it accepted can
      // still be routing (a broken slot's recovery writes the registry) after
      // the listener closes. Apply them now, so they reach the final save below
      // and nothing writes under NEAT_HOME once stop() resolves. Bounded by what
      // is left of the shared deadline, and never longer than
      // NEAT_STOP_FLUSH_TIMEOUT_MS, so a handler that never settles can't hold
      // shutdown past the supervisor's grace.
      await flushReceiverBounded(otlpApp, Math.min(stopFlushTimeoutMs(), Math.max(0, stopBy - Date.now())))
    }
    if (restApp && !(await closeWithin(restApp, stopBy))) {
      console.warn(`neatd: REST listener still had open requests after ${STOP_CLOSE_TIMEOUT_MS}ms at shutdown; ended them`)
    }
    // Incidents still held for retry can't outlive the process: try them once more, for at most
    // INCIDENT_LAST_TRY_MS, then log what is left as lost (#1678, #2677).
    await incidentRetry.shutdown()
    clearInterval(spanMeterTimer)
    // Listeners are down, so the graph is now at its final state. Flush each
    // active slot once before tearing its persist loop down — the loops run
    // with `exitOnSignal: false`, so this is where the shutdown save lives now.
    // It comes before the control-plane pushes below, which can take seconds
    // and have nothing to add to the graph. Beside a sidecar, each save that
    // landed is marked final so the sidecar's last backup can wait for it; a
    // save that failed leaves no marker.
    const markFinal = finalSaveMarkerEnabled()
    for (const slot of slots.values()) {
      if (slot.status === 'active' && slot.outPath) {
        const outPath = slot.outPath
        await saveThenMarkFinal(() => saveGraphToDisk(slot.graph, outPath), outPath, markFinal)
      }
    }
    await spanMeter.flush()
    // The last push skips any backoff and gives up quickly, so it never holds shutdown past the grace.
    await meterPush?.push({ timeoutMs: SHUTDOWN_PUSH_TIMEOUT_MS, ignoreBackoff: true }).catch(() => {})
    await episodesPush?.push({ timeoutMs: SHUTDOWN_PUSH_TIMEOUT_MS, ignoreBackoff: true }).catch(() => {})
    for (const slot of slots.values()) {
      teardownSlot(slot)
    }
    // ADR-096 §2/§6 — mark the neat-out/ record stopped and remove the
    // machine-wide discovery copy so `neat ps` stops listing a dead daemon.
    if (daemonRecord) {
      await clearDaemonRecord(daemonRecord, home)
    }
    await fs.unlink(pidPath).catch(() => {})
  }

  return {
    slots,
    reload,
    stop,
    pidPath,
    restAddress,
    otlpAddress,
    bootstrap: tracker,
    initialBootstrap,
    daemonRecord,
    neatHome: home,
  }
}
