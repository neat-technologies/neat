import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// Tests that drive a real browser, in real Docker through the real provider (neat#2498): the browser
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
/** The files with the lockfile their package manager makes for them. */
async function locked(files: Files): Promise<Files> {
  const dir = await write(files)
  const pnpm = 'pnpm-workspace.yaml' in files
  const made = pnpm
    ? spawnSync('npx', ['--yes', 'pnpm@10.18.0', 'install', '--lockfile-only', '--ignore-scripts'], { cwd: dir, encoding: 'utf8' })
    : spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf8' })
  expect(made.status, made.stderr + made.stdout).toBe(0)
  const lock = pnpm ? 'pnpm-lock.yaml' : 'package-lock.json'
  return { ...files, [lock]: await fs.readFile(path.join(dir, lock), 'utf8') }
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
  await expect(page.goto('https://example.com', { timeout: 5000 })).rejects.toThrow()`
const spec = (node: number): string => `const { test, expect } = require('@playwright/test')
test('saves', async ({ page }) => {${surroundings(node)}
  await page.setContent(require('./app.js'))
  await page.click('button')
  await expect(page.locator('button')).toHaveText('Saved', { timeout: 3000 })
})
`
const pkg = (more: object, node = 26): string => json({ name: 'made-up', version: '1.0.0', private: true, engines: { node: `${node}.x` }, ...more })
const OLD = '1.58.2'

const direct = (node: number, version: string): Files => ({
  'package.json': pkg({ scripts: { test: 'playwright test' }, devDependencies: { '@playwright/test': version } }, node),
  'app.js': APP,
  'app.spec.js': spec(node),
})
const web = (): string => json({ name: 'web', version: '1.0.0', private: true, scripts: { test: 'playwright test' }, devDependencies: { '@playwright/test': OLD } })
const vitest = (config: string, test: string, more: Record<string, string> = {}): Files => ({
  'package.json': pkg({ type: 'module', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^4.0.0', playwright: OLD, ...more } }),
  'vitest.config.mjs': config,
  'page.mjs': `export default ${JSON.stringify(page('Saved'))}\n`,
  'a.test.js': test,
})
const BROKEN_MODULE = { 'page.mjs': `export default ${JSON.stringify(page('Error'))}\n` }

const REPOS: Array<[string, Files, Files]> = [
  ...([[26, OLD], [20, OLD], [26, '1.66.1'], [20, '1.66.1']] as const).map(([node, version]): [string, Files, Files] => [`Node ${node}, Playwright ${version}`, direct(node, version), { 'app.js': BROKEN }]),
  [
    'a script that calls another',
    { ...direct(26, OLD), 'package.json': pkg({ scripts: { test: 'npm run unit && npm run e2e', unit: 'node --check app.js', e2e: 'playwright test' }, devDependencies: { '@playwright/test': OLD } }) },
    { 'app.js': BROKEN },
  ],
  [
    'pnpm -r into a package',
    { 'package.json': pkg({ packageManager: 'pnpm@10.18.0', scripts: { test: 'pnpm -r test' } }), 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'apps/web/package.json': web(), 'apps/web/app.js': APP, 'apps/web/app.spec.js': spec(26) },
    { 'apps/web/app.js': BROKEN },
  ],
  [
    'turbo into a package',
    { 'package.json': pkg({ packageManager: 'npm@11.0.0', workspaces: ['apps/*'], scripts: { test: 'turbo run test' }, devDependencies: { turbo: '^2.0.0' } }), 'turbo.json': json({ tasks: { test: {} } }), 'apps/web/package.json': web(), 'apps/web/app.js': APP, 'apps/web/app.spec.js': spec(26) },
    { 'apps/web/app.js': BROKEN },
  ],
  [
    'a config file that opens one',
    vitest(
      "import { chromium } from 'playwright'\nimport html from './page.mjs'\nconst browser = await chromium.launch()\nconst page = await browser.newPage()\nawait page.setContent(html)\nawait page.click('button')\nconst SAID = await page.textContent('button')\nawait browser.close()\nexport default { test: { env: { SAID } } }\n",
      "import { expect, it } from 'vitest'\nit('saves', () => { expect(process.env.SAID).toBe('Saved') })\n",
    ),
    BROKEN_MODULE,
  ],
  [
    'Vitest’s browser mode',
    vitest(
      "import { playwright } from '@vitest/browser-playwright'\nexport default { test: { browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: 'chromium' }] } } }\n",
      "import { expect, it } from 'vitest'\nimport html from './page.mjs'\nit('saves', () => { document.body.innerHTML = html; document.querySelector('button').click(); expect(document.querySelector('button').textContent).toBe('Saved') })\n",
      { '@vitest/browser-playwright': '^4.0.0' },
    ),
    BROKEN_MODULE,
  ],
]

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

  it('installs none for a repo whose npm test is Jest alone', async () => {
    const base = await locked({
      'package.json': pkg({ scripts: { test: 'jest', e2e: 'playwright test' }, devDependencies: { jest: '^30.0.0', '@playwright/test': OLD } }),
      'app.js': APP,
      'app.test.js': "it('says saved', () => { expect(require('./app.js')).toContain('Saved') })\n",
      'jest.config.js': "module.exports = { testMatch: ['**/*.test.js'] }\n",
      'app.spec.js': spec(26),
    })
    const same = await gate(base, NOTHING)
    expect(same.status, same.detail).toBe('pass')
    const bad = await gate(base, { 'app.js': BROKEN })
    expect(bad.status, bad.detail).toBe('fail')
    expect(same.browserBuilds + bad.browserBuilds).toBe(0)
  }, 1_800_000)
})
