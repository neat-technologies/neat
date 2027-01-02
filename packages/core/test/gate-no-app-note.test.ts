import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateConditionProvider } from '../src/gate-providers.js'
import { gateFromCheckouts, NO_APP_FOUND } from '../src/pr-verdict.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// A run that found no app says so, and only then (sandbox-qa.md section 5, ADR-348).
let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-no-app-'))
  for (const side of ['base', 'head']) await fs.mkdir(path.join(root, side))
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

const other = (over: object): GateConditionProvider => ({
  name: 'steps', required: true, section: 'sandbox',
  run: async () => ({ name: 'steps', status: 'pass', detail: 'd', ...over }),
})
const notes = async (providers: GateConditionProvider[]) =>
  (
    await gateFromCheckouts({
      baseDir: path.join(root, 'base'),
      headDir: path.join(root, 'head'),
      gate: { tests: 'none' },
      providers: [sandboxRoutesProvider({ exec: async () => { throw new Error('nothing to start') } }), ...providers],
      deps: { extract: async () => ({ nodesAdded: 0, edgesAdded: 0, errors: [] }) as never, scanDiff: async () => null },
    })
  ).coverage?.notes ?? []

describe('the note for a repository with no app', () => {
  it('is said when nothing else had anything to check', async () => {
    expect(await notes([])).toContain(NO_APP_FOUND)
    expect(NO_APP_FOUND).toMatch(/^App Not Runnable: /)
    expect(await notes([other({ coverage: { note: 'n', empty: 'nothing-to-check' } })])).toContain(NO_APP_FOUND)
  })

  it('is not said when another check ran something or could not', async () => {
    expect(await notes([other({ judged: true })])).not.toContain(NO_APP_FOUND)
    expect(await notes([other({ status: 'unknown', reason: 'build-failed' })])).not.toContain(NO_APP_FOUND)
  })

  it('is not said when the settings name an app', async () => {
    await fs.writeFile(path.join(root, 'base', 'neat.json'), JSON.stringify({ app: { start: 'node worker.js' } }))
    expect(await notes([])).not.toContain(NO_APP_FOUND)
  })
})
