import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { spawn, execSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// neat#2687: the Next.js entry starts the SDK from one bundled file (dist/lean.cjs) instead of @opentelemetry/sdk-node
// and every instrumentation package. It must give the same instrumentations, and the same spans.

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))
const req = createRequire(path.join(PKG_ROOT, 'package.json'))

beforeAll(() => {
  if (!existsSync(path.join(PKG_ROOT, 'dist', 'lean.cjs'))) execSync('npm run build', { cwd: PKG_ROOT, stdio: 'ignore' })
}, 120000)

const names = (list: unknown): string[] => (list as Array<{ instrumentationName: string }>).map((i) => i.instrumentationName).sort()

function withEnv<T>(vars: Record<string, string | undefined>, f: () => T): T {
  const before: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return f()
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

describe('the lean start (neat#2687)', () => {
  const lean = req('./dist/lean.cjs') as { leanInstrumentations: () => unknown[]; INSTRUMENTATIONS: Record<string, unknown> }
  const auto = req('@opentelemetry/auto-instrumentations-node') as { getNodeAutoInstrumentations: () => unknown[] }

  it('gives the same instrumentations as getNodeAutoInstrumentations, by default and under each env switch', () => {
    const cases: Array<Record<string, string | undefined>> = [
      { OTEL_NODE_ENABLED_INSTRUMENTATIONS: undefined, OTEL_NODE_DISABLED_INSTRUMENTATIONS: undefined },
      { OTEL_NODE_ENABLED_INSTRUMENTATIONS: 'http,pg,fs', OTEL_NODE_DISABLED_INSTRUMENTATIONS: undefined },
      { OTEL_NODE_ENABLED_INSTRUMENTATIONS: undefined, OTEL_NODE_DISABLED_INSTRUMENTATIONS: 'net,dns' },
    ]
    for (const env of cases) {
      const [a, b] = withEnv(env, () => [names(lean.leanInstrumentations()), names(auto.getNodeAutoInstrumentations())])
      expect(a).toEqual(b)
      expect(a.length).toBeGreaterThan(0)
    }
  })

  it('bundles every instrumentation auto-instrumentations ships, so an upgrade cannot drop one', () => {
    const all = withEnv({ OTEL_NODE_ENABLED_INSTRUMENTATIONS: undefined, OTEL_NODE_DISABLED_INSTRUMENTATIONS: undefined }, () => names(auto.getNodeAutoInstrumentations()))
    for (const n of all) expect(Object.keys(lean.INSTRUMENTATIONS)).toContain(n)
  })

  const servers: Server[] = []
  afterEach(async () => {
    while (servers.length) await new Promise<void>((r) => servers.pop()!.close(() => r()))
  })
  const listen = async (handler: Parameters<typeof createServer>[0]): Promise<number> => {
    const s = createServer(handler)
    servers.push(s)
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
    return (s.address() as { port: number }).port
  }

  it('registerNeat exports spans with the service name, and loads neither sdk-node nor the instrumentation packages', async () => {
    const bodies: Buffer[] = []
    const otlp = await listen((r, res) => {
      const chunks: Buffer[] = []
      r.on('data', (c) => chunks.push(c))
      r.on('end', () => {
        bodies.push(Buffer.concat(chunks))
        res.end('{}')
      })
    })
    const target = await listen((_r, res) => res.end('ok'))
    const child = spawn(process.execPath, [path.join(FIXTURES, 'lean-next.cjs')], {
      env: {
        ...process.env,
        FIXTURE_TARGET: `http://127.0.0.1:${target}/x`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${otlp}/projects/p/v1/traces`,
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
        OTEL_TRACES_EXPORTER: '',
        OTEL_SERVICE_NAME: '',
        OTEL_BSP_SCHEDULE_DELAY: '100',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout!.on('data', (d) => (out += String(d)))
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
    expect(code).toBe(0)
    const loaded = JSON.parse(out.trim().split('\n').at(-1)!) as { sdkNode: boolean; autoInstrumentations: boolean; lean: boolean }
    expect(loaded).toMatchObject({ sdkNode: false, autoInstrumentations: false, lean: true })
    const sent = bodies.map((b) => b.toString('utf8')).join('\n')
    expect(sent).toContain('"lean-app"')
    expect(sent).toMatch(/"kind":\s*3/) // the outgoing call, a CLIENT span from the bundled http instrumentation
  }, 30000)

  it("sends a request's spans before the platform pauses, through the lean entry (#2667)", async () => {
    const bodies: string[] = []
    const otlp = await listen((r, res) => {
      const chunks: Buffer[] = []
      r.on('data', (c) => chunks.push(c))
      r.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'))
        res.end('{}')
      })
    })
    const child = spawn(process.execPath, [path.join(FIXTURES, 'lean-pause.cjs')], {
      env: {
        ...process.env,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${otlp}/projects/p/v1/traces`,
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
        OTEL_TRACES_EXPORTER: '',
        OTEL_SERVICE_NAME: '',
        // A minute: only the pause flush can send within the fixture's 2.5 s.
        OTEL_BSP_SCHEDULE_DELAY: '60000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout!.on('data', (d) => (out += String(d)))
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
    expect(code).toBe(0)
    const seen = JSON.parse(out.trim().split('\n').at(-1)!) as { asked: number; released: number; lean: boolean }
    expect(seen.lean).toBe(true)
    expect(seen.asked).toBeGreaterThanOrEqual(1)
    expect(seen.released).toBe(seen.asked)
    const sent = bodies.join('\n')
    expect(sent).toContain('"lean-pause"')
    expect(sent).toMatch(/"kind":\s*2/) // the request's SERVER span, sent by the pause flush
  }, 30000)
})
