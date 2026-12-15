// Queries to a connected NEAT host (neat-api-url): divergences and observed
// breaks for the fused graph comment. Every failure degrades to "nothing found";
// the static findings still stand.

import { NEAT_API_TOKEN, apiUrl } from './config.mjs'
import { formatDivergences, observedBreakFrom } from './graph.mjs'

// Headers for a request to the connected NEAT host. When a token is configured —
// a self-hosted daemon exposed over the customer's own network, or the hosted
// plane, both authenticate the /graph/* API — it rides as a bearer; unset (the
// neat-local static tier connects to no host) sends none. Read at call time so
// tests don't fight the module cache, same as the URL.
export function apiHeaders() {
  const token = process.env.INPUT_NEAT_API_TOKEN || NEAT_API_TOKEN
  const headers = { Accept: 'application/json', 'User-Agent': 'neat-action' }
  if (token) headers.Authorization = 'Bearer ' + token
  return headers
}

// The fused tier: query a connected NEAT host for declared-vs-observed
// divergences, keep the ones that involve a node this PR changed, and format
// them. Tolerant of the response shape; a host error degrades to the static tier.
export async function fetchDivergences(changedNodeIds) {
  const url = apiUrl()
  if (!url) return []
  try {
    const res = await fetch(url.replace(/\/+$/, '') + '/graph/divergences', {
      headers: apiHeaders(),
    })
    if (!res.ok) return []
    return formatDivergences(await res.json(), changedNodeIds)
  } catch {
    return []
  }
}

// The observed-break scan: for each node this PR removes or changes, ask the
// connected host what production actually does with it
// (GET /graph/observed-dependencies/:nodeId). A node the OTel layer has *seen*
// (`observed: true`) is one production is live on, so removing or changing it is
// a break. The response carries counts of observed edges — inboundObservedCount
// (callers of the node) and dependencies (the OBSERVED calls it makes) — but no
// request volume and no timestamp, so we surface honest dependent counts and let
// the renderer degrade gracefully. Never fabricate "served N× in 7d." Reads
// INPUT_NEAT_API_URL at call time so tests don't fight the module cache.
export async function fetchObservedBreaks(nodes) {
  const url = apiUrl()
  if (!url || !nodes?.length) return []
  const base = url.replace(/\/+$/, '')
  const breaks = []
  for (const node of nodes) {
    try {
      const res = await fetch(
        base + '/graph/observed-dependencies/' + encodeURIComponent(node.id),
        { headers: apiHeaders() },
      )
      if (!res.ok) continue
      const found = observedBreakFrom(node, await res.json())
      if (found) breaks.push(found)
    } catch {
      // A host hiccup on one node degrades that node to "no observed break," not
      // the whole run — the static findings still stand.
    }
  }
  return breaks
}

// The project's evidence line (evidence-line.md §4, GET /graph/evidence): how many
// production edges the host holds, and `staticOnly` when it holds none. The
// renderer prints it; nothing here counts edges. Returns `{ evidence }` when the
// host answers a well-formed line, `{ evidenceAbsent }` when it refuses because no
// environment resolves (409), and `{}` on anything else. An empty answer is
// "unknown", which the renderer never turns into an all clear or into static-only.
export async function fetchEvidence() {
  const url = apiUrl()
  if (!url) return {}
  try {
    const res = await fetch(url.replace(/\/+$/, '') + '/graph/evidence', { headers: apiHeaders() })
    if (res.status === 409) return { evidenceAbsent: 'environment-required' }
    if (!res.ok) return {}
    const evidence = readEvidenceLine(await res.json())
    return evidence ? { evidence } : {}
  } catch {
    return {}
  }
}

// `{ env?, production?, productionEdges, staticOnly }` when the two counts agree
// (`staticOnly` exactly when there are no production edges), else null. `production`
// is the host's word on whether `env` is the project's production environment; a host
// from before that field leaves it out, and the renderer then treats the count as not
// production.
export function readEvidenceLine(raw) {
  if (!raw || typeof raw !== 'object') return null
  const { env, production, productionEdges, staticOnly } = raw
  if (!Number.isInteger(productionEdges) || productionEdges < 0) return null
  if (typeof staticOnly !== 'boolean' || staticOnly !== (productionEdges === 0)) return null
  if (env !== undefined && typeof env !== 'string') return null
  if (production !== undefined && typeof production !== 'boolean') return null
  return {
    ...(env !== undefined ? { env } : {}),
    ...(production !== undefined ? { production } : {}),
    productionEdges,
    staticOnly,
  }
}
