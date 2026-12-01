import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SecurityDiff } from '@neat.is/types'
import { gateFromCheckouts, serviceRootsOf } from '../src/pr-verdict.js'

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
  it('maps each service to its directory under the checkout', async () => {
    const root = await tree(repo('test("a", () => {})\n'))
    const roots = await serviceRootsOf(root)
    expect(roots.get('shared')).toBe('packages/shared')
    expect(roots.get('front')).toBe('packages/front')
  })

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
    expect(blast.detail).toMatch(/^1 file\(s\), 1 service\(s\)/)
  })
})
