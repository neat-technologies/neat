import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MultiDirectedGraph } from 'graphology'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import protobuf from 'protobufjs'
import { NodeType, type GraphEdge, type GraphNode } from '@neat.is/types'
import { DB_ERROR_REDACTED } from '@neat.is/types/redact'
import { buildOtelReceiver, type OtlpTracesRequest } from '../src/otel.js'
import { startOtelGrpcReceiver } from '../src/otel-grpc.js'
import { makeSpanHandler, readErrorEvents } from '../src/ingest.js'
import { makeErrorSpanWriter } from '../src/ingest/error-events.js'
import { saveGraphToDisk } from '../src/persist.js'
import { attachGraphToEventBus, eventBus, EVENT_BUS_CHANNEL } from '../src/events.js'
import { buildApi } from '../src/api.js'
import type { NeatGraph } from '../src/graph.js'

// #2384: a canary value placed in database error text and bound literals goes in
// through every OTLP door and is looked for in every sink, read back from the sink
// itself (otel-ingest.md, §Ingest redacts database error text and statement
// literals before anything is stored). The bodies are real captures
// (fixtures/db-error-canary): Node through @neat.is/otel-node 0.13.8 with no
// database strip, Python under opentelemetry-instrument, Go built with otelc
// v1.3.0, each tripping a Postgres 18 error on the bound value
// `canary-7f3a@example.com`.

const CANARY = 'canary-7f3a'
const FIXTURES = fileURLToPath(new URL('./fixtures/db-error-canary/', import.meta.url))
const PROTO_ROOT = fileURLToPath(new URL('../proto/', import.meta.url))
const TRACE_PROTO = 'opentelemetry/proto/collector/trace/v1/trace_service.proto'

function bodies(): OtlpTracesRequest[] {
  return ['node', 'python', 'go', 'python-grpc', 'python-mysql'].flatMap((l) =>
    readFileSync(path.join(FIXTURES, `${l}.otlp.ndjson`), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as OtlpTracesRequest),
  )
}

// The OTLP/JSON body's hex ids as bytes, for the protobuf and gRPC encoders.
function withByteIds(body: OtlpTracesRequest): unknown {
  return JSON.parse(JSON.stringify(body), (k, v) =>
    (k === 'traceId' || k === 'spanId' || k === 'parentSpanId') && typeof v === 'string'
      ? Buffer.from(v, 'hex')
      : v,
  )
}

let protoType: protobuf.Type | undefined
function encodeProtobuf(body: OtlpTracesRequest): Buffer {
  if (!protoType) {
    const root = new protobuf.Root()
    root.resolvePath = (_o, t) => path.resolve(PROTO_ROOT, t)
    root.loadSync(TRACE_PROTO)
    protoType = root.lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest')
  }
  return Buffer.from(
    protoType.encode(protoType.fromObject(withByteIds(body) as Record<string, unknown>)).finish(),
  )
}

function grpcClient(address: string): {
  Export: (req: unknown, cb: (err: unknown) => void) => void
  close: () => void
} {
  const def = protoLoader.loadSync(TRACE_PROTO, {
    keepCase: false,
    longs: String,
    enums: Number,
    defaults: true,
    oneofs: true,
    includeDirs: [PROTO_ROOT],
  })
  const pkg = grpc.loadPackageDefinition(def) as unknown as {
    opentelemetry: {
      proto: { collector: { trace: { v1: { TraceService: grpc.ServiceClientConstructor } } } }
    }
  }
  return new pkg.opentelemetry.proto.collector.trace.v1.TraceService(
    address,
    grpc.credentials.createInsecure(),
  ) as never
}

type Door = 'http-json' | 'http-protobuf' | 'grpc'

interface Run {
  dir: string
  graph: NeatGraph
  errorsPath: string
  events: string[]
  logs: string[]
}

let dir: string
let events: string[]
let logs: string[]
const onEvent = (e: unknown): void => {
  events.push(JSON.stringify(e))
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ingest-redaction-'))
  events = []
  logs = []
  eventBus.on(EVENT_BUS_CHANNEL, onEvent)
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
  }
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream)
    vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      logs.push(String(chunk))
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest)
    }) as never)
  }
})

afterEach(async () => {
  eventBus.off(EVENT_BUS_CHANNEL, onEvent)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete process.env.NEAT_INGEST_REDACT_DB
  delete process.env.NEAT_INCIDENT_DURABLE_TOKEN
  await fs.rm(dir, { recursive: true, force: true })
})

function newGraph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
}

