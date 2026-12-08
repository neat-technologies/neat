// SSE handler for the frontend-facing event stream (ADR-051 #1).
// Subscribes to the bus in events.ts, filters by project, writes
// `event: <type>\ndata: <json>\n\n` frames to the client. An initial
// `:open\n\n` comment goes out at the handshake so EventSource opens
// right away instead of waiting on the first event or heartbeat.
//
// Backpressure: per-connection queue cap of 1000 outstanding writes; once
// hit, the connection is dropped with `event: error data: { reason:
// 'backpressure' }` per ADR-051 #8. Heartbeat: comment line every 30s
// keeps proxies from idle-timing out (ADR-051 #3).

import type { FastifyReply, FastifyRequest } from 'fastify'
import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'
import { ErrorEventSchema, IncidentEventPayloadSchema, incidentKindOf } from '@neat.is/types'
import { FindingEventPayloadSchema, type FindingEventPayload } from '@neat.is/types'
import { findingEventId } from './findings-ledger.js'
import {
  EVENT_BUS_CHANNEL,
  eventBus,
  type NeatEventEnvelope,
} from './events.js'

export const SSE_HEARTBEAT_MS = 30_000
export const SSE_BACKPRESSURE_CAP = 1000

export interface HandleSseOptions {
  project: string
  heartbeatMs?: number
  backpressureCap?: number
  incidentOnly?: boolean
  incidentReplay?: z.infer<typeof IncidentTriggerSchema>[]
}

export const INCIDENT_TRIGGER_STREAM_SCOPE = 'incident-only-v1'
const IncidentTriggerSchema = IncidentEventPayloadSchema.extend({
  incidentId: z.string().regex(/^[A-Za-z0-9:_-]{1,100}$/),
  affectedNode: z.string().min(1).max(512),
  service: z.string().min(1).max(256),
  at: z.string().datetime(),
})

const MAX_REPLAY_BYTES = 16 * 1024 * 1024
const MAX_REPLAY_EVENTS = 10_000

function isExtractionFailure(row: Record<string, unknown>): boolean {
  const keys = Object.keys(row)
  return keys.every(key => ['source', 'producer', 'file', 'error', 'stack', 'ts'].includes(key))
    && typeof row.producer === 'string' && typeof row.file === 'string'
    && typeof row.error === 'string' && typeof row.ts === 'string'
    && (row.stack === undefined || typeof row.stack === 'string')
    && !Number.isNaN(Date.parse(row.ts))
}

/** Read the append-ordered incident ledger before opening a hosted stream.
 * Any corruption, missing cursor, or oversized ledger fails closed. The
 * source-bearing ErrorEvents are decoded only inside the daemon.
 */
export function loadIncidentReplay(errorsPath: string, cursor?: string): z.infer<typeof IncidentTriggerSchema>[] {
  if (cursor !== undefined && !/^[A-Za-z0-9:_-]{1,100}$/.test(cursor)) throw new Error('incident replay unavailable')
  try {
    if (statSync(errorsPath).size > MAX_REPLAY_BYTES) throw new Error('incident replay unavailable')
    const raw = readFileSync(errorsPath, 'utf8')
    if (raw && !raw.endsWith('\n')) throw new Error('incident replay unavailable')
    const seen = new Map<string, string>()
    const events: z.infer<typeof IncidentTriggerSchema>[] = []
    for (const line of raw.split('\n')) {
      if (!line) continue
      if (events.length >= MAX_REPLAY_EVENTS) throw new Error('incident replay unavailable')
      const row: unknown = JSON.parse(line)
      if (row !== null && typeof row === 'object' && !Array.isArray(row)
        && 'source' in row && row.source === 'extract') {
        if (!isExtractionFailure(row as Record<string, unknown>)) throw new Error('incident replay unavailable')
        continue
      }
      const event = ErrorEventSchema.parse(row)
      const trigger = IncidentTriggerSchema.parse({incidentId:event.id,affectedNode:event.affectedNode,
        service:event.service,incidentKind:incidentKindOf(event),at:event.timestamp})
      const prior = seen.get(trigger.incidentId), encoded = JSON.stringify(trigger)
      if (prior !== undefined) {
        if (prior !== encoded) throw new Error('incident replay unavailable')
        continue
      }
      seen.set(trigger.incidentId, encoded)
      events.push(trigger)
    }
    if (cursor === undefined) return events
    const at = events.findIndex(event => event.incidentId === cursor)
    if (at < 0) throw new Error('incident replay unavailable')
    return events.slice(at + 1)
  } catch { throw new Error('incident replay unavailable') }
}

// The SSE wire rules every stream here shares (ADR-051): the stream headers,
// the `:open` comment, the backpressure cap, the heartbeat, and teardown when
// either side closes. Each stream keeps its own scope headers, replay and frames.
interface SseConnection {
  dropped(): boolean
  // Send one frame under the backpressure cap. Past the cap it sends one final
  // error frame and drops the connection.
  write(frame: string): void
}

// Set the stream headers (and the stream's own scope headers), flush them, and
// open the body.
function openSseStream(reply: FastifyReply, scopeHeaders: [string, string][]): void {
  reply.raw.setHeader('Content-Type', 'text/event-stream')
  reply.raw.setHeader('Cache-Control', 'no-cache, no-transform')
  reply.raw.setHeader('Connection', 'keep-alive')
  reply.raw.setHeader('X-Accel-Buffering', 'no')
  for (const [name, value] of scopeHeaders) reply.raw.setHeader(name, value)
  reply.raw.flushHeaders?.()

  // Flushing headers leaves the response body empty, so the browser's
  // EventSource stays in CONNECTING (readyState 0) until the first body byte
  // lands — which, on a quiet graph, is the first real event or the 30s
  // heartbeat, whichever comes first. Write a comment line right away so the
  // stream opens at the handshake and EventSource fires onopen immediately.
  // A colon-prefixed comment is a no-op per the SSE spec (clients ignore it,
  // same as the heartbeat), so it sits outside the locked ADR-051 taxonomy.
  // Written raw, bypassing the backpressure accounting below, exactly like
  // the heartbeat does.
  reply.raw.write(':open\n\n')
}

