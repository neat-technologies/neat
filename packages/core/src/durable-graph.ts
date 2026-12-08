import type { NeatGraph } from './graph.js'
import { SIDECAR_URL } from './durable-incident.js'
import { saveGraphToDisk } from './persist.js'

/**
 * Commit-before-acknowledge for graph writes on a durable hosted tenant (ADR-302,
 * persistence.md §Durable hosted tenants; neat-infra #401, option A). A graph write
 * route answers only once the graph it produced is saved to disk and the snapshot
 * sidecar has committed it to the archive. Anything else is a refusal the route
 * turns into a 503 with Retry-After, never an acknowledgement.
 */
export type GraphCommitOutcome = { ok: true } | { ok: false; reason: string }

export type GraphCommitter = (input: {
  project: string
  graph: NeatGraph
  snapshotPath: string
}) => Promise<GraphCommitOutcome>

/** Seconds a refused graph write tells the client to wait before retrying. */
export const GRAPH_COMMIT_RETRY_AFTER_SECONDS = 5

/**
 * The committer a daemon on a durable tenant uses, or undefined on any other
 * daemon. The tenant template sets NEAT_GRAPH_DURABLE=1 only once the sidecar
 * serves `/graph-commit`. With the flag set and no strong sidecar token, every
 * graph write is refused: a durable tenant never acknowledges an uncommitted write.
 */
export function graphCommitterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): GraphCommitter | undefined {
  if (env.NEAT_GRAPH_DURABLE !== '1') return undefined
  const token = env.NEAT_INCIDENT_DURABLE_TOKEN
  return sidecarGraphCommitter({ token, ...(fetchImpl ? { fetchImpl } : {}) })
}

export function sidecarGraphCommitter(options: {
  token: string | undefined
  fetchImpl?: typeof fetch
  save?: (graph: NeatGraph, outPath: string) => Promise<void>
}): GraphCommitter {
  const save = options.save ?? saveGraphToDisk
  return async ({ project, graph, snapshotPath }) => {
    const token = options.token
    if (token === undefined || Buffer.byteLength(token, 'utf8') < 32) {
      return { ok: false, reason: 'graph commit unavailable: no sidecar token' }
    }
    try {
      await save(graph, snapshotPath)
    } catch (err) {
      return { ok: false, reason: `graph save failed: ${(err as Error).message}` }
    }
    let status: number
    try {
      const response = await (options.fetchImpl ?? fetch)(`${SIDECAR_URL}/graph-commit`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ project }),
        signal: AbortSignal.timeout(60_000),
      })
      status = response.status
    } catch (err) {
      return { ok: false, reason: `graph commit unavailable: ${(err as Error).message}` }
    }
    if (status === 204) return { ok: true }
    // 503 is the fence refusing (a newer instance owns the archive) or a failed write;
    // 409 is no graph file to commit. Either way nothing is acknowledged.
    return { ok: false, reason: `graph commit refused (sidecar ${status})` }
  }
}
