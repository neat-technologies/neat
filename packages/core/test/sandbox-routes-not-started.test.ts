import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { bootFailureReason, type BootFailure } from '../src/sandbox/app.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider, type SandboxRoutesEvidence } from '../src/sandbox/routes-provider.js'

// `routes` when head's app can't start and it only has handlers that serve every method (neat#2594).
// Docker is a stand-in: each side builds, exits or stays silent as its `Side` says.

interface Side {
  /** The planned command that fails, with its exit code. `times`: only that many builds fail. */
  build?: { command: string; code?: number; times?: number }
  buildTimesOut?: boolean
  /** The app exits with this code before it answers. */
  exits?: number
  logs?: string
  silent?: boolean
  /** Docker says the container ran out of memory. */
  oom?: boolean
  dockerfile?: string
}
type Routes = Array<[method: string, template: string]>
const EVERY: Routes = [['ALL', '/api/a'], ['ALL', '/api/b']]
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })

function graphOf(routes: Routes): NeatGraph {
  const g = makeGraph()
  for (const [method, pathTemplate] of routes) {
    const id = `route:svc:${method} ${pathTemplate}`
    g.addNode(id, { id, type: NodeType.RouteNode, name: pathTemplate, service: 'svc', method, pathTemplate, declaredBy: 'code' } as never)
  }
  return g
}

let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-routes-start-'))
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

async function run(sides: { head: Side; base: Side }, opts: { routes?: Routes; onBase?: Routes; deadline?: number; onBaseBuild?: () => void | Promise<void> } = {}) {
  const dirs = { head: path.join(root, 'head'), base: path.join(root, 'base') }
  for (const side of ['head', 'base'] as const) {
    await fs.mkdir(path.join(dirs[side], '.neat'), { recursive: true })
    await fs.writeFile(path.join(dirs[side], 'side'), side)
    await fs.writeFile(path.join(dirs[side], '.neat', 'qa.json'), JSON.stringify({ version: 1, app: { port: 3000, ready: { timeoutSeconds: 1 } } }))
    if (sides[side].dockerfile) await fs.writeFile(path.join(dirs[side], 'Dockerfile'), sides[side].dockerfile)
    else await fs.writeFile(path.join(dirs[side], 'package.json'), JSON.stringify({ scripts: { build: 'x', start: 'node server.js' } }))
  }
  const built: string[] = []
  const images = new Map<string, 'head' | 'base'>()
  let up: 'head' | 'base' = 'head'
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === 'build') {
      const side = readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') as 'head' | 'base'
      built.push(side)
      images.set(args[args.indexOf('--tag') + 1]!, side)
      if (side === 'base') await opts.onBaseBuild?.()
      const { build, buildTimesOut } = sides[side]
      if (buildTimesOut) return ok({ code: 1, timedOut: true })
      // A quiet build prints where it stopped, the command and its exit code, never the command's own output.
      if (build && built.filter((s) => s === side).length <= (build.times ?? Infinity))
        return ok({ code: 1, stderr: `Dockerfile:10\n--------------------\n  10 | >>> RUN ${build.command}\n--------------------\nERROR: failed to build: failed to solve: process "/bin/sh -c ${build.command}" did not complete successfully: exit code: ${build.code ?? 1}` })
    }
    if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'root\n' })
    if (args[0] === 'logs') return ok({ stderr: sides[up].logs ?? '' })
    if (args[0] === 'inspect') {
      const { exits, oom = false } = sides[up]
      if (args.includes('{{.State.ExitCode}}')) return ok({ stdout: `${exits ?? 0}\n` })
      return ok({ stdout: exits === undefined ? `true 0 ${oom}\n` : `false ${exits} ${oom}\n` })
    }
    if (args[0] === 'run' && args.includes('--detach')) up = images.get(args.find((a) => images.has(a))!)!
    else if (args[0] === 'run') return ok({ stdout: JSON.stringify((JSON.parse(args[args.length - 1]!) as unknown[]).map(() => (sides[up].silent ? null : 200))) + '\n' })
    return ok()
  }
  const routes = opts.routes ?? EVERY
  const result = await sandboxRoutesProvider({ exec, deadline: opts.deadline }).run({ baseDir: dirs.base, headDir: dirs.head, baseGraph: graphOf(opts.onBase ?? routes), headGraph: graphOf(routes), changedPaths: [] })
  return { result, evidence: result.evidence as SandboxRoutesEvidence, built }
}

