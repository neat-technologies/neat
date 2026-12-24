import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { UiFlowRecording } from '@neat.is/types'
// @ts-expect-error: the driver is a static .mjs asset with no types (recon-ui.md section 2)
import { replayFlow } from '../ui-driver/driver.mjs'
import { makeGraph } from '../src/graph.js'
import { parseUiDriverOutput } from '../src/sandbox/ui-driver.js'
import { readUiFlowRecordings, runUiReplay, UI_FLOWS_DIR } from '../src/sandbox/ui-replay-run.js'
import type { UiDriver, UiReplayDriverPlan } from '../src/sandbox/ui-run.js'

// ADR-320, recon-ui-flows.md §3, §4 and §4a: the driver's replay, and ui-replay over base and head.

// A page with a fixed set of visible elements per "screen"; pressing an element can move to another screen.
function fakePage(screens: Record<string, Array<{ role: string; name: string; to?: string; refuse?: boolean }>>, start = 'home') {
  let current = start
  const typed: string[] = []
  const locator = (role: string, name: string) => {
    const el = () => (screens[current] ?? []).find((e) => e.role === role && e.name === name)
    return {
      first: () => locator(role, name),
      waitFor: async () => {
        if (!el()) throw new Error('TimeoutError')
      },
      click: async () => {
        const e = el()
        if (!e || e.refuse) throw new Error('covered')
        if (e.to) current = e.to
      },
      fill: async (v: string) => {
        typed.push(v)
      },
      count: async () => (el() ? 1 : 0),
    }
  }
  return {
    typed,
    page: {
      getByRole: (role: string, opts: { name: string }) => locator(role, opts.name),
      goto: async () => {},
      goBack: async () => {},
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      keyboard: { type: async (v: string) => void typed.push(v), press: async () => {} },
      mouse: { wheel: async () => {} },
    },
  }
}

const flow = {
  name: 'book-trial', path: '/book', inputs: { pickup: 'NR2 4AB' },
  steps: [
    { op: 'fill', role: 'textbox', label: 'Pickup address', input: 'pickup' },
    { op: 'press', role: 'button', label: 'See prices' },
  ],
  anchors: { present: [{ role: 'heading', name: 'x', label: 'Trial lesson' }], absent: [{ role: 'alert', label: 'Area not covered' }] },
}
const opts = { baseUrl: 'http://app:3000', stepTimeoutMs: 10 }

describe("the driver's replay (recon-ui-flows.md §3)", () => {
  const screens = {
    home: [{ role: 'textbox', name: 'Pickup address' }, { role: 'button', name: 'See prices', to: 'prices' }],
    prices: [{ role: 'heading', name: 'Trial lesson' }],
  }

  it('passes when every step lands and every anchor holds, typing only the declared input', async () => {
    const f = fakePage(screens)
    expect(await replayFlow(f.page, flow, opts)).toEqual({ status: 'passed' })
    expect(f.typed).toEqual(['NR2 4AB'])
  })

  it('is step-missing at the step whose element is gone, or found but refused', async () => {
    expect(await replayFlow(fakePage({ home: [{ role: 'textbox', name: 'Pickup address' }] }).page, flow, opts)).toEqual({ status: 'step-missing', step: 2 })
    const refused = { home: [{ role: 'textbox', name: 'Pickup address' }, { role: 'button', name: 'See prices', refuse: true }] }
    expect(await replayFlow(fakePage(refused).page, flow, opts)).toEqual({ status: 'step-missing', step: 2 })
  })

  it("is not-run with the repo's repo-timeout when the start page doesn't load", async () => {
    const f = fakePage(screens)
    f.page.goto = async () => {
      throw new Error('TimeoutError')
    }
    expect(await replayFlow(f.page, flow, opts)).toEqual({ status: 'not-run', reason: 'repo-timeout' })
  })

  it('is anchor-failed naming each anchor that did not hold', async () => {
    const wrong = { home: screens.home.map((e) => (e.name === 'See prices' ? { ...e, to: 'err' } : e)), err: [{ role: 'alert', name: 'Area not covered' }] }
    expect(await replayFlow(fakePage(wrong).page, flow, opts)).toEqual({
      status: 'anchor-failed',
      anchors: [{ index: 0, kind: 'present' }, { index: 0, kind: 'absent' }],
    })
  })
})

describe("the driver's replay output", () => {
  it('parses a replay answer, and refuses one with anything extra', () => {
    expect(parseUiDriverOutput(JSON.stringify({ replays: [{ name: 'a', result: { status: 'passed' } }] }))).toEqual({ kind: 'replay', replays: [{ name: 'a', result: { status: 'passed' } }] })
    expect(parseUiDriverOutput(JSON.stringify({ replays: [{ name: 'a', result: { status: 'passed' }, text: 'page text' }] }))).toBeNull()
  })
})

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})
async function checkout(recordings: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-replay-'))
  dirs.push(dir)
  if (Object.keys(recordings).length > 0) {
    await fs.mkdir(path.join(dir, UI_FLOWS_DIR), { recursive: true })
    for (const [file, body] of Object.entries(recordings)) {
      await fs.writeFile(path.join(dir, UI_FLOWS_DIR, file), typeof body === 'string' ? body : JSON.stringify(body))
    }
  }
  return dir
}
const recording = (over: Partial<UiFlowRecording> = {}): UiFlowRecording => ({
  version: 1, name: 'book-trial', platform: 'web', start: '/book', inputs: { pickup: 'NR2 4AB' }, accounts: [], allow: [],
  steps: [{ op: 'press', role: 'button', label: 'See prices' }],
  anchors: { present: [{ role: 'heading', label: 'Trial lesson' }], absent: [] },
  ...over,
})

