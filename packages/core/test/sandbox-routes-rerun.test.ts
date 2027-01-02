import { describe, it, expect, vi } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { NOWHERE } from '../src/sandbox/routes-both-sides.js'
import { sandboxRoutesProvider, type SandboxRoutesEvidence } from '../src/sandbox/routes-provider.js'

// Before `routes` fails, head is started again and asked what base was asked (neat#2510). Docker is
// a stand-in that keeps each app's state: an app that crashed or stopped answers nothing more, and
// a fresh start begins again.

type Behaviour = number | 'crash' | 'hang' | ((start: number) => number | 'crash')
interface App {
  routes?: Record<string, Behaviour>
  // The app stops by itself after this many calls.
  stopAfter?: number
  refuseSecond?: boolean
}
const ROUTES = ['/a', '/b', '/c', '/d', '/e']

async function run(apps: { base: App; head: App; deadline?: number; onHeadAgain?: () => void; every?: string[] }) {
  const dirs = { base: '', head: '' }
  for (const side of ['base', 'head'] as const) {
    dirs[side] = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-routes-rerun-'))
    await fs.writeFile(path.join(dirs[side], 'side'), side)
    await fs.writeFile(path.join(dirs[side], 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
  }
  const images = new Map<string, 'base' | 'head'>()
  const boxes = new Map<string, { side: 'base' | 'head'; up: boolean; calls: number; start: number }>()
  const starts = { base: 0, head: 0 }
  const asked: string[] = []
  let builds = 0
  const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
  const exec: Exec = async (_cmd, args) => {
    const last = args[args.length - 1]!
    if (args[0] === 'build') {
      builds++
      images.set(args[args.indexOf('--tag') + 1]!, readFileSync(path.join(last, 'side'), 'utf8') as 'base' | 'head')
    }
    if (args[0] === 'rm') for (const a of args) boxes.delete(a)
    if (args[0] === 'inspect') return boxes.has(last) ? ok({ stdout: `${boxes.get(last)!.up} 0\n` }) : ok({ code: 1 })
    if (args[0] === 'run' && args.includes('--detach')) {
      const side = images.get(args.find((a) => images.has(a))!)!
      starts[side]++
      if (side === 'head' && starts.head === 2) apps.onHeadAgain?.()
      if (apps[side].refuseSecond && starts[side] === 2) return ok({ code: 1 })
      boxes.set(args[args.indexOf('--name') + 1]!, { side, up: true, calls: 0, start: starts[side] })
    } else if (args[0] === 'run') {
      const box = boxes.get(new URL(args.find((a) => a.startsWith('http://'))!).hostname)!
      const app = apps[box.side]
      const requests = JSON.parse(last) as Array<{ path: string }>
      const ready = requests.length === 1 && requests[0]!.path === '/'
      // NEAT's own question, whether the app answers any address. This one doesn't.
      if (requests.some((r) => r.path.includes(NOWHERE))) return ok({ stdout: JSON.stringify(requests.map(() => (box.up ? 404 : null))) + '\n' })
      if (!ready) asked.push(`${box.side}${box.start}:${requests.map((r) => r.path.slice(1)).join('')}`)
      const answers = requests.map(({ path: route }) => {
        if (!box.up) return null
        if (ready) return 200
        if (app.stopAfter !== undefined && ++box.calls > app.stopAfter) box.up = false
        const set = app.routes?.[route] ?? 200
        const now = typeof set === 'function' ? set(box.start) : set
        if (now === 'crash') box.up = false
        return !box.up || typeof now !== 'number' ? null : now
      })
      return ok({ stdout: JSON.stringify(answers) + '\n' })
    }
    return ok()
  }
  const [graph, baseGraph] = [makeGraph(), makeGraph()]
  for (const p of ROUTES) {
    const method = apps.every?.includes(p) ? 'ALL' : 'GET'
    for (const g of [graph, baseGraph]) g.addNode(p, { id: p, type: NodeType.RouteNode, name: p, service: 's', method, pathTemplate: p, declaredBy: 'code' } as never)
  }
  try {
    const r = await sandboxRoutesProvider({ exec, deadline: apps.deadline }).run({ baseDir: dirs.base, headDir: dirs.head, baseGraph, headGraph: graph, changedPaths: [] })
    const evidence = r.evidence as SandboxRoutesEvidence
    return { r, evidence, errored: evidence.errored.map((e) => e.pathTemplate), asked, builds, starts }
  } finally {
    for (const d of Object.values(dirs)) await fs.rm(d, { recursive: true, force: true })
  }
}

const once = (first: number | 'crash'): Behaviour => (start) => (start === 1 ? first : 200)

describe('routes: head is asked again before it fails (neat#2510)', () => {
  // Every one of these failed when head was asked once.
  it.each<[string, App, App, string[]]>([
    ['a 500 on one route', {}, { routes: { '/c': 500 } }, ['/c']],
    ['a route that hangs', {}, { routes: { '/c': 'hang' } }, ['/c']],
    ['a call that crashes the app', {}, { routes: { '/e': 'crash' } }, ['/e']],
    ['an app that stops at once on head only', {}, { stopAfter: 0 }, ROUTES],
    ['a new 500 beside an old one', { routes: { '/b': 500 } }, { routes: { '/b': 500, '/d': 500 } }, ['/d']],
    ['base stops by itself, head stops later with a new 500', { stopAfter: 2 }, { stopAfter: 4, routes: { '/d': 500 } }, ['/d']],
    ['base stops by itself, head stays up with a new 500', { stopAfter: 2 }, { routes: { '/d': 500 } }, ['/d']],
    ['base crashes on a route head fixes, and head has a new 500', { routes: { '/b': 'crash' } }, { routes: { '/d': 500 } }, ['/d']],
    ['base crashes on a route head fixes, and head hangs on another', { routes: { '/b': 'crash' } }, { routes: { '/d': 'hang' } }, ['/d']],
  ])('still fails: %s', async (_name, base, head, routes) => {
    const { r, errored } = await run({ base, head })
    expect(r.status).toBe('fail')
    expect(errored).toEqual(routes)
  })

  it.each<[string, App, App]>([
    ['a 500 that comes once', {}, { routes: { '/c': once(500) } }],
    ['a crash that comes once', {}, { routes: { '/c': once('crash') } }],
    ['a do-nothing change to an app that stops by itself, sooner on head', { stopAfter: 4 }, { stopAfter: 3 }],
  ])('is unknown and never a pass: %s', async (_name, base, head) => {
    const { r, errored, evidence } = await run({ base, head })
    expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    expect(r.detail).toContain('and answered when asked again')
    expect(errored).toEqual([])
    expect(evidence.unconfirmed?.length).toBe(evidence.rerun?.first)
    expect(evidence.rerun?.again).toBe(0)
  })

  it('names only what errors both times, when a crash took later routes with it', async () => {
    const { r, errored, evidence } = await run({ base: {}, head: { routes: { '/b': 500, '/c': once('crash') } } })
    expect(r.status).toBe('fail')
    expect(errored).toEqual(['/b'])
    expect(evidence.rerun).toEqual({ first: 4, again: 1 })
    expect(r.detail).toBe("1 of 5 routes errors on head and not on base (5xx or no answer), and errored again on a second start: GET /b. 3 others gave an error once and answered when asked again, so they don't count as failures")
    expect(evidence.unconfirmed?.map((u) => u.pathTemplate)).toEqual(['/c', '/d', '/e'])
  })

  it("asks base and head's second start the same calls, and builds head once", async () => {
    const { asked, builds, starts } = await run({ base: {}, head: { routes: { '/b': 500, '/d': 500 } } })
    expect(asked).toEqual(['head1:abcde', 'base1:bd', 'head2:bd'])
    expect({ builds, starts }).toEqual({ builds: 2, starts: { base: 1, head: 2 } })
  })

  it('starts nothing again when no error is new, or none at all', async () => {
    const old = await run({ base: { routes: { '/b': 500 } }, head: { routes: { '/b': 500 } } })
    expect(old.r.status).toBe('pass')
    expect(old.asked).toEqual(['head1:abcde', 'base1:b'])
    const healthy = await run({ base: {}, head: {} })
    expect(healthy.r.status).toBe('pass')
    expect(healthy).toMatchObject({ asked: ['head1:abcde'], builds: 1 })
  })

  it("is unknown when head's app can't be started again", async () => {
    const { r, errored } = await run({ base: {}, head: { routes: { '/c': 500 }, refuseSecond: true } })
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r.detail).toContain('could not be started a second time')
    expect(errored).toEqual([])
    expect(r.detail).toContain(': GET /c; ')
    expect(r.evidence).toMatchObject({ unconfirmed: [{ pathTemplate: '/c', status: 500, baseStatus: 200 }] })
  })

  it('names the route that gave an error once, in the answer and the evidence', async () => {
    const { r } = await run({ base: {}, head: { routes: { '/c': once(500) } } })
    expect(r.detail).toMatch(/^GET \/c gave an error, and answered when asked again after a fresh start/)
    expect(r.evidence).toMatchObject({ errored: [], unconfirmed: [{ method: 'GET', pathTemplate: '/c', status: 500, baseStatus: 200 }] })
  })

  it('an app that answers a call and then goes down names the calls after it', async () => {
    const { r, evidence } = await run({ base: {}, head: { stopAfter: 3 } })
    expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    expect(evidence.unconfirmed?.map((u) => u.pathTemplate)).toEqual(['/d', '/e'])
    expect(r.detail).toContain('GET /d, GET /e gave an error each')
  })

  describe("the run's deadline", () => {
    const head = { routes: { '/c': 500 } }
    it('starts head again when there is room', async () => {
      const { r, starts } = await run({ base: {}, head, deadline: Date.now() + 600_000 })
      expect(r.status).toBe('fail')
      expect(starts.head).toBe(2)
    })
    it("is unknown with budget, and starts nothing, when there isn't", async () => {
      const { r, starts } = await run({ base: {}, head, deadline: Date.now() + 20_000 })
      expect(r).toMatchObject({ status: 'unknown', reason: 'budget', evidence: { outcome: 'no-time-to-rerun', unconfirmed: [{ pathTemplate: '/c' }] } })
      expect(r.detail).toContain('GET /c; the run had no time left to ask them again')
      expect(starts.head).toBe(1)
    })
    it('is unknown with budget when the time runs out during the second start', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        const deadline = Date.now() + 60_000
        const { r, starts } = await run({ base: {}, head: { ...head, refuseSecond: true }, deadline, onHeadAgain: () => vi.setSystemTime(deadline) })
        expect(r).toMatchObject({ status: 'unknown', reason: 'budget' })
        expect(r.detail).toContain("was stopped when the run's time ran out")
        expect(starts.head).toBe(2)
      } finally {
        vi.useRealTimers()
      }
    })
    it('a passing run is the same however little time is left', async () => {
      const { r } = await run({ base: {}, head: {}, deadline: Date.now() })
      expect(r.status).toBe('pass')
    })
  })
})