const BUILD: Side = { build: { command: 'npm run build' } }

describe('routes when the app cannot start and only handlers that serve every method are left', () => {
  it.each<[string, Side, Side, string]>([
    ['the same build command fails', BUILD, BUILD, 'build-failed'],
    ['the app exits the same way', { exits: 1 }, { exits: 1 }, 'app-exited'],
    ['neither answers in its full time', { silent: true }, { silent: true }, 'not-ready'],
    [
      "the image's command is refused to an unprivileged user",
      { dockerfile: 'FROM node:20\nCMD ["x"]\n', exits: 1, logs: 'mkdir: EACCES: permission denied' },
      { dockerfile: 'FROM node:20\nCMD ["x"]\n', exits: 1, logs: 'mkdir: EACCES: permission denied' },
      'user-refused',
    ],
  ])('never passes when %s on both sides, and says it called nothing', async (_name, head, base, failure) => {
    const { result, evidence, built } = await run({ head, base })
    // nickjj/docker-django-example: two broken views passed here while the app never started (ADR-348).
    expect(result.status).toBe('unknown')
    expect(result.reason).toBe(bootFailureReason(failure as BootFailure))
    expect(result.coverage?.empty).toBeUndefined()
    expect(result.detail).toContain("NEAT called nothing: the app can't be started in the sandbox, with this change or without it")
    expect(result.coverage!.note).toContain('NEAT called nothing')
    expect(result.coverage!.note!.length).toBeLessThanOrEqual(200)
    expect(evidence).toMatchObject({ outcome: 'starts-on-neither', called: 0, baseFailure: failure })
    // A failed build on base is made once more, in case it only lost the network.
    expect(built).toEqual(failure === 'build-failed' ? ['head', 'base', 'base'] : ['head', 'base'])
  })

  it.each<[string, Side, Side, string]>([
    ['base fails at another build command', BUILD, { build: { command: 'npm install' } }, "can't say it stops in the same way"],
    ['the build command exits with another code', BUILD, { build: { command: 'npm run build', code: 2 } }, "can't say it stops in the same way"],
    ['base builds and then exits', BUILD, { exits: 1 }, "can't say it stops in the same way"],
    ["base's app exits with the same code after running out of memory", { exits: 1 }, { exits: 1, oom: true }, "can't say it stops in the same way"],
    ['base exits with another code', { exits: 1 }, { exits: 2 }, "can't say it stops in the same way"],
    ['base exits and head never answers', { silent: true }, { exits: 1 }, "can't say it stops in the same way"],
    ["base's build fails once and its app then exits", BUILD, { build: { command: 'npm run build', times: 1 }, exits: 1 }, "can't say it stops in the same way"],
  ])('stays unknown when %s', async (_name, head, base, why) => {
    const { result, evidence, built } = await run({ head, base })
    expect(result.status).toBe('unknown')
    expect(result.detail).toContain(why)
    expect(evidence.outcome).not.toBe('starts-on-neither')
    expect(built).toContain('base')
  })

  // ADR-348: what worked before and doesn't now is a break, whatever routes the app has.
  it.each<[string, Side, Side, string[]]>([
    ['the change breaks the build', BUILD, {}, ['head', 'base', 'head']],
    ['the change makes the app exit', { exits: 1 }, {}, ['head', 'base', 'head']],
    ['head never answers and base does', { silent: true }, {}, ['head', 'base', 'head']],
    ["base's build fails once, as from a short network fault, and then starts", BUILD, { build: { command: 'npm run build', times: 1 } }, ['head', 'base', 'base', 'head']],
  ])('fails, after a second try, when %s', async (_name, head, base, order) => {
    const { result, evidence, built } = await run({ head, base })
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('the app starts without this change and not with it, twice')
    expect(evidence.outcome).toBe('start-broken')
    expect(built).toEqual(order)
    // The same with a route somebody declared, where base builds once.
    const declared = await run({ head, base }, { routes: [['GET', '/a']] })
    expect(declared.result.status).toBe(base.build ? 'unknown' : 'fail')
  })

  it("is quarantined when head's build fails once and base's app starts", async () => {
    const { result } = await run({ head: { build: { command: 'npm run build', times: 1 } }, base: {} })
    expect(result).toMatchObject({ status: 'unknown', reason: 'quarantined' })
  })

  it('stays unknown when base starts and there is no time for the second try, and says so', async () => {
    const { result, built } = await run({ head: BUILD, base: {} }, { deadline: Date.now() + 23_000, onBaseBuild: () => new Promise((r) => setTimeout(r, 3_100)) })
    expect(result).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    expect(result.detail).toContain('no time left')
    expect(built).toEqual(['head', 'base'])
  })

  it.each<[string, Side]>([
    ['was killed', { exits: 137, oom: true }],
    ['ran out of memory in a child process and exited 1', { exits: 1, oom: true }],
    ['ran out of memory in a child process and never answered', { silent: true, oom: true }],
    ['exited 137 by itself', { exits: 137 }],
    ['aborted, as Node does when its heap is full', { exits: 134 }],
    ['had its build killed', { build: { command: 'npm run build', code: 137 } }],
    ['had its build aborted', { build: { command: 'npm run build', code: 134 } }],
    ['ran out of time to build', { buildTimesOut: true }],
    ["failed in the repo's own Dockerfile, where no step is named", { dockerfile: 'FROM node:20\nRUN x\n', build: { command: 'x' } }],
  ])('stays unknown and leaves base alone when head %s, even if base would do the same', async (_name, side) => {
    const { result, built } = await run({ head: side, base: side })
    expect(result.status).toBe('unknown')
    expect(built).not.toContain('base')
  })

  it.each<[string, Routes, Routes]>([
    ['head declares a GET', [...EVERY, ['GET', '/a']], EVERY],
    ['base declared a GET that head no longer has', EVERY, [...EVERY, ['GET', '/a']]],
    ['a declared GET is skipped as destructive', [...EVERY, ['GET', '/logout']], EVERY],
  ])('blocks and blames nobody when both fail alike and %s', async (_name, routes, onBase) => {
    const { result, built } = await run({ head: BUILD, base: BUILD }, { routes, onBase })
    expect(result).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    expect(result.detail).toContain("base's app doesn't start either")
    expect(built).toEqual(['head', 'base'])
  })

  it('stays unknown without starting base when the run has no time for it, and says so', async () => {
    const { result, built } = await run({ head: BUILD, base: BUILD }, { deadline: Date.now() + 15_000 })
    expect(result).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    expect(result.detail).toContain('no time left')
    expect(built).toEqual(['head'])
  })

  it('stays unknown when there is no time to build base a second time, and says so', async () => {
    // About 3 s to use, and base's first build takes 2 of them.
    const { result, built } = await run({ head: BUILD, base: BUILD }, { deadline: Date.now() + 23_000, onBaseBuild: () => new Promise((r) => setTimeout(r, 2_000)) })
    expect(result).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    expect(result.detail).toContain('no time left to build it again')
    expect(built).toEqual(['head', 'base'])
  })

  it("stays unknown when the run's time cuts base's wait short", async () => {
    // 20 s are kept for cleaning up. Head takes about a second, and base's slower build eats into its own second.
    const { result, built } = await run({ head: { silent: true }, base: { silent: true } }, { deadline: Date.now() + 23_000, onBaseBuild: () => new Promise((r) => setTimeout(r, 1_800)) })
    expect(built).toEqual(['head', 'base'])
    expect(result).toMatchObject({ status: 'unknown', reason: 'repo-timeout' })
    expect(result.detail).toContain('no time left')
  })
})
