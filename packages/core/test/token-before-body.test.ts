import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import http2 from 'node:http2'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import type { FastifyInstance } from 'fastify'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { buildApi, type BuildApiOptions } from '../src/api.js'
import { buildOtelReceiver, type OtelReceiverApp } from '../src/otel.js'
import { startOtelGrpcReceiver } from '../src/otel-grpc.js'

const REST = 'rest-token-0123456789'
const INGEST = 'ingest-token-0123456789'
const OLD = 'ingest-token-before-that'
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const JSON_TYPE = { 'content-type': 'application/json' }
const BATCH = JSON.stringify({ resourceSpans: [] })

const apps: FastifyInstance[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (apps.length) await apps.pop()!.close()
})

async function listen(app: FastifyInstance): Promise<number> {
  apps.push(app)
  await app.listen({ port: 0, host: '127.0.0.1' })
  return (app.server.address() as AddressInfo).port
}

async function api(opts: Partial<BuildApiOptions> = {}): Promise<number> {
  const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  return listen(await buildApi({ graph, authToken: REST, ...opts }))
}

const receiver = (): Promise<OtelReceiverApp> => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  return buildOtelReceiver({ onSpan: async () => {}, authToken: INGEST, previousAuthToken: { token: OLD, until: Date.now() + 60_000 } })
}

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

/** Sends `body`, or, without one, only headers that declare 3 MB: an answer then means nothing waited for it. */
function send(port: number, path: string, opts: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string | Buffer; agent?: http.Agent } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const declared = opts.body === undefined && !['GET', 'HEAD'].includes(opts.method ?? 'POST')
    const req = http.request(
      { port, host: '127.0.0.1', path, method: opts.method ?? 'POST', agent: opts.agent, headers: { ...opts.headers, ...(declared ? { 'content-length': 3 * 1024 * 1024 } : {}) } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() })
          if (declared) req.destroy()
        })
      },
    )
    req.on('error', reject)
    if (declared) req.flushHeaders()
    else req.end(opts.body)
  })
}

describe('check the token before the body is read', () => {
  it('on the graph routes, at the root and under a project', async () => {
    const port = await api()
    for (const path of ['/snapshot', '/graph/sessions', '/gate/runs', '/recon/external-runs', '/projects/default/snapshot', '/no-such-route']) {
      for (const headers of [JSON_TYPE, { ...JSON_TYPE, 'content-encoding': 'gzip' }, { ...JSON_TYPE, ...bearer('another-token') }]) {
        const res = await send(port, path, { headers })
        expect(res.status, path).toBe(401)
        expect(JSON.parse(res.body)).toEqual({ error: 'unauthorized' })
      }
    }
  })

  it('on the OTLP receiver, whatever the body is encoded as', async () => {
    const port = await listen(await receiver())
    for (const path of ['/v1/traces', '/projects/default/v1/traces']) {
      for (const headers of [JSON_TYPE, { 'content-type': 'application/x-protobuf' }, { ...JSON_TYPE, 'content-encoding': 'gzip' }, { ...JSON_TYPE, 'x-api-key': INGEST }]) {
        expect((await send(port, path, { headers })).status, path).toBe(401)
      }
    }
  })

  it('on the OTLP routes the REST port serves, against the ingest token', async () => {
    const otlp = await receiver()
    apps.push(otlp)
    const port = await api({ otlpReceiver: () => otlp })
    for (const path of ['/v1/traces', '/projects/default/v1/traces']) {
      expect((await send(port, path, { headers: JSON_TYPE })).status).toBe(401)
      expect((await send(port, path, { headers: { ...JSON_TYPE, ...bearer(REST) } })).status).toBe(401)
    }
    for (const token of [INGEST, OLD]) {
      const plain = await send(port, '/v1/traces', { headers: { ...JSON_TYPE, ...bearer(token) }, body: BATCH })
      expect(plain.status).toBe(200)
      expect(JSON.parse(plain.body)).toHaveProperty('partialSuccess')
      expect((await send(port, '/v1/traces', { headers: { ...JSON_TYPE, 'content-encoding': 'gzip', ...bearer(token) }, body: gzipSync(BATCH) })).status).toBe(200)
    }
  })

  it('on a probe path, for any method but a read, on both listeners', async () => {
    const rest = await api()
    const otlp = await listen(await receiver())
    for (const port of [rest, otlp]) {
      for (const probe of ['/health', '/healthz', '/readyz', '/api/config']) {
        for (const path of [probe, `/projects/default${probe}`]) {
          for (const method of ['POST', 'DELETE']) {
            for (const headers of [JSON_TYPE, { ...JSON_TYPE, 'content-encoding': 'gzip' }]) {
              expect((await send(port, path, { method, headers })).status, `${method} ${path}`).toBe(401)
            }
          }
          expect((await send(port, path, { method: 'GET' })).status, path).not.toBe(401)
          expect((await send(port, path, { method: 'HEAD' })).status, path).not.toBe(401)
        }
      }
    }
  })

  it('and says the receiver is starting before the body too', async () => {
    const port = await api({ otlpReceiver: () => undefined })
    const res = await send(port, '/v1/traces', { headers: JSON_TYPE })
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('1')
  })

  it('on the hold routes, by their own secrets', async () => {
    const port = await api()
    for (const path of ['/cpu-hold', '/cpu-hold/helper']) expect((await send(port, path, { headers: JSON_TYPE })).status).toBe(404)
  })
})

