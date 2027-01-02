import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gateFromCheckouts } from '../src/pr-verdict.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// The pass rule on planted apps, through the whole gate in real Docker (sandbox-qa.md section 5, ADR-348). A harmless
// change to a route that takes any id passes. One that unregisters a route doesn't pass on the page the app gives for
// every address, and one that makes a route answer its error page with a 200 doesn't pass on that page. Opt in with
// NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
const router = (...lines: string[]): string => ["const express = require('express')", 'const router = express.Router()', ...lines, 'module.exports = router', ''].join('\n')
const ORDERS = "router.get('/', (req, res) => res.json({ orders: ['a drill'] }))"
const CART = "router.get('/', (req, res) => res.send('<html><body>Your cart holds a drill</body></html>'))"
const SHELL = "app.get('*', (req, res) => res.send('<html><body>The shop, drawn in the browser at ' + Date.now() + '</body></html>'))"
const server = (last: string): string =>
  [
    "const express = require('express')",
    'const app = express()',
    "app.get('/health', (req, res) => res.json({ ok: true }))",
    "app.use('/users', require('./routes/users'))",
    "app.use('/people', require('./routes/people'))",
    "app.use('/orders', require('./routes/orders'))",
    "app.use('/cart', require('./routes/cart'))",
    last,
    "app.listen(3000, '0.0.0.0')",
    '',
  ].join('\n')
const SPA: Files = {
  'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2' } }),
  '.neat/qa.json': JSON.stringify({ app: { start: 'node server.js', port: 3000 } }),
  'server.js': server(SHELL),
  'routes/users.js': router("router.get('/:id', (req, res) => res.json({ id: req.params.id, name: 'someone' }))"),
  'routes/people.js': router("router.get('/:id', (req, res) => res.send('<html><body>Person ' + req.params.id + '</body></html>'))"),
  'routes/orders.js': router(ORDERS),
  'routes/cart.js': router(CART),
}
// The same app with no page for other addresses, and an error page that answers 200.
const PLAIN: Files = { ...SPA, 'server.js': server("app.use((err, req, res, next) => res.send('<html><body>Sorry, something went wrong</body></html>'))") }

async function routes(app: Files, change: Files) {
  const side = async (files: Files): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-catch-all-e2e-'))
    dirs.push(dir)
    for (const [rel, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
      await fs.writeFile(path.join(dir, rel), body)
    }
    return dir
  }
  const verdict = await gateFromCheckouts({
    baseDir: await side(app), headDir: await side({ ...app, ...change }), gate: { tests: 'none' },
    providers: [sandboxRoutesProvider()], deps: { scanDiff: async () => null },
  })
  const r = verdict.conditions.find((c) => c.name === 'routes')!
  console.log(`  ${r.status}${r.reason ? ` (${r.reason})` : ''}: ${r.detail}`)
  return r
}

describe.runIf(run)('an app that answers 200 where it has nothing to say', () => {
  it.each<[string, Files, string]>([
    ['JSON for any id', SPA, 'routes/users.js'],
    ['a page for any id, beside the page for every address', SPA, 'routes/people.js'],
    ['JSON for any id, with no page for other addresses', PLAIN, 'routes/users.js'],
    ['a page for any id, with no page for other addresses', PLAIN, 'routes/people.js'],
  ])('passes a change that does nothing to a route that gives %s', async (_name, app, file) => {
    const r = await routes(app, { [file]: `${app[file]}// nothing\n` })
    expect(r).toMatchObject({ status: 'pass' })
    expect(r.coverage?.untested).toBeUndefined()
  }, 900_000)

  // The code still declares the route, so only the running app shows that it's gone.
  it.each<[string, string, string]>([
    ['JSON', 'orders', ORDERS],
    ['a page', 'cart', CART],
  ])('never passes a change that leaves a route giving %s unregistered', async (_name, name, line) => {
    const r = await routes(SPA, { [`routes/${name}.js`]: router(`if (process.env.SHOW_${name.toUpperCase()}) {`, line, '}') })
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(r.detail).toContain(`routes/${name}.js`)
    expect(r.detail).toContain(`The app answers GET /${name} as it answers any address`)
  }, 900_000)

  it('never passes a change that makes a JSON route answer the error page with a 200', async () => {
    const r = await routes(PLAIN, { 'routes/orders.js': router("router.get('/', (req, res) => { throw new Error('orders') })") })
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(r.detail).toContain('may be an error page')
  }, 900_000)
})
