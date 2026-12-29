import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import { buildImageRetryingFetch, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { LAYER_FAILED, RECEIVER_FAILED, runReconOracles } from '../src/sandbox/recon-oracle-run.js'

// The two parts the sandbox starts beside a Node app fail in their own words (neat#2448): one shared
// sentence ("the containers beside the app could not be started") hid which it was. Both are NEAT's
// side. A layer build that fails is retried once; a timeout stands (neat#2606).

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })
const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

describe('buildImageRetryingFetch', () => {
  const opts = { contextDir: '/c', dockerfile: '/c/Dockerfile', tag: 't', id: 'i', timeoutMs: 1000 }
  const scripted = (answers: ExecResult[]) => {
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      return answers[Math.min(calls.length - 1, answers.length - 1)]!
    }
    return { exec, calls }
  }

  it('builds once more when a quiet build fails without naming the network error', async () => {
    // Docker --quiet prints only the failing instruction and its exit code, not npm's ENOTFOUND line.
    const d = scripted([ok({ code: 1, stderr: 'ERROR: process "/bin/sh -c npm install --no-audit --no-fund @neat.is/otel-node" did not complete successfully: exit code: 1' }), ok()])
    const r = await buildImageRetryingFetch(d.exec, opts)
    expect(r).toMatchObject({ code: 0, retried: true })
    expect(d.calls.filter((c) => c[0] === 'build')).toHaveLength(2)
  })

  it('never retries a timeout or a success', async () => {
    for (const first of [ok({ code: null, timedOut: true, stderr: 'ETIMEDOUT' }), ok()]) {
      const d = scripted([first, ok()])
      const r = await buildImageRetryingFetch(d.exec, opts)
      expect(r.retried).toBe(false)
      expect(d.calls).toHaveLength(1)
    }
  })

  it('reports the second failure when the retry fails too', async () => {
    const d = scripted([ok({ code: 1, stderr: 'ERROR: failed to solve: process "/bin/sh -c npm install" did not complete successfully: exit code: 1' }), ok({ code: 1, stderr: 'npm error code E500' })])
    expect(await buildImageRetryingFetch(d.exec, opts)).toMatchObject({ code: 1, retried: true, stderr: 'npm error code E500' })
  })
})

describe("a Node app's side, when what the sandbox starts beside it fails", () => {
  async function app(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-attach-fail-'))
    dirs.push(dir)
    await fs.mkdir(path.join(dir, '.neat'))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', scripts: { start: 'node server.js' } }))
    await fs.writeFile(path.join(dir, 'server.js'), "require('http').createServer((q, r) => r.end('ok')).listen(3000)\n")
    await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'home', request: { method: 'GET', path: '/' } }] }))
    return dir
  }
  // Docker as a script: every step succeeds unless `fail` says otherwise for it.
  const docker = (fail: { sink?: boolean; layer?: ExecResult[] }) => {
    const layerBuilds: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build') {
        const text = await fs.readFile(args[args.indexOf('--file') + 1]!, 'utf8').catch(() => '')
        if (text.includes('.neat-otel')) {
          layerBuilds.push(args)
          return fail.layer?.[layerBuilds.length - 1] ?? ok()
        }
        return ok()
      }
      if (args[0] === 'run' && args.some((a) => a.startsWith('neat-sink-'))) return fail.sink ? ok({ code: 1 }) : ok()
      return ok()
    }
    return { exec, layerBuilds }
  }
  const run = async (exec: Exec) => {
    const dir = await app()
    return runReconOracles({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] } as never, { exec, sleep: async () => {} })
  }

  it('says the trace receiver could not be started, on NEAT\'s side', async () => {
    const r = await run(docker({ sink: true }).exec)
    expect(r['recon-errors']).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r['recon-errors'].detail).toContain(RECEIVER_FAILED)
    expect(r['recon-errors'].detail).not.toContain('containers beside the app')
  })

  it('says the tracing layer could not be built, on NEAT\'s side', async () => {
    const quietFail = ok({ code: 1, stderr: 'ERROR: process "/bin/sh -c npm install --no-audit --no-fund @neat.is/otel-node" did not complete successfully: exit code: 1' })
    const d = docker({ layer: [quietFail, quietFail] })
    const r = await run(d.exec)
    expect(r['recon-errors']).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r['recon-errors'].detail).toContain(LAYER_FAILED)
    expect(d.layerBuilds).toHaveLength(2)
  })

  it('builds the layer once more after a quiet failure, and goes on when that build works', async () => {
    // A quiet build does not print npm's error; the retry cannot depend on reading it.
    const d = docker({ layer: [ok({ code: 1, stderr: 'ERROR: process "/bin/sh -c npm install --no-audit --no-fund @neat.is/otel-node" did not complete successfully: exit code: 1' }), ok()] })
    const r = await run(d.exec)
    // The failed build and its retry; the run then gets past the layer (the scripted app goes no further).
    expect(d.layerBuilds).toHaveLength(2)
    expect(r['recon-errors'].detail ?? '').not.toContain(LAYER_FAILED)
  })
})