// Send every captured body through one door, wired the way the daemon wires it
// (watch.ts): over HTTP the error-span writer runs before the reply and the
// handler on the queue; over gRPC the handler writes the incident inline.
async function ingestThrough(door: Door): Promise<Run> {
  const graph = newGraph()
  const errorsPath = path.join(dir, 'errors.ndjson')
  const project = 'default'
  // The daemon re-emits every graph mutation on the bus that /events serves.
  const detach = attachGraphToEventBus(graph, { project })
  try {
    if (door === 'grpc') {
      const onSpan = makeSpanHandler({ graph, errorsPath, project })
      const receiver = await startOtelGrpcReceiver({ onSpan, host: '127.0.0.1', port: 0 })
      const client = grpcClient(receiver.address)
      try {
        for (const body of bodies()) {
          await new Promise<void>((resolve, reject) =>
            client.Export(withByteIds(body), (err) => (err ? reject(err) : resolve())),
          )
        }
      } finally {
        client.close()
        await receiver.stop()
      }
    } else {
      const onSpan = makeSpanHandler({ graph, errorsPath, project, writeErrorEventInline: false })
      const onErrorSpanSync = makeErrorSpanWriter(errorsPath, graph, undefined, project)
      const receiver = await buildOtelReceiver({ onSpan, onErrorSpanSync })
      try {
        for (const body of bodies()) {
          const res =
            door === 'http-json'
              ? await receiver.inject({
                  method: 'POST',
                  url: '/v1/traces',
                  headers: { 'content-type': 'application/json' },
                  payload: JSON.stringify(body),
                })
              : await receiver.inject({
                  method: 'POST',
                  url: '/v1/traces',
                  headers: { 'content-type': 'application/x-protobuf' },
                  payload: encodeProtobuf(body),
                })
          expect(res.statusCode).toBe(200)
        }
        await receiver.flushPending()
      } finally {
        await receiver.close()
      }
    }
  } finally {
    detach()
  }
  return { dir, graph, errorsPath, events, logs }
}

// Every sink, read back from the sink.
async function sinks(run: Run): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  out['graph'] = JSON.stringify(run.graph.export())
  const snapshot = path.join(run.dir, 'graph.json')
  await saveGraphToDisk(run.graph, snapshot)
  out['snapshot file'] = await fs.readFile(snapshot, 'utf8')
  out['ledger file'] = await fs.readFile(run.errorsPath, 'utf8').catch(() => '')
  out['ledger read'] = JSON.stringify(await readErrorEvents(run.errorsPath))
  out['event stream'] = run.events.join('\n')
  out['log lines'] = run.logs.join('\n')
  const api = await buildApi({ graph: run.graph, scanPath: run.dir, errorsPath: run.errorsPath })
  try {
    const rendered: string[] = []
    const get = async (url: string): Promise<void> => {
      const r = await api.inject({ method: 'GET', url })
      rendered.push(`${url} ${r.statusCode} ${r.body}`)
    }
    await get('/incidents')
    await get('/graph')
    const nodes = run.graph.filterNodes(
      (_, a) => a.type === NodeType.ServiceNode || a.type === NodeType.DatabaseNode,
    )
    expect(nodes.length).toBeGreaterThan(0)
    for (const n of nodes) {
      const id = encodeURIComponent(n)
      await get(`/incidents/${id}`)
      await get(`/graph/incident-card/${id}`)
      await get(`/graph/root-cause/${id}`)
    }
    out['REST and MCP renderers'] = rendered.join('\n')
  } finally {
    await api.close()
  }
  return out
}

describe('the canary reaches no sink, through any door (#2384)', () => {
  for (const door of ['http-json', 'http-protobuf', 'grpc'] as const) {
    it(door, async () => {
      const run = await ingestThrough(door)
      const all = await sinks(run)
      for (const [sink, text] of Object.entries(all))
        expect(text.includes(CANARY), `${door}: canary in ${sink}`).toBe(false)

      // What the card needs is still there: the incidents, their class or
      // SQLSTATE, the code locus, and the failing edges' exemplars.
      const incidents = await readErrorEvents(run.errorsPath)
      expect(incidents.length).toBeGreaterThan(0)
      const types = new Set(incidents.map((e) => e.exceptionType))
      for (const t of [
        '22P02',
        'psycopg.errors.InvalidTextRepresentation',
        'psycopg2.errors.InvalidTextRepresentation',
        'sqlalchemy.exc.DataError',
        'asyncpg.exceptions.DataError',
        '*pgconn.PgError',
        'pymysql.err.DataError',
        'MySQLdb.IntegrityError',
      ]) {
        expect(types.has(t), `${door}: kept exceptionType ${t}`).toBe(true)
      }
      expect(all['ledger file']).toContain('/app/app.py')
      expect(all['ledger file']).toContain(DB_ERROR_REDACTED)
      expect(all['graph']).toContain('lastError')
    })
  }

  it('the hosted durable sidecar receives no canary', async () => {
    process.env.NEAT_INCIDENT_DURABLE_TOKEN = 'x'.repeat(40)
    const posted: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: { body?: string }) => {
      posted.push(`${url} ${init.body ?? ''}`)
      return new Response(null, { status: 204 })
    })
    await ingestThrough('http-json')
    expect(posted.filter((p) => p.includes('/incident-append')).length).toBeGreaterThan(0)
    for (const p of posted) expect(p.includes(CANARY), 'canary in a sidecar append').toBe(false)
  })

  it('control: with NEAT_INGEST_REDACT_DB=0 the same sinks do hold the canary', async () => {
    process.env.NEAT_INGEST_REDACT_DB = '0'
    const all = await sinks(await ingestThrough('http-json'))
    for (const sink of [
      'graph',
      'snapshot file',
      'ledger file',
      'ledger read',
      'event stream',
      'REST and MCP renderers',
    ]) {
      expect(all[sink]!.includes(CANARY), `control: canary expected in ${sink}`).toBe(true)
    }
  })
})
