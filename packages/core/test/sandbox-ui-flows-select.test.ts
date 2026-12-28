import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, UiFlowRecordingSchema, UiReplayEvidenceSchema, type UiFlowRecording } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { draftUiFlows, uiSelectionFlows } from '../src/sandbox/ui-flows.js'
import { runUiReplay, sandboxUiReplayProvider, uiReplayEvidence, UI_FLOWS_DIR } from '../src/sandbox/ui-replay-run.js'
import { NO_FLOW_REACHED, pickCoverage, pickDetail, pickUiFlows } from '../src/sandbox/ui-replay-select.js'
import { changedPathsBetween, MAX_CHANGED_FILES } from '../src/pr-verdict.js'
import { coverageOf } from '../src/recon-worker.js'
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

// A small Express app with a screen per file, so each flow has its own handler.
const APP: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2' } }),
  'server.js': "const express = require('express')\nconst todos = require('./todos')\nconst settings = require('./settings')\nconst report = require('./report')\nconst app = express()\napp.use('/todos', todos)\napp.use('/settings', settings)\nsetInterval(report, 1e6)\napp.listen(3000)\n",
  'todos.js': "const { Router } = require('express')\nconst { label } = require('./labels')\nconst r = Router()\nr.get('/', (q, s) => s.send(label))\nmodule.exports = r\n",
  'settings.js': "const { Router } = require('express')\nconst r = Router()\nr.get('/', (q, s) => s.send('settings'))\nmodule.exports = r\n",
  'labels.js': "module.exports = { label: 'todos' }\n",
  'report.js': "module.exports = () => 'nightly'\n",
}
const todos = recording({ name: 'todos', start: '/todos' })
const settings = recording({ name: 'settings', start: '/settings' })

/** Both checkouts on disk with their extracted graphs and real changed paths. `null` deletes a file. */
async function change(files: Record<string, string | null>, recs: { base: UiFlowRecording[]; head: UiFlowRecording[] } = { base: [todos, settings], head: [todos, settings] }): Promise<GateContext> {
  const ctx = { baseDir: await side('base', recs.base), headDir: await side('head', recs.head) }
  for (const [dir, edits] of [[ctx.baseDir, {}], [ctx.headDir, files]] as const) {
    for (const [name, text] of Object.entries({ ...APP, ...edits })) {
      if (text === null) continue
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
      await fs.writeFile(path.join(dir, name), text)
    }
  }
  const baseGraph = makeGraph()
  const headGraph = makeGraph()
  await extractFromDirectory(baseGraph, ctx.baseDir)
  await extractFromDirectory(headGraph, ctx.headDir)
  return { ...ctx, baseGraph, headGraph, changedPaths: await changedPathsBetween(ctx.baseDir, ctx.headDir) }
}
const pr = { scope: 'blast-radius' as const }

