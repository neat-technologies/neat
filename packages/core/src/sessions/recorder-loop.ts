import { discoverServices } from '../extract/services.js'
import type { NeatGraph } from '../graph.js'
import { sessionRecordingEnabled } from './config.js'
import { recordAgentSessions, type RecordResult, type SessionFsDeps } from './ingest.js'
import type { ServiceDir } from './model.js'

// The daemon wiring for the agent-session recorder (ADR-287, agent-sessions.md).
// A project slot runs this loop: it rediscovers the slot's services, then calls
// recordAgentSessions, which reads the local Claude Code transcripts, ingests
// those inside the retention window, and expires any session node past it. The
// loop is the only thing that turns the recorder on, and it does so only when
// NEAT_RECORD_SESSIONS is set (§4): recording off means the loop never schedules
// and never touches the filesystem. Enabling it takes a daemon restart, the same
// lifecycle as every other NEAT_* switch read at startup.

const DEFAULT_INTERVAL_MS = 5 * 60_000

// The slot's services as the recorder needs them: a name and an absolute root dir
// per discovered service, which a touched absolute path resolves against to find
// its FileNode. Rediscovered each tick so a service added to the project is picked
// up without a restart.
export async function servicesForRecorder(projectDir: string): Promise<ServiceDir[]> {
  const discovered = await discoverServices(projectDir)
  return discovered.map((s) => ({ name: s.node.name, dir: s.dir }))
}

export interface SessionRecorderLoopOptions {
  graph: NeatGraph
  projectDir: string
  // For the log line on a failed tick.
  project?: string
  env?: NodeJS.ProcessEnv
  intervalMs?: number
  // Injected in tests; defaults to discoverServices(projectDir).
  discover?: (projectDir: string) => Promise<ServiceDir[]>
  // Injected in tests so a tick reads a fake home rather than the real ~/.claude.
  home?: string
  deps?: SessionFsDeps
  now?: () => Date
  // Observability / tests: called with each completed tick's result.
  onTick?: (result: RecordResult) => void
}

// One recorder pass. Reads the opt-in flag first and returns without discovering
// services or touching the filesystem when recording is off, so the read-time gate
// holds here too. Exported so a test can drive a single deterministic pass.
export async function runSessionRecorderTick(opts: SessionRecorderLoopOptions): Promise<RecordResult> {
  const env = opts.env ?? process.env
  if (!sessionRecordingEnabled(env)) return { enabled: false, read: false, ingested: 0, expired: 0 }
  const discover = opts.discover ?? servicesForRecorder
  const services = await discover(opts.projectDir)
  return recordAgentSessions(opts.graph, {
    services,
    env,
    ...(opts.home !== undefined ? { home: opts.home } : {}),
    ...(opts.deps ? { deps: opts.deps } : {}),
    ...(opts.now ? { now: opts.now() } : {}),
  })
}

// Start the recorder loop for a project slot. Returns a stop function the slot
// teardown calls. A no-op (nothing scheduled, nothing read) when recording is off.
export function startSessionRecorderLoop(opts: SessionRecorderLoopOptions): () => void {
  const env = opts.env ?? process.env
  if (!sessionRecordingEnabled(env)) return () => {}

  let stopped = false
  let warned = false
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS
  const tick = (): void => {
    if (stopped) return
    void (async () => {
      try {
        const result = await runSessionRecorderTick(opts)
        if (!stopped) opts.onTick?.(result)
      } catch (err) {
        // Said once per slot: a cause that fails one tick fails the next the same way.
        if (warned) return
        warned = true
        console.warn(
          `neatd: agent-session recording for project "${opts.project ?? opts.projectDir}" not updated: ${(err as Error).message}`,
        )
      }
    })()
  }
  // Run once now so a cold daemon has its sessions without waiting a full interval.
  tick()
  const interval = setInterval(tick, intervalMs)
  if (typeof interval.unref === 'function') interval.unref()
  return () => {
    stopped = true
    clearInterval(interval)
  }
}
