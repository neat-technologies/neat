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

async function run(failClosed: boolean): Promise<{ hits: string[]; stderr: string }> {
  const hits: string[] = []
  const s = createServer((req, res) => {
    hits.push(req.url ?? '')
    req.resume()
    req.on('end', () => res.end('{}'))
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
      FAIL_CLOSED: failClosed ? '1' : '0',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr!.on('data', (d) => (stderr += d))
  await new Promise((r) => child.on('exit', r))
  // Give a late request time to land.
  await new Promise((r) => setTimeout(r, 200))
  return { hits, stderr }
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
    expect(stderr).toContain('could not resolve a TracerProvider')
  }, 20000)
})