// Subscribe `onEnvelope` to the event bus for this connection, start the
// heartbeat, and tear both down when the request or the reply closes. Call it
// after any replay frames are written.
function runSseConnection(
  req: FastifyRequest,
  reply: FastifyReply,
  heartbeatMs: number,
  backpressureCap: number,
  onEnvelope: (envelope: NeatEventEnvelope, connection: SseConnection) => void,
): void {
  let pending = 0
  let dropped = false

  const closeConnection = (): void => {
    if (dropped) return
    dropped = true
    eventBus.off(EVENT_BUS_CHANNEL, listener)
    clearInterval(heartbeat)
    if (!reply.raw.writableEnded) reply.raw.end()
  }

  const connection: SseConnection = {
    dropped: () => dropped,
    write: (frame: string): void => {
      if (dropped) return
      if (pending >= backpressureCap) {
        // Past the cap — emit one final error frame and drop. Don't try to
        // gracefully drain; a slow consumer that's already 1000 frames behind
        // is not going to catch up.
        const errFrame = `event: error\ndata: ${JSON.stringify({ reason: 'backpressure' })}\n\n`
        reply.raw.write(errFrame)
        closeConnection()
        return
      }
      pending++
      reply.raw.write(frame, () => {
        pending = Math.max(0, pending - 1)
      })
    },
  }

  const listener = (envelope: NeatEventEnvelope): void => onEnvelope(envelope, connection)

  eventBus.on(EVENT_BUS_CHANNEL, listener)

  const heartbeat = setInterval(() => {
    if (dropped) return
    reply.raw.write(':heartbeat\n\n')
  }, heartbeatMs)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  req.raw.on('close', closeConnection)
  reply.raw.on('close', closeConnection)
  reply.raw.on('error', closeConnection)
}

export function handleSse(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: HandleSseOptions,
): void {
  const heartbeatMs = opts.heartbeatMs ?? SSE_HEARTBEAT_MS
  const backpressureCap = opts.backpressureCap ?? SSE_BACKPRESSURE_CAP

  const scopeHeaders: [string, string][] = []
  if (opts.incidentOnly) {
    scopeHeaders.push(['X-NEAT-Event-Scope', INCIDENT_TRIGGER_STREAM_SCOPE])
    scopeHeaders.push(['X-NEAT-Project', opts.project])
    if (opts.incidentReplay) scopeHeaders.push(['X-NEAT-Replay-Complete', '1'])
  }
  openSseStream(reply, scopeHeaders)
  for (const trigger of opts.incidentReplay ?? []) {
    reply.raw.write(`id: ${trigger.incidentId}\nevent: incident\ndata: ${JSON.stringify(trigger)}\n\n`)
  }

  runSseConnection(req, reply, heartbeatMs, backpressureCap, (envelope, connection) => {
    if (envelope.project !== opts.project) return
    if (opts.incidentOnly) {
      if (envelope.type !== 'incident') return
      const trigger = IncidentTriggerSchema.safeParse(envelope.payload)
      if (!trigger.success) return
      connection.write(`id: ${trigger.data.incidentId}\nevent: incident\ndata: ${JSON.stringify(trigger.data)}\n\n`)
      return
    }
    connection.write(`event: ${envelope.type}\ndata: ${JSON.stringify(envelope.payload)}\n\n`)
  })
}

// The finding trigger stream (ADR-279, docs/contracts/finding-triggers.md §6).
// It sits beside the incident trigger stream and shares nothing with it but the
// wire rules: its own scope header, its own frames, its own replay from
// findings.ndjson. An `incident` never appears here, and the incident stream
// (handleSse with incidentOnly) drops every type but `incident`, so a `finding`
// never appears there.
export const FINDING_TRIGGER_STREAM_SCOPE = 'finding-only-v1'

export interface HandleFindingTriggersOptions {
  project: string
  /** The ledger rows to send before any live one, already cut at the cursor. */
  replay: FindingEventPayload[]
  heartbeatMs?: number
  backpressureCap?: number
}

function findingFrame(row: FindingEventPayload): string {
  return `id: ${findingEventId(row)}\nevent: finding\ndata: ${JSON.stringify(row)}\n\n`
}

export function handleFindingTriggers(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: HandleFindingTriggersOptions,
): void {
  const heartbeatMs = opts.heartbeatMs ?? SSE_HEARTBEAT_MS
  const backpressureCap = opts.backpressureCap ?? SSE_BACKPRESSURE_CAP

  openSseStream(reply, [
    ['X-NEAT-Event-Scope', FINDING_TRIGGER_STREAM_SCOPE],
    ['X-NEAT-Project', opts.project],
    ['X-NEAT-Replay-Complete', '1'],
  ])
  for (const row of opts.replay) reply.raw.write(findingFrame(row))

  runSseConnection(req, reply, heartbeatMs, backpressureCap, (envelope, connection) => {
    if (connection.dropped() || envelope.project !== opts.project || envelope.type !== 'finding') return
    // Strict: a payload with a field outside the row's list is not forwarded.
    const row = FindingEventPayloadSchema.safeParse(envelope.payload)
    if (!row.success) return
    connection.write(findingFrame(row.data))
  })
}
