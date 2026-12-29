import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, UiFlowRecordingSchema, UiReplayEvidenceSchema, type UiFlowRecording } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { draftUiFlows, selectedUiFlowNames, uiSelectionFlows } from '../src/sandbox/ui-flows.js'
import { runUiReplay, uiReplayEvidence, UI_FLOWS_DIR } from '../src/sandbox/ui-replay-run.js'
import type { UiDriver } from '../src/sandbox/ui-run.js'

// ADR-323, recon-ui-flows.md §4b: blast radius picks recorded UI flows through selectFlows, and a
// new route no recording reaches is a draft, never a verdict.

const recording = (over: Partial<UiFlowRecording> = {}): UiFlowRecording =>
  UiFlowRecordingSchema.parse({
    version: 1, name: 'add-todo', platform: 'web', start: '/',
    steps: [{ op: 'press', role: 'button', label: 'Add' }],
    anchors: { present: [{ role: 'link', label: 'Active' }], absent: [] },
    ...over,
  })

function route(g: NeatGraph, service: string, method: string, pathTemplate: string): void {
  const id = `route:${service}:${method} ${pathTemplate}`
  g.addNode(id, { id, type: NodeType.RouteNode, name: `${method} ${pathTemplate}`, service, method, pathTemplate, declaredBy: 'code' } as never)
}

describe('uiSelectionFlows (ADR-323)', () => {
  it('gives each recording a ui: ref, its start route as a GET and its reach as steps', () => {
    const flows = uiSelectionFlows([
      recording({ reach: [{ method: 'POST', path: '/api/todos' }] }),
      recording({ name: 'native', platform: 'android', start: 'app' }),
    ])
    expect(flows).toEqual([
      { ref: 'ui:add-todo', steps: [{ method: 'GET', path: '/' }, { method: 'POST', path: '/api/todos' }] },
      { ref: 'ui:native', steps: [] },
    ])
    expect([...selectedUiFlowNames(['ui:add-todo', 'flow:abc'])]).toEqual(['add-todo'])
  })

  it('refuses a reach that is not a route template', () => {
    expect(UiFlowRecordingSchema.safeParse({ ...recording(), reach: [{ method: 'post', path: '/x' }] }).success).toBe(false)
    expect(UiFlowRecordingSchema.safeParse({ ...recording(), reach: [{ method: 'POST', path: 'x' }] }).success).toBe(false)
  })
})

describe('draftUiFlows (ADR-323)', () => {
  it('lists each new GET route no recording starts at or reaches, sorted, and nothing else', () => {
    const base = makeGraph()
    const head = makeGraph()
    for (const g of [base, head]) route(g, 'web', 'GET', '/')
    route(head, 'web', 'GET', '/settings')
    route(head, 'web', 'GET', '/about')
    route(head, 'web', 'POST', '/api/todos')
    route(head, 'web', 'GET', '/reached')
    const drafts = draftUiFlows(base, head, [recording({ reach: [{ method: 'GET', path: '/reached' }] })])
    expect(drafts).toEqual([
      { method: 'GET', path: '/about', service: 'web', reason: 'new-route-without-flow' },
      { method: 'GET', path: '/settings', service: 'web', reason: 'new-route-without-flow' },
    ])
  })
})

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})
async function side(name: 'base' | 'head', recordings: UiFlowRecording[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `neat-ui-select-${name}-`))
  dirs.push(dir)
  await fs.mkdir(path.join(dir, UI_FLOWS_DIR), { recursive: true })
  for (const r of recordings) await fs.writeFile(path.join(dir, UI_FLOWS_DIR, `${r.name}.json`), JSON.stringify(r))
  return dir
}
function fakes() {
  const replayed: string[] = []
  const boot = (async (_d: string, _o: unknown, use: (app: never) => Promise<unknown>) => ({ ok: true, value: await use({ url: 'http://x', network: 'n' } as never) })) as never
  const driver: UiDriver = {
    visit: async () => ({ detail: 'unused' }),
    compare: async () => null,
    replay: async (_app, plan) => {
      replayed.push(...plan.flows.map((f) => f.name))
      return plan.flows.map((f) => ({ name: f.name, result: { status: 'passed' as const } }))
    },
  }
  return { boot, driver, replayed }
}

describe('runUiReplay with a selection and drafts (recon-ui-flows.md §4b)', () => {
  it('replays only the picked flows and names the rest as not selected', async () => {
    const recs = [recording(), recording({ name: 'settings' })]
    const ctx = { baseDir: await side('base', recs), headDir: await side('head', recs) }
    const f = fakes()
    const v = await runUiReplay(ctx, { ...f, selected: new Set(['add-todo']) })
    expect(v).toMatchObject({ status: 'pass' })
    expect(v!.detail).toMatch(/not selected for this change: settings/)
    expect([...new Set(f.replayed)]).toEqual(['add-todo'])
  })

  it('flags a changed expectation even when the selection did not pick the flow', async () => {
    const changed = recording({ anchors: { present: [{ role: 'link', label: 'Something else' }], absent: [] } })
    const ctx = { baseDir: await side('base', [recording()]), headDir: await side('head', [changed]) }
    const v = await runUiReplay(ctx, { ...fakes(), selected: new Set() })
    expect(v).toMatchObject({ status: 'unknown', reason: 'expectation-changed' })
  })

  it('passes with nothing picked, and says so, without booting', async () => {
    const ctx = { baseDir: await side('base', [recording()]), headDir: await side('head', [recording()]) }
    const f = fakes()
    const v = await runUiReplay(ctx, { ...f, selected: new Set() })
    expect(v).toMatchObject({ status: 'pass', detail: expect.stringMatching(/no recorded flow is in the change radius/) })
    expect(v!.coverage).toEqual({ note: 'recorded flows replayed', covered: 0, total: 0, empty: 'nothing-to-check' })
    expect(f.replayed).toEqual([])
  })

  it('lists drafts for new routes in the detail and never changes the verdict', async () => {
    const base = makeGraph()
    const head = makeGraph()
    route(head, 'web', 'GET', '/settings')
    const ctx = { baseDir: await side('base', [recording()]), headDir: await side('head', [recording()]), baseGraph: base, headGraph: head }
    const v = await runUiReplay(ctx, fakes())
    expect(v).toMatchObject({ status: 'pass' })
    expect(v!.detail).toMatch(/1 new route with no recorded flow: GET \/settings \(web\)/)
  })
})

