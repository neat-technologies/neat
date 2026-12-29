import { lstatSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { UI_REPLAY_EVIDENCE_LIMIT, type UiAnchorResult, type UiFlowPick, type UiFlowRecording, type UiFlowSideResult, type UiReplayEvidence, type UiReplayFlowEvidence, type UiReplaySideEvidence } from '@neat.is/types'
import { emptyPass, type GateConditionProvider, type GateContext, type GateProviderResult } from '../gate-providers.js'
import { leavesRepository, leftOutOfCopy, notReadText } from '../copy-links.js'
import { bootFailureReason, withSandboxedApp, type BeforeStart } from './app.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { prepareSeedHook, type SeedHook } from './seed-hook.js'
import { readSeededDatabase, startSeededPostgres, type SeededDatabase } from './seeded-postgres.js'
import { readReconSuite } from './recon-suite.js'
import type { GateScope } from './test-scope.js'
import { IssuedAccounts, standingLogin, withoutBaseStandingLogin } from './ui-accounts.js'
import { NO_FLOW_REACHED, pickCoverage, pickDetail, pickUiFlows } from './ui-replay-select.js'
import { buildUiDriverImage, dockerUiDriver, enginesFor, type UiDriver, type UiReplayDriverPlan } from './ui-run.js'
import { draftUiFlows, flowVerdict, notRunReason, parseUiFlowRecording, planUiReplays, uiReplayVerdict, UI_REPLAY_BUILT_PLATFORMS, type UiReplayOutcome, type UiReplayPlan } from './ui-flows.js'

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
  if (await leavesRepository(dir, folder)) return { recordings: [], malformed: [notReadText(UI_FLOWS_DIR.split(path.sep).join('/'))] }
  let names: string[]
  try {
    names = (await fs.readdir(folder)).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return { recordings: [], malformed: [] }
  }
  const recordings: UiFlowRecording[] = []
  const malformed: string[] = []
  for (const name of names) {
    if (await leavesRepository(dir, path.join(folder, name))) {
      malformed.push(notReadText(name))
      continue
    }
    const parsed = parseUiFlowRecording(await fs.readFile(path.join(folder, name), 'utf8'))
    if (!parsed.ok) malformed.push(`${name}: ${parsed.issues[0] ?? 'invalid'}`)
    else if (`${parsed.recording.name}.json` !== name) malformed.push(`${name}: its name is "${parsed.recording.name}"`)
    else recordings.push(parsed.recording)
  }
  return { recordings, malformed }
}

/** Whether a checkout holds a recordings folder, or a link where one would be. */
export function hasUiFlows(dir: string): boolean {
  const folder = path.join(dir, UI_FLOWS_DIR)
  return lstatSync(folder, { throwIfNoEntry: false }) !== undefined || leftOutOfCopy(dir, folder)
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
  /** Why the resolved suite is malformed, when it is: unknown, never a skip (recon-suite.md §7). */
  suiteMalformed?: string
  /** Tests stand in for the seed hook's image and containers. */
  seedHook?: typeof prepareSeedHook
  /** Tests stand in for the run's seeded Postgres. */
  startDatabase?: typeof startSeededPostgres
}

const notRun = (reason: string): UiFlowSideResult => ({ status: 'not-run', reason })

/** One flow on one side, and why it wasn't run when there's more to say than the reason. */
interface SideOutcome {
  result: UiFlowSideResult
  why?: string
}
const skipped = (reason: string, why?: string): SideOutcome => ({ result: notRun(reason), ...(why ? { why } : {}) })

/** What each side's boot gives its flows (recon-ui-flows.md §4a, §4c): base's data and base's hook, on both sides. */
interface RunData {
  database: SeededDatabase
  hook: SeedHook | null
  issued: IssuedAccounts
}

const HANDED_OUT_TWICE = 'the seed hook handed two replays the same accounts'

