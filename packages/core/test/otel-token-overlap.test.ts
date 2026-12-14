import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { mountBearerAuth, readAuthEnv, readPreviousOtelToken } from '../src/auth.js'
import { buildOtelReceiver } from '../src/otel.js'
import { startOtelGrpcReceiver, type OtelGrpcReceiver } from '../src/otel-grpc.js'

// neat-infra#457: rotating the ingest token with an overlap window. The OTLP receiver accepts the
// previous token until a set time, then only the new one, so an exporter still holding the old token
// doesn't drop spans while its own deploy picks up the new value. The REST token has no such window.

const NEW = 'otel-new-token-457'
const OLD = 'otel-old-token-457'
const UNTIL = Date.parse('2026-12-14T12:00:00Z')
const bearer = (t: string) => ({ authorization: `Bearer ${t}` })

const apps: FastifyInstance[] = []
let grpcReceiver: OtelGrpcReceiver | undefined
afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
  if (grpcReceiver) await grpcReceiver.stop()
  grpcReceiver = undefined
})

async function gated(now: () => number, previous?: { token: string; until: number }) {
  const app = Fastify({ logger: false })
  apps.push(app)
  mountBearerAuth(app, { token: NEW, ...(previous ? { previous } : {}), now })
  app.post('/v1/traces', async () => ({ ok: true }))
  await app.ready()
  return async (token: string) => (await app.inject({ method: 'POST', url: '/v1/traces', headers: bearer(token) })).statusCode
}

describe('the bearer check with a previous token', () => {
  it('accepts both tokens inside the window and only the new one from its end', async () => {
    let clock = UNTIL - 60_000
    const status = await gated(() => clock, { token: OLD, until: UNTIL })
    expect(await status(NEW)).toBe(200)
    expect(await status(OLD)).toBe(200)
    expect(await status('otel-some-other-token')).toBe(401)
    clock = UNTIL - 1
    expect(await status(OLD)).toBe(200)
    // The window is closed at its end, not a moment after.
    clock = UNTIL
    expect(await status(OLD)).toBe(401)
    expect(await status(NEW)).toBe(200)
    clock = UNTIL + 86_400_000
    expect(await status(OLD)).toBe(401)
  })

  it('has no previous token unless it is given one with a usable expiry', async () => {
    const none = await gated(() => UNTIL - 1)
    expect(await none(OLD)).toBe(401)
    for (const until of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const status = await gated(() => UNTIL - 1, { token: OLD, until })
      expect(await status(OLD)).toBe(401)
      expect(await status(NEW)).toBe(200)
    }
    // An empty previous token never opens the door to an empty bearer.
    const empty = await gated(() => UNTIL - 1, { token: '', until: UNTIL })
    expect(await empty('')).toBe(401)
  })
})

describe('readPreviousOtelToken', () => {
  const env = (over: Record<string, string | undefined> = {}) => ({ NEAT_OTEL_TOKEN: NEW, NEAT_OTEL_TOKEN_PREVIOUS: OLD, NEAT_OTEL_TOKEN_PREVIOUS_UNTIL: '2026-12-14T12:00:00Z', ...over })

  it('reads the previous token and its expiry', () => {
    expect(readPreviousOtelToken(env())).toEqual({ token: OLD, until: UNTIL })
    expect(readPreviousOtelToken(env({ NEAT_OTEL_TOKEN_PREVIOUS_UNTIL: '2026-12-14T13:00:00+01:00' }))).toEqual({ token: OLD, until: UNTIL })
    expect(readPreviousOtelToken(env({ NEAT_OTEL_TOKEN_PREVIOUS_UNTIL: '2026-12-14T12:00:00.000Z' }))).toEqual({ token: OLD, until: UNTIL })
    expect(readAuthEnv(env())).toMatchObject({ otelToken: NEW, otelTokenPrevious: { token: OLD, until: UNTIL } })
  })

  it('fails closed: no expiry, an unreadable one or no current token means no previous token', () => {
    expect(readPreviousOtelToken(env({ NEAT_OTEL_TOKEN_PREVIOUS_UNTIL: undefined }))).toBeUndefined()
    // A time with no offset would be read in the daemon's own zone, so it is not taken.
    for (const bad of ['', 'tomorrow', '2026-12-14', '2026-12-14T12:00:00', '1797249600', '2026-13-45T99:00:00Z']) {
      expect(readPreviousOtelToken(env({ NEAT_OTEL_TOKEN_PREVIOUS_UNTIL: bad }))).toBeUndefined()
    }
    expect(readPreviousOtelToken(env({ NEAT_OTEL_TOKEN_PREVIOUS: '' }))).toBeUndefined()
    expect(readPreviousOtelToken(env({ NEAT_OTEL_TOKEN: undefined }))).toBeUndefined()
    expect(readAuthEnv({ NEAT_AUTH_TOKEN: 'rest' }).otelTokenPrevious).toBeUndefined()
  })

  it('never gives the REST token a previous one', () => {
    // NEAT_OTEL_TOKEN unset: ingest falls back to the REST token, and that has no overlap window.
    const read = readAuthEnv({ NEAT_AUTH_TOKEN: 'rest', NEAT_OTEL_TOKEN_PREVIOUS: OLD, NEAT_OTEL_TOKEN_PREVIOUS_UNTIL: '2026-12-14T12:00:00Z' })
    expect(read).toMatchObject({ authToken: 'rest', otelToken: 'rest', otelTokenPrevious: undefined })
  })
})

