import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateConditionProvider } from '../src/gate-providers.js'
import type { NeatGraph } from '../src/graph.js'
import { gateFromCheckouts, NO_APP_FOUND } from '../src/pr-verdict.js'
import { conditionsOf } from '../src/recon-worker.js'
import type { Exec } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// A run that found no app says so, in a note and in a code a host reads, and only then (sandbox-qa.md
// section 5, no-regression-gate.md section 5, ADR-348).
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
const nothing: Exec = async () => { throw new Error('nothing to start') }

/** `has`: the sides whose code declares a route. */
async function run(providers: GateConditionProvider[] = [], over: { has?: Array<'base' | 'head'>; method?: string; exec?: Exec } = {}) {
  const verdict = await gateFromCheckouts({
    baseDir: path.join(root, 'base'),
    headDir: path.join(root, 'head'),
    gate: { tests: 'none' },
    providers: [sandboxRoutesProvider({ exec: over.exec ?? nothing }), ...providers],
    deps: {
      extract: async (graph: NeatGraph, dir: string) => {
        if (over.has?.includes(path.basename(dir) as 'base')) {
          graph.addNode('route:s:GET /a', { id: 'route:s:GET /a', type: NodeType.RouteNode, name: '/a', service: 's', method: over.method ?? 'GET', pathTemplate: '/a', declaredBy: 'code' } as never)
        }
        return { nodesAdded: 0, edgesAdded: 0, errors: [] } as never
      },
      scanDiff: async () => null,
    },
  })
  const routes = verdict.conditions.find((c) => c.name === 'routes')!
  return { verdict, routes, notes: verdict.coverage?.notes ?? [], sent: conditionsOf({ verdict } as never).find((c) => c.name === 'routes')! }
}
const start = (side: 'base' | 'head') => fs.writeFile(path.join(root, side, 'neat.json'), JSON.stringify({ app: { start: 'node worker.js' } }))

describe('a repository with no app', () => {
  it('is App Not Runnable when nothing else had anything to check, and the worker sends the code', async () => {
    for (const providers of [[], [other({ coverage: { note: 'n', empty: 'nothing-to-check' } })]]) {
      const r = await run(providers)
      expect(r.notes).toContain(NO_APP_FOUND)
      expect(NO_APP_FOUND).toMatch(/^App Not Runnable: /)
      expect(r.routes).toMatchObject({ status: 'pass', coverage: { empty: 'no-app' } })
      expect(r.sent).toEqual({ name: 'routes', status: 'pass', source: 'oracle', coverage: { note: 'NEAT found no app to run', empty: 'no-app' } })
    }
  })

  it.each<[string, object]>([
    ['judged something', { judged: true, answers: [{ ran: true }] }],
    ['failed to build', { status: 'unknown', reason: 'build-failed' }],
    ['had a service that exited', { status: 'unknown', reason: 'service-exited' }],
    ['failed', { status: 'fail' }],
  ])('is not said when another check %s, which keeps its own answer', async (_name, over) => {
    const r = await run([other(over)])
    expect(r.notes).not.toContain(NO_APP_FOUND)
    expect(r.routes.coverage?.empty).toBe('nothing-to-check')
    const steps = r.verdict.conditions.find((c) => c.name === 'steps')!
    expect(steps.reason).toBe((over as { reason?: string }).reason)
    expect(steps.coverage?.empty).toBeUndefined()
  })

  it.each<['base' | 'head']>([['base'], ['head']])('is not said when %s has an app.start', async (side) => {
    await start(side)
    const r = await run()
    expect(r.notes).not.toContain(NO_APP_FOUND)
    expect(r.routes.coverage?.empty).toBeUndefined()
    expect(r.routes.status).toBe('unknown')
    expect(r.verdict.passed).toBe(false)
  })

  it('is not said for an app the change removed, which still blocks', async () => {
    const r = await run([], { has: ['base'], method: 'POST' })
    expect(r.routes).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(r.sent.coverage?.empty).toBeUndefined()
    expect(r.notes).not.toContain(NO_APP_FOUND)
    expect(r.verdict.passed).toBe(false)
  })

  it("is not said for an app whose build fails or that exits: routes keeps its own reason, which still blocks", async () => {
    for (const side of ['base', 'head']) await fs.writeFile(path.join(root, side, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
    const ok = { code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
    const build: Exec = async (_cmd, args) => (args[0] === 'build' ? { ...ok, code: 1, stderr: 'Dockerfile:3\nERROR: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1' } : ok)
    const exits: Exec = async (_cmd, args) => (args[0] === 'inspect' ? { ...ok, stdout: 'false 1 false\n' } : ok)
    for (const [exec, reason] of [[build, 'build-failed'], [exits, 'service-exited']] as const) {
      const r = await run([], { has: ['base', 'head'], exec })
      expect(r.routes).toMatchObject({ status: 'unknown', reason })
      expect(r.sent).toMatchObject({ reason })
      expect(r.sent.coverage?.empty).toBeUndefined()
      expect(r.verdict.passed).toBe(false)
    }
  })
})
