import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// A CI job whose tests drive a browser, in a repo NEAT's own rules find nothing to run in, in real
// Docker through the real provider (ADR-326). Opt in with NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
async function write(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ci-browser-e2e-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  return dir
}
async function checkout(files: Files): Promise<string> {
  const dir = await write(files)
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=e2e@neat.local', '-c', 'user.name=e2e', 'commit', '-qm', 'made up']]) {
    expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  }
  return dir
}

async function gate(base: Files, change: Files) {
  let browserBuilds = 0
  const exec: Exec = async (cmd, args, opts) => {
    if (args[0] === 'build' && args.some((a) => a.endsWith('-browsers'))) browserBuilds++
    return spawnExec(cmd, args, opts)
  }
  const ctx = { baseDir: await checkout(base), headDir: await checkout({ ...base, ...change }), changedPaths: Object.keys(change) } as unknown as GateContext
  const r = await sandboxTestsProvider({ exec }).run(ctx)
  console.log(`  ${r.status}: ${r.detail}`)
  return { ...r, browserBuilds }
}

const app = (says: string): string => `module.exports = ${JSON.stringify(`<button onclick="this.textContent='${says}'">Save</button>`)}\n`
const SPEC = `const { test, expect } = require('@playwright/test')
test('saves', async ({ page }) => {
  expect(process.versions.node.split('.')[0]).toBe('26')
  await page.setContent(require('./app.js'))
  await page.click('button')
  await expect(page.locator('button')).toHaveText('Saved', { timeout: 3000 })
})
`
const ci = (folder: string): string => `on: pull_request
jobs:
  e2e:
    runs-on: ubuntu-latest
    defaults: { run: { working-directory: ${folder} } }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 26 }
      - run: npm ci
      - run: npx playwright install --with-deps
      - run: npm run e2e
`

describe.skipIf(!run)("a CI job's browser tests, in real Docker", () => {
  it.each([
    ['in a repo with no test script', '.', {}, {}],
    // At the root, `npm test` would be NEAT's own answer, and CI's commands wouldn't run.
    ['in a folder whose npm test is Jest alone', 'web', { test: 'jest' }, { jest: '^30.0.0' }],
  ])('%s: a change that does nothing passes, a break fails', async (_what, folder, scripts, deps) => {
    const at = (files: Files): Files => Object.fromEntries(Object.entries(files).map(([name, text]) => [path.posix.join(folder, name), text]))
    const files: Files = {
      'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', private: true, scripts: { ...scripts, e2e: 'playwright test' }, devDependencies: { '@playwright/test': '1.58.2', ...deps } }),
      'app.js': app('Saved'),
      'app.spec.js': SPEC,
    }
    const dir = await write(files)
    const locked = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf8' })
    expect(locked.status, locked.stderr).toBe(0)
    const base = { ...at({ ...files, 'package-lock.json': await fs.readFile(path.join(dir, 'package-lock.json'), 'utf8') }), '.github/workflows/ci.yml': ci(folder) }
    const same = await gate(base, at({ 'NOTES.txt': 'x\n' }))
    expect(same.status, same.detail).toBe('pass')
    expect(same.detail).toContain('commands from .github/workflows/ci.yml, job e2e')
    expect(same.browserBuilds).toBe(1)
    const bad = await gate(base, at({ 'app.js': app('Error') }))
    expect(bad.status, bad.detail).toBe('fail')
    expect(bad.browserBuilds).toBe(2)
  }, 1_800_000)
})
