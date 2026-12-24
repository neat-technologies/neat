import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { spawn, execSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// sdk-install.md, NEAT's processors attach, or nothing exports (#2376).

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))

beforeAll(() => {
  if (!existsSync(path.join(PKG_ROOT, 'dist', 'index.cjs'))) {
    execSync('npm run build', { cwd: PKG_ROOT, stdio: 'ignore' })
  }
}, 60000)

const servers: Server[] = []
afterEach(async () => {
  while (servers.length) await new Promise<void>((r) => servers.pop()!.close(() => r()))
})

async function run(
  failClosed: boolean | 'strip' | 'noreorder' | 'throwing',
  extra: Record<string, string> = {},
): Promise<{ hits: string[]; bodies: string[]; stderr: string }> {
  const hits: string[] = []
  const bodies: string[] = []
  const s = createServer((req, res) => {
    hits.push(req.url ?? '')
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
  const child = spawn(process.execPath, [path.join(FIXTURES, 'fail-closed.cjs')], {
    env: {
      ...env,
      OTEL_SERVICE_NAME: 'fail-closed-test',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
      OTEL_BSP_SCHEDULE_DELAY: '50',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      FAIL_CLOSED: typeof failClosed === 'string' ? failClosed : failClosed ? '1' : '0',
      ...extra,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr!.on('data', (d) => (stderr += d))
  await new Promise((r) => child.on('exit', r))
  // Give a late request time to land.
  await new Promise((r) => setTimeout(r, 200))
  return { hits, bodies, stderr }
}

describe('fail closed when NEAT processors cannot attach', () => {
  it('exports when the processors attach (control)', async () => {
    const { hits } = await run(false)
    expect(hits).toContain('/v1/traces')
  }, 20000)

  it('sends no OTLP request, and warns once, when they cannot', async () => {
    const { hits, stderr } = await run(true)
    expect(hits).toEqual([])
    // One line (the error's own text also starts with [neat]).
    expect(stderr.trim().split('\n')).toHaveLength(1)
    expect(stderr).toContain('did not attach to the started TracerProvider')
  }, 20000)

  // Merge of #2378 and #2383: the strip, DB-error paths included, is one of
  // the processors the fail-closed check confirms before anything exports.
  it('sends no OTLP request when only the privacy strip fails to attach', async () => {
    const { hits, stderr } = await run('strip', { FIRST_SPAN_DB_ERROR: '1' })
    expect(hits).toEqual([])
    expect(stderr).toContain('the privacy strip did not attach')
    expect(stderr.trim().split('\n')).toHaveLength(1)
  }, 20000)

  it('redacts a database error on the first span exported after startup', async () => {
    const { hits, bodies } = await run(false, { FIRST_SPAN_DB_ERROR: '1' })
    expect(hits).toContain('/v1/traces')
    const all = bodies.join('\n')
    expect(all).toContain('22P02')
    expect(all).toContain('database error text redacted')
    expect(all).not.toContain('CANARY-5521')
  }, 20000)

  // The strip attaches but can't go ahead of the exporter: on NEAT's own SDK
  // that fails closed too, since its database-error work runs in onEnd.
  it("sends no OTLP request when the strip can't be placed ahead of the exporter on NEAT's own SDK", async () => {
    const { hits, stderr } = await run('noreorder', { FIRST_SPAN_DB_ERROR: '1' })
    expect(hits).toEqual([])
    expect(stderr.trim().split('\n')).toHaveLength(1)
    expect(stderr).toContain('could not be placed ahead of the exporter, so tracing is off')
  }, 20000)
})

// The app registered its own provider and exporter before the preload. NEAT
// leaves it exporting exactly as it would without NEAT, and warns once.
describe('a strip that throws on one span', () => {
  it('drops that span, keeps the app running, and exports the rest', async () => {
    const { hits, bodies, stderr } = await run('throwing')
    expect(stderr).not.toContain('APP SAW THROW')
    expect(hits).toContain('/v1/traces')
    const all = bodies.join('\n')
    expect(all).toContain('work-0')
    expect(all).not.toContain('"boom"')
    expect(all).not.toContain('CANARY-9913')
  }, 20000)
})

describe("an app's own provider registered before the preload", () => {
  async function sink(): Promise<{ url: string; bodies: string[] }> {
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
    return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}/v1/traces`, bodies }
  }
  const spanCount = (bodies: string[]) => (bodies.join('\n').match(/"spanId"/g) ?? []).length

  async function runApp(withPreload: boolean) {
    const app = await sink()
    const neat = await sink()
    const env: Record<string, string | undefined> = { ...process.env }
    for (const k of Object.keys(env)) if (k.startsWith('OTEL_') || k.startsWith('NEAT_')) delete env[k]
    const args = ['--require', path.join(FIXTURES, 'app-own-provider.cjs')]
    if (withPreload) args.push('--require', path.join(PKG_ROOT, 'register.cjs'))
    args.push(path.join(FIXTURES, 'app-own-spans.cjs'))
    const child = spawn(process.execPath, args, {
      env: { ...env, APP_SINK: app.url, OTEL_SERVICE_NAME: 'app-own', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: neat.url },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr!.on('data', (d) => (stderr += d))
    await new Promise((r) => child.on('exit', r))
    await new Promise((r) => setTimeout(r, 200))
    return { appSpans: spanCount(app.bodies), neatRequests: neat.bodies.length, stderr }
  }

  it('keeps exporting the same spans to the app\'s sink, with one warning', async () => {
    const without = await runApp(false)
    const withNeat = await runApp(true)
    expect(without.appSpans).toBe(5)
    expect(withNeat.appSpans).toBe(without.appSpans)
    expect(withNeat.stderr.trim().split('\n')).toHaveLength(1)
    expect(withNeat.stderr).toContain("the app's own TracerProvider was registered before the preload")
  }, 30000)
})
