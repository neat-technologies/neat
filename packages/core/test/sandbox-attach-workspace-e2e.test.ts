import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph } from '../src/graph.js'
import { runReconOracles } from '../src/sandbox/recon-oracle-run.js'

// A pnpm workspace where only SOME services are traced (neat#2448). The root start runs the web app
// (`pnpm --filter web start`, a plain http server with no preload of its own); a pull request adds NEAT's preload to
// another member, the worker. The sandbox must still attach to the web app and judge it: the three Recon
// oracles pass on real spans, never unknown for want of them. Run through runReconOracles itself, so the
// attach decision, the image builds, the boot and the sink are the real ones. Opt in with
// NEAT_DOCKER_E2E=1; it needs network for the builds.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

// The worker's start as `neat init` writes it for an ES-module member.
const TRACED_WORKER = 'node --import @neat.is/otel-node/register worker.js'

async function workspace(root: string, name: string, workerTraced: boolean): Promise<string> {
  const dir = path.join(root, name, 'mono')
  const w = async (rel: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text)
  }
  await w('package.json', JSON.stringify({ name: 'mono', private: true, packageManager: 'pnpm@9.15.9', scripts: { start: 'pnpm --filter web start' } }, null, 2))
  await w('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n")
  await w('.neat/qa.json', JSON.stringify({ app: { port: 3000, ready: { path: '/api/ping', timeoutSeconds: 120 } }, steps: [{ name: 'ping', request: { method: 'GET', path: '/api/ping' }, expect: { status: 200 } }] }))
  // The web member: a plain http server with no preload of its own (prod's was `next start`; the bug is
  // which member carries the script, not the framework).
  await w('apps/web/package.json', JSON.stringify({ name: 'web', private: true, type: 'module', scripts: { start: 'node server.js' } }, null, 2))
  await w('apps/web/server.js', "import http from 'node:http'\nhttp.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true })) }).listen(3000)\n")
  await w('apps/worker/package.json', JSON.stringify({ name: 'worker', private: true, type: 'module', scripts: { start: workerTraced ? TRACED_WORKER : 'node worker.js' }, dependencies: workerTraced ? { '@neat.is/otel-node': '0.14.1' } : {} }, null, 2))
  await w('apps/worker/worker.js', "setInterval(() => {}, 1000)\n")
  const lock = spawnSync('pnpm', ['install', '--lockfile-only'], { cwd: dir, stdio: 'pipe', timeout: 300_000 })
  expect(lock.status, String(lock.stdout) + String(lock.stderr)).toBe(0)
  return dir
}

async function judge(baseDir: string, headDir: string) {
  const baseGraph = makeGraph()
  const headGraph = makeGraph()
  await extractFromDirectory(baseGraph, baseDir, { source: 'e2e', announce: false })
  await extractFromDirectory(headGraph, headDir, { source: 'e2e', announce: false })
  return runReconOracles({ baseDir, headDir, baseGraph, headGraph, changedPaths: ['apps/worker/package.json'] } as never)
}

describe.skipIf(!run)('a workspace where only some services are traced, in real Docker (neat#2448)', () => {
  for (const sides of [
    { name: 'only head traces the worker (the pull request that adds it)', base: false, head: true },
    { name: 'both sides trace the worker (every pull request after it merges)', base: true, head: true },
  ]) {
    it(`attaches to the web app and judges it when ${sides.name}`, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-attach-ws-'))
      dirs.push(root)
      const base = await workspace(root, 'base', sides.base)
      const head = await workspace(root, 'head', sides.head)
      const r = await judge(base, head)
      for (const name of ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const) {
        expect(r[name], `${name}: ${JSON.stringify(r[name])}`).toMatchObject({ status: 'pass' })
      }
    }, 1_800_000)
  }
})
