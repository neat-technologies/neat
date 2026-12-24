import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// otel-ingest.md, NEAT's Node preload redacts database error text before
// export (#2370, review of #2383): a gRPC server handler's database error
// reaches the caller as status details. A real grpc-js server and client in
// one process, under the preload, exporting to a local sink.

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))
const servers: Server[] = []
afterEach(async () => {
  while (servers.length) await new Promise<void>((r) => servers.pop()!.close(() => r()))
})

interface Span {
  kind: number
  status?: { code?: number; message?: string }
  attributes?: Array<{ key: string; value: Record<string, unknown> }>
}

async function run(extra: Record<string, string> = {}, fixture = 'grpc-db-error.cjs'): Promise<{ body: string; spans: Span[] }> {
  const bodies: string[] = []
  const s = createServer((req, res) => {
    const c: Buffer[] = []
    req.on('data', (d: Buffer) => c.push(d))
    req.on('end', () => {
      bodies.push(Buffer.concat(c).toString())
      res.end('{}')
    })
  })
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const port = (s.address() as { port: number }).port
  const env: Record<string, string | undefined> = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('OTEL_') || k.startsWith('NEAT_')) delete env[k]
  const child = spawn(process.execPath, ['--require', path.join(PKG_ROOT, 'register.cjs'), path.join(FIXTURES, fixture)], {
    env: {
      ...env,
      OTEL_SERVICE_NAME: 'grpc-db-error',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_BSP_SCHEDULE_DELAY: '50',
      ...extra,
    },
    stdio: 'ignore',
  })
  await new Promise((r) => child.on('exit', r))
  await new Promise((r) => setTimeout(r, 200))
  const spans: Span[] = []
  for (const b of bodies) {
    for (const rs of JSON.parse(b).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) spans.push(...(ss.spans ?? []))
  }
  return { body: bodies.join('\n'), spans }
}

const attr = (s: Span, k: string) => {
  const v = s.attributes?.find((a) => a.key === k)?.value
  return v ? Object.values(v)[0] : undefined
}

describe('a gRPC handler failing with a database error', () => {
  it('exports 2 UNKNOWN on the client span, and nothing of the value anywhere', async () => {
    const { body, spans } = await run()
    expect(body).not.toContain('CANARY-5521')
    // OTLP kind 3 is CLIENT.
    const client = spans.find((s) => s.kind === 3 && attr(s, 'rpc.system') === 'grpc')!
    expect(client).toBeDefined()
    expect(String(attr(client, 'rpc.grpc.status_code'))).toBe('2')
    expect(client.status?.message ?? '').toMatch(/^(2 UNKNOWN)?$/)
    expect(attr(client, 'grpc.error_message')).toBe('2 UNKNOWN')
  }, 30000)

  it('exports the code name for a Mongo-style numeric code the handler threw', async () => {
    const { body, spans } = await run({ GRPC_FIXTURE_CODE: '5' })
    expect(body).not.toContain('CANARY-5521')
    const client = spans.find((s) => s.kind === 3 && attr(s, 'rpc.system') === 'grpc')!
    expect(attr(client, 'grpc.error_message')).toBe('5 NOT_FOUND')
  }, 30000)
})

// The same rule on instrumentation-grpc 0.223 (the SDK 2.x line), for details
// the app wrote rather than a database error, from a handler that throws and
// one that calls back with the error (#2387).
describe('a gRPC handler failing with app-written details', () => {
  for (const [label, THROW] of [['throws', '1'], ['calls back with an error', '0']] as const) {
    it(`exports 2 UNKNOWN on the client span, and no canary, when the handler ${label}`, async () => {
      const { body, spans } = await run({ THROW }, 'grpc-fail.cjs')
      const client = spans.find((s) => s.kind === 3 && attr(s, 'rpc.system') === 'grpc')!
      expect(client).toBeDefined()
      expect(attr(client, 'grpc.error_message')).toBe('2 UNKNOWN')
      expect(body.split('CANARY-7731').length - 1).toBe(0)
    }, 30000)
  }
})
