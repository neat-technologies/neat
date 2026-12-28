import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  gateScopeFromEnv,
  MAX_SCOPED_WORKSPACES,
  monorepoGlobs,
  readWorkspaces,
  scopedTestCommand,
  scopeWorkspaces,
  type Workspace,
} from '../src/sandbox/test-scope.js'

// neat#2217 (ruled by the orchestrator, 2026-12-16): a blast-radius run tests only the
// workspaces a change reaches, plus their dependents, capped; anything else runs full.

const ws = (name: string, dir: string, deps: string[] = [], hasTest = true, hasBuild = true): Workspace => ({ name, dir, deps, hasTest, hasBuild })

// types <- core <- mcp; core <- neat.is; docs has no tests.
const repo = [
  ws('@x/types', 'packages/types'),
  ws('@x/core', 'packages/core', ['@x/types']),
  ws('@x/mcp', 'packages/mcp', ['@x/types', '@x/core']),
  ws('neat.is', 'packages/neat.is', ['@x/core']),
  ws('docs', 'packages/docs', [], false, false),
]

describe('which workspaces a blast-radius run tests', () => {
  it('tests the workspace holding a change and every workspace that depends on it, building their dependencies first', () => {
    expect(scopeWorkspaces(repo, ['packages/mcp/src/tools/recon.ts'])).toEqual({ kind: 'workspaces', test: ['@x/mcp'], build: ['@x/types', '@x/core'], total: 4, skipped: [{ name: '@x/core', why: 'not-reached' }, { name: '@x/types', why: 'not-reached' }, { name: 'docs', why: 'not-reached' }, { name: 'neat.is', why: 'not-reached' }] })
    // core is tested and mcp and neat.is import its build, so it's built too, after types (neat-c7's review).
    expect(scopeWorkspaces(repo, ['packages/core/src/a.ts'])).toEqual({ kind: 'workspaces', test: ['@x/core', '@x/mcp', 'neat.is'], build: ['@x/types', '@x/core'], total: 4, skipped: [{ name: '@x/types', why: 'not-reached' }, { name: 'docs', why: 'not-reached' }] })
  })

  it('runs full when a changed file is outside every workspace, or the list was cut, or nothing changed', () => {
    expect(scopeWorkspaces(repo, ['package-lock.json'])).toMatchObject({ kind: 'full', why: expect.stringMatching(/outside every workspace/) })
    expect(scopeWorkspaces(repo, ['packages/mcp/a.ts'], { truncated: true })).toMatchObject({ kind: 'full' })
    expect(scopeWorkspaces(repo, [])).toMatchObject({ kind: 'full' })
  })

  it('runs full when no reached workspace has tests, or more than the cap do', () => {
    expect(scopeWorkspaces(repo, ['packages/docs/readme.md'])).toMatchObject({ kind: 'full', why: expect.stringMatching(/no reached workspace has a test script/) })
    const many = Array.from({ length: MAX_SCOPED_WORKSPACES + 1 }, (_, i) => ws(`w${i}`, `w/${i}`, i === 0 ? [] : ['w0']))
    expect(scopeWorkspaces(many, ['w/0/x.ts'])).toMatchObject({ kind: 'full', why: expect.stringMatching(/over the cap of 5/) })
  })

  it('builds a dependency chain in order and never builds a tested leaf', () => {
    const chain = [ws('a', 'a'), ws('b', 'b', ['a']), ws('c', 'c', ['b']), ws('d', 'd', ['c'])]
    expect(scopeWorkspaces(chain, ['b/x.ts'])).toEqual({ kind: 'workspaces', test: ['b', 'c', 'd'], build: ['a', 'b', 'c'], total: 4, skipped: [{ name: 'a', why: 'not-reached' }] })
  })

  it('says a reached workspace with no tests was skipped for that, not for being out of reach', () => {
    expect(scopeWorkspaces(repo, ['packages/docs/readme.md', 'packages/mcp/a.ts'])).toMatchObject({ test: ['@x/mcp'], skipped: expect.arrayContaining([{ name: 'docs', why: 'no-test-script' }, { name: 'neat.is', why: 'not-reached' }]) })
  })

  it('gives a nested workspace its own files, and refuses a name a shell would read', () => {
    const nested = [ws('outer', 'apps'), ws('inner', 'apps/inner')]
    expect(scopeWorkspaces(nested, ['apps/inner/a.ts'])).toMatchObject({ test: ['inner'] })
    expect(scopeWorkspaces([ws('a;rm -rf', 'a')], ['a/x.ts'])).toMatchObject({ kind: 'full', why: expect.stringMatching(/plain package name/) })
    // pnpm reads `name...` as name and its dependents: never a plain name.
    expect(scopeWorkspaces([ws('core...', 'a')], ['a/x.ts'])).toMatchObject({ kind: 'full', why: expect.stringMatching(/plain package name/) })
    expect(scopeWorkspaces([ws('a..b', 'a')], ['a/x.ts'])).toMatchObject({ kind: 'full' })
    expect(scopeWorkspaces([ws('@x/core.js', 'a')], ['a/x.ts'])).toMatchObject({ kind: 'workspaces' })
  })

  it('builds each script through the package manager, runs every test, and fails when any did', () => {
    const scope = { kind: 'workspaces' as const, test: ['@x/mcp', 'neat.is'], build: ['@x/types'], total: 4 }
    expect(scopedTestCommand('npm', scope)).toEqual(['sh', '-c', 'status=0\nnpm run build -w @x/types || exit 1\necho \'neat: tests of workspace @x/mcp\'; echo \'neat: tests of workspace @x/mcp\' >&2\nnpm run test -w @x/mcp || status=1\necho \'neat: tests of workspace neat.is\'; echo \'neat: tests of workspace neat.is\' >&2\nnpm run test -w neat.is || status=1\nexit $status'])
    expect(scopedTestCommand('pnpm', scope)[2]).toContain('pnpm --filter @x/mcp run test || status=1')
    expect(scopedTestCommand('yarn', scope)[2]).toContain('yarn workspace @x/types run build || exit 1')
  })

  it('reads NEAT_GATE_SCOPE, full unless it says blast-radius', () => {
    expect(gateScopeFromEnv({ NEAT_GATE_SCOPE: 'blast-radius' })).toBe('blast-radius')
    expect(gateScopeFromEnv({ NEAT_GATE_SCOPE: 'everything' })).toBe('full')
    expect(gateScopeFromEnv({})).toBe('full')
  })
})

