import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { changedPathsBetween } from '../src/pr-verdict.js'
import { runUiReplay, UI_FLOWS_DIR } from '../src/sandbox/ui-replay-run.js'
import { DEFAULT_LIMITS, spawnExec } from '../src/sandbox/docker.js'
import { buildUiDriverImage, dockerUiDriver, type UiDriver } from '../src/sandbox/ui-run.js'
import { NO_FLOW_REACHED } from '../src/sandbox/ui-replay-select.js'

// Recorded UI flows end to end (recon-ui-flows.md §4b): a small Express app booted for base and
// head, its flows replayed in the pinned browser image. Opt in with NEAT_DOCKER_E2E=1, since it
// pulls the browser image and installs from npm; it skips without Docker.

// vitest.setup.ts points HOME at a sandbox; the docker CLI's config is the real user's.
process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0

const screen = (title: string, body = '') => `<html lang="en"><title>${title}</title><h1>${title}</h1>${body}</html>`
const router = (lines: string[]) => ["const express = require('express')", 'const router = express.Router()', ...lines, 'module.exports = router', ''].join('\n')
const APP: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', private: true, scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2' } }),
  'server.js': [
    "const express = require('express')", "const settings = require('./settings')", "const help = require('./help')", "const report = require('./report')",
    'const app = express()', "app.use('/settings', settings)", "app.use('/help', help)", 'setInterval(report, 3600000)', 'app.listen(process.env.PORT)', '',
  ].join('\n'),
  'settings.js': router([
    `router.get('/', (req, res) => res.send(${JSON.stringify(screen('Settings', '<form method="post" action="/settings"><button>Save</button></form>'))}))`,
    `router.post('/', (req, res) => res.send(${JSON.stringify(screen('Settings saved'))}))`,
  ]),
  'help.js': router([`router.get('/', (req, res) => res.send(${JSON.stringify(screen('Help'))}))`]),
  'report.js': "module.exports = () => 'nightly'\n",
}
const FLOWS = {
  settings: { version: 1, name: 'settings', platform: 'web', start: '/settings', steps: [{ op: 'press', role: 'button', label: 'Save' }], anchors: { present: [{ role: 'heading', label: 'Settings saved' }] } },
  help: { version: 1, name: 'help', platform: 'web', start: '/help', steps: [], anchors: { present: [{ role: 'heading', label: 'Help' }] } },
}

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})
async function context(edits: Record<string, string>, app: Record<string, string> = APP, flows: Record<string, unknown> = FLOWS): Promise<GateContext> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-flows-e2e-'))
  dirs.push(root)
  const [baseDir, headDir] = [path.join(root, 'base', 'shop'), path.join(root, 'head', 'shop')]
  const [baseGraph, headGraph] = [makeGraph(), makeGraph()]
  for (const [dir, graph, files] of [[baseDir, baseGraph, app], [headDir, headGraph, { ...app, ...edits }]] as const) {
    await fs.mkdir(path.join(dir, UI_FLOWS_DIR), { recursive: true })
    for (const [name, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
      await fs.writeFile(path.join(dir, name), text)
    }
    for (const [name, flow] of Object.entries(flows)) await fs.writeFile(path.join(dir, UI_FLOWS_DIR, `${name}.json`), JSON.stringify(flow))
    await extractFromDirectory(graph, dir)
  }
  return { baseDir, headDir, baseGraph, headGraph, changedPaths: await changedPathsBetween(baseDir, headDir) }
}

describe.skipIf(!run)('recorded UI flows in a real browser (neat#2335)', () => {
  it('replays nothing for an unrelated change, only the changed screen otherwise, and fails its regression', async () => {
    const unrelated = await runUiReplay(await context({ 'report.js': "module.exports = () => 'weekly'\n" }), { scope: 'blast-radius' })
    expect(unrelated).toMatchObject({ status: 'pass', detail: expect.stringContaining(NO_FLOW_REACHED), coverage: { covered: 0, total: 2 } })

    const harmless = await runUiReplay(await context({ 'settings.js': APP['settings.js']!.replace('<title>Settings</title>', '<title>Your settings</title>') }), { scope: 'blast-radius' })
    expect(harmless).toMatchObject({ status: 'pass', evidence: { picked: [{ flow: 'settings', why: 'route handler in the change radius' }], notSelected: ['help'] } })

    const broken = await runUiReplay(await context({ 'settings.js': APP['settings.js']!.replaceAll('Settings saved', 'Something went wrong') }), { scope: 'blast-radius' })
    expect(broken).toMatchObject({ status: 'fail', detail: expect.stringContaining('settings: passed on base, anchor 0 (present) failed on head') })
  }, 1_200_000)
})

