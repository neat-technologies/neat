import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GATE_UNKNOWN_REASON_SIDE, NodeType } from '@neat.is/types'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { reconOracleProviders } from '../src/sandbox/recon-oracle-run.js'
import { sandboxStepsProvider } from '../src/sandbox/steps-provider.js'
import { sandboxCasesProvider } from '../src/sandbox/cases-provider.js'
import { sandboxReplayProvider } from '../src/sandbox/replay-provider.js'
import { bootFailureReason, type BootFailure } from '../src/sandbox/app.js'
import { brokenSettingsProvider } from '../src/sandbox/neat-json-read.js'

// The standing rule (neat#2238): an unknown condition always carries a reason, and so a side.
// These drive the checks the first prod Recon runs came back unknown on (tests, routes and the
// four recon oracles) through the ways they end unknown on a real repo, with Docker scripted,
// and fail if any unknown comes back without a reason from the closed list.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

function graphWithRoute(): NeatGraph {
  const g = makeGraph()
  g.addNode('route:svc:GET /health', { id: 'route:svc:GET /health', type: NodeType.RouteNode, name: '/health', service: 'svc', method: 'GET', pathTemplate: '/health', declaredBy: 'code' } as never)
  return g
}

let head: string
let base: string
const ctx = (): GateContext => ({ baseDir: base, headDir: head, baseGraph: graphWithRoute(), headGraph: graphWithRoute(), changedPaths: ['packages/a/src/x.ts'] })

/** A workspace monorepo whose root is no app: a Dockerfile for something else and no start script. */
async function monorepo(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'packages', 'a'), { recursive: true })
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'], scripts: { test: 'turbo test' } }))
  await fs.writeFile(path.join(dir, 'package-lock.json'), '{}')
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20\nCMD ["neatd", "start"]\n')
  await fs.writeFile(path.join(dir, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'a', scripts: { test: 'vitest run' } }))
  // QA the repo declares, so steps, cases and replay are in the run too (neat#2238's follow-up).
  await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
  await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({
    steps: [{ name: 'health', request: { path: '/health' } }],
    cases: [{ name: 'charge', request: { method: 'POST', path: '/checkout' } }],
  }))
  await fs.writeFile(path.join(dir, '.neat', 'traffic.json'), JSON.stringify({ requests: [{ method: 'GET', path: '/health' }] }))
}

beforeEach(async () => {
  head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-reasons-head-'))
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-reasons-base-'))
  await monorepo(head)
  await monorepo(base)
})
afterEach(async () => {
  await fs.rm(head, { recursive: true, force: true })
  await fs.rm(base, { recursive: true, force: true })
})

async function unknownsOf(exec: Exec) {
  const providers = [
    sandboxTestsProvider({ exec }),
    sandboxRoutesProvider({ exec }),
    sandboxStepsProvider({ exec }),
    sandboxCasesProvider({ exec }),
    sandboxReplayProvider({ exec }),
    ...reconOracleProviders({ exec, sleep: async () => {} }),
  ]
  const { evaluated } = await evaluateGateProviders(providers, ctx())
  return evaluated.map((e) => e.condition).filter((c) => c.status === 'unknown')
}

function expectEveryUnknownHasAReason(conds: Array<{ name: string; reason?: string; detail: string }>): void {
  for (const c of conds) {
    expect(c.reason, `${c.name} is unknown with no reason: ${c.detail}`).toBeDefined()
    expect(GATE_UNKNOWN_REASON_SIDE[c.reason as keyof typeof GATE_UNKNOWN_REASON_SIDE], `${c.name}: ${c.reason} has no side`).toBeDefined()
  }
}

