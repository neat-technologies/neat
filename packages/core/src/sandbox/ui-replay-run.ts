import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { UiFlowRecording, UiFlowSideResult, UiReplayEvidence } from '@neat.is/types'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import { bootFailureReason, withSandboxedApp } from './app.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import type { GateScope } from './test-scope.js'
import { NO_FLOW_REACHED, pickCoverage, pickDetail, pickUiFlows } from './ui-replay-select.js'
import { buildUiDriverImage, dockerUiDriver, enginesFor, type UiDriver, type UiReplayDriverPlan } from './ui-run.js'
import { draftUiFlows, parseUiFlowRecording, planUiReplays, uiReplayVerdict, UI_REPLAY_BUILT_PLATFORMS, type UiReplayOutcome, type UiReplayPlan } from './ui-flows.js'

// Running `ui-replay` (ADR-320, recon-ui-flows.md §3 and §4): read each side's recordings,
// boot each side once, replay its flows in the UI driver with no model, and judge base
// against head. Nothing here calls a model.

/** Where a repo keeps its recorded UI flows (recon-ui-flows.md §2). */
export const UI_FLOWS_DIR = path.join('.neat', 'recon', 'ui-flows')

export interface ReadRecordings {
  recordings: UiFlowRecording[]
  /** Files that don't parse, as `<file>: <issue>`. */
  malformed: string[]
}

/** A checkout's recordings. A file that doesn't parse is listed, never skipped. */
export async function readUiFlowRecordings(dir: string): Promise<ReadRecordings> {
  const folder = path.join(dir, UI_FLOWS_DIR)
  let names: string[]
  try {
    names = (await fs.readdir(folder)).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return { recordings: [], malformed: [] }
  }
  const recordings: UiFlowRecording[] = []
  const malformed: string[] = []
  for (const name of names) {
    const parsed = parseUiFlowRecording(await fs.readFile(path.join(folder, name), 'utf8'))
    if (!parsed.ok) malformed.push(`${name}: ${parsed.issues[0] ?? 'invalid'}`)
    else if (`${parsed.recording.name}.json` !== name) malformed.push(`${name}: its name is "${parsed.recording.name}"`)
    else recordings.push(parsed.recording)
  }
  return { recordings, malformed }
}

/** Whether a checkout holds any recording file. */
export function hasUiFlows(dir: string): boolean {
  return existsSync(path.join(dir, UI_FLOWS_DIR))
}

type Boot = typeof withSandboxedApp

export interface UiReplayOptions {
  exec?: Exec
  limits?: SandboxLimits
  driver?: UiDriver
  /** Tests stand in for the sandboxed boot. */
  boot?: Boot
  installScripts?: boolean
  stepTimeoutMs?: number
  /**
   * The run's scope (NEAT_GATE_SCOPE, recon-ui-flows.md §4b): `blast-radius` replays the flows the
   * change reaches or edits. Absent or `full`: every flow, as on a merge, publish or deploy.
   */
  scope?: GateScope
}

const notRun = (reason: string): UiFlowSideResult => ({ status: 'not-run', reason })

/** One side: boot once, then replay that side's recordings, one driver run per platform. */
async function replaySide(dir: string, plans: UiReplayPlan[], side: 'base' | 'head', driver: UiDriver, options: UiReplayOptions): Promise<Map<string, UiFlowSideResult>> {
  const out = new Map<string, UiFlowSideResult>()
  if (plans.length === 0) return out
  if (!driver.replay) {
    for (const p of plans) out.set(p.name, notRun('sandbox-unavailable'))
    return out
  }
  const boot = options.boot ?? withSandboxedApp
  const ran = await boot(dir, { exec: options.exec ?? spawnExec, limits: options.limits ?? DEFAULT_LIMITS, installScripts: options.installScripts }, async (app) => {
    const byPlatform = new Map<string, UiReplayPlan[]>()
    for (const p of plans) {
      const platform = p[side].platform
      byPlatform.set(platform, [...(byPlatform.get(platform) ?? []), p])
    }
    for (const [platform, group] of byPlatform) {
      const engine = enginesFor(platform as 'web' | 'mobile-web', 'blast-radius')[0]!
      const plan: UiReplayDriverPlan = {
        mode: 'replay',
        baseUrl: app.url,
        engine: engine.engine,
        ...(engine.device ? { device: engine.device } : {}),
        stepTimeoutMs: options.stepTimeoutMs ?? 10_000,
        loadTimeoutMs: 30_000,
        flows: group.map((p) => {
          const r = p[side]
          return { name: p.name, path: r.start === 'app' ? '/' : r.start, inputs: r.inputs, steps: r.steps, anchors: r.anchors }
        }),
      }
      const result = await driver.replay!(app, plan)
      if (!Array.isArray(result)) {
        for (const p of group) out.set(p.name, notRun(result.reason ?? 'sandbox-unavailable'))
        continue
      }
      for (const p of group) out.set(p.name, result.find((r) => r.name === p.name)?.result ?? notRun('sandbox-unavailable'))
    }
  })
  if (!ran.ok) for (const p of plans) out.set(p.name, notRun(bootFailureReason(ran.failure)))
  return out
}