/** One side: boot once, then replay that side's recordings, one driver run per platform. */
async function replaySide(dir: string, baseDir: string, plans: UiReplayPlan[], side: 'base' | 'head', driver: UiDriver, data: RunData, options: UiReplayOptions): Promise<Map<string, SideOutcome>> {
  const out = new Map<string, SideOutcome>()
  if (plans.length === 0) return out
  if (!driver.replay) {
    for (const p of plans) out.set(p.name, skipped('sandbox-unavailable'))
    return out
  }
  if (!data.database.ok) {
    for (const p of plans) out.set(p.name, skipped('test-data-unavailable', data.database.detail))
    return out
  }
  const seed = data.database.seed
  // A fresh seeded Postgres beside this side's app, gone with its boot (sandbox-qa.md §10). The app
  // finds it when it starts.
  let databaseFailed: string | null = null
  const beforeStart: BeforeStart = async ({ exec, network }) => {
    const db = await (options.startDatabase ?? startSeededPostgres)({ exec, network, checkout: dir, sql: seed!.sql })
    if (!db.ok) databaseFailed = db.detail
    return { teardown: db.teardown }
  }
  const boot = options.boot ?? withSandboxedApp
  // A flow has the browser and the database up at once, and the app's share leaves room for only one of them.
  const ran = await boot(dir, { exec: options.exec ?? spawnExec, limits: options.limits ?? DEFAULT_LIMITS, installScripts: options.installScripts, configDir: baseDir, ...(seed ? { beforeStart, besideMb: DEFAULT_LIMITS.memoryMb } : {}) }, async (app) => {
    if (databaseFailed !== null) {
      for (const p of plans) out.set(p.name, skipped('test-data-unavailable', databaseFailed))
      return
    }
    const byPlatform = new Map<string, UiReplayPlan[]>()
    for (const p of plans) {
      const platform = p[side].platform
      byPlatform.set(platform, [...(byPlatform.get(platform) ?? []), p])
    }
    for (const [platform, all] of byPlatform) {
      // This replay's accounts, made just before it. They go into the plan and nowhere else (§4c).
      const accounts = new Map<string, Record<string, string>>()
      const group: UiReplayPlan[] = []
      for (const p of all) {
        const names = p[side].accounts
        if (names.length > 0) {
          const made = data.hook ? await data.hook.accounts(app, p.name, names) : { ok: false as const, reason: 'no-runtime-plan' as const, why: 'no seed hook' }
          if (!made.ok) {
            out.set(p.name, skipped(made.reason, made.why))
            continue
          }
          if (!data.issued.take(p.name, made.accounts)) {
            out.set(p.name, skipped('shared-account', HANDED_OUT_TWICE))
            continue
          }
          accounts.set(p.name, made.accounts)
        }
        group.push(p)
      }
      if (group.length === 0) continue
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
          return { name: p.name, path: r.start === 'app' ? '/' : r.start, inputs: { ...r.inputs, ...accounts.get(p.name) }, steps: r.steps, anchors: r.anchors }
        }),
      }
      const result = await driver.replay!(app, plan)
      if (!Array.isArray(result)) {
        for (const p of group) out.set(p.name, skipped(result.reason ?? 'sandbox-unavailable'))
        continue
      }
      for (const p of group) out.set(p.name, { result: result.find((r) => r.name === p.name)?.result ?? notRun('sandbox-unavailable') })
    }
  })
  if (!ran.ok) for (const p of plans) out.set(p.name, skipped(bootFailureReason(ran.failure)))
  return out
}

// What `ui-replay` keeps for a reader and the console (sandbox-qa.md section 6, neat-infra#701):
// names, counts, route templates, anchors' roles and labels, and reason codes; never prose.
type Picked = UiReplayFlowEvidence['picked']

function sideEvidence(r: UiFlowSideResult): UiReplaySideEvidence {
  if (r.status === 'step-missing') return { status: 'step-missing', step: r.step }
  if (r.status === 'not-run') return { status: 'not-run', reason: notRunReason(r.reason) }
  return { status: r.status }
}

function anchorResult(r: UiFlowSideResult, kind: 'present' | 'absent', index: number): UiAnchorResult {
  if (r.status === 'not-run') return 'not-run'
  if (r.status === 'step-missing') return 'not-reached'
  if (r.status === 'anchor-failed') return r.anchors.some((a) => a.kind === kind && a.index === index) ? 'failed' : 'held'
  return 'held'
}

function flowEvidence(o: UiReplayOutcome, picked: Picked, ran: boolean): UiReplayFlowEvidence {
  const rec = o.plan.head
  const v = flowVerdict(o)
  const anchors = (['present', 'absent'] as const).flatMap((kind) =>
    rec.anchors[kind].map((a, index) => ({
      index,
      kind,
      role: a.role,
      label: a.label,
      ...(ran ? { base: anchorResult(o.base, kind, index), head: anchorResult(o.head, kind, index) } : {}),
    })),
  )
  return {
    name: o.plan.name,
    platform: rec.platform,
    steps: rec.steps.length,
    start: rec.start,
    reach: rec.reach.map((r) => `${r.method} ${r.path}`).slice(0, 40),
    picked,
    outcome: v.outcome,
    ...(v.outcome === 'unknown' ? { reason: v.reason } : {}),
    ...(ran ? { base: sideEvidence(o.base), head: sideEvidence(o.head) } : {}),
    anchors,
  }
}

