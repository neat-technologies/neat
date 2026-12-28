import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { accountedFor } from '../src/sandbox/test-commands.js'
import type { TestsReader } from '../src/sandbox/tests-ran.js'

// "No test ran" needs every command of the test script accounted for (sandbox-qa.md section 5, neat#2461).

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})
type Scripts = Record<string, string>
async function repo(root: Scripts, workspaces: Record<string, Scripts> = {}, turbo?: object): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-commands-'))
  dirs.push(dir)
  const names = Object.keys(workspaces)
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', scripts: root, ...(names.length > 0 ? { workspaces: ['packages/*'] } : {}) }))
  for (const n of names) {
    await fs.mkdir(path.join(dir, 'packages', n), { recursive: true })
    await fs.writeFile(path.join(dir, 'packages', n, 'package.json'), JSON.stringify({ name: n, scripts: workspaces[n] }))
  }
  if (turbo) await fs.writeFile(path.join(dir, 'turbo.json'), JSON.stringify(turbo))
  return dir
}
const times = (read: TestsReader[]): Map<TestsReader, number> => new Map(read.map((r) => [r, read.filter((x) => x === r).length]))
/** What "none" comes to, when these runners summed up, once for each time they are named. */
async function none(dir: string, read: TestsReader[] | Record<string, TestsReader[]>, only: string[] | null = null): Promise<string> {
  const by = Array.isArray(read) ? { '': read } : read
  return (await accountedFor({ ran: 'none', without: [], read: Object.fromEntries(Object.entries(by).map(([who, r]) => [who, times(r)])) }, dir, only)).ran
}

describe('one package', () => {
  it.each<[string, TestsReader[]]>([
    ['vitest run', ['vitest']],
    ['jest --ci --passWithNoTests', ['jest']],
    ['mocha "test/**/*.js"', ['mocha']],
    ["node --test 'test/**/*.test.js'", ['node']],
    ['NODE_OPTIONS=--experimental-vm-modules npx jest', ['jest']],
    ['cross-env CI=1 vitest run', ['vitest']],
    ['c8 --all node --test', ['node']],
    ['node --experimental-vm-modules node_modules/jest/bin/jest.js', ['jest']],
    ['node node_modules/.bin/mocha', ['mocha']],
    ['tsc --noEmit && eslint . && vitest run', ['vitest']],
    ['vitest run && playwright test', ['vitest', 'playwright']],
    ['pnpm vitest run', ['vitest']],
    ['yarn jest', ['jest']],
    ['npm run lint && npm run build && jest', ['jest']],
  ])('%s is accounted for', async (test, read) => {
    const dir = await repo({ test, lint: 'next lint', build: 'webpack' })
    expect(await none(dir, read)).toBe('none')
    // A runner that said nothing may have run tests.
    expect(await none(dir, [])).toBe('unknown')
  })

  it.each([
    'vitest run && uvu', 'vitest run && cypress run', 'vitest run && rspec', 'vitest run && go test ./...', 'vitest run && node check.js', 'vitest run; ./check.sh', 'vitest run || node check.js',
    'vitest run & node check.js', 'vitest run | tee out', 'vitest run > out', '(vitest run)', 'vitest run && $(cat cmd)', 'sh -c "vitest run"', 'cd app && vitest run', 'concurrently "vitest run" "uvu"', 'run-s test:*',
    'vitest run && npm run missing', 'nyc --reporter lcov vitest run', 'turbo run test', 'nx test', 'vitest run && npm test --prefix other -w other',
  ])('%s is not', async (test) => expect(await none(await repo({ test }), ['vitest'])).toBe('unknown'))

  it('reads the scripts around it and the ones it calls', async () => {
    const V = 'vitest run'
    expect(await none(await repo({ test: V, pretest: 'node seed.js' }), ['vitest'])).toBe('unknown')
    expect(await none(await repo({ test: V, posttest: 'uvu' }), ['vitest'])).toBe('unknown')
    expect(await none(await repo({ test: V, pretest: 'npm run build', build: 'x' }), ['vitest'])).toBe('none')
    expect(await none(await repo({ test: 'npm run test:unit && npm run test:e2e', 'test:unit': V, 'test:e2e': 'cypress run' }), ['vitest'])).toBe('unknown')
    expect(await none(await repo({ test: 'npm run test:unit -- --ci', 'test:unit': V }), ['vitest'])).toBe('none')
    // Its own hook, and a loop.
    expect(await none(await repo({ test: 'npm run unit', unit: V, preunit: 'node x.js' }), ['vitest'])).toBe('unknown')
    expect(await none(await repo({ test: 'npm test' }), ['vitest'])).toBe('unknown')
  })

  it('needs a word from each start of the same runner', async () => {
    for (const scripts of [{ test: 'vitest run && vitest run -c int.ts --reporter=junit' }, { test: 'npm run unit && npm run unit', unit: 'vitest run' }, { test: 'vitest run', posttest: 'npx vitest run' }]) {
      const dir = await repo(scripts)
      expect(await none(dir, ['vitest'])).toBe('unknown')
      expect(await none(dir, ['vitest', 'vitest'])).toBe('none')
      expect(await none(dir, { root: ['vitest'], '': ['vitest'] })).toBe('none')
    }
  })
})