/** `ui-replay` over base and head (recon-ui-flows.md §4), or null when neither side holds a recording. */
export async function runUiReplay(ctx: GateContext, options: UiReplayOptions = {}): Promise<GateProviderResult | null> {
  const [base, head] = await Promise.all([readUiFlowRecordings(ctx.baseDir), readUiFlowRecordings(ctx.headDir)])
  const malformed = [...base.malformed.map((m) => `base ${m}`), ...head.malformed.map((m) => `head ${m}`)]
  if (malformed.length > 0) {
    return { name: 'ui-replay', status: 'unknown', reason: 'recording-stale', detail: `a recording doesn't parse: ${malformed.slice(0, 3).join('; ')}` }
  }
  const all = planUiReplays(base.recordings, head.recordings)
  if (all.length === 0) return null
  // A PR runs the flows it reaches or edits, a changed expectation always among them; the rest are
  // named, never counted as passing (§4b).
  const pick: UiReplayEvidence = pickUiFlows(options.scope ?? 'full', ctx, base.recordings, head.recordings)
  const picked = new Set(pick.picked.map((p) => p.flow))
  const plans = all.filter((p) => picked.has(p.name))
  // New routes no recording reaches: drafts for the customer's side to record, never a verdict.
  const drafts = draftUiFlows(ctx.baseGraph, ctx.headGraph, head.recordings)
  const notes = [
    ...pickDetail(pick),
    ...(drafts.length > 0 ? [`${drafts.length} new route${drafts.length === 1 ? '' : 's'} with no recorded flow: ${drafts.slice(0, 5).map((d) => `${d.method} ${d.path} (${d.service})`).join(', ')}${drafts.length > 5 ? ', ...' : ''}`] : []),
  ]
  const withNotes = (r: GateProviderResult, ran = 0): GateProviderResult => ({ ...r, detail: [r.detail, ...notes].join('; '), coverage: pickCoverage(pick, ran), evidence: pick })
  if (plans.length === 0) return withNotes({ name: 'ui-replay', status: 'pass', detail: `${NO_FLOW_REACHED}${pick.staticOnly ? ' (from static code only)' : ''}, so none was replayed` })

  // A platform with no runner yet is NEAT's gap, never booted and never a pass (ADR-320 decision 6).
  const built = (p: UiReplayPlan) => UI_REPLAY_BUILT_PLATFORMS.has(p.base.platform) && UI_REPLAY_BUILT_PLATFORMS.has(p.head.platform)
  const runnable = plans.filter((p) => built(p) && !p.expectationChanged)
  const outcomes: UiReplayOutcome[] = plans
    .filter((p) => !built(p) || p.expectationChanged)
    .map((p) => ({ plan: p, base: notRun('platform-unavailable'), head: notRun('platform-unavailable') }))

  if (runnable.length > 0) {
    const exec = options.exec ?? spawnExec
    let driver = options.driver
    let buildDir: string | null = null
    try {
      if (!driver) {
        buildDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-replay-build-'))
        const tag = await buildUiDriverImage(exec, randomBytes(6).toString('hex'), buildDir)
        if (!tag) return withNotes({ name: 'ui-replay', status: 'unknown', reason: 'sandbox-unavailable', detail: "the UI driver image didn't build" })
        driver = dockerUiDriver(exec, options.limits ?? DEFAULT_LIMITS, tag)
      }
      const headResults = await replaySide(ctx.headDir, runnable, 'head', driver, options)
      const baseResults = await replaySide(ctx.baseDir, runnable, 'base', driver, options)
      for (const p of runnable) {
        outcomes.push({ plan: p, base: baseResults.get(p.name) ?? notRun('sandbox-unavailable'), head: headResults.get(p.name) ?? notRun('sandbox-unavailable') })
      }
    } finally {
      if (buildDir) await fs.rm(buildDir, { recursive: true, force: true })
    }
  }
  return withNotes(uiReplayVerdict(outcomes), outcomes.filter((o) => o.base.status !== 'not-run' && o.head.status !== 'not-run').length)
}

/** The `ui-replay` provider: required unless the suite says warn, in the run only when a side holds a recording. */
export function sandboxUiReplayProvider(options: UiReplayOptions & { checks: Record<string, string | undefined> }): GateConditionProvider {
  return {
    name: 'ui-replay',
    required: options.checks['ui-replay'] !== 'warn',
    section: 'sandbox',
    applies: (ctx: GateContext) => hasUiFlows(ctx.baseDir) || hasUiFlows(ctx.headDir),
    run: async (ctx: GateContext) => (await runUiReplay(ctx, options)) ?? { name: 'ui-replay', status: 'unknown', reason: 'nothing-judged', detail: 'no recording parsed on either side' },
  }
}
