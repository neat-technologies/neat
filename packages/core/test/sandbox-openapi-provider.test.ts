import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GATE_UNKNOWN_REASON_SIDE, type Policy } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { openApiCheckRules, sandboxOpenApiProvider, type SandboxOpenApiEvidence } from '../src/sandbox/openapi-provider.js'

// The sandbox `openapi` check (sandbox-qa.md section 5, ADR-297 decision 4), with Docker stood in
// for by a scripted `Exec` as the routes check's tests do. The app answers through `answerFor`,
// told which checkout is running (the fake remembers the last one built).

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

type Answer = { status: number | null; type?: string; body?: unknown } | null
interface Sent {
  method: string
  path: string
  json?: boolean
  body?: string
  side: 'base' | 'head'
}

function fakeDocker(answerFor: (method: string, path: string, side: 'base' | 'head') => Answer, opts: { fail?: string[]; failBaseBuild?: boolean; failCalls?: 'base' | 'head' } = {}) {
  const sent: Sent[] = []
  const calls: string[][] = []
  const caps: Array<number | undefined> = []
  let side: 'base' | 'head' = 'head'
  const exec: Exec = async (cmd, args, execOpts) => {
    calls.push([cmd, ...args])
    if (args[0] === 'build') {
      side = readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') === 'base' ? 'base' : 'head'
      if (side === 'base' && opts.failBaseBuild) return ok({ code: 1 })
    }
    if (opts.fail?.includes(args[0]!)) return ok({ code: 1 })
    if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
    if (args[0] === 'run' && !args.includes('--detach')) {
      const requests = JSON.parse(args[args.length - 1]!) as Array<{ method: string; path: string; json?: boolean; body?: string }>
      caps.push(execOpts.outputCap)
      // The calls that read bodies back fail on the side asked; the readiness probe still answers.
      if (opts.failCalls === side && requests.some((r) => r.json)) return ok({ code: 1 })
      // The readiness probe is a bare GET of `/`.
      const out = requests.map((r) => {
        if (r.json) sent.push({ method: r.method, path: r.path, ...(r.body !== undefined ? { body: r.body } : {}), json: true, side })
        const a = r.json ? answerFor(r.method, r.path, side) : { status: 200 }
        if (a === null) return null
        return { status: a.status, type: a.type ?? (a.body !== undefined ? 'application/json' : null), ...(a.body !== undefined ? { body: { value: a.body } } : {}) }
      })
      return ok({ stdout: JSON.stringify(out) + '\n' })
    }
    return ok()
  }
  return { exec, sent, calls, caps }
}

const SPEC = (extraRequired = '') => `openapi: 3.0.3
info: { title: pets, version: "1" }
paths:
  /pets/{id}:
    get:
      operationId: getPet
      parameters: [{ name: id, in: path, required: true, schema: { type: integer }, example: 7 }]
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Pet' }
        '404': { description: missing }
  /pets:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { type: array, items: { $ref: '#/components/schemas/Pet' } }
    post:
      requestBody:
        content:
          application/json:
            example: { name: rex }
      responses:
        '201': { description: made }
  /logout:
    get:
      responses: { '204': { description: bye } }
components:
  schemas:
    Pet:
      type: object
      required: [id, name${extraRequired}]
      properties:
        id: { type: integer }
        name: { type: string }
        nick: { type: string }
`

const rule = (id: string, onViolation: 'block' | 'alert' | 'log', spec = 'openapi.yaml', checks?: Array<'unimplemented' | 'undeclared' | 'violated'>): Policy => ({
  id,
  name: id,
  severity: 'error',
  onViolation,
  rule: { type: 'openapi', spec, ...(checks ? { checks } : {}) },
})

let headDir: string
let baseDir: string
const ctx = (): GateContext => ({ baseDir, headDir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })

beforeEach(async () => {
  headDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-openapi-head-'))
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-openapi-base-'))
  for (const [d, side] of [[headDir, 'head'], [baseDir, 'base']] as const) {
    await fs.writeFile(path.join(d, 'side'), side)
    await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
    await fs.writeFile(path.join(d, 'openapi.yaml'), SPEC())
  }
})
afterEach(async () => {
  await fs.rm(headDir, { recursive: true, force: true })
  await fs.rm(baseDir, { recursive: true, force: true })
})

const pet = { id: 7, name: 'rex' }
const healthy = (method: string, p: string): Answer => (p === '/pets' ? { status: 200, body: [pet] } : p === '/pets/7' ? { status: 200, body: pet } : { status: 201 })

