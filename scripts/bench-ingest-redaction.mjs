#!/usr/bin/env node
// Ingest cost of the database redaction (otel-ingest.md, #2384), through the
// real OTLP HTTP receiver: each request is a batch the size a BatchSpanProcessor
// exports, sent with inject() so the timing covers body parse (JSON) or
// protobuf decode, parseOtlpRequest and the reply. The span handler is a no-op,
// so graph mutation is not in the number.
//
//   npm run build --workspace @neat.is/core
//   node --expose-gc scripts/bench-ingest-redaction.mjs --redact=off|on \
//     [--encoding=json|protobuf] [--profile=realistic|hostile] [--seconds=30] [--batch=512]
//
// Run one mode per process so RSS compares cleanly. Prints one JSON line.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=')
    return [k, v ?? 'true']
  }),
)
const redact = args.redact ?? 'on'
const encoding = args.encoding ?? 'json'
const profile = args.profile ?? 'realistic'
const seconds = Number(args.seconds ?? 30)
const batch = Number(args.batch ?? 512)
process.env.NEAT_INGEST_REDACT_DB = redact === 'off' ? '0' : '1'

const { buildOtelReceiver } = await import(path.join(here, '../packages/core/dist/index.js'))

// A deterministic generator, so every run sends the same bytes.
let seed = 0x2384
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
const hex = (n) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('')
const s = (key, v) => ({ key, value: { stringValue: v } })
const i = (key, v) => ({ key, value: { intValue: String(v) } })

const HOSTILE = profile === 'hostile'
const COLUMNS = ['id', 'email', 'name', 'created_at', 'updated_at', 'status', 'plan', 'org_id', 'country', 'last_login']

function statement() {
  if (HOSTILE) {
    // An ORM batch insert with inlined values: about 8 KB.
    const rows = Array.from({ length: 80 }, (_, r) => `(${r}, 'user${r}@example.com', 'Name ${r}', 'active', ${Math.floor(rand() * 1e6)})`)
    return `INSERT INTO users (id, email, name, status, org_id) VALUES ${rows.join(', ')}`
  }
  // A typical ORM select, about 250 characters, parameterised.
  const cols = COLUMNS.slice(0, 6 + Math.floor(rand() * 4)).map((c) => `"users"."${c}"`)
  return `SELECT ${cols.join(', ')} FROM "users" WHERE "users"."org_id" = $1 AND "users"."status" = $2 ORDER BY "users"."created_at" DESC LIMIT 50`
}

function stack(message, frames) {
  const lines = [`PostgresError: ${message}`]
  for (let f = 0; f < frames; f++) lines.push(`    at fn${f} (/app/node_modules/pkg${f % 7}/lib/file${f}.js:${100 + f}:${10 + (f % 30)})`)
  return lines.join('\n')
}

function span(traceId, parent, kind) {
  const start = 1_766_000_000_000_000_000n + BigInt(Math.floor(rand() * 1e12))
  const base = {
    traceId,
    spanId: hex(16),
    ...(parent ? { parentSpanId: parent } : {}),
    startTimeUnixNano: String(start),
    endTimeUnixNano: String(start + BigInt(Math.floor(rand() * 5e7))),
    kind,
    status: { code: 0 },
  }
  return base
}