describe('runUiReplay picks the flows a change reaches (recon-ui-flows.md §4b, neat#2335)', () => {
  it('replays only the flow whose screen changed, and says why on the verdict', async () => {
    const f = fakes()
    const v = await runUiReplay(await change({ 'settings.js': APP['settings.js']!.replace("'settings'", "'preferences'") }), { ...f, ...pr })
    expect(v).toMatchObject({ status: 'pass', coverage: { covered: 1, total: 2, note: expect.stringContaining('settings (route handler in the change radius)') } })
    expect(v!.detail).toContain('picked 1 of 2 recorded flows (from static code only): settings (route handler in the change radius)')
    expect(v!.detail).toContain('not selected for this change: todos')
    expect(f.replayed).toEqual(['settings', 'settings'])
    expect(UiReplayEvidenceSchema.parse(v!.evidence)).toMatchObject({ flows: [{ name: 'settings', picked: 'selected', outcome: 'passed' }], skipped: ['todos'] })
  })

  it('fails the gate when the picked flow regresses', async () => {
    const f = fakes()
    const driver: UiDriver = { ...f.driver, replay: async (app, plan) => plan.flows.map((x) => ({ name: x.name, result: (app as { side?: string }).side === 'head' ? { status: 'anchor-failed' as const, anchors: [{ index: 0, kind: 'present' as const }] } : { status: 'passed' as const } })) }
    const boot = (async (d: string, _o: unknown, use: (app: never) => Promise<unknown>) => ({ ok: true, value: await use({ side: d.includes('-head-') ? 'head' : 'base' } as never) })) as never
    const v = await runUiReplay(await change({ 'settings.js': APP['settings.js']! + '// x\n' }), { boot, driver, ...pr })
    expect(v).toMatchObject({ status: 'fail', detail: expect.stringContaining('settings: passed on base, anchor 0 (present) failed on head') })
    expect(v!.detail).toContain('settings (route handler in the change radius)')
  })

  it('replays nothing for a change no flow reaches, and gives that as the reason, without booting', async () => {
    const g = fakes()
    const none = await runUiReplay(await change({ 'report.js': "module.exports = () => 'weekly'\n" }), { ...g, ...pr })
    expect(none).toMatchObject({ status: 'pass', coverage: { note: `${NO_FLOW_REACHED} (from static code only)`, covered: 0, total: 2, empty: 'nothing-to-check' } })
    expect(none!.detail).toContain(NO_FLOW_REACHED)
    expect(none!.detail).toContain('not selected for this change: settings, todos')
    expect(g.replayed).toEqual([])
  })

  it('replays a flow whose handler still imports a module the change deleted', async () => {
    const f = fakes()
    const v = await runUiReplay(await change({ 'labels.js': null }), { ...f, ...pr })
    expect(new Set(f.replayed)).toEqual(new Set(['todos']))
    expect(v!.detail).toContain('todos (route handler in the change radius)')
  })

  it('replays an edited, added or removed recording and no other', async () => {
    for (const [head, why] of [
      [[{ ...todos, steps: [] }, settings], 'recording edited by this change'],
      [[settings], 'recording edited by this change'],
      [[todos, settings, recording({ name: 'new', start: '/todos' })], 'recording edited by this change'],
    ] as const) {
      const f = fakes()
      const v = await runUiReplay(await change({}, { base: [todos, settings], head: [...head] }), { ...f, ...pr })
      expect(f.replayed).not.toContain('settings')
      expect(new Set(f.replayed).size).toBe(1)
      expect(v!.detail).toContain(why)
    }
  })

  it('judges edited anchors as a changed expectation, though no code reaches the flow', async () => {
    const moved = recording({ name: 'todos', start: '/todos', anchors: { present: [{ role: 'link', label: 'Something else' }], absent: [] } })
    const v = await runUiReplay(await change({}, { base: [todos, settings], head: [moved, settings] }), { ...fakes(), ...pr })
    // Picked, but nothing ran, so nothing is covered.
    expect(v).toMatchObject({ status: 'unknown', reason: 'expectation-changed', coverage: { covered: 0, total: 2 } })
    expect(v!.detail).toContain('todos (anchors edited by this change)')
  })

  it('runs every flow on a full scope, a non-source change, a cut file list or a selection that errors, and says which', async () => {
    const source = { 'report.js': "module.exports = () => 'weekly'\n" }
    const ctx = await change(source)
    for (const [c, options, because] of [
      [ctx, {}, "the run's scope is full"],
      [await change({ ...source, '.neat/qa.json': '{}' }), pr, 'a non-source path changed (1)'],
      [{ ...ctx, changedPaths: Array.from({ length: MAX_CHANGED_FILES }, (_, i) => `x${i}.js`) }, pr, 'the changed-file list was cut at its cap'],
    ] as const) {
      const f = fakes()
      const v = await runUiReplay(c, { ...f, ...options })
      expect(v!.detail).toContain(`every recorded flow is picked: ${because}`)
      expect(new Set(f.replayed)).toEqual(new Set(['todos', 'settings']))
    }
    expect(pickUiFlows('blast-radius', { ...ctx, baseGraph: null as never }, [todos], [todos])).toMatchObject({ mode: 'full', fullBecause: 'the change could not be mapped to flows', picked: [{ flow: 'todos', why: 'full suite' }] })
  })

  it('files what was skipped as sandbox evidence through the provider', async () => {
    const provider = sandboxUiReplayProvider({ checks: {}, ...fakes(), ...pr })
    const { evaluated } = await evaluateGateProviders([provider], await change({ 'report.js': "module.exports = () => 'weekly'\n" }))
    expect(evaluated).toMatchObject([{ required: true, section: 'sandbox', condition: { name: 'ui-replay', status: 'pass' }, evidence: { flows: [], skipped: ['settings', 'todos'] } }])
  })

  it('keeps the coverage note inside what the hosted worker sends on, never cutting a name', () => {
    const picked = Array.from({ length: 30 }, (_, i) => ({ flow: `flow-with-a-long-name-${i}`, why: 'route handler in the change radius' as const }))
    const pick = { mode: 'selected' as const, picked, notSelected: [], radiusSize: 4, staticOnly: true }
    expect(coverageOf(pickCoverage(pick, 30))).toMatchObject({ covered: 30, total: 30 })
    expect(pickCoverage(pick, 30).note).toMatch(/\) and \d+ more$/)
    expect(pickDetail(pick)[0]).toMatch(/and 20 more$/)
  })

  it('lists drafts for new routes in the detail and never changes the verdict', async () => {
    const ctx = await change({ 'about.js': "const { Router } = require('express')\nconst r = Router()\nr.get('/', (q, s) => s.send('about'))\nmodule.exports = r\n", 'server.js': APP['server.js']!.replace('const app = express()', "const about = require('./about')\nconst app = express()\napp.use('/about', about)") })
    const v = await runUiReplay(ctx, fakes())
    expect(v).toMatchObject({ status: 'pass' })
    expect(v!.detail).toMatch(/1 new route with no recorded flow: GET \/about \(shop\)/)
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
    const recs = [recording({ start: '/todos', reach: [{ method: 'POST', path: '/api/todos' }] }), recording({ name: 'settings', start: '/settings', anchors: { present: [], absent: [{ role: 'alert', label: 'Error' }] } })]
    const ctx = await change({ 'todos.js': APP['todos.js']! + '// x\n', 'settings.js': APP['settings.js']! + '// x\n' }, { base: recs, head: recs })
    const v = await runUiReplay(ctx, { boot: fakes().boot, driver: failingHead(), ...pr })
    expect(v).toMatchObject({ status: 'fail' })
    const ev = UiReplayEvidenceSchema.parse(v!.evidence)
    expect(ev.flows.map((f) => [f.name, f.outcome])).toEqual([['add-todo', 'regressed'], ['settings', 'passed']])
    expect(ev.flows[0]).toEqual({
      name: 'add-todo',
      platform: 'web',
      steps: 1,
      start: '/todos',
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
    const ctx = await change({ 'settings.js': APP['settings.js']!.replace('module.exports', "r.get('/about', (q, s) => s.send('about'))\nmodule.exports") })
    const picked = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, { ...fakes(), ...pr }))!.evidence)
    expect(picked.skipped).toEqual(['todos'])
    expect(picked.drafts).toEqual([{ method: 'GET', path: '/settings/about', service: 'shop' }])
    expect(picked.flows.map((f) => f.picked)).toEqual(['selected'])
    const full = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, fakes()))!.evidence)
    expect(full.flows.map((f) => f.picked)).toEqual(['all', 'all'])
  })

  it('keeps a changed expectation as unknown with its reason and no side results, whatever the selection', async () => {
    const changed = recording({ name: 'todos', start: '/todos', anchors: { present: [{ role: 'link', label: 'Something else' }], absent: [] } })
    const ctx = await change({}, { base: [todos], head: [changed] })
    const ev = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, { ...fakes(), ...pr }))!.evidence)
    expect(ev.flows).toEqual([
      { name: 'todos', platform: 'web', steps: 1, start: '/todos', reach: [], picked: 'expectation-changed', outcome: 'unknown', reason: 'expectation-changed', anchors: [{ index: 0, kind: 'present', role: 'link', label: 'Something else' }] },
    ])
  })

  it('keeps an empty record, never none, when no flow was in the change radius', async () => {
    const ctx = await change({ 'report.js': "module.exports = () => 'weekly'\n" })
    const ev = UiReplayEvidenceSchema.parse((await runUiReplay(ctx, { ...fakes(), ...pr }))!.evidence)
    expect(ev).toEqual({ flows: [], flowsLeftOut: 0, skipped: ['settings', 'todos'], skippedLeftOut: 0, drafts: [], draftsLeftOut: 0 })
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
