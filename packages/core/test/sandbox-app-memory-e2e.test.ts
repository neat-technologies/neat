import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withSandboxedApp } from '../src/sandbox/app.js'
import { appMemoryMb, DEFAULT_LIMITS, spawnExec } from '../src/sandbox/docker.js'

// The app's memory in real Docker: the limit it gets, and what Docker says when only a child process is killed.
// Opt in with NEAT_DOCKER_E2E=1.

const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(() => Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true }))))

async function app(server: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-app-memory-e2e-'))
  dirs.push(dir)
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', scripts: { start: 'node server.js' } }))
  await fs.writeFile(path.join(dir, 'server.js'), server)
  return dir
}

describe.skipIf(!run)("the app's memory in real Docker", () => {
  it('is the limit the container runs under', async () => {
    // Answers 200 only when its own limit is the one asked about.
    const dir = await app(`
      const limit = require('fs').readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim()
      require('http').createServer((q, r) => { r.statusCode = q.url === '/' || q.url === '/' + limit ? 200 : 404; r.end() }).listen(process.env.PORT)
    `)
    const bytes = (await appMemoryMb(spawnExec)) * 1024 * 1024
    const ran = await withSandboxedApp(dir, { exec: spawnExec, limits: DEFAULT_LIMITS }, (a) => a.call([{ method: 'GET', path: `/${bytes}` }, { method: 'GET', path: '/1' }]))
    expect(ran).toMatchObject({ ok: true, value: [200, 404] })
  }, 600_000)

  it('is named when only a child process is killed and the app exits 1', async () => {
    const dir = await app(`
      const eat = 'const a = []; for (;;) a.push(Buffer.alloc(16 << 20, 1))'
      require('child_process').spawn('node', ['-e', eat]).on('exit', () => process.exit(1))
    `)
    const ran = await withSandboxedApp(dir, { exec: spawnExec, limits: { ...DEFAULT_LIMITS, memoryMb: 256 } }, async () => null)
    expect(ran).toMatchObject({ ok: false, failure: 'out-of-memory', detail: expect.stringContaining('ran out of the 256 MB') })
  }, 600_000)
})