describe('every unknown carries a reason and a side (neat#2238)', () => {
  it('as the prod run on this repo: tests fail on base too, and the monorepo root has no app to boot', async () => {
    const exec: Exec = async (_cmd, args) => (args[0] === 'run' && !args.includes('--detach') ? ok({ code: 1 }) : args[0] === 'inspect' ? ok({ stdout: 'false\n' }) : ok())
    const unknowns = await unknownsOf(exec)
    expect(unknowns.map((c) => [c.name, c.reason])).toEqual([
      ['tests', 'failing-on-base'],
      ['routes', 'no-runtime-plan'],
      ['steps', 'no-runtime-plan'],
      ['cases', 'no-runtime-plan'],
      ['replay', 'no-runtime-plan'],
      ['recon-errors', 'no-runtime-plan'],
      ['recon-divergences', 'no-runtime-plan'],
      ['recon-observed-breaks', 'no-runtime-plan'],
      ['recon-connectors', 'no-runtime-plan'],
    ])
    expectEveryUnknownHasAReason(unknowns)
  })

  it('with no Docker', async () => {
    const unknowns = await unknownsOf(async (_cmd, args) => (args[0] === 'version' ? ok({ code: 1 }) : ok()))
    expect(unknowns.length).toBeGreaterThan(0)
    expectEveryUnknownHasAReason(unknowns)
  })

  it('when the images do not build, and the app has a start command', async () => {
    for (const d of [head, base]) await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'], scripts: { test: 'turbo test', start: 'node s.js' } }))
    const unknowns = await unknownsOf(async (_cmd, args) => (args[0] === 'build' ? ok({ code: 1 }) : ok()))
    expect(unknowns.length).toBeGreaterThan(0)
    expectEveryUnknownHasAReason(unknowns)
  })

  it('gives a provider that throws a NEAT-side reason, in applies or in run (neat#2293)', async () => {
    const boom = (): never => { throw new Error('boom') }
    const { evaluated } = await evaluateGateProviders(
      [
        { name: 'throws-in-applies', required: true, applies: boom, run: async () => ({ condition: { name: 'throws-in-applies', status: 'pass', detail: '' } }) },
        { name: 'throws-in-run', required: true, run: async () => boom() },
      ],
      ctx(),
    )
    expect(evaluated.map((e) => [e.condition.name, e.condition.status, e.condition.reason])).toEqual([
      ['throws-in-applies', 'unknown', 'sandbox-unavailable'],
      ['throws-in-run', 'unknown', 'sandbox-unavailable'],
    ])
    for (const e of evaluated) expect(GATE_UNKNOWN_REASON_SIDE[e.condition.reason!]).toBe('neat')
  })

  it('a pull request that breaks a valid neat.json reads unknown with a repo-side reason', async () => {
    await fs.writeFile(path.join(base, 'neat.json'), JSON.stringify({ version: 1, app: { port: 3000 } }))
    await fs.writeFile(path.join(head, 'neat.json'), '{ not json')
    const providers = await brokenSettingsProvider(base, head)
    expect(providers.map((p) => p.name)).toEqual(['neat-json'])
    const { evaluated } = await evaluateGateProviders(providers, ctx())
    const unknowns = evaluated.map((e) => e.condition).filter((c) => c.status === 'unknown')
    expect(unknowns.map((c) => [c.name, c.reason])).toEqual([['neat-json', 'no-runtime-plan']])
    expect(GATE_UNKNOWN_REASON_SIDE['no-runtime-plan']).toBe('repo')
    expectEveryUnknownHasAReason(unknowns)
  })

  it('names a reason for every way a boot can fail', () => {
    const all: BootFailure[] = ['no-docker', 'bad-qa-config', 'no-plan', 'no-start-command', 'context-failed', 'build-failed', 'build-timed-out', 'start-failed', 'app-exited', 'user-refused', 'sandbox-failed', 'not-ready', 'port-guessed', 'outside-repo']
    for (const f of all) expect(GATE_UNKNOWN_REASON_SIDE[bootFailureReason(f)], f).toBeDefined()
    // NEAT's own git listing of the checkout failing is NEAT's; no answer on NEAT's guessed port is the repo's to say (neat-c7).
    expect(GATE_UNKNOWN_REASON_SIDE[bootFailureReason('context-failed')]).toBe('neat')
    expect(bootFailureReason('port-guessed')).toBe('sandbox-unavailable')
    expect(bootFailureReason('outside-repo')).toBe('sandbox-unavailable')
    expect(bootFailureReason('user-refused')).toBe('sandbox-unavailable')
  })
})
