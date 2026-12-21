import type { IncidentEpisode } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { readErrorEvents } from './ingest.js'
import { incidentEpisodes } from './incident-episodes.js'
import { createCpPost, type PushOutcome } from './meter-push.js'

// The hosted incident episodes push (ADR-319, incident-mitigation.md §6). On the span meter's tick a hosted daemon
// posts its project's episodes that changed since its last accepted push, so the control plane hears of a
// mitigation within a minute. The first push of a boot sends all of them. Bounded to the control plane's limits:
// 200 episodes, 50 nodes, 20 services and 20 row ids each. No evidence edges, messages or attributes.

export const EPISODES_PUSHED = 200
const MAX_NODES = 50
const MAX_SERVICES = 20
const MAX_ROW_IDS = 20

export interface EpisodesPushDeps {
  project: string
  cpUrl: string
  projectId: string
  daemonToken: string
  /** The project's live graph and its ledger, read at push time; absent while its slot isn't up. */
  graph: () => NeatGraph | undefined
  errorsPath: () => string | undefined
  fetchImpl?: typeof fetch
  now?: () => number
  log?: (line: string) => void
}

export interface EpisodesPush {
  push(options?: { timeoutMs?: number; ignoreBackoff?: boolean }): Promise<PushOutcome>
}

/** The episode as the control plane takes it. */
export function episodeWire(e: IncidentEpisode) {
  return {
    id: e.id,
    firstAt: e.firstAt,
    lastAt: e.lastAt,
    rows: e.rows,
    source: e.source,
    nodes: e.nodes.filter((n) => n.length <= 500).slice(0, MAX_NODES),
    services: e.services.filter((s) => s.length <= 200).slice(0, MAX_SERVICES),
    rowIds: (e.rowIds ?? []).filter((r) => r.length <= 200).slice(0, MAX_ROW_IDS),
    state: e.state,
    ...(e.state === 'unconfirmed' && e.reason ? { reason: e.reason } : {}),
    ...(e.state === 'unconfirmed' && e.side ? { side: e.side } : {}),
  }
}

// What makes an episode worth sending again (ADR-319 decision 2).
function fingerprint(e: IncidentEpisode): string {
  return JSON.stringify([e.state, e.reason ?? null, e.side ?? null, e.lastAt, e.rows])
}

export function createEpisodesPush(deps: EpisodesPushDeps): EpisodesPush {
  const cp = createCpPost({ ...deps, route: 'incidents/episodes', label: 'incident episodes' })
  // What the control plane last accepted, by episode id. Empty at boot, so the first push sends everything.
  const accepted = new Map<string, string>()
  return {
    async push(options = {}) {
      const graph = deps.graph()
      if (!graph) return 'unchanged'
      const errorsPath = deps.errorsPath()
      const events = errorsPath ? await readErrorEvents(errorsPath) : []
      const read = incidentEpisodes(graph, events, { limit: EPISODES_PUSHED, ...(deps.now ? { now: deps.now() } : {}) })
      const changed = read.episodes.filter((e) => accepted.get(e.id) !== fingerprint(e))
      if (changed.length === 0) return 'unchanged'
      const outcome = await cp.post({ episodes: changed.map(episodeWire) }, options)
      if (outcome === 'sent') {
        for (const e of changed) accepted.set(e.id, fingerprint(e))
        const current = new Set(read.episodes.map((e) => e.id))
        for (const id of accepted.keys()) if (!current.has(id)) accepted.delete(id)
      }
      return outcome
    },
  }
}

/** A push when the hosted env is present and the daemon serves one project; otherwise none. */
export function episodesPushFromEnv(
  project: string | null | undefined,
  graph: () => NeatGraph | undefined,
  errorsPath: () => string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EpisodesPush | undefined {
  const cpUrl = env.NEAT_CP_URL
  const projectId = env.NEAT_CP_PROJECT_ID
  const daemonToken = env.NEAT_AUTH_TOKEN
  if (!cpUrl || !projectId || !daemonToken || !project) return undefined
  return createEpisodesPush({ project, cpUrl, projectId, daemonToken, graph, errorsPath })
}