describe('check the token before the message is read, over gRPC', () => {
  const EXPORT = '/opentelemetry.proto.collector.trace.v1.TraceService/Export'

  /** Opens the call and sends its headers only, so a status means the receiver didn't wait for the message. */
  const statusOf = (address: string, headers: http2.OutgoingHttpHeaders) =>
    new Promise<string>((resolve, reject) => {
      const session = http2.connect(`http://${address}`)
      session.on('error', reject)
      const call = session.request({ ':method': 'POST', ':path': EXPORT, 'content-type': 'application/grpc', te: 'trailers', ...headers })
      call.on('error', reject)
      call.on('response', (h) => {
        resolve(String(h['grpc-status']))
        session.destroy()
      })
    })

  function exporter(address: string) {
    const protos = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'proto')
    const def = protoLoader.loadSync('opentelemetry/proto/collector/trace/v1/trace_service.proto', { keepCase: true, longs: String, enums: Number, defaults: true, oneofs: true, includeDirs: [protos] })
    const pkg = grpc.loadPackageDefinition(def) as unknown as { opentelemetry: { proto: { collector: { trace: { v1: { TraceService: grpc.ServiceClientConstructor } } } } } }
    const client = new pkg.opentelemetry.proto.collector.trace.v1.TraceService(address, grpc.credentials.createInsecure())
    const large = { resource_spans: [{ scope_spans: [{ spans: [{ trace_id: Buffer.alloc(16, 1), span_id: Buffer.alloc(8, 1), name: 'n'.repeat(3 * 1024 * 1024) }] }] }] }
    return {
      close: () => client.close(),
      send: (token?: string, options: grpc.CallOptions = {}) =>
        new Promise<number>((resolve) => {
          const meta = new grpc.Metadata()
          if (token) meta.set('authorization', `Bearer ${token}`)
          ;(client as unknown as { Export: (req: object, meta: grpc.Metadata, options: grpc.CallOptions, cb: (err: grpc.ServiceError | null) => void) => void }).Export(large, meta, options, (err) => resolve(err ? err.code : grpc.status.OK))
        }),
    }
  }

  it('refuses a call by its metadata, and takes a large batch from a caller with the token', async () => {
    const server = await startOtelGrpcReceiver({ onSpan: async () => {}, host: '127.0.0.1', port: 0, authToken: INGEST })
    const client = exporter(server.address)
    try {
      for (const headers of [{}, bearer('another-token'), { 'grpc-encoding': 'gzip' }, { 'x-api-key': INGEST }]) {
        expect(await statusOf(server.address, headers)).toBe(String(grpc.status.UNAUTHENTICATED))
      }
      expect(await client.send()).toBe(grpc.status.UNAUTHENTICATED)
      expect(await client.send(INGEST)).toBe(grpc.status.OK)
    } finally {
      client.close()
      await server.stop()
    }
  })

  it('takes a batch from anyone when no token is set, or a proxy checks it', async () => {
    for (const opts of [{}, { authToken: INGEST, trustProxy: true }]) {
      const server = await startOtelGrpcReceiver({ onSpan: async () => {}, host: '127.0.0.1', port: 0, ...opts })
      const client = exporter(server.address)
      try {
        expect(await client.send()).toBe(grpc.status.OK)
      } finally {
        client.close()
        await server.stop()
      }
    }
  })
})