// What ui-replay keeps per flow for a reader and the console (sandbox-qa.md section 6, neat-infra#701).
describe('the ui-replay evidence record', () => {
  const failingHead = (): UiDriver => {
    let side = 0
    return {
      visit: async () => ({ detail: 'unused' }),
      compare: async () => null,
      // head is replayed first: its add-todo fails anchor present[0]; base passes everything.
      replay: async (_app, plan) => {
        const head = side++ === 0
        return plan.flows.map((f) => ({
          name: f.name,
          result: head && f.name === 'add-todo' ? { status: 'anchor-failed' as const, anchors: [{ index: 0, kind: 'present' as const }] } : { status: 'passed' as const },
        }))
      },
    }
  }

  it('keeps each judged flow with its routes, why it ran, each side and each anchor, regressed first', async () => {
    const recs = [recording({ reach: [{ method: 'POST', path: '/api/todos' }] }), recording({ name: 'settings', anchors: { present: [], absent: [{ role: 'alert', label: 'Error' }] } })]
    const ctx = { baseDir: await side('base', recs), headDir: await side('head', recs) }
    const v = await runUiReplay(ctx, { boot: fakes().boot, driver: failingHead(), selected: new Set(['add-todo', 'settings']) })
    expect(v).toMatchObject({ status: 'fail' })
    const ev = UiReplayEvidenceSchema.parse(v!.evidence)
    expect(ev.flows.map((f) => [f.name, f.outcome])).toEqual([['add-todo', 'regressed'], ['settings', 'passed']])
    expect(ev.flows[0]).toEqual({
      name: 'add-todo',
      platform: 'web',
      steps: 1,
      start: '/',
      reach: ['POST /api/todos'],
      picked: 'selected',
      outcome: 'regressed',
      base: { status: 'passed' },
      head: { status: 'anchor-failed' },
      anchors: [{ index: 0, kind: 'present', role: 'link', label: 'Active', base: 'held', head: 'failed' }],
    })
    expect(ev.flows[1]!.anchors).toEqual([{ index: 0, kind: 'absent', role: 'alert', label: 'Error', base: 'held', head: 'held' }])
    expect(ev).toMatchObject({ skipped: [], skippedLeftOut: 0, drafts: [], draftsLeftOut: 0, flowsLeftOut: 0 })
  })

  it('names the skipped flows and the drafts, and says a full run picked every flow', async () => {
    const base = makeGraph()
    const head = makeGraph()
    route(head, 'web', 'GET', '/settings')
    const recs = [recording(), recording({ name: 'settings' })]
    const ctx = { baseDir: await side('base', recs), headDir: await side('head', recs), baseGraph: base, headGraph: head }
    const picked = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, { ...fakes(), selected: new Set(['add-todo']) }))!.evidence)
    expect(picked.skipped).toEqual(['settings'])
    expect(picked.drafts).toEqual([{ method: 'GET', path: '/settings', service: 'web' }])
    expect(picked.flows.map((f) => f.picked)).toEqual(['selected'])
    const full = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, fakes()))!.evidence)
    expect(full.flows.map((f) => f.picked)).toEqual(['all', 'all'])
  })

  it('keeps a changed expectation as unknown with its reason and no side results, whatever the selection', async () => {
    const changed = recording({ anchors: { present: [{ role: 'link', label: 'Something else' }], absent: [] } })
    const ctx = { baseDir: await side('base', [recording()]), headDir: await side('head', [changed]) }
    const ev = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, { ...fakes(), selected: new Set() }))!.evidence)
    expect(ev.flows).toEqual([
      { name: 'add-todo', platform: 'web', steps: 1, start: '/', reach: [], picked: 'expectation-changed', outcome: 'unknown', reason: 'expectation-changed', anchors: [{ index: 0, kind: 'present', role: 'link', label: 'Something else' }] },
    ])
  })

  it('keeps an empty record, never none, when no flow was in the change radius', async () => {
    const ctx = { baseDir: await side('base', [recording()]), headDir: await side('head', [recording()]) }
    const ev = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, { ...fakes(), selected: new Set() }))!.evidence)
    expect(ev).toEqual({ flows: [], flowsLeftOut: 0, skipped: ['add-todo'], skippedLeftOut: 0, drafts: [], draftsLeftOut: 0 })
  })

  it('lists at most 100 flows and counts the rest', () => {
    const plan = (n: number) => {
      const r = recording({ name: `f${String(n).padStart(3, '0')}` })
      return { plan: { name: r.name, base: r, head: r, expectationChanged: false }, base: { status: 'passed' as const }, head: { status: 'passed' as const } }
    }
    const ev = uiReplayEvidence(Array.from({ length: 130 }, (_, i) => plan(i)), () => 'all', Array.from({ length: 105 }, (_, i) => `s${i}`), [])
    expect(ev.flows).toHaveLength(100)
    expect(ev.flowsLeftOut).toBe(30)
    expect(ev.skipped).toHaveLength(100)
    expect(ev.skippedLeftOut).toBe(5)
  })
})
