import { promises as fs } from 'node:fs'
import path from 'node:path'
import { TrafficSchema, type RecordedRequest } from '@neat.is/types'

// A repo's recorded traffic, `.neat/traffic.json` (#1777): real requests the app has served,
// kept in the repo so the gate can send them again. The graph cannot stand in for this file.
// It keeps route templates and counts, never a concrete request.

export const TRAFFIC_PATH = '.neat/traffic.json'
export { RecordedRequestSchema, TrafficSchema, TRAFFIC_LIMIT, type RecordedRequest } from '@neat.is/types'

export type TrafficResult = { ok: true; requests: RecordedRequest[] } | { ok: false; reason: string }

/** Read the recorded traffic from a checkout. A missing file is no traffic; a malformed one is an error. */
export async function readTraffic(dir: string): Promise<TrafficResult> {
  let raw: string
  try {
    raw = await fs.readFile(path.join(dir, TRAFFIC_PATH), 'utf8')
  } catch {
    return { ok: true, requests: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `${TRAFFIC_PATH} is not valid JSON` }
  }
  const result = TrafficSchema.safeParse(parsed)
  if (!result.success) return { ok: false, reason: `${TRAFFIC_PATH} does not match the expected shape` }
  return { ok: true, requests: result.data.requests }
}
