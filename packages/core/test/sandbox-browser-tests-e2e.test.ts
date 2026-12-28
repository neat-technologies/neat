import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// Tests that drive a real browser, in real Docker through the real provider (neat#2504): the browser
// installs, launches and runs with no network on the repo's own Node, a change that does nothing
// passes and a break a browser test sees fails. Opt in with NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

async function write(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-browser-e2e-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  return dir
}
/** The files with the lockfile npm makes for them. */
async function locked(files: Files): Promise<Files> {
  const dir = await write(files)
  const made = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf8' })
  expect(made.status, made.stderr + made.stdout).toBe(0)
  return { ...files, 'package-lock.json': await fs.readFile(path.join(dir, 'package-lock.json'), 'utf8') }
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
  const e = r.evidence as SandboxTestsEvidence
  console.log(`  ${r.status}: ${r.detail} [build ${Math.round((e.buildMs ?? 0) / 1000)}s, browser images ${browserBuilds}]`)
  return { ...r, browserBuilds }
}

// The page under test, and the same page broken.
const page = (says: string): string => `<button onclick="this.textContent='${says}'">Save</button>`
const APP = `module.exports = ${JSON.stringify(page('Saved'))}\n`
const BROKEN = `module.exports = ${JSON.stringify(page('Error'))}\n`
const NOTHING = { 'README.md': 'a change that does nothing\n' }

// What the browser test also checks: the repo's own Node, none of NEAT's, and no way out.
const surroundings = (node: number): string => `
  const { existsSync } = require('node:fs')
  expect(process.versions.node.split('.')[0]).toBe('${node}')
  expect(existsSync('/opt/neat-node') || existsSync('/opt/neat-playwright')).toBe(false)
  expect(require('node:child_process').execFileSync('sh', ['-c', 'which -a node'], { encoding: 'utf8' }).trim().split('\\n')).toHaveLength(1)
`
const spec = (node: number): string => `const { test, expect } = require('@playwright/test')
test('saves', async ({ page }) => {${surroundings(node)}
  await page.setContent(require('./app.js'))
  await page.click('button')
  await expect(page.locator('button')).toHaveText('Saved', { timeout: 3000 })
  // Last: the browser's own error page would get in the way of the page above.
  await expect(page.goto('https://example.com', { timeout: 5000 })).rejects.toThrow()
})
`
const pkg = (more: object, node = 26): string => json({ name: 'made-up', version: '1.0.0', private: true, engines: { node: `${node}.x` }, ...more })
const OLD = '1.58.2'

const direct = (node: number, version: string): Files => ({
  'package.json': pkg({ scripts: { test: 'playwright test' }, devDependencies: { '@playwright/test': version } }, node),
  'app.js': APP,
  'app.spec.js': spec(node),
})
const REPOS = ([[26, OLD], [20, OLD], [26, '1.66.1'], [20, '1.66.1']] as const).map(([node, version]): [string, Files, Files] => [`Node ${node}, Playwright ${version}`, direct(node, version), { 'app.js': BROKEN }])

describe.skipIf(!run)('tests that drive a browser, in real Docker', () => {
  it.each(REPOS)('%s: nothing changed passes, a break fails', async (_what, files, broken) => {
    const base = await locked(files)
    const same = await gate(base, NOTHING)
    expect(same.status, same.detail).toBe('pass')
    expect(same.browserBuilds).toBe(1)
    const bad = await gate(base, broken)
    expect(bad.status, bad.detail).toBe('fail')
    expect(bad.browserBuilds).toBe(2)
  }, 1_800_000)
})
