import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { appArgs, DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { readQaConfig } from '../src/sandbox/qa-config.js'
import {
  fillPathTemplate,
  routeCalls,
  sandboxRoutesProvider,
  type SandboxRoutesEvidence,
} from '../src/sandbox/routes-provider.js'

// The sandboxed route calls (#1777), with Docker stood in for by a scripted `Exec`. The app
// "answers" through `statusFor`; everything else about the fake succeeds unless overridden.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

function fakeDocker(opts: { statusFor?: (path: string) => number | null; running?: boolean; fail?: string[] } = {}) {
  const calls: string[][] = []
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (opts.fail?.includes(args[0]!)) return ok({ code: 1 })
    if (args[0] === 'inspect') return ok({ stdout: `${opts.running ?? true}\n` })
    // The driver is the `run` that is not detached: its last argument is the request list.
    if (args[0] === 'run' && !args.includes('--detach')) {
      const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
      return ok({ stdout: JSON.stringify(requests.map((r) => (opts.statusFor ?? (() => 200))(r.path))) + '\n' })
    }
    return ok()
  }
  const driven = (): string[] =>
    calls
      .filter((c) => c[1] === 'run' && !c.includes('--detach'))
      .flatMap((c) => (JSON.parse(c[c.length - 1]!) as Array<{ method: string; path: string }>).map((r) => `${r.method} ${r.path}`))
  return { exec, calls, driven }
}

function graphOf(routes: Array<[string, string]>): NeatGraph {
  const g = makeGraph()
  for (const [method, pathTemplate] of routes) {
    const id = `route:svc:${method} ${pathTemplate}`
    g.addNode(id, { id, type: NodeType.RouteNode, name: pathTemplate, service: 'svc', method, pathTemplate, declaredBy: 'code' } as never)
  }
  return g
}

let dir: string
const ctx = (routes: Array<[string, string]>): GateContext => ({
  baseDir: dir,
  headDir: dir,
  baseGraph: makeGraph(),
  headGraph: graphOf(routes),
  changedPaths: [],
})
const startable = (): Promise<void> =>
  fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('the sandboxed routes provider', () => {
  it('passes when every route answers below 500, counting a 404 as an answer', async () => {
    await startable()
    const docker = fakeDocker({ statusFor: (p) => (p.startsWith('/users/') ? 404 : 200) })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/'], ['GET', '/users/:id']]))
    expect(r.status).toBe('pass')
    expect((r.evidence as SandboxRoutesEvidence).called).toBe(2)
  })

  it('fails on a 5xx or a route that does not answer, and names the routes by template', async () => {
    await startable()
    const docker = fakeDocker({ statusFor: (p) => (p === '/boom' ? 500 : p === '/hang' ? null : 200) })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/'], ['GET', '/boom'], ['GET', '/hang']]))
    expect(r.status).toBe('fail')
    expect((r.evidence as SandboxRoutesEvidence).errored).toEqual([
      { method: 'GET', pathTemplate: '/boom', status: 500 },
      { method: 'GET', pathTemplate: '/hang', status: null },
    ])
  })

  it('calls only GET and HEAD unless other methods are asked for', async () => {
    await startable()
    const routes: Array<[string, string]> = [['GET', '/a'], ['POST', '/a'], ['DELETE', '/a'], ['HEAD', '/a']]
    const safe = fakeDocker()
    await sandboxRoutesProvider({ exec: safe.exec }).run(ctx(routes))
    expect(safe.driven().filter((c) => c.endsWith(' /a'))).toEqual(['GET /a', 'HEAD /a'])
    const all = fakeDocker()
    await sandboxRoutesProvider({ exec: all.exec, methods: ['GET', 'POST'] }).run(ctx(routes))
    expect(all.driven()).toContain('POST /a')
  })

  it('is unknown with no routes, and boots nothing', async () => {
    await startable()
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([]))
    expect(r.status).toBe('unknown')
    expect(docker.calls).toEqual([])
  })

  it('is unknown when there is no way to start the app', async () => {
    await fs.writeFile(path.join(dir, 'package.json'), '{}')
    const r = await sandboxRoutesProvider({ exec: fakeDocker().exec }).run(ctx([['GET', '/']]))
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxRoutesEvidence).outcome).toBe('no-start-command')
  })

  it('is unknown when the app exits before it answers, and still cleans up', async () => {
    await startable()
    const docker = fakeDocker({ running: false })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/']]))
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxRoutesEvidence).outcome).toBe('start-failed')
    expect(docker.calls.some((c) => c[1] === 'network' && c[2] === 'rm')).toBe(true)
    expect(docker.calls.some((c) => c[1] === 'rmi')).toBe(true)
  })

  it('is unknown when Docker is missing or the image does not build', async () => {
    await startable()
    const noDocker = await sandboxRoutesProvider({ exec: fakeDocker({ fail: ['version'] }).exec }).run(ctx([['GET', '/']]))
    const noBuild = await sandboxRoutesProvider({ exec: fakeDocker({ fail: ['build'] }).exec }).run(ctx([['GET', '/']]))
    expect((noDocker.evidence as SandboxRoutesEvidence).outcome).toBe('no-docker')
    expect((noBuild.evidence as SandboxRoutesEvidence).outcome).toBe('build-failed')
    expect([noDocker.status, noBuild.status]).toEqual(['unknown', 'unknown'])
  })

  it('puts the app on an internal network and publishes nothing', async () => {
    await startable()
    const docker = fakeDocker()
    await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/']]))
    expect(docker.calls.some((c) => c[1] === 'network' && c[2] === 'create' && c.includes('--internal'))).toBe(true)
    for (const call of docker.calls) {
      for (const flag of ['-p', '--publish', '-P', '--publish-all', '-v', '--volume', '--mount', '--env-file', '--privileged']) {
        expect(call).not.toContain(flag)
      }
    }
  })
})

