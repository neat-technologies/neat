import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { readQaConfig } from '../src/sandbox/qa-config.js'
import { QaStepSchema } from '@neat.is/types'
import { gradeStep, sandboxStepsProvider, type SandboxStepsEvidence } from '../src/sandbox/steps-provider.js'

// The sandboxed QA steps (#1777), with Docker stood in for by a scripted `Exec`. The app
// "answers" through `answer`, which sees each request as the request container received it.

interface Sent {
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
  contains?: string
}

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

function fakeDocker(opts: { answer?: (r: Sent) => { status: number | null; body?: string }; driverFails?: boolean } = {}) {
  const calls: string[][] = []
  const sent: Sent[] = []
  let probed = false
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
    if (args[0] === 'run' && !args.includes('--detach')) {
      const requests = JSON.parse(args[args.length - 1]!) as Sent[]
      // The first request-container run is the readiness probe.
      if (!probed) {
        probed = true
        return ok({ stdout: '[200]\n' })
      }
      if (opts.driverFails) return ok({ code: 1 })
      sent.push(...requests)
      const out = requests.map((r) => {
        const a = (opts.answer ?? (() => ({ status: 200 })))(r)
        if (a.status === null) return null
        return r.contains === undefined ? a.status : { status: a.status, contains: (a.body ?? '').includes(r.contains) }
      })
      return ok({ stdout: JSON.stringify(out) + '\n' })
    }
    return ok()
  }
  return { exec, calls, sent }
}

let dir: string
let baseDir: string
const ctx = (): GateContext => ({ baseDir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
const repo = async (qa?: unknown): Promise<void> => {
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
  if (qa === undefined) return
  await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
  await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify(qa))
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-'))
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-base-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
  await fs.rm(baseDir, { recursive: true, force: true })
})
const baseQa = async (qa: unknown): Promise<void> => {
  await fs.mkdir(path.join(baseDir, '.neat'), { recursive: true })
  await fs.writeFile(path.join(baseDir, '.neat/qa.json'), JSON.stringify(qa))
}

