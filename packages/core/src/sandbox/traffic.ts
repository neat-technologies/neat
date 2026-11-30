import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

// A repo's recorded traffic, `.neat/traffic.json` (#1777): real requests the app has served,
// kept in the repo so the gate can send them again. The graph cannot stand in for this file.
// It keeps route templates and counts, never a concrete request.

export const TRAFFIC_PATH = '.neat/traffic.json'
export const TRAFFIC_LIMIT = 500
const BODY_LIMIT = 8000

export const RecordedRequestSchema = z
  .object({
    method: z
      .string()
      .regex(/^[A-Za-z]+$/)
      .optional(),
    path: z.string().startsWith('/'),
    headers: z.record(z.string(), z.string()).optional(),
    // Sent as it was recorded.
    body: z.string().max(BODY_LIMIT).optional(),
    // The status seen when the request was recorded. Kept for the reader. The replay compares
    // head against base, both in the sandbox, and never against this.
    status: z.number().int().min(100).max(599).optional(),
  })
  .strict()

export type RecordedRequest = z.infer<typeof RecordedRequestSchema>

export const TrafficSchema = z.object({ requests: z.array(RecordedRequestSchema).max(TRAFFIC_LIMIT) }).strict()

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
