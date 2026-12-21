import type { SpanMeter } from './span-meter.js'

// The hosted span meter push (ADR-318, otel-ingest.md §Span meter). A hosted daemon sends its project's
// meter to the control plane after each flush and once at shutdown, because a pull would wake a tenant
// that scales to zero and lose the counts its local disk held. The control plane keeps the highest count
// per (project, day, bootId), so sending the same counts again is harmless.

export const PUSH_BACKOFF_MIN_MS = 60_000
export const PUSH_BACKOFF_MAX_MS = 15 * 60_000
export const PUSH_TIMEOUT_MS = 10_000
export const SHUTDOWN_PUSH_TIMEOUT_MS = 3_000

export type PushOutcome = 'sent' | 'not-ready' | 'unauthorized' | 'failed' | 'backing-off' | 'unchanged'

/** What a hosted daemon needs to reach one of the control plane's `/internal/projects/:id/...` routes. */
export interface CpPostDeps {
  cpUrl: string
  projectId: string
  daemonToken: string
  /** The route under `/internal/projects/:id/`, for example `usage/spans`. */
  route: string
  /** Named in log lines: "span meter", "incident episodes". */
  label: string
  /** The daemon's project, named in log lines. */
  project: string
  fetchImpl?: typeof fetch
  now?: () => number
  log?: (line: string) => void
}

export interface CpPost {
  /** Post `body`, unless a recent failure is still backing off. */
  post(body: unknown, options?: { timeoutMs?: number; ignoreBackoff?: boolean }): Promise<PushOutcome>
}

/**
 * One control-plane route, posted under the daemon token, with its own backoff (ADR-318 decision 3): a failure, a
 * 404 from a control plane without the route (said once) or a 401 waits from one minute, doubling to 15, and a
 * success resets it. Counting and computing never stop.
 */
export function createCpPost(deps: CpPostDeps): CpPost {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((line: string) => console.warn(line))
  const url = `${deps.cpUrl.replace(/\/+$/, '')}/internal/projects/${encodeURIComponent(deps.projectId)}/${deps.route}`
  let failures = 0
  let retryAt = 0
  let saidNotReady = false

  const backOff = (): void => {
    failures++
    retryAt = now() + Math.min(PUSH_BACKOFF_MIN_MS * 2 ** (failures - 1), PUSH_BACKOFF_MAX_MS)
  }

  return {
    async post(body, options = {}) {
      if (!options.ignoreBackoff && now() < retryAt) return 'backing-off'
      let status: number
      try {
        const res = await (deps.fetchImpl ?? fetch)(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${deps.daemonToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(options.timeoutMs ?? PUSH_TIMEOUT_MS),
        })
        status = res.status
      } catch (err) {
        backOff()
        log(`neat: ${deps.label} push for project "${deps.project}" failed (${(err as Error).name}); counting goes on`)
        return 'failed'
      }
      if (status >= 200 && status < 300) {
        failures = 0
        retryAt = 0
        saidNotReady = false
        return 'sent'
      }
      backOff()
      if (status === 404) {
        if (!saidNotReady) log(`neat: the control plane doesn't take ${deps.label} pushes yet (404); counting goes on`)
        saidNotReady = true
        return 'not-ready'
      }
      if (status === 401) {
        log(`neat: the control plane refused the ${deps.label} push for project "${deps.project}" (401)`)
        return 'unauthorized'
      }
      log(`neat: ${deps.label} push for project "${deps.project}" got HTTP ${status}; counting goes on`)
      return 'failed'
    },
  }
}

export interface MeterPushDeps {
  meter: SpanMeter
  /** The daemon's project, whose meter is sent. */
  project: string
  cpUrl: string
  projectId: string
  daemonToken: string
  fetchImpl?: typeof fetch
  now?: () => number
  log?: (line: string) => void
}

export interface MeterPush {
  /** Send the meter, unless a recent failure is still backing off. */
  push(options?: { timeoutMs?: number; ignoreBackoff?: boolean }): Promise<PushOutcome>
}

export function createMeterPush(deps: MeterPushDeps): MeterPush {
  const cp = createCpPost({ ...deps, route: 'usage/spans', label: 'span meter' })
  return {
    async push(options = {}) {
      const { boots } = await deps.meter.read(deps.project)
      return cp.post({ boots: boots.map((b) => ({ bootId: b.bootId, days: b.days })) }, options)
    },
  }
}

/** A push when the hosted env is present and the daemon serves one project; otherwise none. */
export function meterPushFromEnv(
  meter: SpanMeter,
  project: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): MeterPush | undefined {
  const cpUrl = env.NEAT_CP_URL
  const projectId = env.NEAT_CP_PROJECT_ID
  const daemonToken = env.NEAT_AUTH_TOKEN
  if (!cpUrl || !projectId || !daemonToken || !project) return undefined
  return createMeterPush({ meter, project, cpUrl, projectId, daemonToken })
}
