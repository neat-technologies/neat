import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { sandboxReplayProvider, type SandboxReplayEvidence } from '../src/sandbox/replay-provider.js'

// The sandboxed traffic replay (#1777), with Docker stood in for by a scripted `Exec`. The fake
// remembers which checkout was built last, so `answer` knows which side it is speaking for.

type Side = 'base' | 'head'
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

let dir: string
let baseDir: string

function fakeDocker(opts: { answer?: (path: string, side: Side, method: string) => number | null; failBuild?: Side } = {}) {
  const calls: string[][] = []
  const sent: Record<Side, string[]> = { base: [], head: [] }
  let side: Side = 'head'
  let probed = false
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'build') {
      // The build reads a copy of the checkout; the marker file says which one.
      side = readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') === 'base' ? 'base' : 'head'
      probed = false
      if (opts.failBuild === side) return ok({ code: 1 })
    }
    if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
    if (args[0] === 'run' && !args.includes('--detach')) {
      // The first request-container run after a build is the readiness probe.
      if (!probed) {
        probed = true
        return ok({ stdout: '[200]\n' })
      }
      const requests = JSON.parse(args[args.length - 1]!) as Array<{ method: string; path: string }>
      sent[side].push(...requests.map((r) => `${r.method} ${r.path}`))
      return ok({ stdout: JSON.stringify(requests.map((r) => (opts.answer ?? (() => 200))(r.path, side, r.method))) + '\n' })
    }
    return ok()
  }
  return { exec, calls, sent }
}

const ctx = (): GateContext => ({ baseDir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
const traffic = async (where: string, requests: unknown): Promise<void> => {
  await fs.mkdir(path.join(where, '.neat'), { recursive: true })
  await fs.writeFile(path.join(where, '.neat/traffic.json'), JSON.stringify({ requests }))
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-'))
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-base-'))
  await fs.writeFile(path.join(baseDir, 'side'), 'base')
  await fs.writeFile(path.join(dir, 'side'), 'head')
  for (const d of [dir, baseDir]) {
    await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
  }
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
  await fs.rm(baseDir, { recursive: true, force: true })
})

describe('the sandboxed replay provider', () => {
  it('passes when head answers every recorded request as base does, error statuses included', async () => {
    await traffic(baseDir, [{ path: '/a' }, { method: 'post', path: '/b', body: '{"x":1}' }, { path: '/missing', status: 200 }])
    const docker = fakeDocker({ answer: (p) => (p === '/missing' ? 404 : 200) })
    const r = await sandboxReplayProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect((r.evidence as SandboxReplayEvidence).replayed).toBe(3)
    expect(docker.sent.base).toEqual(['GET /a', 'POST /b', 'GET /missing'])
    expect(docker.sent.head).toEqual(docker.sent.base)
  })

  it('fails on a request head answers with a different status, and names it', async () => {
    await traffic(baseDir, [{ path: '/a' }, { path: '/b' }, { path: '/c' }])
    const docker = fakeDocker({ answer: (p, side) => (side === 'head' && p === '/b' ? 500 : side === 'head' && p === '/c' ? null : 200) })
    const r = await sandboxReplayProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('fail')
    expect((r.evidence as SandboxReplayEvidence).changed).toEqual([
      { method: 'GET', path: '/b', baseStatus: 200, headStatus: 500 },
      { method: 'GET', path: '/c', baseStatus: 200, headStatus: null },
    ])
  })

  it('still replays a base request that head removed, and adds the ones head recorded', async () => {
    await traffic(baseDir, [{ path: '/kept' }, { path: '/removed' }])
    await traffic(dir, [{ path: '/kept' }, { path: '/new' }])
    const docker = fakeDocker()
    await sandboxReplayProvider({ exec: docker.exec }).run(ctx())
    expect(docker.sent.head).toEqual(['GET /kept', 'GET /removed', 'GET /new'])
  })

  it('is unknown when either side cannot be booted', async () => {
    await traffic(baseDir, [{ path: '/a' }])
    const noBase = await sandboxReplayProvider({ exec: fakeDocker({ failBuild: 'base' }).exec }).run(ctx())
    const noHead = await sandboxReplayProvider({ exec: fakeDocker({ failBuild: 'head' }).exec }).run(ctx())
    expect([noBase.status, noHead.status]).toEqual(['unknown', 'unknown'])
    expect(noBase.evidence as SandboxReplayEvidence).toMatchObject({ outcome: 'base-not-bootable', baseFailure: 'build-failed' })
    expect((noHead.evidence as SandboxReplayEvidence).outcome).toBe('build-failed')
  })

  it('is unknown with no traffic or a malformed file, and boots nothing', async () => {
    const empty = fakeDocker()
    const none = await sandboxReplayProvider({ exec: empty.exec }).run(ctx())
    expect((none.evidence as SandboxReplayEvidence).outcome).toBe('no-traffic')
    await traffic(dir, [{ path: 'no-slash' }])
    const bad = await sandboxReplayProvider({ exec: empty.exec }).run(ctx())
    expect((bad.evidence as SandboxReplayEvidence).outcome).toBe('bad-traffic')
    expect([none.status, bad.status]).toEqual(['unknown', 'unknown'])
    expect(empty.calls).toEqual([])
  })

  it('keeps headers and bodies out of the evidence', async () => {
    await traffic(baseDir, [{ method: 'POST', path: '/login', headers: { authorization: 'Bearer s3cret' }, body: 'pw=hunter2' }])
    const docker = fakeDocker({ answer: (_p, side) => (side === 'head' ? 500 : 200) })
    const r = await sandboxReplayProvider({ exec: docker.exec }).run(ctx())
    expect(JSON.stringify(r)).not.toMatch(/s3cret|hunter2/)
  })
})