describe('which rules opt a spec in', () => {
  it('takes openapi rules whose checks include violated, all three when none are named', () => {
    expect(
      openApiCheckRules([
        rule('all', 'block'),
        rule('route-set', 'block', 'openapi.yaml', ['unimplemented', 'undeclared']),
        rule('bodies', 'log', './openapi.yaml', ['violated']),
      ]),
    ).toEqual([
      { policyId: 'all', spec: 'openapi.yaml', block: true },
      { policyId: 'bodies', spec: 'openapi.yaml', block: false },
    ])
  })

  it('is required only when a block rule covers violated', () => {
    expect(sandboxOpenApiProvider({ policies: [rule('a', 'block')] }).required).toBe(true)
    expect(sandboxOpenApiProvider({ policies: [rule('a', 'alert'), rule('b', 'block', 'openapi.yaml', ['undeclared'])] }).required).toBe(false)
  })
})

describe('the sandbox openapi check', () => {
  it("judges both sides by the default branch's copy of a spec neither has (neat#2715)", async () => {
    const main = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-openapi-main-'))
    try {
      for (const d of [headDir, baseDir]) await fs.rename(path.join(d, 'openapi.yaml'), path.join(main, 'openapi.yaml'))
      const judge = (brokenOn: string[]) => {
        const { exec } = fakeDocker((m, p, side) => (p === '/pets/7' && brokenOn.includes(side) ? { status: 200, body: { id: 7 } } : healthy(m, p)))
        return sandboxOpenApiProvider({ policies: [rule('api', 'block')], exec, lent: { dir: main, files: ['openapi.yaml'] } }).run(ctx())
      }
      expect((await judge([])).status).toBe('pass')
      expect((await judge(['head'])).status).toBe('fail')
      // Already broken on base, so the change didn't break it.
      expect((await judge(['head', 'base'])).status).toBe('pass')
    } finally {
      await fs.rm(main, { recursive: true, force: true })
    }
  })

  it('calls each safe operation with a request built from the spec, and passes when each answer meets its spec', async () => {
    const docker = fakeDocker(healthy)
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(r.detail).toBe('called 2 operations in the sandbox, none violates its spec')
    // GET only by default: POST is skipped for its method, /logout as a destructive GET.
    expect(docker.sent.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /pets', 'GET /pets/7'])
    const e = r.evidence as SandboxOpenApiEvidence
    expect(e).toMatchObject({ outcome: 'passed', operations: 4, called: 2, calledWithStandIns: 0, bodiesValidated: 2, skippedCount: 2 })
    expect(e.skipped.map((s) => [s.method, s.template, s.reason])).toEqual([
      ['GET', '/logout', 'destructive-get'],
      ['POST', '/pets', 'method'],
    ])
    expect(r.coverage).toEqual({ note: 'called 2 of 4 operations; 2 skipped (destructive GET, method not in routes.methods)', covered: 2, total: 4 })
    // The readiness probe keeps the small output cap; the calls that read bodies back raise it.
    expect(docker.caps).toEqual([undefined, 32 * 1024 * 1024])
  })

  it('calls more methods only when routes.methods names them, with the example body', async () => {
    const docker = fakeDocker(healthy)
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: docker.exec, methods: ['GET', 'POST'] }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.sent.find((s) => s.method === 'POST')).toEqual({ method: 'POST', path: '/pets', json: true, body: '{"name":"rex"}', side: 'head' })
  })

  it('fails on an operation that violates its spec on head and did not on base, naming the operation, status and schema path, never the body', async () => {
    const docker = fakeDocker((m, p, side) => (side === 'head' && p === '/pets/7' ? { status: 200, body: { id: 'secret-token', name: 'rex' } } : healthy(m, p)))
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: docker.exec }).run(ctx())
    expect(r.status).toBe('fail')
    expect(r.detail).toBe('1 of 2 operations violate their spec on head and did not on base')
    const e = r.evidence as SandboxOpenApiEvidence
    expect(e.violations).toEqual([
      {
        operation: { method: 'GET', template: '/pets/{id}', operationId: 'getPet', spec: 'openapi.yaml', file: 'openapi.yaml', line: 5 },
        status: 200,
        baseStatus: 200,
        problem: 'schema',
        schemaPaths: ['openapi.yaml#/components/schemas/Pet/properties/id/type'],
        standIn: false,
        policies: ['pets'],
      },
    ])
    // Both bodies were validated, the one that failed its schema included.
    expect(e.bodiesValidated).toBe(2)
    expect(JSON.stringify(r)).not.toContain('secret-token')
    // Base is asked only the request that violated on head.
    expect(docker.sent.filter((s) => s.side === 'base').map((s) => s.path)).toEqual(['/pets/7'])
  })

  it('does not fail on a violation base shares, whatever it is on each side', async () => {
    const docker = fakeDocker((m, p, side) =>
      p === '/pets/7' ? (side === 'head' ? { status: 200, body: { id: 7 } } : { status: 500 }) : healthy(m, p),
    )
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(r.detail).toBe('called 2 operations in the sandbox, 1 violate their spec on base and head alike, none newly')
    expect(r.evidence).toMatchObject({ alreadyViolating: 1, violationCount: 0, violations: [] })
  })

  it('judges base against base\'s own spec, so a spec tightened on head that the app does not meet fails', async () => {
    await fs.writeFile(path.join(headDir, 'openapi.yaml'), SPEC(', nick'))
    const docker = fakeDocker(healthy)
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: docker.exec }).run(ctx())
    expect(r.status).toBe('fail')
    expect((r.evidence as SandboxOpenApiEvidence).violations.map((v) => [v.operation.template, v.schemaPaths])).toEqual([
      ['/pets', ['openapi.yaml#/components/schemas/Pet/required']],
      ['/pets/{id}', ['openapi.yaml#/components/schemas/Pet/required']],
    ])
  })

  it("judges base from head's copy of a spec base does not have, so adopting a spec fails only on what the change adds", async () => {
    await fs.rm(path.join(baseDir, 'openapi.yaml'))
    // The app already answered /pets/7 with an undeclared status before the spec was adopted.
    const already = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker((m, p) => (p === '/pets/7' ? { status: 418 } : healthy(m, p))).exec }).run(ctx())
    expect(already.status).toBe('pass')
    expect(already.evidence).toMatchObject({ alreadyViolating: 1, violationCount: 0 })
    // The change breaks /pets/7 itself: that is new against head's copy on base too.
    const broken = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker((m, p, side) => (side === 'head' && p === '/pets/7' ? { status: 418 } : healthy(m, p))).exec }).run(ctx())
    expect(broken.status).toBe('fail')
    expect((broken.evidence as SandboxOpenApiEvidence).violations.map((v) => [v.problem, v.status, v.baseStatus])).toEqual([['status-undeclared', 418, 200]])
  })

  it('is unknown with spec-unreadable, booting no base, when base has the spec and cannot read it', async () => {
    await fs.writeFile(path.join(baseDir, 'openapi.yaml'), 'swagger: "2.0"\n')
    const docker = fakeDocker((m, p, side) => (side === 'head' && p === '/pets/7' ? { status: 418 } : healthy(m, p)))
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: docker.exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'spec-unreadable' })
    expect(r.detail).toBe("1 of 2 operations violate their spec on head, and base's copy of openapi.yaml could not be read to compare")
    expect((r.evidence as SandboxOpenApiEvidence).outcome).toBe('base-spec-unreadable')
    expect(docker.sent.filter((s) => s.side === 'base')).toEqual([])
  })

  it('fails a required check only on an operation a block rule covers', async () => {
    await fs.writeFile(path.join(headDir, 'other.yaml'), SPEC())
    await fs.writeFile(path.join(baseDir, 'other.yaml'), SPEC())
    // The same app serves both specs; head breaks /pets/7 for both.
    const docker = fakeDocker((m, p, side) => (side === 'head' && p === '/pets/7' ? { status: 200, body: {} } : healthy(m, p)))
    const advisoryOnly = await sandboxOpenApiProvider({ policies: [rule('gate', 'block', 'openapi.yaml', ['unimplemented']), rule('soft', 'alert', 'other.yaml')], exec: docker.exec }).run(ctx())
    // No block rule covers violated: the check is advisory and its status says what it found.
    expect(advisoryOnly.status).toBe('fail')
    const mixed = await sandboxOpenApiProvider({ policies: [rule('soft', 'log', 'openapi.yaml'), rule('hard', 'block', 'other.yaml')], exec: fakeDocker((m, p, side) => (side === 'head' && p === '/pets' ? { status: 200, body: {} } : healthy(m, p))).exec }).run(ctx())
    // /pets regresses under both specs: the block rule's copy fails it.
    expect(mixed.status).toBe('fail')
    expect(mixed.detail).toBe('1 of 4 operations violate their spec on head and did not on base; 1 more only log or alert rules cover')
    const e = mixed.evidence as SandboxOpenApiEvidence
    expect(e.violations.map((v) => [v.operation.spec, v.policies])).toEqual([
      ['openapi.yaml', ['soft']],
      ['other.yaml', ['hard']],
    ])
    expect(e.advisory).toBe(1)
  })

  it('passes a required check when only operations log or alert rules cover regress', async () => {
    await fs.writeFile(path.join(headDir, 'other.yaml'), SPEC().replace('/pets/{id}', '/dogs/{id}').replace(/\/pets:\n/, '/dogs:\n'))
    await fs.writeFile(path.join(baseDir, 'other.yaml'), SPEC().replace('/pets/{id}', '/dogs/{id}').replace(/\/pets:\n/, '/dogs:\n'))
    const docker = fakeDocker((m, p, side) => (side === 'head' && p === '/pets/7' ? { status: 200, body: {} } : p.startsWith('/dogs') ? healthy(m, p.replace('dogs', 'pets')) : healthy(m, p)))
    const r = await sandboxOpenApiProvider({ policies: [rule('soft', 'log', 'openapi.yaml'), rule('hard', 'block', 'other.yaml')], exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(r.detail).toBe('called 4 operations in the sandbox, 1 newly violate their spec, each covered only by log or alert rules')
    expect(r.evidence).toMatchObject({ advisory: 1, violationCount: 1 })
  })

  it('is unknown, naming the file, when a spec a rule names cannot be read on head', async () => {
    const docker = fakeDocker(healthy)
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block', 'missing.yaml')], exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect(r.detail).toBe('the spec named by an openapi rule could not be read on head: missing.yaml')
    expect(r.reason).toBe('spec-unreadable')
    expect(docker.calls).toEqual([])
    // A spec head has and can't parse is the same: the repo's own spec failing to load.
    await fs.writeFile(path.join(headDir, 'openapi.yaml'), 'swagger: "2.0"\n')
    const bad = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: docker.exec }).run(ctx())
    expect(bad).toMatchObject({ status: 'unknown', reason: 'spec-unreadable' })
  })

  it('passes with a coverage note, booting nothing, when no operation can be called', async () => {
    await fs.writeFile(path.join(headDir, 'post-only.yaml'), "openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths:\n  /a:\n    post:\n      responses: { '201': { description: ok } }\n")
    const docker = fakeDocker(healthy)
    const r = await sandboxOpenApiProvider({ policies: [rule('a', 'block', 'post-only.yaml')], exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(r.detail).toBe('none of 1 operations can be called, not applicable')
    expect(r.coverage).toEqual({ note: 'called 0 of 1 operations; 1 skipped (method not in routes.methods)', covered: 0, total: 1, empty: 'nothing-to-check' })
    expect(docker.calls).toEqual([])
  })

  it('is unknown with the boot reason when head cannot boot, and when base cannot boot to compare', async () => {
    const r = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker(healthy, { fail: ['build'] }).exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    const broken = fakeDocker((m, p, side) => (side === 'head' && p === '/pets' ? null : healthy(m, p)), { failBaseBuild: true })
    const b = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: broken.exec }).run(ctx())
    expect(b.status).toBe('unknown')
    expect(b.detail).toBe('1 of 2 operations violate their spec on head, and base could not be booted to compare')
    expect((b.evidence as SandboxOpenApiEvidence).outcome).toBe('base-not-bootable')
    expect(b.reason).toBe('build-failed')
  })

  it("is unknown with sandbox-unavailable when the calls can't be made, on head or on base", async () => {
    const h = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker(healthy, { failCalls: 'head' }).exec }).run(ctx())
    expect(h).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect((h.evidence as SandboxOpenApiEvidence).outcome).toBe('calls-failed')
    const b = await sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker((m, p, side) => (side === 'head' && p === '/pets/7' ? { status: 418 } : healthy(m, p)), { failCalls: 'base' }).exec }).run(ctx())
    expect(b).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect((b.evidence as SandboxOpenApiEvidence).outcome).toBe('base-calls-failed')
  })

  it('never comes back unknown without a reason from the closed list (ADR-315)', async () => {
    const unknowns = await Promise.all([
      sandboxOpenApiProvider({ policies: [rule('pets', 'block', 'missing.yaml')], exec: fakeDocker(healthy).exec }).run(ctx()),
      sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker(healthy, { fail: ['build'] }).exec }).run(ctx()),
      sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker(healthy, { failCalls: 'head' }).exec }).run(ctx()),
      sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker((m, p, side) => (side === 'head' && p === '/pets' ? null : healthy(m, p)), { failBaseBuild: true }).exec }).run(ctx()),
      sandboxOpenApiProvider({ policies: [rule('pets', 'block')], exec: fakeDocker((m, p, side) => (side === 'head' && p === '/pets' ? null : healthy(m, p)), { failCalls: 'base' }).exec }).run(ctx()),
    ])
    for (const u of unknowns) {
      expect(u.status).toBe('unknown')
      expect(Object.keys(GATE_UNKNOWN_REASON_SIDE)).toContain(u.reason)
    }
  })
})