describe('the sandboxed steps provider', () => {
  it('passes when every step in the QA file passes, and reports each one', async () => {
    await repo({
      steps: [
        { name: 'health answers', request: { path: '/health' }, expect: { status: 200, bodyContains: 'ok' } },
        { name: 'makes a user', request: { method: 'post', path: '/users', body: { name: 'a' } }, expect: { status: [200, 201] } },
      ],
    })
    const docker = fakeDocker({ answer: (r) => (r.method === 'POST' ? { status: 201 } : { status: 200, body: '{"ok":true}' }) })
    const r = await sandboxStepsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect((r.evidence as SandboxStepsEvidence).steps).toEqual([
      { name: 'health answers', from: 'head', status: 'pass', httpStatus: 200 },
      { name: 'makes a user', from: 'head', status: 'pass', httpStatus: 201 },
    ])
    expect(docker.sent[1]).toEqual({ method: 'POST', path: '/users', body: '{"name":"a"}', headers: { 'content-type': 'application/json' } })
  })

  it('fails when a step fails, runs the rest, and says why', async () => {
    await repo({
      steps: [
        { name: 'wrong status', request: { path: '/a' }, expect: { status: 200 } },
        { name: 'wrong body', request: { path: '/b' }, expect: { bodyContains: 'hello' } },
        { name: 'no answer', request: { path: '/c' } },
        { name: 'fine', request: { path: '/d' } },
      ],
    })
    const docker = fakeDocker({
      answer: (r) => (r.path === '/a' ? { status: 404 } : r.path === '/c' ? { status: null } : { status: 200, body: 'bye' }),
    })
    const r = await sandboxStepsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('fail')
    expect(r.detail).toContain('3 of 4')
    expect((r.evidence as SandboxStepsEvidence).steps.map((s) => [s.status, s.reason])).toEqual([
      ['fail', 'answered 404, expected 200'],
      ['fail', 'the response body did not contain the expected text'],
      ['fail', 'the app did not answer'],
      ['pass', undefined],
    ])
  })

  it('never carries a response body into the evidence', async () => {
    await repo({ steps: [{ name: 's', request: { path: '/' }, expect: { bodyContains: 'tok' } }] })
    const docker = fakeDocker({ answer: () => ({ status: 200, body: 'token-abc123' }) })
    const r = await sandboxStepsProvider({ exec: docker.exec }).run(ctx())
    expect(JSON.stringify(r)).not.toContain('abc123')
  })

  it('runs the caller\'s steps after the file\'s, never instead of them', async () => {
    await repo({ steps: [{ name: 'from file', request: { path: '/file' } }] })
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec, steps: [{ name: 'from agent', request: { path: '/agent' } }] }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.sent.map((s) => s.path)).toEqual(['/file', '/agent'])
    expect((r.evidence as SandboxStepsEvidence).steps.map((s) => s.from)).toEqual(['head', 'caller'])
  })

  it('still runs a base step that head deleted or loosened, and runs an unchanged one once', async () => {
    const kept = { name: 'kept', request: { path: '/kept' } }
    await baseQa({
      steps: [kept, { name: 'deleted', request: { path: '/deleted' } }, { name: 'strict', request: { path: '/s' }, expect: { status: 200 } }],
    })
    await repo({ steps: [kept, { name: 'strict', request: { path: '/s' } }, { name: 'added', request: { path: '/added' } }] })
    const docker = fakeDocker({ answer: (r) => ({ status: r.path === '/s' ? 302 : 200 }) })
    const r = await sandboxStepsProvider({ exec: docker.exec }).run(ctx())
    expect(docker.sent.map((s) => s.path)).toEqual(['/kept', '/deleted', '/s', '/s', '/added'])
    expect(r.status).toBe('fail')
    expect((r.evidence as SandboxStepsEvidence).steps.map((s) => [s.name, s.from, s.status])).toEqual([
      ['kept', 'base', 'pass'],
      ['deleted', 'base', 'pass'],
      ['strict', 'base', 'fail'],
      ['strict', 'head', 'pass'],
      ['added', 'head', 'pass'],
    ])
  })

  it('is unknown for supplied steps of the wrong shape, and boots nothing', async () => {
    await repo()
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec, steps: [{ request: { path: 'no-slash' } }] }).run(ctx())
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxStepsEvidence).outcome).toBe('bad-steps')
    expect(docker.calls).toEqual([])
  })

  it('is unknown with no steps, with a malformed file, and when the app cannot be booted', async () => {
    await repo()
    const none = await sandboxStepsProvider({ exec: fakeDocker().exec }).run(ctx())
    expect((none.evidence as SandboxStepsEvidence).outcome).toBe('no-steps')
    await repo({ steps: [{ name: 's', request: { method: 'GET', path: '/', body: 'x' } }] })
    const bad = await sandboxStepsProvider({ exec: fakeDocker().exec }).run(ctx())
    expect((bad.evidence as SandboxStepsEvidence).outcome).toBe('bad-qa-config')
    await fs.rm(path.join(dir, '.neat'), { recursive: true })
    await fs.writeFile(path.join(dir, 'package.json'), '{}')
    const noStart = await sandboxStepsProvider({ exec: fakeDocker().exec, steps: [{ name: 's', request: { path: '/' } }] }).run(ctx())
    expect((noStart.evidence as SandboxStepsEvidence).outcome).toBe('no-start-command')
    expect([none.status, bad.status, noStart.status]).toEqual(['unknown', 'unknown', 'unknown'])
  })

  it('is unknown when the steps cannot be sent, and still cleans up', async () => {
    await repo({ steps: [{ name: 's', request: { path: '/' } }] })
    const docker = fakeDocker({ driverFails: true })
    const r = await sandboxStepsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxStepsEvidence).outcome).toBe('calls-failed')
    expect(docker.calls.some((c) => c[1] === 'rmi')).toBe(true)
  })

  it('sends many steps in order across several request containers', async () => {
    const steps = Array.from({ length: 23 }, (_, i) => ({ name: `s${i}`, request: { path: `/${i}` } }))
    await repo({ steps })
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.sent.map((s) => s.path)).toEqual(steps.map((s) => s.request.path))
  })
})

