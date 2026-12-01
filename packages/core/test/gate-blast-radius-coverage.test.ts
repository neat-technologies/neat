import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SecurityDiff } from '@neat.is/types'
import { gateFromCheckouts } from '../src/pr-verdict.js'

// #1855: on Onyx the gate printed "blast-radius: pass, 0 file(s)" for a backend change
// NEAT never extracted. A changed source file with no node in either graph makes the
// reach unknown, which fails closed, and the detail names the file.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function tree(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-gate-cover-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  return root
}

const cleanDiff = (): SecurityDiff =>
  ({
    advisories: 'mirror', asOf: '2026-12-01T00:00:00Z', stale: 0, errors: [],
    base: { ref: 'base', inventory: 0 }, head: { ref: 'head', inventory: 0 },
    introduced: [], removed: [], stillPresent: [], context: { introduced: [], removed: [] },
  }) as SecurityDiff

// A web package NEAT discovers, and a Python backend with no manifest it recognises.
const repo = (extra: Record<string, string> = {}): Record<string, string> => ({
  'web/package.json': JSON.stringify({ name: 'web', main: 'index.js' }),
  'web/index.js': 'module.exports = 1\n',
  'web/old.js': 'module.exports = 2\n',
  'backend/onyx/llm/multi_llm.py': 'def strip(schema):\n    return schema\n',
  'README.md': '# app\n',
  ...extra,
})

async function blast(base: Record<string, string>, head: Record<string, string>, ceiling = { maxFiles: 50, maxServices: 10 }) {
  const verdict = await gateFromCheckouts({
    baseDir: await tree(base),
    headDir: await tree(head),
    gate: { tests: 'pass', blastRadius: ceiling },
    providers: [],
    deps: { scanDiff: async () => cleanDiff() },
  })
  return { blast: verdict.conditions.find((c) => c.name === 'blast-radius')!, passed: verdict.passed }
}

describe('blast radius when the change reaches code NEAT has no node for (#1855)', () => {
  it('is unknown, naming the file, when a changed source file is in neither graph', async () => {
    const { blast: b, passed } = await blast(repo(), repo({ 'backend/onyx/llm/multi_llm.py': 'def strip(schema):\n    return {}\n' }))
    expect(b.status).toBe('unknown')
    expect(b.detail).toContain('0 file(s), 0 service(s)')
    expect(b.detail).toContain('backend/onyx/llm/multi_llm.py')
    expect(passed).toBe(false)
  })

  it('passes a change to files that are not source, such as docs', async () => {
    const { blast: b } = await blast(repo(), repo({ 'README.md': '# app, now documented\n' }))
    expect(b.status).toBe('pass')
  })

  it('counts a deleted file as seen, through the base graph', async () => {
    const head = repo()
    delete head['web/old.js']
    const { blast: b } = await blast(repo(), head)
    expect(b.status).toBe('pass')
  })

  it('still fails on what it can see when that is over the ceiling', async () => {
    const { blast: b } = await blast(
      repo(),
      repo({ 'web/index.js': 'module.exports = 3\n', 'backend/onyx/llm/multi_llm.py': 'x = 1\n' }),
      { maxFiles: 0, maxServices: 10 },
    )
    expect(b.status).toBe('fail')
  })
})