describe('the OTLP receivers', () => {
  it('HTTP: takes spans on the previous token while its window is open, and warns on neither', async () => {
    const open = await buildOtelReceiver({ onSpan: async () => {}, authToken: NEW, previousAuthToken: { token: OLD, until: Date.now() + 60_000 } })
    const closed = await buildOtelReceiver({ onSpan: async () => {}, authToken: NEW, previousAuthToken: { token: OLD, until: Date.now() - 1 } })
    apps.push(open, closed)
    const post = (app: FastifyInstance, token: string) => app.inject({ method: 'POST', url: '/v1/traces', headers: { ...bearer(token), 'content-type': 'application/json' }, payload: { resourceSpans: [] } })
    expect((await post(open, OLD)).statusCode).toBe(200)
    expect((await post(open, NEW)).statusCode).toBe(200)
    expect((await post(closed, OLD)).statusCode).toBe(401)
    expect((await post(closed, NEW)).statusCode).toBe(200)
  })

  it('gRPC: the same window on the authorization metadata', async () => {
    let clock = UNTIL - 1
    grpcReceiver = await startOtelGrpcReceiver({ onSpan: () => {}, port: 0, authToken: NEW, previousAuthToken: { token: OLD, until: UNTIL }, now: () => clock })
    const here = path.dirname(fileURLToPath(import.meta.url))
    const def = protoLoader.loadSync('opentelemetry/proto/collector/trace/v1/trace_service.proto', {
      keepCase: true, longs: String, enums: Number, defaults: true, oneofs: true, includeDirs: [path.resolve(here, '..', 'proto')],
    })
    const pkg = grpc.loadPackageDefinition(def) as unknown as { opentelemetry: { proto: { collector: { trace: { v1: { TraceService: grpc.ServiceClientConstructor } } } } } }
    const client = new pkg.opentelemetry.proto.collector.trace.v1.TraceService(grpcReceiver.address, grpc.credentials.createInsecure())
    const send = (token: string) => new Promise<number>((resolve) => {
      const meta = new grpc.Metadata()
      meta.set('authorization', `Bearer ${token}`)
      ;(client as unknown as { Export: (req: object, meta: grpc.Metadata, cb: (err: grpc.ServiceError | null) => void) => void }).Export({ resource_spans: [] }, meta, (err) => resolve(err ? err.code : grpc.status.OK))
    })
    try {
      expect(await send(NEW)).toBe(grpc.status.OK)
      expect(await send(OLD)).toBe(grpc.status.OK)
      expect(await send('nope')).toBe(grpc.status.UNAUTHENTICATED)
      clock = UNTIL
      expect(await send(OLD)).toBe(grpc.status.UNAUTHENTICATED)
      expect(await send(NEW)).toBe(grpc.status.OK)
    } finally {
      client.close()
    }
  })
})
