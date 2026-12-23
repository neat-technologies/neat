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
async function context(edits: Record<string, string>): Promise<GateContext> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-flows-e2e-'))
  dirs.push(root)
  const [baseDir, headDir] = [path.join(root, 'base', 'shop'), path.join(root, 'head', 'shop')]
  const [baseGraph, headGraph] = [makeGraph(), makeGraph()]
  for (const [dir, graph, files] of [[baseDir, baseGraph, APP], [headDir, headGraph, { ...APP, ...edits }]] as const) {
    await fs.mkdir(path.join(dir, UI_FLOWS_DIR), { recursive: true })
    for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text)
    for (const [name, flow] of Object.entries(FLOWS)) await fs.writeFile(path.join(dir, UI_FLOWS_DIR, `${name}.json`), JSON.stringify(flow))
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