// A stand-in boot and driver: the driver answers per side from a table, keyed by the app's url.
function fakes(answers: Record<'base' | 'head', Record<string, unknown>>) {
  const plans: UiReplayDriverPlan[] = []
  const boot = (async (dir: string, _o: unknown, use: (app: never) => Promise<unknown>) => {
    const side = dir.includes('base') ? 'base' : 'head'
    return { ok: true, value: await use({ url: `http://${side}`, network: 'n' } as never) }
  }) as never
  const driver: UiDriver = {
    visit: async () => ({ detail: 'unused' }),
    compare: async () => null,
    replay: async (app, plan) => {
      plans.push(plan)
      const side = app.url.includes('base') ? 'base' : 'head'
      return plan.flows.map((f) => ({ name: f.name, result: (answers[side][f.name] ?? { status: 'passed' }) as never }))
    },
  }
  return { boot, driver, plans }
}
async function sides(base: Record<string, unknown>, head: Record<string, unknown>) {
  const b = await checkout(base)
  const h = await checkout(head)
  const bd = path.join(path.dirname(b), `base-${path.basename(b)}`)
  const hd = path.join(path.dirname(h), `head-${path.basename(h)}`)
  await fs.rename(b, bd)
  await fs.rename(h, hd)
  dirs.push(bd, hd)
  return { baseDir: bd, headDir: hd, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
}

describe('runUiReplay (recon-ui-flows.md §4a)', () => {
  it('is not in the run when neither side holds a recording', async () => {
    const ctx = await sides({}, {})
    expect(await runUiReplay(ctx, fakes({ base: {}, head: {} }))).toBeNull()
  })

  it('fails a flow that passes on base and breaks on head, passing each side its own recording and no value beyond the declared inputs', async () => {
    const ctx = await sides({ 'book-trial.json': recording() }, { 'book-trial.json': recording() })
    const f = fakes({ base: {}, head: { 'book-trial': { status: 'anchor-failed', anchors: [{ index: 0, kind: 'present' }] } } })
    const v = await runUiReplay(ctx, f)
    expect(v).toMatchObject({ name: 'ui-replay', status: 'fail' })
    expect(f.plans.map((p) => [p.baseUrl, p.engine, p.flows[0]!.path])).toEqual([['http://head', 'chromium', '/book'], ['http://base', 'chromium', '/book']])
  })

  it('passes when the flow holds on both sides', async () => {
    const ctx = await sides({ 'book-trial.json': recording() }, { 'book-trial.json': recording() })
    expect(await runUiReplay(ctx, fakes({ base: {}, head: {} }))).toMatchObject({ status: 'pass' })
  })

  it('never boots a changed expectation or an unbuilt platform, and says why', async () => {
    const changed = recording({ anchors: { present: [{ role: 'heading', label: 'Something else' }], absent: [] } })
    const ctx = await sides({ 'book-trial.json': recording(), 'native.json': recording({ name: 'native', platform: 'android', start: 'app' }) }, { 'book-trial.json': changed })
    const f = fakes({ base: {}, head: {} })
    const v = await runUiReplay(ctx, f)
    expect(v).toMatchObject({ status: 'unknown', reason: 'expectation-changed' })
    expect(f.plans).toEqual([])
  })

  it('is recording-stale on a file that does not parse or whose name is not its file', async () => {
    expect(await runUiReplay(await sides({ 'a.json': 'not json' }, {}), fakes({ base: {}, head: {} }))).toMatchObject({ status: 'unknown', reason: 'recording-stale' })
    expect(await runUiReplay(await sides({}, { 'other.json': recording() }), fakes({ base: {}, head: {} }))).toMatchObject({ status: 'unknown', reason: 'recording-stale' })
  })

  it("gives every flow a failed boot's own reason", async () => {
    const ctx = await sides({ 'book-trial.json': recording() }, { 'book-trial.json': recording() })
    const f = fakes({ base: {}, head: {} })
    const failing = (async () => ({ ok: false, failure: 'build-failed', detail: 'x', notes: [] })) as never
    expect(await runUiReplay(ctx, { ...f, boot: failing })).toMatchObject({ status: 'unknown', reason: 'build-failed' })
  })

  it('reads a checkout with nothing as no recordings', async () => {
    expect(await readUiFlowRecordings(await checkout({}))).toEqual({ recordings: [], malformed: [] })
  })
})