function makeBatch() {
  const spans = []
  while (spans.length < batch) {
    const traceId = hex(32)
    const server = span(traceId, undefined, 2)
    server.name = 'GET /api/users/:id'
    server.attributes = [s('http.request.method', 'GET'), s('http.route', '/api/users/:id'), s('url.path', `/api/users/${Math.floor(rand() * 1e5)}`), i('http.response.status_code', 200), s('server.address', 'api.internal'), i('server.port', 8080), s('user_agent.original', 'Mozilla/5.0 (X11; Linux x86_64)'), s('network.protocol.version', '1.1')]
    spans.push(server)
    const dbCalls = 1 + Math.floor(rand() * 2)
    for (let d = 0; d < dbCalls && spans.length < batch; d++) {
      const db = span(traceId, server.spanId, 3)
      db.name = 'SELECT shop.users'
      db.attributes = [s('db.system', 'postgresql'), s('db.namespace', 'shop'), s('db.statement', statement()), s('server.address', 'db.internal'), i('server.port', 5432), s('db.operation.name', 'SELECT')]
      // About 3% of database calls fail on a bound value; the hostile profile, all.
      if (HOSTILE || rand() < 0.03) {
        const message = `invalid input syntax for type integer: "user${Math.floor(rand() * 1e6)}@example.com"`
        db.status = { code: 2, message }
        db.events = [{ name: 'exception', timeUnixNano: db.endTimeUnixNano, attributes: [s('exception.type', '22P02'), s('exception.message', message), s('exception.stacktrace', stack(HOSTILE ? message.repeat(40) : message, HOSTILE ? 400 : 12))] }]
        server.status = { code: 2, message }
        server.events = [{ name: 'exception', timeUnixNano: server.endTimeUnixNano, attributes: [s('exception.type', '22P02'), s('exception.message', message), s('exception.stacktrace', stack(message, HOSTILE ? 400 : 14))] }]
      }
      spans.push(db)
    }
    if (spans.length < batch && rand() < 0.5) {
      const out = span(traceId, server.spanId, 3)
      out.name = 'POST'
      out.attributes = [s('http.request.method', 'POST'), s('url.full', 'http://billing.internal:8081/charge'), i('http.response.status_code', 200), s('server.address', 'billing.internal'), i('server.port', 8081)]
      spans.push(out)
    }
    if (spans.length < batch && rand() < 0.3) {
      const internal = span(traceId, server.spanId, 1)
      internal.name = 'render'
      internal.attributes = [s('code.function', 'render'), s('code.filepath', '/app/src/view.js'), i('code.lineno', 42)]
      spans.push(internal)
    }
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: [s('service.name', 'api'), s('deployment.environment.name', 'production'), s('telemetry.sdk.language', 'nodejs')] },
        scopeSpans: [{ scope: { name: '@opentelemetry/instrumentation-http' }, spans }],
      },
    ],
  }
}

let encode = (body) => JSON.stringify(body)
if (encoding === 'protobuf') {
  const root = new protobuf.Root()
  root.resolvePath = (_o, t) => path.resolve(here, '../packages/core/proto', t)
  root.loadSync('opentelemetry/proto/collector/trace/v1/trace_service.proto')
  const T = root.lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest')
  const bytes = (k, v) => ((k === 'traceId' || k === 'spanId' || k === 'parentSpanId') && typeof v === 'string' ? Buffer.from(v, 'hex') : v)
  encode = (body) => Buffer.from(T.encode(T.fromObject(JSON.parse(JSON.stringify(body), bytes))).finish())
}

// A pool of distinct batches, encoded up front so generation is not timed.
const POOL = 40
const payloads = Array.from({ length: POOL }, () => encode(makeBatch()))
const bytesPerRequest = payloads.reduce((n, p) => n + Buffer.byteLength(p), 0) / POOL
const contentType = encoding === 'protobuf' ? 'application/x-protobuf' : 'application/json'

const receiver = await buildOtelReceiver({ onSpan: () => {} })
const send = async (payload) => {
  const res = await receiver.inject({ method: 'POST', url: '/v1/traces', headers: { 'content-type': contentType }, payload })
  if (res.statusCode !== 200) throw new Error(`status ${res.statusCode}: ${res.body.slice(0, 200)}`)
}

// Warm up, then measure.
for (let w = 0; w < POOL; w++) await send(payloads[w])
await receiver.flushPending()
globalThis.gc?.()
const rssBefore = process.memoryUsage().rss
const heapBefore = process.memoryUsage().heapUsed

const times = []
const until = performance.now() + seconds * 1000
let n = 0
let rssPeak = rssBefore
const t0 = performance.now()
while (performance.now() < until) {
  const start = performance.now()
  await send(payloads[n % POOL])
  times.push(performance.now() - start)
  n++
  if (n % 20 === 0) {
    await receiver.flushPending()
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss)
  }
}
await receiver.flushPending()
const elapsed = (performance.now() - t0) / 1000
globalThis.gc?.()
const mem = process.memoryUsage()
times.sort((a, b) => a - b)
const pct = (p) => times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))]
await receiver.close()

console.log(
  JSON.stringify({
    redact,
    encoding,
    profile,
    batch,
    requests: n,
    kbPerRequest: Math.round(bytesPerRequest / 1024),
    spansPerSec: Math.round((n * batch) / elapsed),
    p50ms: +pct(50).toFixed(2),
    p99ms: +pct(99).toFixed(2),
    rssStartMb: +(rssBefore / 2 ** 20).toFixed(1),
    rssPeakMb: +(rssPeak / 2 ** 20).toFixed(1),
    rssEndMb: +(mem.rss / 2 ** 20).toFixed(1),
    heapGrowthMbAfterGc: +((mem.heapUsed - heapBefore) / 2 ** 20).toFixed(1),
  }),
)
