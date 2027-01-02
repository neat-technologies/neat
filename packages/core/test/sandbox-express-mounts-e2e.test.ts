import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph } from '../src/graph.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// Express routers mounted where they are required, read by the real extractor and called in real Docker at the
// path Express serves them (neat#2590). Opt in with NEAT_DOCKER_E2E=1; the image build needs network.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
const router = (body: string, ...more: string[]): string =>
  ["const express = require('express')", 'const router = express.Router()', `router.get('/', (req, res) => { ${body} })`, ...more, ''].join('\n')
const OK = 'res.json({ ok: true })'
const server = (legacy = "'/legacy'"): string =>
  [
    "const express = require('express')",
    'const app = express()',
    'const log = (req, res, next) => next()',
    "const PREFIX = '/legacy'",
    `app.get('/', (req, res) => { ${OK} })`,
    "app.use('/orders', log, require('./routes/orders'))",
    `app.use(${legacy}, require('./routes').legacy)`,
    "app.listen(3000, '0.0.0.0')",
    '',
  ].join('\n')
const WEB: Files = {
  'package.json': JSON.stringify({ name: 'web', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2' } }),
  '.neat/qa.json': JSON.stringify({ app: { start: 'node server.js', port: 3000 } }),
  'server.js': server(),
  'routes/orders.js': router(OK, "router.use('/items', require('./items'))", 'module.exports = router'),
  'routes/items.js': router(OK, 'module.exports = router'),
  'routes/index.js': "module.exports = { legacy: require('./legacy').router }\n",
  // Broken before the change, and never called before its path was read.
  'routes/legacy.js': router("throw new Error('old')", 'module.exports = { router }'),
}

async function side(files: Files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-express-e2e-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.test', ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('add', '-A', '-f')
  git('commit', '-qm', 'files')
  const graph = makeGraph()
  await extractFromDirectory(graph, dir)
  return { dir, graph }
}

async function routes(change: Files) {
  const base = await side(WEB)
  const head = await side({ ...WEB, ...change })
  const r = await sandboxRoutesProvider().run({ baseDir: base.dir, headDir: head.dir, baseGraph: base.graph, headGraph: head.graph, changedPaths: Object.keys(change) })
  console.log(`  ${r.status}${r.reason ? ` (${r.reason})` : ''}: ${r.detail}`)
  return r
}

describe.runIf(run)('Express routers mounted where they are required', () => {
  it('passes a change that does nothing, having called every route, one of them already broken', async () => {
    const r = await routes({ 'routes/orders.js': `${WEB['routes/orders.js']}// nothing\n` })
    expect(r).toMatchObject({ status: 'pass', evidence: { called: 4, skipped: [] } })
    expect(r.detail).toContain('1 error on base and head alike')
  }, 900_000)

  it('fails when one breaks, by the path Express serves it at', async () => {
    const r = await routes({ 'routes/items.js': router("throw new Error('items')", 'module.exports = router') })
    expect(r.status).toBe('fail')
    expect(r.detail).toContain('GET /orders/items')
  }, 900_000)

  it("passes a change that does nothing when one mount path can't be read", async () => {
    const r = await routes({ 'server.js': server('`${PREFIX}`') })
    expect(r.status).toBe('pass')
    // Head's code no longer says where it is, and base's does, so it's called there.
    expect(r.evidence).toMatchObject({ called: 4 })
  }, 900_000)

  it('calls a router at both paths it is mounted at, with one that mounts itself', async () => {
    const r = await routes({
      'server.js': server().replace("app.listen(", "app.use('/v1/orders', require('./routes/orders'))\napp.listen("),
      'routes/orders.js': router(OK, "router.use('/items', require('./items'))", "router.use('/again', router)", 'module.exports = router'),
    })
    expect(r).toMatchObject({ status: 'pass', evidence: { called: 6, skipped: [] } })
  }, 900_000)
})