describe('accepted Recon flow steps (recon-flows.md section 5)', () => {
  const A = 'flow:aaaaaaaaaaaa'
  const B = 'flow:bbbbbbbbbbbb'
  const qa = {
    steps: [
      { name: 'health', request: { path: '/health' } },
      { name: `${A} 1/2 GET /a`, request: { path: '/a' }, expect: { class: ['2xx', '3xx', '4xx'] } },
      { name: `${A} 2/2 GET /b`, request: { path: '/b' }, expect: { class: ['2xx', '3xx', '4xx'] } },
      { name: `${B} 1/2 GET /c`, request: { path: '/c' }, expect: { class: ['2xx', '3xx', '4xx'] } },
      { name: `${B} 2/2 GET /d`, request: { path: '/d' }, expect: { class: ['2xx', '3xx', '4xx'] } },
    ],
  }

  it('walks only the selected flows, plus every plain step, and says which ran', async () => {
    await repo(qa)
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec, flows: { accepted: [A, B], selected: [B] } }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.sent.map((x) => x.path)).toEqual(['/health', '/c', '/d'])
    expect((r.evidence as SandboxStepsEvidence).flows).toEqual({ ran: [B], skipped: [A] })
  })

  it('passes, boots nothing, and says why, when the selection leaves out every flow and no plain step is declared', async () => {
    await repo({ steps: qa.steps.filter((st) => st.name !== 'health') })
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec, flows: { accepted: [A, B], selected: [] } }).run(ctx())
    expect(r.status).toBe('pass')
    expect(r.detail).toBe("no accepted flow in this change's selection")
    expect(r.coverage).toEqual({ note: "no accepted flow in this change's selection", covered: 0, total: 2, empty: 'nothing-to-check' })
    expect((r.evidence as SandboxStepsEvidence)).toMatchObject({ outcome: 'no-selected-flows', flows: { ran: [], skipped: [A, B] } })
    expect(docker.calls).toEqual([])
  })

  it("skips a flow whole when base's deny words now match one of its steps, and says so", async () => {
    await repo(qa)
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec, flows: { accepted: [A, B] }, denyWords: ['b'] }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.sent.map((x) => x.path)).toEqual(['/health', '/c', '/d'])
    expect((r.evidence as SandboxStepsEvidence)).toMatchObject({ flows: { ran: [B], skipped: [] }, denied: [{ ref: A, reason: 'destructive-get' }] })
  })

  it('passes, boots nothing, and says why, when the deny list skips every step', async () => {
    await repo({ steps: [{ name: 'sign out', request: { path: '/logout' } }, ...qa.steps.filter((st) => st.name.startsWith(A))] })
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec, flows: { accepted: [A] }, denyWords: ['a'] }).run(ctx())
    expect(r.status).toBe('pass')
    // One plain step plus a flow of two: three steps, in the unit `covered` counts.
    expect(r.coverage).toEqual({ note: '3 steps skipped as destructive GETs under the deny list, none left to run', covered: 0, total: 3, empty: 'nothing-to-check' })
    expect((r.evidence as SandboxStepsEvidence)).toMatchObject({
      outcome: 'all-denied',
      denied: [{ ref: 'step:sign out', reason: 'destructive-get', steps: 1 }, { ref: A, reason: 'destructive-get', steps: 2 }],
    })
    expect(docker.calls).toEqual([])
  })

  it('with no selection walks every accepted flow', async () => {
    await repo(qa)
    const docker = fakeDocker()
    await sandboxStepsProvider({ exec: docker.exec, flows: { accepted: [A, B] } }).run(ctx())
    expect(docker.sent.map((x) => x.path)).toEqual(['/health', '/a', '/b', '/c', '/d'])
  })

  it('is unknown, and boots nothing, when a flow step names a flow flows.add does not accept', async () => {
    await repo(qa)
    const docker = fakeDocker()
    const r = await sandboxStepsProvider({ exec: docker.exec, flows: { accepted: [A] } }).run(ctx())
    expect(r.status).toBe('unknown')
    expect(r.detail).toBe(`.neat/qa.json: a QA step is named after ${B}, which flows.add does not accept`)
    expect(docker.calls).toEqual([])
  })

  it('reads flow steps base-then-head, so a head that edits a base flow step is malformed', async () => {
    await baseQa(qa)
    const loosened = { ...qa, steps: qa.steps.map((st) => (st.name === `${A} 2/2 GET /b` ? { ...st, expect: { class: ['2xx', '3xx', '4xx', '5xx'] } } : st)) }
    await repo(loosened)
    const r = await sandboxStepsProvider({ exec: fakeDocker().exec, flows: { accepted: [A, B] } }).run(ctx())
    expect(r.status).toBe('unknown')
    expect(r.detail).toBe(`.neat/qa.json: ${A}'s QA steps are missing or repeat a position (a change that edits an accepted flow's step repeats it)`)
  })
})

