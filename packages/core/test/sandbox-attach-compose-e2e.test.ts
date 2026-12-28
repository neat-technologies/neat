import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph } from '../src/graph.js'
import { runReconOracles } from '../src/sandbox/recon-oracle-run.js'
import { planImage } from '../src/sandbox/runtime.js'

// A compose topology whose root service loads its own otel-node from its start (neat#2448). The sandbox
// attaches its own beside it either way. With a current copy the run is judged on routed spans and passes;
// with one older than 0.13.12 the requests can't be told apart, so the oracles are unknown, never a pass. Run through runReconOracles itself, so
// the compose plan, the attach decision and the boot are the real ones. Opt in with NEAT_DOCKER_E2E=1.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

async function app(root: string, side: string, ownVersion: string, node: string): Promise<string> {
  const dir = path.join(root, side, 'shop')
  await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
  // The start as `neat init` writes it for an ES-module app.
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', private: true, type: 'module', engines: { node }, scripts: { start: 'node --import @neat.is/otel-node/register server.js' }, dependencies: { express: '4.21.2', '@neat.is/otel-node': ownVersion } }, null, 2))
  await fs.writeFile(path.join(dir, 'server.js'), "import express from 'express'\nconst app = express()\napp.get('/orders/:id', (req, res) => res.json({ id: req.params.id }))\napp.listen(3000)\n")
  await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\n  shop:\n    build: .\n    ports:\n      - "3000:3000"\n')
  await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ app: { port: 3000, ready: { path: '/orders/1', timeoutSeconds: 120 } }, steps: [{ name: 'order', request: { method: 'GET', path: '/orders/7' }, expect: { status: 200 } }] }))
  const lock = spawnSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'pipe', timeout: 300_000 })
  expect(lock.status, String(lock.stderr)).toBe(0)
  return dir
}

describe.skipIf(!run)('a compose root service that loads its own otel-node, in real Docker (neat#2448)', () => {
  const judge = async (ownVersion: string, node = '26') => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-attach-compose-'))
    dirs.push(root)
    const baseDir = await app(root, 'base', ownVersion, node)
    const headDir = await app(root, 'head', ownVersion, node)
    expect(JSON.stringify(await planImage(headDir))).toContain(`FROM node:${node}-slim`)
    const baseGraph = makeGraph()
    const headGraph = makeGraph()
    await extractFromDirectory(baseGraph, baseDir, { source: 'e2e', announce: false })
    await extractFromDirectory(headGraph, headDir, { source: 'e2e', announce: false })
    return runReconOracles({ baseDir, headDir, baseGraph, headGraph, changedPaths: [] } as never)
  }

  // Node 26's image keeps /home/node to its owner; 22's doesn't.
  it.each(['26', '22'])('attaches beside its own 0.14.1 on Node %s and judges it on routed spans: all three pass', async (node) => {
    const r = await judge('0.14.1', node)
    for (const name of ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const) {
      expect(r[name], `${name}: ${JSON.stringify(r[name])}`).toMatchObject({ status: 'pass' })
    }
    expect(JSON.stringify(r['recon-errors'])).toMatch(/head saw [1-9]\d* server spans? \([1-9]\d* with a route\)/)
  }, 1_800_000)

  it('attaches beside its own 0.13.10, whose requests then carry no route or call site: unknown, never a pass', async () => {
    const r = await judge('0.13.10')
    for (const name of ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const) {
      expect(r[name], `${name}: ${JSON.stringify(r[name])}`).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
      expect(r[name].detail).toContain('update it to 0.14 or later')
    }
  }, 1_800_000)
})
