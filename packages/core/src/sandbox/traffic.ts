import { TrafficSchema, type RecordedRequest } from '@neat.is/types'
import { readRepoJson } from './repo-json.js'

// A repo's recorded traffic, `.neat/traffic.json` (#1777): real requests the app has served,
// kept in the repo so the gate can send them again. The graph cannot stand in for this file.
// It keeps route templates and counts, never a concrete request.

export const TRAFFIC_PATH = '.neat/traffic.json'
export { RecordedRequestSchema, TrafficSchema, TRAFFIC_LIMIT, type RecordedRequest } from '@neat.is/types'

export type TrafficResult = { ok: true; requests: RecordedRequest[] } | { ok: false; reason: string }

/** Read the recorded traffic from a checkout. A missing file is no traffic; a malformed one is an error. */
export async function readTraffic(dir: string): Promise<TrafficResult> {
  const read = await readRepoJson(dir, TRAFFIC_PATH, TrafficSchema)
  if (!read.found) return { ok: true, requests: [] }
  return read.ok ? { ok: true, requests: read.value.requests } : { ok: false, reason: read.reason }
}