describe('the app container flags', () => {
  it('passes only the declared environment', () => {
    const args = appArgs({ image: 'i', name: 'n', network: 'net', command: null, env: { PORT: '3000' }, limits: DEFAULT_LIMITS })
    expect(args.filter((a) => a === '--env')).toHaveLength(1)
    expect(args).toContain('PORT=3000')
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual(['--network', 'net'])
  })
})

describe('turning extracted routes into calls', () => {
  it('fills path parameters in each template style', () => {
    expect(fillPathTemplate('/users/:id')).toBe('/users/1')
    expect(fillPathTemplate('/users/{userId}/posts/{postId}')).toBe('/users/1/posts/1')
    expect(fillPathTemplate('/blog/[slug]')).toBe('/blog/1')
    expect(fillPathTemplate('/docs/[...path]')).toBe('/docs/x')
    expect(fillPathTemplate('/items/<int:item_id>')).toBe('/items/1')
    expect(fillPathTemplate('/files/*')).toBe('/files/x')
    expect(fillPathTemplate('health')).toBe('/health')
  })

  it('calls each distinct method and path once', () => {
    const calls = routeCalls(graphOf([['GET', '/users/:id'], ['GET', '/users/{id}'], ['get', '/']]))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /', 'GET /users/1'])
  })
})

describe('the QA file', () => {
  it('is empty when missing, and rejected when malformed', async () => {
    expect(await readQaConfig(dir)).toEqual({ ok: true, config: {} })
    await fs.mkdir(path.join(dir, '.neat'))
    await fs.writeFile(path.join(dir, '.neat/qa.json'), '{ not json')
    expect(await readQaConfig(dir)).toMatchObject({ ok: false })
    await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ app: { port: 'eighty' } }))
    expect(await readQaConfig(dir)).toMatchObject({ ok: false })
    await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ app: { start: 'node s.js', port: 4000 } }))
    expect(await readQaConfig(dir)).toMatchObject({ ok: true, config: { app: { port: 4000 } } })
  })
})
