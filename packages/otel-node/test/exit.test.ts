import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { spawn, execSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// #1353 — a process that exits on its own must still export its spans, and a
// hung exporter must not hold it open past the bounded flush.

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

async function listen(handler: Parameters<typeof createServer>[0]): Promise<number> {
  const s = createServer(handler)
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  return (s.address() as { port: number }).port
}

function runShort(
  otlpPort: number,
  targetPort: number,
  fixture = 'short.cjs',
): Promise<{ code: number | null; ms: number; out: string }> {
  const t0 = Date.now()
  const child = spawn(process.execPath, ['--require', path.join(PKG_ROOT, 'register.cjs'), path.join(FIXTURES, fixture)], {
    env: {
      ...process.env,
      FIXTURE_TARGET: `http://127.0.0.1:${targetPort}/x`,
      OTEL_SERVICE_NAME: 'short-script',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${otlpPort}/projects/p/v1/traces`,
      OTEL_TRACES_EXPORTER: '',
      // Far longer than the script lives, so only the exit flush can export.
      OTEL_BSP_SCHEDULE_DELAY: '60000',
      OTEL_EXPORTER_OTLP_TIMEOUT: '30000',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let out = ''
  child.stdout!.on('data', (d) => (out += String(d)))
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, ms: Date.now() - t0, out })))
}

describe('flush on exit (#1353)', () => {
  it('a script that exits on its own exports its spans', async () => {
    const hits: string[] = []
    const otlp = await listen((req, res) => {
      hits.push(req.url ?? '')
      req.resume()
      req.on('end', () => res.end('{}'))
    })
    const target = await listen((_req, res) => res.end('ok'))
    const { code } = await runShort(otlp, target)
    expect(code).toBe(0)
    expect(hits).toContain('/projects/p/v1/traces')
  }, 30000)

  it('a hung exporter does not hold the process open past the bounded flush', async () => {
    // Accepts the export and never answers.
    const otlp = await listen((req) => req.resume())
    const target = await listen((_req, res) => res.end('ok'))
    const { ms } = await runShort(otlp, target)
    expect(ms).toBeLessThan(8000)
  }, 30000)

  it("lets an app's own beforeExit cleanup finish", async () => {
    const otlp = await listen((req, res) => {
      req.resume()
      req.on('end', () => res.end('{}'))
    })
    const target = await listen((_req, res) => res.end('ok'))
    const { code, out } = await runShort(otlp, target, 'cleanup.cjs')
    expect(code).toBe(0)
    expect(out).toContain('app-cleanup-done')
  }, 30000)

  // neat#2676: apps that handle SIGTERM themselves. The script is written under a path of its own, so the one written
  // as Next.js's start-server is recognised as Next's server and the others are not.
  const APP = `'use strict'
const mode = process.env.FIXTURE_MODE
let server
if (mode === 'once-slow') {
  process.once('SIGTERM', () => {
    setTimeout(() => { process.stdout.write('cleanup-done\\n'); server.close(); process.exitCode = 4 }, 3000)
  })
} else {
  process.on('SIGTERM', () => {
    server.close(() => {
      if (mode === 'exitcode') { process.exitCode = 5; process.exit() }
      else process.exit(Number(process.env.FIXTURE_EXIT_CODE || 0))
    })
  })
}
require(process.env.FIXTURE_REGISTER)
const http = require('node:http')
server = http.createServer((_req, res) => res.end('ok'))
server.listen(0, '127.0.0.1', () => {
  http.get(process.env.FIXTURE_TARGET, (res) => { res.resume(); res.on('end', () => process.stdout.write('ready\\n')) })
})
`
  async function appAt(rel: string): Promise<string> {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const dir = await mkdtemp(path.join(tmpdir(), 'neat-2676-'))
    const file = path.join(dir, rel)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, APP)
    return file
  }
  const NEXT_SERVER = 'node_modules/next/dist/server/lib/start-server.js'

  function runSignalled(
    script: string,
    otlpPort: number,
    targetPort: number,
    opts: { mode?: string; exitCode?: number; secondSignalAfterMs?: number } = {},
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number; out: string }> {
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        FIXTURE_REGISTER: path.join(PKG_ROOT, 'register.cjs'),
        FIXTURE_TARGET: `http://127.0.0.1:${targetPort}/x`,
        FIXTURE_MODE: opts.mode ?? 'exit',
        FIXTURE_EXIT_CODE: String(opts.exitCode ?? 0),
        OTEL_SERVICE_NAME: 'signalled-app',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${otlpPort}/projects/p/v1/traces`,
        OTEL_TRACES_EXPORTER: '',
        OTEL_BSP_SCHEDULE_DELAY: '60000',
        OTEL_EXPORTER_OTLP_TIMEOUT: '30000',
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let t0 = 0
    let out = ''
    child.stdout!.on('data', (d) => {
      out += String(d)
      if (out.includes('ready') && t0 === 0) {
        t0 = Date.now()
        child.kill('SIGTERM')
        if (opts.secondSignalAfterMs !== undefined) setTimeout(() => child.kill('SIGTERM'), opts.secondSignalAfterMs)
      }
    })
    return new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, ms: Date.now() - t0, out })))
  }

  const answering = async (hits: string[]) =>
    listen((req, res) => {
      hits.push(req.url ?? '')
      req.resume()
      req.on('end', () => res.end('{}'))
    })

  it("Next.js's server, which exits from its own SIGTERM handler, still sends its spans and keeps its exit code (neat#2676)", async () => {
    const hits: string[] = []
    const otlp = await answering(hits)
    const target = await listen((_req, res) => res.end('ok'))
    const next = await appAt(NEXT_SERVER)
    expect((await runSignalled(next, otlp, target)).code).toBe(0)
    expect(hits).toContain('/projects/p/v1/traces')
    expect((await runSignalled(next, otlp, target, { exitCode: 3 })).code).toBe(3)
    // process.exitCode set before a bare process.exit() is kept.
    expect((await runSignalled(next, otlp, target, { mode: 'exitcode' })).code).toBe(5)
  }, 30000)

  it('a hung export holds Next\'s exit only up to the flush limit, and a second signal ends it at once (neat#2676)', async () => {
    const otlp = await listen((req) => req.resume())
    const target = await listen((_req, res) => res.end('ok'))
    const next = await appAt(NEXT_SERVER)
    const bounded = await runSignalled(next, otlp, target)
    expect(bounded.code).toBe(0)
    expect(bounded.ms).toBeLessThan(5000)
    const twice = await runSignalled(next, otlp, target, { secondSignalAfterMs: 200 })
    expect(twice.code).toBe(0)
    expect(twice.ms).toBeLessThan(1500)
  }, 30000)

  it("any other app's process.exit is Node's own: it exits at once, with its code (neat#2676)", async () => {
    const otlp = await listen((req) => req.resume())
    const target = await listen((_req, res) => res.end('ok'))
    const app = await appAt('app.js')
    const r = await runSignalled(app, otlp, target, { exitCode: 7 })
    expect(r.code).toBe(7)
    expect(r.ms).toBeLessThan(1500)
    expect((await runSignalled(app, otlp, target, { mode: 'exitcode' })).code).toBe(5)
  }, 30000)

  it('an app that handles SIGTERM with process.once gets the time it needs to clean up (neat#2676)', async () => {
    const hits: string[] = []
    const otlp = await answering(hits)
    const target = await listen((_req, res) => res.end('ok'))
    const app = await appAt('app.js')
    const r = await runSignalled(app, otlp, target, { mode: 'once-slow' })
    expect(r.out).toContain('cleanup-done')
    expect(r.signal).toBeNull()
    expect(r.code).toBe(4)
    expect(r.ms).toBeGreaterThanOrEqual(2900)
  }, 30000)
})
