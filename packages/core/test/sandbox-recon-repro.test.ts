import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import {
  judgeFinding,
  REPRO_STOP_MARGIN_MS,
  reconAgentProvider,
  reconFindingId,
  reconReproProvider,
  type ReconReproEvidence,
} from '../src/sandbox/recon-repro.js'
import type { StepResult } from '../src/sandbox/steps-provider.js'
import { setProgressSink } from '../src/gate-progress.js'

// A Recon QA agent's findings (recon-findings.md), with Docker stood in for by a scripted `Exec`
// as in the replay provider's tests. The fake remembers which checkout was built last, so `answer`
// knows which side it is speaking for.

type Side = 'base' | 'head'
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

let headDir: string
let baseDir: string

function fakeDocker(opts: { answer?: (path: string, side: Side, method: string) => number | null; failBuild?: Side } = {}) {
  const calls: string[][] = []
  const sent: Record<Side, string[]> = { base: [], head: [] }
  let side: Side = 'head'
  let probed = false
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'build') {
      side = readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') === 'base' ? 'base' : 'head'
      probed = false
      if (opts.failBuild === side) return ok({ code: 1 })
    }
    if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
    if (args[0] === 'run' && !args.includes('--detach')) {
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

const ctx = (): GateContext => ({ baseDir, headDir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
const step = (name: string, p: string, method = 'GET') => ({ name, request: { method, path: p } })
const finding = (code: string, ...steps: ReturnType<typeof step>[]) => ({ code, nodes: ['service:shop'], steps })
const evidence = (r: { evidence?: unknown }) => r.evidence as ReconReproEvidence

beforeEach(async () => {
  headDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-repro-head-'))
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-repro-base-'))
  await fs.writeFile(path.join(baseDir, 'side'), 'base')
  await fs.writeFile(path.join(headDir, 'side'), 'head')
  for (const d of [headDir, baseDir]) {
    await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
  }
})
afterEach(async () => {
  await fs.rm(headDir, { recursive: true, force: true })
  await fs.rm(baseDir, { recursive: true, force: true })
})

describe('judgeFinding', () => {
  const r = (status: 'pass' | 'fail'): StepResult => ({ name: 's', from: 'head', status, httpStatus: status === 'pass' ? 200 : 500 })
  it('is regressed when a step passes on base and fails on head', () => {
    expect(judgeFinding([r('pass'), r('pass')], [r('pass'), r('fail')])).toBe('regressed')
  })
  it('is pre-existing when every step failing on head fails on base too', () => {
    expect(judgeFinding([r('fail'), r('pass')], [r('fail'), r('pass')])).toBe('pre-existing')
  })
  it('is regressed when one head failure is old and another is new', () => {
    expect(judgeFinding([r('fail'), r('pass')], [r('fail'), r('fail')])).toBe('regressed')
  })
  it('is not reproduced when head passes every step, whatever base did', () => {
    expect(judgeFinding([r('fail')], [r('pass')])).toBe('not-reproduced')
  })
})

describe('reconFindingId', () => {
  it('is stable over the same code and steps, and ignores the graph ids', () => {
    const a = finding('server-error', step('add to cart', '/cart'))
    expect(reconFindingId(a)).toMatch(/^finding:[0-9a-f]{12}$/)
    expect(reconFindingId({ ...a, nodes: ['service:other'] } as never)).toBe(reconFindingId(a as never))
    expect(reconFindingId(finding('not-saved', step('add to cart', '/cart')) as never)).not.toBe(reconFindingId(a as never))
  })
})

describe('the recon-repro provider', () => {
  it('fails when a finding regressed, and names it by id and code only', async () => {
    const pass = { findings: [finding('server-error', step('open the basket, said "Bob"', '/basket?user=bob@example.com'))] }
    const docker = fakeDocker({ answer: (_p, side) => (side === 'head' ? 500 : 200) })
    const r = await reconReproProvider({ pass, exec: docker.exec }).run(ctx())
    expect(r.status).toBe('fail')
    const id = reconFindingId(pass.findings[0] as never)
    expect(r.detail).toContain(id)
    expect(r.detail).toContain('server-error')
    // Nothing the agent wrote reaches the condition: no step name, no path.
    expect(JSON.stringify(r)).not.toContain('Bob')
    expect(JSON.stringify(r)).not.toContain('bob@example.com')
    expect(evidence(r).findings).toEqual([
      {
        id,
        code: 'server-error',
        outcome: 'regressed',
        failing: [{ index: 0, base: { status: 'pass', httpStatus: 200 }, head: { status: 'fail', httpStatus: 500 } }],
      },
    ])
    expect(docker.sent.base).toEqual(['GET /basket?user=bob@example.com'])
    expect(docker.sent.head).toEqual(docker.sent.base)
  })

  it('passes on a pre-existing finding and lists it, so a bug already on base never blocks', async () => {
    const pass = { findings: [finding('server-error', step('a', '/broken'))] }
    const docker = fakeDocker({ answer: () => 500 })
    const r = await reconReproProvider({ pass, exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(r.detail).toContain('1 pre-existing finding')
    expect(evidence(r).findings[0]!.outcome).toBe('pre-existing')
  })

  it('passes when head answers every step, so a fix that removed the bug clears it', async () => {
    const pass = { findings: [finding('server-error', step('a', '/fixed'))] }
    const docker = fakeDocker({ answer: (_p, side) => (side === 'base' ? 500 : 200) })
    const r = await reconReproProvider({ pass, exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(evidence(r).findings[0]!.outcome).toBe('not-reproduced')
  })

  it('replays every finding in order on one boot per side, and judges each on its own steps', async () => {
    const pass = {
      findings: [
        finding('not-saved', step('a1', '/a', 'POST'), step('a2', '/a')),
        finding('server-error', step('b1', '/b')),
      ],
    }
    const docker = fakeDocker({ answer: (p, side) => (side === 'head' && p === '/b' ? 500 : 200) })
    const r = await reconReproProvider({ pass, exec: docker.exec }).run(ctx())
    expect(docker.sent.head).toEqual(['POST /a', 'GET /a', 'GET /b'])
    expect(docker.calls.filter((c) => c[1] === 'build')).toHaveLength(2)
    expect(evidence(r).findings.map((f) => f.outcome)).toEqual(['not-reproduced', 'regressed'])
    expect(r.status).toBe('fail')
  })

  it('refuses a finding with a destructive GET under the deny list, sends none of its steps, and is unknown', async () => {
    const pass = {
      findings: [finding('dead-end', step('d', '/admin/archive')), finding('server-error', step('ok', '/fine'))],
    }
    const docker = fakeDocker()
    const r = await reconReproProvider({ pass, exec: docker.exec, denyWords: ['archive'] }).run(ctx())
    expect(r.status).toBe('unknown')
    expect(r.reason).toBe('finding-refused')
    expect(docker.sent.head).toEqual(['GET /fine'])
    expect(evidence(r).findings.map((f) => f.outcome)).toEqual(['not-reproduced', 'refused'])
  })

  it('refuses a destructive word hidden by percent-encoding, once or twice, as every step is judged', async () => {
    for (const p of ['/re%73et', '/re%2573et', '/discount/50%']) {
      const docker = fakeDocker()
      const r = await reconReproProvider({ pass: { findings: [finding('dead-end', step('d', p))] }, exec: docker.exec }).run(ctx())
      expect(r).toMatchObject({ status: 'unknown', reason: 'finding-refused' })
      expect(docker.sent.head).toEqual([])
    }
  })

  it('never lets anything the agent wrote reach the verdict', async () => {
    const planted = 'AGENT-WROTE-THIS'
    const pass = {
      findings: [
        {
          code: 'server-error',
          nodes: [`service:${planted}`],
          steps: [
            {
              name: `${planted} name`,
              request: { method: 'POST', path: `/orders/${planted}`, headers: { 'x-note': planted }, body: { note: planted } },
              expect: { status: 200 },
            },
          ],
        },
      ],
    }
    const docker = fakeDocker({ answer: (_p, side) => (side === 'head' ? 500 : 200) })
    const repro = await reconReproProvider({ pass, exec: docker.exec }).run(ctx())
    const agent = await reconAgentProvider({ pass }).run(ctx())
    expect(repro.status).toBe('fail')
    for (const r of [repro, agent]) expect(JSON.stringify(r)).not.toContain(planted)
    // A body-text expectation the agent wrote stays out too, whatever the grade.
    const withContains = { findings: [{ ...pass.findings[0]!, steps: [{ ...pass.findings[0]!.steps[0]!, expect: { bodyContains: planted } }] }] }
    const r2 = await reconReproProvider({ pass: withContains, exec: fakeDocker().exec }).run(ctx())
    expect(JSON.stringify(r2)).not.toContain(planted)
  })

  it('still fails when a refused finding sits beside one that regressed', async () => {
    const pass = { findings: [finding('dead-end', step('d', '/delete')), finding('server-error', step('b', '/b'))] }
    const docker = fakeDocker({ answer: (_p, side) => (side === 'head' ? 500 : 200) })
    const r = await reconReproProvider({ pass, exec: docker.exec }).run(ctx())
    expect(r.status).toBe('fail')
  })

  it('is unknown on a malformed pass and boots nothing', async () => {
    const docker = fakeDocker()
    for (const bad of [{}, { findings: [{ code: 'looks-odd', nodes: [], steps: [step('a', '/a')] }] }, { findings: [], note: 'x' }]) {
      const r = await reconReproProvider({ pass: bad, exec: docker.exec }).run(ctx())
      expect(r).toMatchObject({ status: 'unknown', reason: 'finding-refused' })
      expect(evidence(r).outcome).toBe('bad-findings')
    }
    expect(docker.calls).toEqual([])
  })

  it('is unknown when either side cannot be booted', async () => {
    const pass = { findings: [finding('server-error', step('a', '/a'))] }
    const noBase = await reconReproProvider({ pass, exec: fakeDocker({ failBuild: 'base' }).exec }).run(ctx())
    const noHead = await reconReproProvider({ pass, exec: fakeDocker({ failBuild: 'head' }).exec }).run(ctx())
    expect([noBase.status, noHead.status]).toEqual(['unknown', 'unknown'])
    expect(evidence(noBase)).toMatchObject({ outcome: 'base-not-bootable', baseFailure: 'build-failed' })
    // A boot failure carries the boot's own reason from the one list.
    expect([noBase.reason, noHead.reason]).toEqual(['build-failed', 'build-failed'])
  })

  it('is required, and in the run only when a pass was handed over', async () => {
    const provider = reconReproProvider({ pass: { findings: [] } })
    expect(provider.required).toBe(true)
    expect(await provider.applies!(ctx())).toBe(true)
    expect(await reconReproProvider().applies!(ctx())).toBe(false)
    const empty = await provider.run(ctx())
    expect(empty.status).toBe('pass')
    // Nothing to replay is a pass that checked nothing, and says so (neat-infra#757).
    expect(empty.coverage).toEqual({ note: 'no findings to replay', covered: 0, total: 0, empty: 'nothing-to-check' })
  })
})

describe('the recon-agent provider', () => {
  it('is advisory: never required, and fails when the agent reported a finding', async () => {
    const provider = reconAgentProvider({ pass: { findings: [finding('page-broken', step('a', '/a')), finding('page-broken', step('b', '/b'))] } })
    expect(provider.required).toBe(false)
    const r = await provider.run(ctx())
    expect(r.status).toBe('fail')
    expect(r.detail).toContain('2 findings (2 page-broken)')
    expect(r.detail).not.toContain('/a')
  })

  it('passes when the pass reported nothing, and is left out with no pass', async () => {
    expect((await reconAgentProvider({ pass: { findings: [] } }).run(ctx())).status).toBe('pass')
    expect(await reconAgentProvider().applies!(ctx())).toBe(false)
  })
})

describe('a replay set of up to 100 findings, and the deadline (recon-findings.md sections 1 and 3, neat#2460)', () => {
  const many = (n: number) => ({ findings: Array.from({ length: n }, (_, i) => finding('server-error', step(`open ${i}`, `/item/${i}`))) })

  it('replays 100 findings, and refuses 101 as outside the shape', async () => {
    const hundred = await reconReproProvider({ pass: many(100), exec: fakeDocker().exec }).run(ctx())
    expect(hundred.status).toBe('pass')
    expect(evidence(hundred).findings).toHaveLength(100)
    const over = await reconReproProvider({ pass: many(101), exec: fakeDocker().exec }).run(ctx())
    expect(over).toMatchObject({ status: 'unknown', reason: 'finding-refused' })
    expect(evidence(over).findings).toEqual([])
  })

  it('keeps the outcomes of findings that finished before the deadline, lists the rest as not replayed, and never passes', async () => {
    let t = 0
    const docker = fakeDocker({ answer: (p, side) => (p === '/item/3' && side === 'head' ? 500 : 200) })
    // Each batch of ten requests takes 100 ms on this clock.
    const exec: Exec = async (cmd, args) => {
      const r = await docker.exec(cmd, args)
      if (args[0] === 'run' && !args.includes('--detach') && r.stdout.startsWith('[') && r.stdout.trim() !== '[200]') t += 100
      return r
    }
    // 1 s of sending before the stop margin: base gets 500 ms (5 batches), head the rest.
    const r = await reconReproProvider({ pass: many(100), exec, deadline: REPRO_STOP_MARGIN_MS + 1_000, now: () => t }).run(ctx())
    const ev = evidence(r)
    expect(ev.findings).toHaveLength(50)
    expect(ev.notReplayed).toHaveLength(50)
    expect(ev.notReplayed).toContain(reconFindingId(many(100).findings[99]!))
    // Head is asked only what base answered in full.
    expect(docker.sent.head.length).toBeLessThanOrEqual(docker.sent.base.length)
    // A finding that finished and regressed still fails the condition.
    expect(r.status).toBe('fail')
    expect(r.detail).toMatch(/50 findings not replayed before the deadline/)

    t = 0
    const clean = fakeDocker()
    const cleanExec: Exec = async (cmd, args) => {
      const out = await clean.exec(cmd, args)
      if (args[0] === 'run' && !args.includes('--detach') && out.stdout.startsWith('[') && out.stdout.trim() !== '[200]') t += 100
      return out
    }
    const cut = await reconReproProvider({ pass: many(100), exec: cleanExec, deadline: REPRO_STOP_MARGIN_MS + 1_000, now: () => t }).run(ctx())
    expect(cut).toMatchObject({ status: 'unknown', reason: 'budget' })
    expect(evidence(cut).notReplayed).toHaveLength(50)
  })
})

describe('replay answers base did not give, and progress (recon-findings.md section 3)', () => {
  it('gives no outcome, never pre-existing, to a finding head failed where base gave no answer', async () => {
    // Neither side answers /gone; base doesn't answer /slow while head says 500.
    const docker = fakeDocker({ answer: (p, side) => (p === '/gone' ? null : p === '/slow' ? (side === 'base' ? null : 500) : 200) })
    const pass = { findings: [finding('server-error', step('gone', '/gone')), finding('server-error', step('slow', '/slow'))] }
    const r = await reconReproProvider({ pass, exec: docker.exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'repo-timeout' })
    expect(evidence(r).findings).toEqual([])
    expect(evidence(r).uncompared).toEqual(pass.findings.map((f) => reconFindingId(f)))
  })

  it('reports progress on every batch it sends', async () => {
    const lines: string[] = []
    setProgressSink((p) => lines.push(p.stage))
    try {
      const pass = { findings: [finding('server-error', ...Array.from({ length: 30 }, (_, i) => step(`s${i}`, `/p/${i}`)))] }
      await reconReproProvider({ pass, exec: fakeDocker().exec }).run(ctx())
    } finally {
      setProgressSink(null)
    }
    // 30 steps are three batches of ten, on each side.
    expect(lines.filter((s) => s.endsWith('run')).length).toBeGreaterThanOrEqual(6)
  })
})
