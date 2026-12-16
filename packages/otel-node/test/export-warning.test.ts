import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { spawn, execSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { diag } from '@opentelemetry/api'
import { applyNeatEnv } from '../src/env.js'
import { warnOnFirstExportFailure } from '../src/export-warning.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))

beforeAll(() => {
  if (!existsSync(path.join(PKG_ROOT, 'dist', 'index.cjs'))) {
    execSync('npm run build', { cwd: PKG_ROOT, stdio: 'ignore' })
  }
}, 60000)

afterEach(() => diag.disable())

describe('logs and metrics exporters (#1993)', () => {
  it('defaults both to none, since NEAT reads traces only', () => {
    const env: Record<string, string | undefined> = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://h/v1/traces' }
    applyNeatEnv(env, '/')
    expect(env.OTEL_LOGS_EXPORTER).toBe('none')
    expect(env.OTEL_METRICS_EXPORTER).toBe('none')
  })

  it("leaves an app's own choice alone", () => {
    const env: Record<string, string | undefined> = { OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'prometheus' }
    applyNeatEnv(env, '/')
    expect(env.OTEL_LOGS_EXPORTER).toBe('otlp')
    expect(env.OTEL_METRICS_EXPORTER).toBe('prometheus')
  })
})

describe('warnOnFirstExportFailure (#1993)', () => {
  it('warns once, and never echoes a bearer', () => {
    const warn = vi.fn()
    expect(warnOnFirstExportFailure({}, warn)).toBe(true)
    diag.error('export failed: Unauthorized, sent Authorization=Bearer%20secret-value')
    diag.error('export failed again')
    expect(warn).toHaveBeenCalledTimes(1)
    const line = warn.mock.calls[0]![0] as string
    expect(line).toContain('[neat]')
    expect(line).toContain('Unauthorized')
    expect(line).not.toContain('secret-value')
  })

  it("shows the SDK's serialised exception as its name and message, not its stack", () => {
    const warn = vi.fn()
    warnOnFirstExportFailure({}, warn)
    diag.error(JSON.stringify({ name: 'OTLPExporterError', message: 'Unauthorized', stack: 'OTLPExporterError: Unauthorized\n    at x (/a/b.js:1:1)' }))
    const line = warn.mock.calls[0]![0] as string
    expect(line).toContain('OTLPExporterError: Unauthorized')
    expect(line).not.toContain('/a/b.js')
  })

  it('stands aside when the app sets OTEL_LOG_LEVEL', () => {
    const warn = vi.fn()
    expect(warnOnFirstExportFailure({ OTEL_LOG_LEVEL: 'info' }, warn)).toBe(false)
    diag.error('export failed')
    expect(warn).not.toHaveBeenCalled()
  })
})

// The real preload, exporting to a local endpoint that answers `status`.
let sink: Server | undefined
afterEach(() => new Promise<void>((r) => (sink ? sink.close(() => r()) : r())))

async function runAgainst(status: number): Promise<{ output: string; posts: number }> {
  let posts = 0
  sink = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      posts++
      res.statusCode = status
      res.end(status === 200 ? '{}' : '{"error":"invalid bearer"}')
    })
  })
  await new Promise<void>((r) => sink!.listen(0, '127.0.0.1', () => r()))
  const port = (sink.address() as { port: number }).port
  const env: Record<string, string | undefined> = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('OTEL_') || k.startsWith('NEAT_')) delete env[k]
  const child = spawn(process.execPath, ['--import', path.join(PKG_ROOT, 'register.mjs'), path.join(FIXTURES, 'ends-naturally.mjs')], {
    env: {
      ...env,
      OTEL_SERVICE_NAME: 'export-warning-test',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20do-not-print',
    },
  })
  let output = ''
  child.stdout.on('data', (c) => (output += c))
  child.stderr.on('data', (c) => (output += c))
  await new Promise<void>((r) => child.on('close', () => r()))
  return { output, posts }
}

describe('the preload against a live endpoint (#1993)', () => {
  it('prints one [neat] line when the endpoint refuses the token, without the token', async () => {
    const { output, posts } = await runAgainst(401)
    expect(posts).toBeGreaterThan(0)
    expect(output.match(/\[neat\] OpenTelemetry reported an error/g)).toHaveLength(1)
    expect(output).not.toContain('do-not-print')
  }, 30000)

  it('is quiet when the export succeeds, and no longer announces a logs exporter', async () => {
    const { output, posts } = await runAgainst(200)
    expect(posts).toBeGreaterThan(0)
    expect(output).not.toContain('[neat] OpenTelemetry reported an error')
    expect(output).not.toContain('OTEL_LOGS_EXPORTER')
  }, 30000)
})