describe('grading a step', () => {
  const step = { name: 's', request: { path: '/' } }
  it('passes any status below 400 when none is named', () => {
    expect(gradeStep(step, { status: 302, contains: null }).status).toBe('pass')
    expect(gradeStep(step, { status: 400, contains: null }).status).toBe('fail')
  })
  it('lets a step expect an error status', () => {
    expect(gradeStep({ ...step, expect: { status: 401 } }, { status: 401, contains: null }).status).toBe('pass')
  })
  it('passes a status in an expected class, and fails one outside it', () => {
    const unseeded = { ...step, expect: { class: ['2xx', '3xx', '4xx'] as const } }
    expect(gradeStep(unseeded as never, { status: 404, contains: null }).status).toBe('pass')
    expect(gradeStep(unseeded as never, { status: 503, contains: null })).toMatchObject({ status: 'fail', reason: 'answered 503, expected 2xx or 3xx or 4xx' })
    const seeded = { ...step, expect: { class: ['2xx'] as const } }
    expect(gradeStep(seeded as never, { status: 201, contains: null }).status).toBe('pass')
    expect(gradeStep(seeded as never, { status: 404, contains: null }).status).toBe('fail')
  })
  it('takes expect.class instead of expect.status, never with it', () => {
    expect(QaStepSchema.safeParse({ ...step, expect: { class: ['2xx'] } }).success).toBe(true)
    expect(QaStepSchema.safeParse({ ...step, expect: { class: ['2xx'], status: 200 } }).success).toBe(false)
    expect(QaStepSchema.safeParse({ ...step, expect: { class: ['6xx'] } }).success).toBe(false)
  })
})

describe('steps in the QA file', () => {
  it('rejects unknown fields and oversized bodies', async () => {
    await fs.mkdir(path.join(dir, '.neat'))
    const write = (steps: unknown): Promise<void> => fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ steps }))
    await write([{ name: 's', request: { path: '/' }, run: 'rm -rf /' }])
    expect(await readQaConfig(dir)).toMatchObject({ ok: false })
    await write([{ name: 's', request: { method: 'POST', path: '/', body: 'x'.repeat(9000) } }])
    expect(await readQaConfig(dir)).toMatchObject({ ok: false })
    await write([{ name: 's', request: { method: 'POST', path: '/', body: { a: 1 } } }])
    expect(await readQaConfig(dir)).toMatchObject({ ok: true })
  })
})
