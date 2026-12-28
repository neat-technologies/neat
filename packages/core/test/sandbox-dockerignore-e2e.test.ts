import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// Tests a repo's `.dockerignore` leaves out, in real Docker through the real provider (neat#2542).
// Opt in with NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ignore-e2e-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  for (const args of [['init', '-q'], ['add', '-A', '-f'], ['-c', 'user.email=e2e@neat.local', '-c', 'user.name=e2e', 'commit', '-qm', 'made up']]) {
    expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  }
  return dir
}

async function gate(base: Files, change: Files) {
  const ctx = { baseDir: await checkout(base), headDir: await checkout({ ...base, ...change }), changedPaths: Object.keys(change) } as unknown as GateContext
  const r = await sandboxTestsProvider().run(ctx)
  console.log(`  ${r.status}: ${r.detail}`)
  return r
}

const test = (file: string, value: number): string =>
  `require('node:test')('works', () => { if (require('${file}') !== ${value}) throw new Error('wrong') })\n`
const CORE: Files = {
  'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { test: 'node --test' } }),
  'src/a.js': 'module.exports = 1\n',
  'src/a.test.js': test('./a', 1),
}
const MOBILE: Files = { 'apps/mobile/b.js': 'module.exports = 2\n', 'apps/mobile/b.test.js': test('./b', 2) }

describe.runIf(run)('tests a .dockerignore leaves out', () => {
  it('run: a harmless change passes and a break fails', async () => {
    const base = { ...CORE, '.dockerignore': '# not in production\r\nnode_modules\r\n**/*.test.js\r\n' }
    expect((await gate(base, { 'README.md': 'hello\n' })).status).toBe('pass')
    expect((await gate(base, { 'src/a.js': 'module.exports = 3\n' })).status).toBe('fail')
  }, 900_000)

  it('stay out with a folder left out whole, so the answer stays', async () => {
    const all = { ...CORE, ...MOBILE }
    // The change only leaves a folder out.
    expect((await gate({ ...all, '.dockerignore': 'node_modules\n' }, { '.dockerignore': 'node_modules\napps/mobile\n' })).status).toBe('pass')
    // It adds a test in a folder already left out: a failing one shows it doesn't run.
    const out = { ...CORE, 'apps/mobile/b.js': MOBILE['apps/mobile/b.js']!, '.dockerignore': 'apps/mobile\n**/*.test.js\n' }
    expect((await gate(out, { 'apps/mobile/b.test.js': test('./b', 9) })).status).toBe('pass')
    // Nothing about the folder changes.
    expect((await gate({ ...all, '.dockerignore': 'apps/mobile\n**/*.test.js\n' }, { 'README.md': 'hello\n' })).status).toBe('pass')
  }, 900_000)

  it('come back without the keys and credentials the file drops by name', async () => {
    const secret = ['tests/keys/server.key', 'tests/fixtures/ca.pem', 'tests/id_rsa', 'test/credentials.json', 'tests/.envrc', 'e2e/.npmrc', 'config/secrets.test.json', 'config/prod_test.pem']
    const base: Files = {
      ...CORE,
      ...Object.fromEntries(secret.map((f) => [f, 'made up\n'])),
      'tests/data.txt': 'made up\n',
      // It fails unless the tests are there, and names any secret that is.
      'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { test: 'node check.js' } }),
      'check.js': `const here = (f) => require('node:fs').existsSync(f)
const bad = ${JSON.stringify(secret)}.filter(here).concat(['src/a.test.js', 'tests/data.txt'].filter((f) => !here(f)))
if (bad.length > 0) { console.error(bad.join(' ')); process.exit(1) }\n`,
      '.dockerignore': '**/*.key\n**/*.pem\n**/credentials.json\n**/.npmrc\n**/.env*\n**/secrets*\n**/id_rsa\n**/*.test.js\ntests\ntest\ne2e\n',
    }
    expect((await gate(base, { 'README.md': 'hello\n' })).status).toBe('pass')
  }, 900_000)
})
