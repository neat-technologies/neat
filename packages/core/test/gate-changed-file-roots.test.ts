import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SecurityDiff } from '@neat.is/types'
import { gateFromCheckouts } from '../src/pr-verdict.js'

// #1854: a changed path counts a file only at its own service's root. GrowthBook's
// `packages/shared/test/experiments.test.ts` was matched to two other services' files
// at `test/experiments.test.ts`, so 3 changed files read as 5 in 3 services.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function tree(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-gate-roots-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  return root
}

const repo = (sharedTest: string): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
  'packages/shared/package.json': JSON.stringify({ name: 'shared', main: 'src/index.js' }),
  'packages/shared/src/index.js': 'module.exports = { dialect: () => "= true" }\n',
  'packages/shared/test/experiments.test.js': sharedTest,
  'packages/front/package.json': JSON.stringify({ name: 'front', main: 'src/index.js' }),
  'packages/front/src/index.js': 'module.exports = {}\n',
  'packages/front/test/experiments.test.js': 'test("front", () => {})\n',
  'packages/sdk/package.json': JSON.stringify({ name: 'sdk', main: 'src/index.js' }),
  'packages/sdk/src/index.js': 'module.exports = {}\n',
  'packages/sdk/test/experiments.test.js': 'test("sdk", () => {})\n',
})

const cleanDiff = (): SecurityDiff =>
  ({
    advisories: 'mirror', asOf: '2026-12-01T00:00:00Z', stale: 0, errors: [],
    base: { ref: 'base', inventory: 0 }, head: { ref: 'head', inventory: 0 },
    introduced: [], removed: [], stillPresent: [], context: { introduced: [], removed: [] },
  }) as SecurityDiff

describe('the gate counts a changed file only in its own service (#1854)', () => {
  it('does not count another service file that shares the relative path', async () => {
    const baseDir = await tree(repo('test("a", () => {})\n'))
    const headDir = await tree(repo('test("a", () => {})\ntest("b", () => {})\n'))
    const verdict = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
      providers: [],
      deps: { scanDiff: async () => cleanDiff() },
    })
    const blast = verdict.conditions.find((c) => c.name === 'blast-radius')!
    expect(blast.detail).toMatch(/^1 file\(s\) \(1 changed, 0 depend on them\), 1 service\(s\)/)
  })
})

// The Action extracts at `scan-path` and matches `git diff` paths after re-basing them
// onto it (pathsUnderScan in packages/action/src/graph.mjs). That re-basing holds only
// because a service's repoPath is relative to the directory extracted, not the repo.
describe('repoPath is relative to the directory extracted', () => {
  const nested = {
    'apps/web/package.json': JSON.stringify({ name: 'web', main: 'src/index.js' }),
    'apps/web/src/index.js': 'module.exports = {}\n',
    'apps/web-admin/package.json': JSON.stringify({ name: 'web-admin', main: 'src/index.js' }),
    'apps/web-admin/src/index.js': 'module.exports = {}\n',
  }
  const repoPaths = async (dir: string): Promise<Record<string, string>> => {
    const { makeGraph } = await import('../src/graph.js')
    const { extractFromDirectory } = await import('../src/extract.js')
    const g = makeGraph()
    await extractFromDirectory(g, dir, { announce: false })
    const out: Record<string, string> = {}
    g.forEachNode((_id, a) => {
      const n = a as { type?: string; name?: string; repoPath?: string }
      if (n.type === 'ServiceNode' && n.name && n.repoPath !== undefined) out[n.name] = n.repoPath
    })
    return out
  }

  it('at scan-path=apps and scan-path=apps/web', async () => {
    const root = await tree(nested)
    expect(await repoPaths(path.join(root, 'apps'))).toEqual({ web: 'web', 'web-admin': 'web-admin' })
    expect(await repoPaths(path.join(root, 'apps/web'))).toEqual({ web: '' })
  })
})
