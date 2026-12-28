import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { coverageOf } from '../src/recon-worker.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { runReconOracles } from '../src/sandbox/recon-oracle-run.js'
import { sandboxReplayProvider } from '../src/sandbox/replay-provider.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { sandboxStepsProvider } from '../src/sandbox/steps-provider.js'

// An app or a compose service killed at the memory cap NEAT gave it (neat#2549): unknown on NEAT's side when
// Docker confirms it, never a fail, and the coverage note says so, since a hosted run never sends the detail.
// Docker is a stand-in that keeps each app's state.

type Side = 'base' | 'head'
/** How a side's app ends: before it answers, or on a call to `/dies`. `oom` is Docker's own word for why. */
interface Death { when: 'starting' | 'running'; exit: number; oom: boolean }
type Deaths = Partial<Record<Side, Death>>

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function setUp(deaths: Deaths, files: Record<string, string> = {}): Promise<{ exec: Exec; ctx: GateContext }> {
  const made = {} as Record<Side, string>
  for (const side of ['base', 'head'] as const) {
    const dir = (made[side] = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-oom-')))
    dirs.push(dir)
    const all = { side, 'package.json': JSON.stringify({ name: 'app', scripts: { start: 'node server.js' } }), ...files }
    for (const [name, text] of Object.entries(all)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
      await fs.writeFile(path.join(dir, name), text)
    }
  }
  const images = new Map<string, Side>()
  const boxes = new Map<string, { side: Side; dead?: Death }>()
  const exec: Exec = async (_cmd, args) => {
    const last = args[args.length - 1]!
    if (args.includes('/usr/bin/id')) return ok({ stdout: '1000\n' })
    if (args[0] === 'build') {
      let side: Side | undefined
      try { side = readFileSync(path.join(last, 'side'), 'utf8') as Side } catch { /* a layer NEAT builds on another image */ }
      const from = readFileSync(args[args.indexOf('--file') + 1]!, 'utf8').match(/^FROM (\S+)/)![1]!
      side ??= images.get(from)
      if (side) images.set(args[args.indexOf('--tag') + 1]!, side)
      return ok()
    }
    if (args[0] === 'image') return ok({ stdout: args.includes('{{.Config.User}}') ? 'node\n' : 'null|null\n' })
    if (args[0] === 'rm') for (const a of args) boxes.delete(a)
    if (args[0] === 'inspect') {
      const box = boxes.get(last)
      if (!box) return last.includes('sink') ? ok({ stdout: 'true false\n' }) : ok({ code: 1 })
      const said: Record<string, string> = { Running: String(!box.dead), ExitCode: String(box.dead?.exit ?? 0), OOMKilled: String(box.dead?.oom ?? false) }
      return ok({ stdout: args[2]!.replace(/\{\{\.State\.(\w+)\}\}/g, (_m, field: string) => said[field] ?? '') + '\n' })
    }
    // The Recon checks read their span sink back with `docker cp`.
    if (args[0] === 'cp') await fs.writeFile(last, args[1]!.endsWith('truncated') ? '0' : '')
    if (args[0] !== 'run') return ok()
    const name = args[args.indexOf('--name') + 1]!
    const image = args.find((a) => images.has(a))
    if (args.includes('--detach') && image) {
      const side = images.get(image)!
      const death = deaths[side]
      boxes.set(name, { side, ...(death?.when === 'starting' ? { dead: death } : {}) })
      return ok()
    }
    // A probe of a compose service's port, or a driver's calls: both name the container's side by what runs.
    const box = [...boxes.values()][0]
    if (name.includes('-probe-')) return ok({ code: box && !box.dead ? 0 : 1 })
    if (!args.some((a) => a.startsWith('http://'))) return ok()
    const answers = (JSON.parse(last) as Array<{ path: string }>).map((r) => {
      if (!box || box.dead) return null
      if (r.path === '/dies' && deaths[box.side]?.when === 'running') {
        box.dead = deaths[box.side]
        return null
      }
      return 200
    })
    return ok({ stdout: JSON.stringify(answers) + '\n' })
  }
  const graph = makeGraph()
  for (const p of ['/a', '/dies']) graph.addNode(p, { id: p, type: NodeType.RouteNode, name: p, service: 'app', method: 'GET', pathTemplate: p, declaredBy: 'code' } as never)
  return { exec, ctx: { baseDir: made.base, headDir: made.head, baseGraph: makeGraph(), headGraph: graph, changedPaths: [] } as unknown as GateContext }
}

const OOM = { exit: 137, oom: true }
const routes = async (deaths: Deaths, files?: Record<string, string>) => {
  const { exec, ctx } = await setUp(deaths, files)
  return sandboxRoutesProvider({ exec }).run(ctx)
}

describe('an app killed at its memory cap', () => {
  it('while starting, on head only: unknown on NEAT\'s side, and the note says only the changed version ran out', async () => {
    const r = await routes({ head: { when: 'starting', ...OOM } })
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r.coverage?.note).toBe('the app ran out of the memory NEAT gives it (2 GB) while starting; only the changed version did, base stayed within it')
    expect(r.detail).toContain('ran out of the memory NEAT gives it')
    // What a hosted run keeps of it.
    expect(coverageOf(r.coverage)?.note).toBe(r.coverage?.note)
  })

  it('on both sides: doesn\'t blame the changed version', async () => {
    const r = await routes({ base: { when: 'starting', ...OOM }, head: { when: 'starting', ...OOM } })
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r.coverage?.note).toBe('the app ran out of the memory NEAT gives it (2 GB) while starting')
  })

  it('while running, on head only: never the fail that its missing answers would have been', async () => {
    const r = await routes({ head: { when: 'running', ...OOM } })
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r.coverage?.note).toBe('the app ran out of the memory NEAT gives it (2 GB) while running; only the changed version did, base stayed within it')
    // The same death with another cause is still the change's.
    expect((await routes({ head: { when: 'running', exit: 1, oom: false } })).status).toBe('fail')
  })

  it('says building when the start command builds the app first', async () => {
    const r = await routes({ head: { when: 'starting', ...OOM } }, { '.neat/qa.json': JSON.stringify({ app: { start: 'npx next build && npx next start' } }) })
    expect(r.coverage?.note).toContain('while building or starting')
  })

  it.each([[137, true], [1, false]])('exit %i without Docker\'s word on memory stays the repo\'s, and mentions memory: %s', async (exit, mentions) => {
    const r = await routes({ head: { when: 'starting', exit, oom: false } })
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect(r.detail).toContain(`exited with code ${exit}`)
    if (mentions) expect(r.coverage?.note).toContain("often means it ran out of memory, but Docker didn't confirm that")
    else expect(r.coverage).toBeUndefined()
  })
})

