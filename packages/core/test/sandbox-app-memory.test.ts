import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { bootFailureReason, withSandboxedApp } from '../src/sandbox/app.js'
import { appMemoryMb, DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// The app's memory, and an app that runs out of it (sandbox-qa.md sections 1 and 3). Docker is a stand-in.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
const machine = (mb: number): Exec => async () => ok({ stdout: `${mb * 1024 * 1024} 8\n` })

describe("the app's memory", () => {
  it.each<[string, Exec, number]>([
    ['the floor on a small machine', machine(4096), 2048],
    ["the test run's, less the browser and the driver", machine(8192), 6144 - 2048 - 256],
    ['the ceiling on a big machine', machine(65_536), 4096],
    ['the floor when Docker cannot size the machine', async () => ok({ code: 1 }), 2048],
    ['the floor when Docker says something else', async () => ok({ stdout: 'unknown' }), 2048],
  ])('is %s', async (_name, exec, mb) => {
    expect(await appMemoryMb(exec)).toBe(mb)
  })
  it('leaves room for what the caller starts beside the app', async () => {
    expect(await appMemoryMb(machine(8192), 256)).toBe(6144 - 2048 - 256 - 256)
    expect(await appMemoryMb(machine(65_536), Infinity)).toBe(2048)
  })
})

describe('an app that runs out of memory', () => {
  const dirs: Record<'base' | 'head', string> = { base: '', head: '' }
  beforeEach(async () => {
    for (const side of ['base', 'head'] as const) {
      const dir = (dirs[side] = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-app-memory-')))
      await fs.mkdir(path.join(dir, '.neat'))
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
      await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ version: 1, app: { port: 3000, ready: { timeoutSeconds: 1 } } }))
    }
  })
  afterEach(async () => {
    for (const dir of Object.values(dirs)) await fs.rm(dir, { recursive: true, force: true })
  })

  /** A Docker on an 8 GB machine whose app is in `state`: running, exit code, killed for memory. */
  function docker(state: string) {
    const starts: string[][] = []
    const exec: Exec = async (_c, args) => {
      if (args[0] === 'info') return ok({ stdout: `${8192 * 1024 * 1024} 8\n` })
      if (args[0] === 'inspect') return ok({ stdout: `${state}\n` })
      if (args[0] === 'run' && args.includes('--detach')) starts.push(args)
      else if (args[0] === 'run') return ok({ stdout: '[null]\n' })
      return ok()
    }
    return { exec, starts }
  }
  const boot = async (state: string, limits = DEFAULT_LIMITS) => {
    const { exec, starts } = docker(state)
    return { ran: await withSandboxedApp(dirs.head, { exec, limits }, async () => null), starts }
  }

  it.each([
    ['is killed itself', 'false 137 true'],
    ['exits 1 after a child process was killed', 'false 1 true'],
    ['never answers after a child process was killed', 'true 0 true'],
  ])('is told with the limit it had when it %s, and is not started again', async (_name, state) => {
    const { ran, starts } = await boot(state)
    expect(ran).toMatchObject({ ok: false, failure: 'out-of-memory', detail: "the app ran out of the 3840 MB of memory NEAT's sandbox gives it, before it answered (the start script)" })
    expect(starts).toHaveLength(1)
    expect(starts[0]).toEqual(expect.arrayContaining(['--memory', '3840m', '--memory-swap', '3840m']))
    expect(bootFailureReason('out-of-memory')).toBe('sandbox-unavailable')
  })

  it('is not told so when it exits 137 by itself', async () => {
    expect((await boot('false 137 false')).ran).toMatchObject({ ok: false, failure: 'app-exited', detail: expect.stringContaining('exited with code 137') })
  })

  it("keeps a caller's own limit", async () => {
    const { ran, starts } = await boot('false 1 true', { ...DEFAULT_LIMITS, memoryMb: 512 })
    expect(starts[0]).toEqual(expect.arrayContaining(['--memory', '512m']))
    expect(ran).toMatchObject({ detail: expect.stringContaining('the 512 MB') })
  })

  it('leaves a check unknown when the change goes over the limit, never a pass', async () => {
    const graph = makeGraph()
    graph.addNode('r', { id: 'r', type: NodeType.RouteNode, name: '/a', service: 'svc', method: 'GET', pathTemplate: '/a', declaredBy: 'code' } as never)
    const { exec, starts } = docker('false 1 true')
    const r = await sandboxRoutesProvider({ exec }).run({ baseDir: dirs.base, headDir: dirs.head, baseGraph: graph, headGraph: graph, changedPaths: [] })
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable', detail: expect.stringContaining('ran out of the 3840 MB of memory'), evidence: { outcome: 'out-of-memory' } })
    expect(starts).toHaveLength(1)
  })
})