describe('what the earlier check leaves as it was', () => {
  it('serves no cross-origin caller: a preflight and a refusal carry no CORS headers', async () => {
    const port = await api()
    const origin = { origin: 'https://app.example' }
    const preflight = await send(port, '/snapshot', { method: 'OPTIONS', headers: { ...origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization' } })
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined()
    const refused = await send(port, '/snapshot', { headers: { ...origin, ...JSON_TYPE } })
    expect(refused.status).toBe(401)
    expect(refused.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('leaves probes open, and reads open but writes closed on a public-read daemon', async () => {
    const gated = await api()
    expect((await send(gated, '/health', { method: 'GET' })).status).toBe(200)
    expect((await send(gated, '/api/config', { method: 'GET' })).status).toBe(200)
    expect((await send(gated, '/graph', { method: 'GET' })).status).toBe(401)
    const open = await api({ publicRead: true })
    expect((await send(open, '/graph', { method: 'GET' })).status).toBe(200)
    expect((await send(open, '/snapshot', { headers: JSON_TYPE })).status).toBe(401)
    // OPTIONS is answered by CORS, before any body.
    expect((await send(open, '/graph', { method: 'OPTIONS', headers: JSON_TYPE })).status).toBeLessThan(500)
    expect((await send(await listen(await receiver()), '/health', { method: 'GET' })).status).toBe(200)
  })

  it('streams events to a caller with the token and to no other', async () => {
    const port = await api()
    expect((await send(port, '/events', { method: 'GET' })).status).toBe(401)
    const type = await new Promise<string | undefined>((resolve, reject) => {
      const req = http.get({ port, host: '127.0.0.1', path: '/events', headers: bearer(REST) }, (res) => {
        resolve(res.headers['content-type'])
        req.destroy()
      })
      req.on('error', reject)
    })
    expect(type).toContain('text/event-stream')
  })

  it('tells a caller with the token what is wrong with the body', async () => {
    const port = await api()
    const headers = { ...JSON_TYPE, ...bearer(REST) }
    expect((await send(port, '/snapshot', { headers, body: '{not json' })).status).toBe(400)
    expect((await send(port, '/snapshot', { headers: { ...headers, 'content-encoding': 'gzip' }, body: gzipSync('{}') })).status).toBe(400)
    expect((await send(port, '/snapshot', { headers: { ...headers, 'content-encoding': 'br' }, body: 'x' })).status).toBe(415)
  })

  it('gives a sender of a large body its 401, and keeps the connection usable', async () => {
    const port = await api()
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    try {
      expect((await send(port, '/snapshot', { headers: JSON_TYPE, body: Buffer.alloc(8 * 1024 * 1024, 32), agent })).status).toBe(401)
      expect((await send(port, '/health', { method: 'GET', agent })).status).toBe(200)
    } finally {
      agent.destroy()
    }
    const viaFetch = await fetch(`http://127.0.0.1:${port}/snapshot`, { method: 'POST', headers: JSON_TYPE, body: Buffer.alloc(8 * 1024 * 1024, 32) })
    expect(viaFetch.status).toBe(401)
  })
})