/** The run's per-flow evidence: regressed flows first, then unknown, then passed; bounded, the rest counted. */
export function uiReplayEvidence(
  outcomes: readonly UiReplayOutcome[],
  pickedOf: (p: UiReplayPlan) => Picked,
  skipped: readonly string[],
  drafts: ReadonlyArray<{ method: string; path: string; service: string }>,
): UiReplayEvidence {
  const order = { regressed: 0, unknown: 1, passed: 2 } as const
  // A flow judged without a replay (a changed expectation, an unbuilt platform) keeps no side results.
  const flows = outcomes
    .map((o) => flowEvidence(o, pickedOf(o.plan), !o.plan.expectationChanged))
    .sort((a, b) => order[a.outcome] - order[b.outcome] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const cap = UI_REPLAY_EVIDENCE_LIMIT
  return {
    flows: flows.slice(0, cap),
    flowsLeftOut: Math.max(0, flows.length - cap),
    skipped: skipped.slice(0, cap),
    skippedLeftOut: Math.max(0, skipped.length - cap),
    drafts: drafts.slice(0, cap).map((d) => ({ method: d.method, path: d.path, service: d.service })),
    draftsLeftOut: Math.max(0, drafts.length - cap),
  }
}

/** `ui-replay` over base and head (recon-ui-flows.md §4), or null when neither side holds a recording. */
export async function runUiReplay(ctx: GateContext, options: UiReplayOptions = {}): Promise<GateProviderResult | null> {
  const [base, head] = await Promise.all([readUiFlowRecordings(ctx.baseDir), readUiFlowRecordings(ctx.headDir)])
  const malformed = [...base.malformed.map((m) => `base ${m}`), ...head.malformed.map((m) => `head ${m}`)]
  if (malformed.length > 0) {
    return { name: 'ui-replay', status: 'unknown', reason: 'recording-stale', detail: `a recording doesn't parse: ${malformed.slice(0, 3).join('; ')}` }
  }
  // A recording that stops typing a standing login is judged by the fixed one, on both sides (§4c).
  const all = planUiReplays(base.recordings, head.recordings).map(withoutBaseStandingLogin)
  if (all.length === 0) return null
  const suite = await readReconSuite(ctx.baseDir)
  const malformedSuite = options.suiteMalformed ?? (suite.ok ? undefined : suite.reason)
  if (malformedSuite) return { name: 'ui-replay', status: 'unknown', reason: 'no-runtime-plan', detail: malformedSuite }
  // A PR runs the flows it reaches or edits, a changed expectation always among them; the rest are
  // named, never counted as passing (§4b).
  const pick: UiFlowPick = pickUiFlows(options.scope ?? 'full', ctx, base.recordings, head.recordings)
  const picked = new Set(pick.picked.map((p) => p.flow))
  const plans = all.filter((p) => picked.has(p.name))
  // New routes no recording reaches: drafts for the customer's side to record, never a verdict.
  const drafts = draftUiFlows(ctx.baseGraph, ctx.headGraph, head.recordings)
  const notes = [
    ...pickDetail(pick),
    ...(drafts.length > 0 ? [`${drafts.length} new route${drafts.length === 1 ? '' : 's'} with no recorded flow: ${drafts.slice(0, 5).map((d) => `${d.method} ${d.path} (${d.service})`).join(', ')}${drafts.length > 5 ? ', ...' : ''}`] : []),
  ]
  const notPicked = all.filter((p) => !picked.has(p.name)).map((p) => p.name)
  const pickedOf = (p: UiReplayPlan): Picked => (p.expectationChanged ? 'expectation-changed' : pick.mode === 'full' ? 'all' : 'selected')
  // The detail and coverage say why each flow was picked; the evidence keeps what each one did.
  const said = (r: GateProviderResult, judged: readonly UiReplayOutcome[]): GateProviderResult => ({
    ...r,
    detail: [r.detail, ...notes].join('; '),
    // A pass that replayed nothing keeps saying so beside the pick (no-regression-gate.md section 5).
    coverage: { ...pickCoverage(pick, judged.filter((o) => o.base.status !== 'not-run' && o.head.status !== 'not-run').length), ...(r.coverage?.empty ? { empty: r.coverage.empty } : {}) },
    evidence: uiReplayEvidence(judged, pickedOf, notPicked, drafts),
  } as GateProviderResult)
  if (plans.length === 0) return said(emptyPass('ui-replay', `${NO_FLOW_REACHED}${pick.staticOnly ? ' (from static code only)' : ''}, so none was replayed`, { note: NO_FLOW_REACHED, empty: 'nothing-to-check' }), [])

  // A platform with no runner yet is NEAT's gap, never booted and never a pass (ADR-320 decision 6).
  const built = (p: UiReplayPlan) => UI_REPLAY_BUILT_PLATFORMS.has(p.base.platform) && UI_REPLAY_BUILT_PLATFORMS.has(p.head.platform)
  const runnable: UiReplayPlan[] = []
  const outcomes: UiReplayOutcome[] = []
  for (const p of plans) {
    // A standing login is never typed, so its flow never boots (§4c).
    const login = standingLogin(p.head) ?? standingLogin(p.base)
    if (login && !p.expectationChanged) outcomes.push({ plan: p, base: notRun('shared-account'), head: notRun('shared-account'), why: login })
    else if (!built(p) || p.expectationChanged) outcomes.push({ plan: p, base: notRun('platform-unavailable'), head: notRun('platform-unavailable') })
    else runnable.push(p)
  }

  if (runnable.length > 0) {
    const exec = options.exec ?? spawnExec
    let driver = options.driver
    let buildDir: string | null = null
    let hook: SeedHook | null = null
    try {
      if (!driver) {
        buildDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-replay-build-'))
        const tag = await buildUiDriverImage(exec, randomBytes(6).toString('hex'), buildDir)
        if (!tag) {
          const unrun = [...outcomes, ...runnable.map((p) => ({ plan: p, base: notRun('sandbox-unavailable'), head: notRun('sandbox-unavailable') }))]
          return said({ name: 'ui-replay', status: 'unknown', reason: 'sandbox-unavailable', detail: "the UI driver image didn't build" }, unrun)
        }
        driver = dockerUiDriver(exec, options.limits ?? DEFAULT_LIMITS, tag)
      }
      if (runnable.some((p) => p.base.accounts.length > 0 || p.head.accounts.length > 0)) {
        const file = suite.ok ? suite.suite.testData?.seedHook : undefined
        hook = await (options.seedHook ?? prepareSeedHook)({ exec, limits: options.limits ?? DEFAULT_LIMITS, baseDir: ctx.baseDir, file, installScripts: options.installScripts })
      }
      const data: RunData = { database: await readSeededDatabase(ctx.baseDir), hook, issued: new IssuedAccounts() }
      const headResults = await replaySide(ctx.headDir, ctx.baseDir, runnable, 'head', driver, data, options)
      const baseResults = await replaySide(ctx.baseDir, ctx.baseDir, runnable, 'base', driver, data, options)
      for (const p of runnable) {
        // The first of two replays given one account had already run: it doesn't count either.
        const twice = data.issued.repeated.has(p.name) ? skipped('shared-account', HANDED_OUT_TWICE) : undefined
        const b = twice ?? baseResults.get(p.name) ?? skipped('sandbox-unavailable')
        const h = twice ?? headResults.get(p.name) ?? skipped('sandbox-unavailable')
        const why = b.why ?? h.why
        outcomes.push({ plan: p, base: b.result, head: h.result, ...(why ? { why } : {}) })
      }
    } finally {
      if (hook) await hook.close()
      if (buildDir) await fs.rm(buildDir, { recursive: true, force: true })
    }
  }
  return said(uiReplayVerdict(outcomes), outcomes)
}

/** The `ui-replay` provider: required unless the suite says warn, in the run only when a side holds a recording. */
export function sandboxUiReplayProvider(options: UiReplayOptions & { checks: Record<string, string | undefined> }): GateConditionProvider {
  return {
    name: 'ui-replay',
    required: options.checks['ui-replay'] !== 'warn',
    // Its per-flow evidence lands in the stored run's sandbox section (sandbox-qa.md section 6).
    section: 'sandbox',
    applies: (ctx: GateContext) => hasUiFlows(ctx.baseDir) || hasUiFlows(ctx.headDir),
    run: async (ctx: GateContext) => (await runUiReplay(ctx, options)) ?? { name: 'ui-replay', status: 'unknown', reason: 'nothing-judged', detail: 'no recording parsed on either side' },
  }
}
