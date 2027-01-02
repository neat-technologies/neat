import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootFailureReason, withSandboxedApp } from '../src/sandbox/app.js'
import { DEFAULT_LIMITS, spawnExec } from '../src/sandbox/docker.js'

// Apps that can't start for a reason of the sandbox's or of their own (neat#2457), run for real.
// Opt in with NEAT_DOCKER_E2E=1; it needs network for the builds.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
const json = (v: unknown): string => JSON.stringify(v)

/** A committed checkout holding `files`. */
async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ci-e2e-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.test', ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('add', '-A', '-f')
  git('commit', '-qm', 'files')
  return dir
}

describe.skipIf(!run)('whose side a boot that failed is, in the real sandbox', () => {
  const reasonFor = async (files: Files) => {
    const r = await withSandboxedApp(await checkout({ '.neat/qa.json': json({ app: { ready: { timeoutSeconds: 8 } } }), ...files }), { exec: spawnExec, limits: DEFAULT_LIMITS }, async () => 'up')
    if (r.ok) return 'ready'
    console.log(`  ${bootFailureReason(r.failure)}: ${r.detail}`)
    return bootFailureReason(r.failure)
  }
  const image = (js: string): Files => ({ Dockerfile: 'FROM node:22-slim\nRUN mkdir /data\nCOPY app.js /app.js\nEXPOSE 3000\nCMD ["node", "/app.js"]\n', 'app.js': js })

  it("is NEAT's when the user it forced can't write what the image's own user can", async () => {
    expect(await reasonFor(image("require('node:fs').writeFileSync('/data/db', 'x')\nrequire('node:http').createServer((q, s) => s.end('ok')).listen(3000)\n"))).toBe('sandbox-unavailable')
  }, 300_000)

  it("stays the repo's when the app exits for a reason of its own", async () => {
    expect(await reasonFor(image("throw new Error('no config')\n"))).toBe('service-exited')
  }, 300_000)

  it("stays the repo's when its start script isn't executable, which root couldn't run either", async () => {
    for (const start of ['ENTRYPOINT ["./start.sh"]', 'CMD ./start.sh']) {
      expect(await reasonFor({ Dockerfile: `FROM node:22-slim\nWORKDIR /app\nCOPY start.sh .\nEXPOSE 3000\n${start}\n`, 'start.sh': '#!/bin/sh\nexec node -e 1\n' }), start).toBe('service-exited')
    }
  }, 300_000)

  it("is NEAT's when the app listens on a port nothing declared", async () => {
    const files = { 'package.json': json({ name: 'port', engines: { node: '22.x' }, scripts: { start: 'node app.js' } }), 'app.js': "require('node:http').createServer((q, s) => s.end('ok')).listen(8080)\n" }
    expect(await reasonFor(files)).toBe('sandbox-unavailable')
  }, 300_000)
})
