import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import http2 from 'node:http2'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import * as grpc from '@grpc/grpc-js'
import { MultiDirectedGraph } from 'graphology'
import { readDaemonRecord } from '../src/daemon.js'
import type { NeatGraph } from '../src/graph.js'
import { startWatch } from '../src/watch.js'

// `neat watch` takes spans under the same token rule as the daemon: NEAT_OTEL_TOKEN, else NEAT_AUTH_TOKEN.

const AUTH = 'watch-token-0123456789'
const INGEST = 'watch-ingest-0123456789'
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const cleanup: Array<() => Promise<unknown>> = []

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

async function watch(env: { NEAT_AUTH_TOKEN?: string; NEAT_OTEL_TOKEN?: string }) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-watch-token-')))
  cleanup.push(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '0.0.0' }))
  for (const key of ['NEAT_AUTH_TOKEN', 'NEAT_OTEL_TOKEN'] as const) vi.stubEnv(key, env[key] ?? '')
  vi.stubEnv('NEAT_AUTH_PROXY', '')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const out = path.join(dir, 'neat-out')
  const grpcPort = await freePort()
  const handle = await startWatch(new MultiDirectedGraph({ allowSelfLoops: false }) as unknown as NeatGraph, {
    scanPath: dir,
    outPath: path.join(out, 'graph.json'),
    errorsPath: path.join(out, 'errors.ndjson'),
    staleEventsPath: path.join(out, 'stale.ndjson'),
    host: '127.0.0.1',
    port: 0,
    otelPort: 0,
    otelGrpc: true,
    otelGrpcPort: grpcPort,
  })
  cleanup.push(handle.stop)
  const { ports } = (await readDaemonRecord(dir))!
  return {
    http: async (headers: Record<string, string> = {}) =>
      (await fetch(`http://127.0.0.1:${ports.otlp}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"resourceSpans":[]}' })).status,
    // An empty message: five bytes of framing and nothing after them.
    grpc: (headers: Record<string, string> = {}) =>
      new Promise<number>((resolve, reject) => {
        const session = http2.connect(`http://127.0.0.1:${grpcPort}`)
        const call = session.request({ ':method': 'POST', ':path': '/opentelemetry.proto.collector.trace.v1.TraceService/Export', 'content-type': 'application/grpc', te: 'trailers', ...headers })
        const status = (h: http2.IncomingHttpHeaders) => {
          if (h['grpc-status'] === undefined) return
          resolve(Number(h['grpc-status']))
          session.destroy()
        }
        session.on('error', reject)
        call.on('error', reject)
        call.on('response', status)
        call.on('trailers', status)
        call.resume()
        call.end(Buffer.alloc(5))
      }),
  }
}

describe("neat watch's OTLP receivers", () => {
  it('ask for NEAT_AUTH_TOKEN when it is set', async () => {
    const w = await watch({ NEAT_AUTH_TOKEN: AUTH })
    expect([await w.http(), await w.http(bearer(AUTH))]).toEqual([401, 200])
    expect([await w.grpc(), await w.grpc(bearer(AUTH))]).toEqual([grpc.status.UNAUTHENTICATED, grpc.status.OK])
  }, 60_000)

  it('ask for NEAT_OTEL_TOKEN instead when there is one', async () => {
    const w = await watch({ NEAT_AUTH_TOKEN: AUTH, NEAT_OTEL_TOKEN: INGEST })
    expect([await w.http(bearer(AUTH)), await w.http(bearer(INGEST))]).toEqual([401, 200])
    expect([await w.grpc(bearer(AUTH)), await w.grpc(bearer(INGEST))]).toEqual([grpc.status.UNAUTHENTICATED, grpc.status.OK])
  }, 60_000)

  it('take spans from anyone on this machine when no token is set', async () => {
    const w = await watch({})
    expect(await w.http()).toBe(200)
    expect(await w.grpc()).toBe(grpc.status.OK)
  }, 60_000)
})