describe('workspaces', () => {
  const V = 'vitest run'
  it.each(['npm test --workspaces', 'npm run test -ws --if-present', 'pnpm -r test', 'pnpm --filter ./packages/* run test', 'yarn workspaces run test'])('%s reads each one', async (test) => {
    expect(await none(await repo({ test }, { a: { test: V }, b: { test: V } }), ['vitest', 'vitest'])).toBe('none')
    expect(await none(await repo({ test }, { a: { test: V }, b: { test: 'node check.js' } }), ['vitest'])).toBe('unknown')
  })
  it('reads the ones NEAT runs itself', async () => {
    const dir = await repo({}, { a: { test: V }, b: { test: 'uvu' } })
    expect(await none(dir, ['vitest'], ['a'])).toBe('none')
    expect(await none(dir, ['vitest'], ['a', 'b'])).toBe('unknown')
  })
  it('reads turbo’s task, and what turbo.json has it wait for', async () => {
    const test = 'turbo run test'
    const packages = { a: { test: V, build: 'next build' }, b: { 'test:e2e': 'uvu' } }
    expect(await none(await repo({ test }, packages, { tasks: { test: { dependsOn: ['^build'] } } }), ['vitest'])).toBe('none')
    expect(await none(await repo({ test }, packages, { tasks: { test: { dependsOn: ['test:e2e'] } } }), ['vitest'])).toBe('unknown')
    expect(await none(await repo({ test }, packages, { tasks: { 'a#test': { dependsOn: ['b#test:e2e'] } } }), ['vitest'])).toBe('unknown')
    expect(await none(await repo({ test }, { ...packages, c: { test: 'uvu' } }, { pipeline: { test: {} } }), ['vitest'])).toBe('unknown')
  })
  it('needs a word from each workspace that starts the same runner', async () => {
    for (const [dir, only] of [[await repo({ test: 'pnpm -r run test' }, { a: { test: V }, b: { test: V } }), null], [await repo({}, { a: { test: V }, b: { test: V } }), ['a', 'b']]] as const) {
      const said = (read: Parameters<typeof none>[1]): Promise<string> => none(dir, read, only && [...only])
      expect(await said({ a: ['vitest'] })).toBe('unknown')
      expect(await said({ 'packages/a': ['vitest'] })).toBe('unknown')
      expect(await said({ a: ['vitest'], b: ['vitest'] })).toBe('none')
      expect(await said({ 'packages/a': ['vitest'], b: ['vitest'] })).toBe('none')
      // One the output puts in no workspace can be b's. A second one of a's can't.
      expect(await said({ a: ['vitest'], '': ['vitest'] })).toBe('none')
      expect(await said({ a: ['vitest', 'vitest'] })).toBe('unknown')
    }
  })
  it('names only the ones it can account for', async () => {
    const dir = await repo({ test: 'npm test --workspaces' }, { a: { test: V }, b: { test: V }, c: { test: `${V} && node check.js` } })
    const vitest = times(['vitest'])
    const count = { ran: 'some' as const, without: ['b', 'c', 'packages/b', 'root'], read: { a: vitest, b: vitest, c: vitest, 'packages/b': vitest, root: vitest } }
    expect((await accountedFor(count, dir, null)).without).toEqual(['b', 'packages/b'])
  })
})