describe('the other checks that start the app', () => {
  const qa = { '.neat/qa.json': JSON.stringify({ steps: [{ name: 'dies', request: { path: '/dies' }, expect: { status: 200 } }] }) }
  const traffic = { '.neat/traffic.json': JSON.stringify({ requests: [{ method: 'GET', path: '/dies' }] }) }
  const compose = { 'compose.yaml': 'services:\n  api:\n    build: .\n    expose: ["3001"]\n' }

  it.each([['one app', {}], ['a compose service', compose]])('steps: %s killed on the way is unknown, never a fail', async (_what, more) => {
    for (const when of ['starting', 'running'] as const) {
      const { exec, ctx } = await setUp({ head: { when, ...OOM } }, { ...qa, ...more })
      const r = await sandboxStepsProvider({ exec }).run(ctx)
      expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
      expect(r.coverage?.note).toContain(`ran out of the memory NEAT gives it (2 GB) while ${when}`)
    }
  })

  it('replay and the Recon checks ran base first, so they say only the changed version ran out', async () => {
    const { exec, ctx } = await setUp({ head: { when: 'running', ...OOM } }, { ...qa, ...traffic })
    const replay = await sandboxReplayProvider({ exec }).run(ctx)
    const oracles = await runReconOracles(ctx, { exec, sleep: async () => undefined })
    for (const r of [replay, oracles['recon-errors']]) {
      expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
      expect(r.coverage?.note, r.detail).toContain('only the changed version did')
    }
  })
})