// A Django view serves every method, so in such an app every route could be named without counting. No
// answer from an app that stopped halfway says nothing about the views it never got to (neat#2519).
describe('routes: an app of handlers that serve every method, and that stops answering', () => {
  const views = (base: App, head: App, over: { deadline?: number; every?: string[] } = {}) => run({ base, head, every: ROUTES, ...over })
  const note = (named: string[]) => `the app stopped answering before ${named.map((p) => `${p} (serves every method; NEAT called it with GET)`).join(', ')} gave an answer, so NEAT didn't check ${named.length === 1 ? 'it' : 'them'}`
  const notAsked = async (got: ReturnType<typeof run>, named: string[]) => {
    const { r, evidence } = await got
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'not-compared', notComparedCount: named.length } })
    expect(r.detail).toContain(note(named))
    expect(r.coverage?.note).toContain('the app stopped answering before')
    expect(evidence.unanswered).toBeUndefined()
  }

  it('is unknown when a view takes it down every time, on both sides', async () => {
    await notAsked(views({ routes: { '/c': 'crash' } }, { routes: { '/c': 'crash' } }), ['/c', '/d', '/e'])
    await notAsked(views({ routes: { '/c': 'crash' } }, { routes: { '/c': 'crash' } }, { every: ROUTES.slice(1) }), ['/c', '/d', '/e'])
  })
  it('is unknown when it stops at once, on both sides', async () => {
    await notAsked(views({ stopAfter: 0 }, { stopAfter: 0 }), ROUTES)
  })
  it('never passes when it stops by itself halfway, on both sides', async () => {
    for (const stopAfter of [1, 2, 3, 4]) expect((await views({ stopAfter }, { stopAfter })).r.status).toBe('unknown')
  })
  it('asks once more after a fresh start on each side, and passes when every view answers', async () => {
    const { r, asked, evidence } = await views({ routes: { '/c': once('crash') } }, { routes: { '/c': once('crash') } })
    expect(asked).toEqual(['head1:abcde', 'base1:cde', 'base2:cde', 'head2:cde'])
    expect(r).toMatchObject({ status: 'pass', judged: true, evidence: { called: 5 } })
    expect(evidence.unanswered).toBeUndefined()
  })
  it('fails on a view the fresh start shows this change broke', async () => {
    const { r, errored } = await views({ routes: { '/c': once('crash') } }, { routes: { '/c': once('crash'), '/d': 500 } })
    expect(r.status).toBe('fail')
    expect(errored).toEqual(['/d'])
  })
  it('is unknown without time for a fresh start', async () => {
    const { asked } = await views({ routes: { '/c': once('crash') } }, { routes: { '/c': once('crash') } }, { deadline: Date.now() })
    expect(asked).toEqual(['head1:abcde', 'base1:cde'])
    await notAsked(views({ routes: { '/c': once('crash') } }, { routes: { '/c': once('crash') } }, { deadline: Date.now() }), ['/c', '/d', '/e'])
  })
  it('is unknown when only head stopped, since the change may be why', async () => {
    await notAsked(views({ routes: { '/e': 'hang' } }, { routes: { '/e': 'crash' } }), ['/e'])
  })
  it('starts base alone again when only base stopped', async () => {
    const { r, starts } = await views({ routes: { '/d': once('crash'), '/e': 'hang' } }, { routes: { '/d': 'hang', '/e': 'hang' } })
    expect(starts.base).toBe(2)
    expect(r.status).toBe('fail')
  })
  it('names a view that gives no answer while the app keeps answering, with no fresh start', async () => {
    const { r, evidence, starts } = await views({ routes: { '/c': 'hang' } }, { routes: { '/c': 'hang' } })
    expect(r.status).toBe('pass')
    expect(evidence.unanswered).toEqual([{ pathTemplate: '/c' }])
    expect(starts).toEqual({ base: 1, head: 1 })
  })
})