// A shop whose users live in the run's seeded Postgres. The seed holds none, so only an account the
// hook made for this replay can sign in, and one left over from another run would clash on its email.
const DB = "const { Pool } = require('pg')\nmodule.exports = new Pool({ connectionString: process.env.DATABASE_URL })\n"
const SHOP: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', private: true, scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2', pg: '8.13.1' } }),
  'db.js': DB,
  'server.js': [
    "const express = require('express')", "const db = require('./db')", 'const app = express()', 'app.use(express.urlencoded({ extended: false }))',
    `app.get('/login', (req, res) => res.send(${JSON.stringify(screen('Sign in', '<form method="post" action="/login"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>'))}))`,
    "app.post('/login', async (req, res) => {",
    "  const r = await db.query('SELECT 1 FROM users WHERE email = $1 AND password = $2', [req.body.email, req.body.password])",
    `  res.send(r.rowCount === 1 ? ${JSON.stringify(screen('Your orders'))} : ${JSON.stringify(screen('Wrong email or password'))})`,
    '})', 'app.listen(process.env.PORT)', '',
  ].join('\n'),
  'qa/seed.sql': 'CREATE TABLE users (email text PRIMARY KEY, password text NOT NULL);\n',
  'qa/accounts.js': [
    "const db = require('../db')", "const { randomBytes } = require('node:crypto')", 'const main = async () => {',
    "  const accounts = { email: `qa-${process.env.NEAT_RUN_ID}@example.test`, password: randomBytes(12).toString('hex') }",
    "  await db.query('INSERT INTO users VALUES ($1, $2)', [accounts.email, accounts.password])",
    "  console.log('one user made')", '  console.log(JSON.stringify({ accounts }))', '  await db.end()', '}',
    'main().catch(() => process.exit(1))', '',
  ].join('\n'),
  '.neat/recon.yml': 'version: 1\ntestData:\n  database: seeded\n  seed: qa/seed.sql\n  seedHook: qa/accounts.js\n',
  '.neat/qa.json': JSON.stringify({ version: 1, app: { port: 3000, ready: { path: '/login' }, env: { DATABASE_URL: 'postgres://neat:neat@postgres:5432/neat' } } }),
}
const signIn = (over: Record<string, unknown>) => ({
  version: 1, name: 'sign-in', platform: 'web', start: '/login', ...over,
  steps: [
    { op: 'fill', role: 'textbox', label: 'Email', input: 'email' }, { op: 'fill', role: 'textbox', label: 'Password', input: 'password' },
    { op: 'press', role: 'button', label: 'Sign in' },
  ],
  anchors: { present: [{ role: 'heading', label: 'Your orders' }] },
})

describe.skipIf(!run)('accounts made for each run (neat#2334)', () => {
  it('passes three runs with an account each, and refuses a login kept in the recording', async () => {
    const build = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-flows-e2e-driver-'))
    dirs.push(build)
    const real = dockerUiDriver(spawnExec, DEFAULT_LIMITS, await buildUiDriverImage(spawnExec, 'e2e', build))
    const typed: Record<string, string>[] = []
    const driver: UiDriver = { ...real, replay: (app, plan) => { typed.push(...plan.flows.map((f) => f.inputs)); return real.replay!(app, plan) } }

    const ctx = await context({}, SHOP, { 'sign-in': signIn({ accounts: ['email', 'password'] }) })
    for (let i = 0; i < 3; i++) {
      const v = await runUiReplay(ctx, { driver })
      expect(v).toMatchObject({ status: 'pass', detail: expect.stringContaining('1 flows replayed with no regression') })
      for (const a of typed) for (const value of Object.values(a)) expect(JSON.stringify(v)).not.toContain(value)
    }
    // Each run signs in once on base and once on head, never with an account another replay had.
    expect(typed).toHaveLength(6)
    expect(new Set(typed.map((a) => a['email'])).size).toBe(6)

    const shared = await runUiReplay(await context({}, SHOP, { 'sign-in': signIn({ inputs: { email: 'qa@example.test', password: 'hunter2-shared' } }) }), { driver })
    expect(shared).toMatchObject({ status: 'unknown', reason: 'shared-account' })
    expect(JSON.stringify(shared)).not.toMatch(/hunter2|qa@example/)
    expect(typed).toHaveLength(6)
  }, 1_200_000)
})