describe("reading a checkout's workspaces", () => {
  let dir: string
  const write = async (rel: string, body: unknown) => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body))
  }
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-scope-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('reads npm workspaces with their workspace dependencies, and nothing for a single package', async () => {
    await write('package.json', { name: 'root', workspaces: ['packages/*'] })
    await write('packages/a/package.json', { name: 'a', scripts: { test: 'vitest run', build: 'tsup' } })
    await write('packages/b/package.json', { name: 'b', dependencies: { a: '*', zod: '^3' }, scripts: { test: 'echo "Error: no test specified"' } })
    const got = await readWorkspaces(dir)
    expect(got?.sort((x, y) => x.name.localeCompare(y.name))).toEqual([
      { name: 'a', dir: 'packages/a', deps: [], hasTest: true, hasBuild: true },
      { name: 'b', dir: 'packages/b', deps: ['a'], hasTest: false, hasBuild: false },
    ])
    // One that only the root compiles: its entry isn't in the checkout and it has no build of its own.
    await write('package.json', { name: 'root', workspaces: ['packages/*'], scripts: { build: 'tsc --build' } })
    await write('packages/b/package.json', { name: 'b', exports: { '.': './dist/index.js' }, scripts: { test: 'node --test' } })
    await write('packages/c/package.json', { name: 'c', main: 'index.js', scripts: { test: 'node --test' } })
    await write('packages/c/index.js', '')
    const compiled = (await readWorkspaces(dir))!
    expect(compiled.filter((w) => w.builtByRoot).map((w) => w.name)).toEqual(['b'])
    const scope = scopeWorkspaces(compiled, ['packages/b/x.ts'])
    expect(scope).toMatchObject({ kind: 'workspaces', test: ['b'], rootBuild: true })
    expect(scope.kind === 'workspaces' && scopedTestCommand('npm', scope)[2]).toBe('status=0\nnpm run build || exit 1\necho \'neat: tests of workspace b\'; echo \'neat: tests of workspace b\' >&2\nnpm run test -w b || status=1\nexit $status')
    expect(scopeWorkspaces(compiled, ['packages/c/x.ts'])).not.toHaveProperty('rootBuild')
    // A source entry named without its extension is there.
    await write('packages/b/package.json', { name: 'b', main: './src/index', scripts: { test: 'vitest' } })
    await write('packages/b/src/index.ts', '')
    expect((await readWorkspaces(dir))!.some((w) => w.builtByRoot)).toBe(false)
    // `npm init` names an index.js that never existed: no build makes it, unless its source is beside it.
    await write('packages/b/package.json', { name: 'b', main: 'index.js', scripts: { test: 'vitest' } })
    expect((await readWorkspaces(dir))!.some((w) => w.builtByRoot)).toBe(false)
    await write('packages/b/package.json', { name: 'b', main: 'src/gone.js', scripts: { test: 'vitest' } })
    expect((await readWorkspaces(dir))!.some((w) => w.builtByRoot)).toBe(false)
    await write('packages/b/package.json', { name: 'b', main: 'index.js', scripts: { test: 'vitest' } })
    await write('packages/b/index.ts', '')
    expect((await readWorkspaces(dir))!.filter((w) => w.builtByRoot).map((w) => w.name)).toEqual(['b'])
    await write('package.json', { name: 'single', scripts: { test: 'jest' } })
    expect(await readWorkspaces(dir)).toBeNull()
  })

  it('reads pnpm-workspace.yaml when package.json names no workspaces', async () => {
    await write('package.json', { name: 'root' })
    await write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n')
    expect(await monorepoGlobs(dir)).toEqual(['apps/*'])
  })
})
