import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, type GateUnknownReason, type QaCase } from '@neat.is/types'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import { findComposeFile, readComposeServices } from '../extract/shared.js'
import type { NeatGraph } from '../graph.js'
import { DRIVER_IMAGE, DRIVER_SCRIPT, parseDriverAnswers, withSandboxedApp, type AppRequest, type AppResponse, type BeforeStart } from './app.js'
import { bootCompose, type ServiceState } from './compose-boot.js'
import { planComposeBoot } from './compose-plan.js'
import { caseFlow } from './case-flow.js'
import { gradeCase, type CaseResult } from './cases-grade.js'
import { buildImage, createInternalNetwork, DEFAULT_LIMITS, removeBuild, removeContainer, removeNetwork, SANDBOX_LABEL, spawnExec, UNPRIVILEGED_USER, type Exec, type SandboxLimits } from './docker.js'
import { readQaConfig } from './qa-config.js'
import { overlappingFaults, planStub, type StubPlan } from './stub-plan.js'
import { caCopyArgs, STUB_LIMITS, stubControlArgs, stubEntryPath, stubRunArgs, trustLayerDockerfile, writeStubContext } from './stub-container.js'
import type { StubLogRow } from './stub-server.js'
import { readStubFixtures } from './stubs.js'
import { toRequest } from './steps-provider.js'

// The `cases` condition (sandbox-qa.md section 9). Cases come from base's QA file then head's,
// so a change can't drop or loosen a base case. The app (or the compose topology, section 7)
// is booted beside the stub (section 8), on one internal network, with the run's CA trusted.
// Cases run one at a time: each starts its faults and effects in the stub, sends its request,
// reads the stub log back, and is graded. A case whose flow has a service that isn't ready is
// unknown with that service's reason.

export interface SandboxCasesOptions {
  exec?: Exec
  limits?: SandboxLimits
}

export interface SandboxCasesEvidence {
  outcome: 'passed' | 'failed' | 'unknown' | 'no-cases' | 'bad-qa-config' | 'bad-stubs' | 'overlapping-faults' | 'no-docker' | 'boot-failed' | 'capacity'
  cases: CaseResult[]
  hosts: { served: number; unservable: number }
}

const STATE_REASON: Record<Exclude<ServiceState, 'ready'>, GateUnknownReason> = {
  'build-failed': 'build-failed',
  'repo-timeout': 'repo-timeout',
  'service-exited': 'service-exited',
}

/** Base's cases, then head's that differ, as the steps check reads steps. */
export async function readCases(baseDir: string, headDir: string): Promise<{ ok: true; cases: QaCase[] } | { ok: false; reason: string }> {
  const out: QaCase[] = []
  const seen = new Set<string>()
  for (const [from, dir] of [['base', baseDir], ['head', headDir]] as const) {
    const qa = await readQaConfig(dir)
    if (!qa.ok) return { ok: false, reason: `${qa.reason} (${from})` }
    for (const c of qa.config.cases ?? []) {
      const key = JSON.stringify(c)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(c)
    }
  }
  return { ok: true, cases: out }
}

function serviceIds(graph: NeatGraph): string[] {
  const ids: string[] = []
  graph.forEachNode((id, a) => {
    if ((a as { type?: string }).type === NodeType.ServiceNode) ids.push(id)
  })
  return ids.sort()
}

/** The stub, built and started on `network`, its CA copied out. Null when it couldn't be. */
async function startStub(exec: Exec, network: string, plan: StubPlan, id: string, scratch: string): Promise<{ name: string; image: string; caPath: string } | null> {
  const entry = stubEntryPath()
  if (!entry) return null
  const ctx = path.join(scratch, 'stub')
  await writeStubContext(ctx, plan, entry)
  const image = `neat-stub-${id}`
  const built = await buildImage(exec, { contextDir: ctx, dockerfile: path.join(ctx, 'Dockerfile'), tag: image, id, timeoutMs: 600_000 })
  if (built.code !== 0) return null
  const name = `neat-stub-${id}`
  const args = stubRunArgs({ image, name, network, plan })
  args.splice(1, 0, '--label', `${SANDBOX_LABEL}=${id}`)
  if ((await exec('docker', args, { timeoutMs: 60_000 })).code !== 0) return null
  const caPath = path.join(scratch, 'ca.pem')
  if ((await exec('docker', caCopyArgs(name, caPath), { timeoutMs: 30_000 })).code !== 0) return null
  return { name, image, caPath }
}

async function ctl<T>(exec: Exec, stub: string, action: 'case' | 'log' | 'hash', payload?: unknown): Promise<T | null> {
  // `hash` carries recipient values, so its payload goes on stdin, never argv.
  const r = await exec('docker', stubControlArgs(stub, action, action === 'hash' ? undefined : payload), {
    timeoutMs: 30_000,
    ...(action === 'hash' ? { input: JSON.stringify(payload ?? {}) } : {}),
  })
  if (r.code !== 0) return null
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as T
  } catch {
    return null
  }
}

/** How long the stub log must stay unchanged before it's read, and the most a case waits (sandbox-qa.md section 9). */
export const LOG_QUIET_MS = 500
export const LOG_CAP_MS = 5000
/** A case with side effects waits at least this long after the answer before the log is read. */
export const LOG_EFFECTS_FLOOR_MS = 2000
const LOG_POLL_MS = 100

export interface CaseClock {
  now: () => number
  sleep: (ms: number) => Promise<void>
}
const realClock: CaseClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }

/**
 * The stub log once it has gone `LOG_QUIET_MS` without a new row, at most `LOG_CAP_MS` after the
 * app's answer, so a call the app makes after responding still counts. `settled: false` means rows
 * were still arriving at the cap.
 */
export async function quietLog(read: () => Promise<StubLogRow[] | null>, clock: CaseClock = realClock, floorMs = 0): Promise<{ rows: StubLogRow[]; settled: boolean } | null> {
  const start = clock.now()
  // The floor (sandbox-qa.md section 9): a case with side effects gives a call the app makes after
  // answering time to start before quiet is judged.
  if (floorMs > 0) await clock.sleep(floorMs)
  let rows = await read()
  if (!rows) return null
  let changedAt = clock.now()
  while (clock.now() - changedAt < LOG_QUIET_MS) {
    if (clock.now() - start >= LOG_CAP_MS) return { rows, settled: false }
    await clock.sleep(LOG_POLL_MS)
    const next = await read()
    if (!next) return null
    if (next.length !== rows.length) {
      rows = next
      changedAt = clock.now()
    }
  }
  return { rows, settled: true }
}

/** A case's faults and effects for the stub: expected recipient values are stripped, since the stub never needs them. */
export function stubCasePayload(kase: QaCase): unknown {
  const effects = kase.effects?.map((e) => {
    if (!e.recipients?.values) return e
    const { values: _values, ...recipients } = e.recipients
    return { ...e, recipients }
  })
  return { ...(kase.faults ? { faults: kase.faults } : {}), ...(effects ? { effects } : {}) }
}

/** Run one case against `send`: start it in the stub, send its request, read the log once quiet, grade. */
export async function runCase(exec: Exec, stub: string, kase: QaCase, send: (r: AppRequest) => Promise<AppResponse | null>, clock: CaseClock = realClock): Promise<CaseResult> {
  const started = await ctl(exec, stub, 'case', stubCasePayload(kase))
  if (!started) return { name: kase.name, status: 'unknown', detail: "the stub couldn't start the case" }
  const response = await send(toRequest(kase))
  let truncated = false
  const readLog = async () => {
    const got = await ctl<{ rows: StubLogRow[]; truncated?: boolean }>(exec, stub, 'log')
    if (got?.truncated) truncated = true
    return got?.rows ?? null
  }
  // With side effects: at least 2 s, then 500 ms of quiet, at most 5 s. Faults only: at once, since
  // a fault is served before the answer (sandbox-qa.md section 9).
  const hasEffects = (kase.effects?.length ?? 0) > 0
  const log = hasEffects
    ? await quietLog(readLog, clock, LOG_EFFECTS_FLOOR_MS)
    : await readLog().then((rows) => (rows ? { rows, settled: true } : null))
  if (!log) return { name: kase.name, status: 'unknown', detail: "the stub log couldn't be read" }
  // Rows the stub dropped past its cap could hold the fault or the call that decides the case:
  // never a pass or a fail on missing evidence (sandbox-qa.md section 9).
  if (truncated) return { name: kase.name, status: 'unknown', detail: 'the stub log was truncated' }
  if (!log.settled) {
    return (kase.faults?.length ?? 0) > 0
      ? { name: kase.name, status: 'unknown', reason: 'fault-unproven', detail: 'side effects still arriving at 5 s, so the faults are not proven' }
      : { name: kase.name, status: 'unknown', detail: 'side effects still arriving' }
  }
  const expected = new Map<number, string[]>()
  for (const [i, e] of (kase.effects ?? []).entries()) {
    if (!e.recipients?.values) continue
    const h = await ctl<{ hashes: string[] }>(exec, stub, 'hash', { values: e.recipients.values })
    if (h) expected.set(i, h.hashes)
  }
  return gradeCase({ kase, response: response ?? { status: null, contains: null }, rows: log.rows, expected })
}

/** Send one request from a driver container on the network. */
function driverSend(exec: Exec, network: string, baseUrl: string, id: string): (r: AppRequest) => Promise<AppResponse | null> {
  let n = 0
  return async (request) => {
    const name = `neat-cases-driver-${id}-${n++}`
    try {
      const r = await exec(
        'docker',
        ['run', '--name', name, '--label', `${SANDBOX_LABEL}=${id}`, '--network', network, '--memory', `${STUB_LIMITS.memoryMb}m`, '--cpus', String(STUB_LIMITS.cpus), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', UNPRIVILEGED_USER, DRIVER_IMAGE, 'node', '-e', DRIVER_SCRIPT, baseUrl, JSON.stringify([request])],
        { timeoutMs: 120_000 },
      )
      return r.code === 0 ? (parseDriverAnswers(r.stdout, 1)?.[0] ?? null) : null
    } finally {
      await removeContainer(exec, name)
    }
  }
}

function summarize(results: CaseResult[], hosts: SandboxCasesEvidence['hosts']): GateProviderResult {
  const failed = results.filter((r) => r.status === 'fail')
  const unknown = results.filter((r) => r.status === 'unknown')
  const coverage = { note: 'external hosts stubbed', covered: hosts.served, total: hosts.served + hosts.unservable }
  const evidence: SandboxCasesEvidence = { outcome: failed.length ? 'failed' : unknown.length ? 'unknown' : 'passed', cases: results, hosts }
  const first = (failed[0] ?? unknown[0])
  const detail = `${results.length} cases: ${results.length - failed.length - unknown.length} passed, ${failed.length} failed, ${unknown.length} unknown${first ? `; ${first.name}: ${first.detail}` : ''}`
  if (failed.length > 0) return { name: 'cases', status: 'fail', detail, coverage, evidence }
  if (unknown.length > 0) {
    const reason = unknown[0]!.reason
    return { name: 'cases', status: 'unknown', detail, ...(reason ? { reason } : {}), coverage, evidence }
  }
  return { name: 'cases', status: 'pass', detail, coverage, evidence }
}

export function sandboxCasesProvider(options: SandboxCasesOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits = options.limits ?? DEFAULT_LIMITS
  return {
    name: 'cases',
    required: true,
    section: 'sandbox',
    async run(ctx: GateContext): Promise<GateProviderResult> {
      const none = (outcome: SandboxCasesEvidence['outcome']): SandboxCasesEvidence => ({ outcome, cases: [], hosts: { served: 0, unservable: 0 } })
      const read = await readCases(ctx.baseDir, ctx.headDir)
      if (!read.ok) return { name: 'cases', status: 'unknown', detail: `.neat/qa.json: ${read.reason}`, evidence: none('bad-qa-config') }
      const cases = read.cases
      if (cases.length === 0) return { name: 'cases', status: 'pass', detail: 'no cases declared', coverage: { note: 'none declared, not applicable' }, evidence: none('no-cases') }
      for (const c of cases) {
        if (overlappingFaults(c.faults ?? []).length > 0) {
          return { name: 'cases', status: 'unknown', detail: `case ${c.name} has faults that overlap, so which one a request gets would be a guess`, evidence: none('overlapping-faults') }
        }
      }
      const fixtures = await readStubFixtures(ctx.baseDir, ctx.headDir)
      if (!fixtures.ok) return { name: 'cases', status: 'unknown', detail: `.neat/stubs.json: ${fixtures.reason}`, evidence: none('bad-stubs') }

      const id = randomBytes(6).toString('hex')
      const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-cases-'))
      try {
        const compose = await findComposeFile(ctx.headDir)
        if (compose) {
          // A compose topology (section 7).
          const services = await readComposeServices(compose).catch(() => null)
          if (!services) return { name: 'cases', status: 'unknown', detail: 'the compose file could not be read', evidence: none('boot-failed') }
          const profiles = [...new Set(cases.flatMap((c) => c.profiles ?? []))]
          const plan = planComposeBoot({ services, activeProfiles: profiles })
          if (!plan.ok) {
            return { name: 'cases', status: 'unknown', detail: plan.detail, ...(plan.reason === 'capacity' ? { reason: 'capacity' as const } : {}), evidence: none(plan.reason === 'capacity' ? 'capacity' : 'boot-failed') }
          }
          const aliases = plan.services.flatMap((s) => s.aliases)
          const stubPlan = planStub(ctx.headGraph, { services: serviceIds(ctx.headGraph), aliases, fixtures: fixtures.fixtures })
          if (!stubPlan.ok) return { name: 'cases', status: 'unknown', detail: `.neat/stubs.json: ${stubPlan.reason}`, evidence: none('bad-stubs') }
          const hosts = { served: stubPlan.plan.hosts.length, unservable: stubPlan.plan.unservable.length }
          const network = `neat-cases-net-${id}`
          if (!(await createInternalNetwork(exec, network))) return { name: 'cases', status: 'unknown', reason: 'sandbox-unavailable', detail: 'the run network could not be created', evidence: none('no-docker') }
          let stub: Awaited<ReturnType<typeof startStub>> = null
          let boot: Awaited<ReturnType<typeof bootCompose>> | null = null
          try {
            stub = await startStub(exec, network, stubPlan.plan, id, scratch)
            if (!stub) return { name: 'cases', status: 'unknown', reason: 'sandbox-unavailable', detail: 'the stub could not be started', evidence: none('boot-failed') }
            boot = await bootCompose({ exec, checkout: ctx.headDir, services: plan.services, network, caPath: stub.caPath })
            const byName = new Map(boot.services.map((s) => [s.name, s]))
            const root = plan.services.find((s) => 'build' in s.source && s.source.build.context.replace(/^\.\/?$/, '') === '')?.name ?? plan.services.at(-1)!.name
            const composeServices = plan.services.map((s) => ({ name: s.name, aliases: s.aliases }))
            const results: CaseResult[] = []
            for (const c of cases) {
              const flow = caseFlow(ctx.headGraph, { ...(c.service ? { service: c.service } : {}), rootService: root, composeServices })
              if (!flow.ok) {
                results.push({ name: c.name, status: 'unknown', detail: flow.reason })
                continue
              }
              const notReady = flow.services.map((n) => byName.get(n)).find((s) => s && s.state !== 'ready')
              const target = byName.get(c.service ?? root)
              if (notReady || !target || target.state !== 'ready' || target.port === undefined) {
                const s = notReady ?? target
                const state = s && s.state !== 'ready' ? s.state : undefined
                results.push({ name: c.name, status: 'unknown', ...(state ? { reason: STATE_REASON[state] } : {}), detail: `${s?.name ?? c.service ?? root} is not ready${state ? ` (${state})` : ''}` })
                continue
              }
              const alias = plan.services.find((s) => s.name === target.name)!.aliases[0]!
              results.push(await runCase(exec, stub.name, c, driverSend(exec, network, `http://${alias}:${target.port}`, id)))
            }
            return summarize(results, hosts)
          } finally {
            await boot?.teardown()
            if (stub) await removeBuild(exec, stub.image, id)
            await removeNetwork(exec, network)
          }
        }

        // One app (section 3), with the stub beside it through the boot's beforeStart seam.
        const stubPlan = planStub(ctx.headGraph, { services: serviceIds(ctx.headGraph), aliases: [], fixtures: fixtures.fixtures })
        if (!stubPlan.ok) return { name: 'cases', status: 'unknown', detail: `.neat/stubs.json: ${stubPlan.reason}`, evidence: none('bad-stubs') }
        const hosts = { served: stubPlan.plan.hosts.length, unservable: stubPlan.plan.unservable.length }
        let stubName: string | null = null
        const beforeStart: BeforeStart = async ({ exec: x, network, image, id: appId, scratch: appScratch }) => {
          const stub = await startStub(x, network, stubPlan.plan, appId, appScratch)
          if (!stub) return null
          stubName = stub.name
          const layer = path.join(appScratch, 'trust')
          await fs.mkdir(layer, { recursive: true })
          await fs.copyFile(stub.caPath, path.join(layer, 'ca.pem'))
          await fs.writeFile(path.join(layer, 'Dockerfile'), trustLayerDockerfile(image))
          const tag = `${image}-trust`
          const built = await buildImage(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id: appId, timeoutMs: 600_000 })
          if (built.code !== 0) return null
          return { image: tag, teardown: async () => { await removeBuild(x, tag, appId); await removeBuild(x, stub.image, appId) } }
        }
        const ran = await withSandboxedApp(ctx.headDir, { exec, limits, beforeStart }, async (app) => {
          const results: CaseResult[] = []
          for (const c of cases) results.push(await runCase(exec, stubName!, c, async (r) => (await app.send([r]))?.[0] ?? null))
          return results
        })
        if (!ran.ok) {
          const reason: GateUnknownReason | undefined = ran.failure === 'no-docker' ? 'sandbox-unavailable' : ran.failure === 'build-failed' ? 'build-failed' : undefined
          return { name: 'cases', status: 'unknown', ...(reason ? { reason } : {}), detail: `the app could not be booted in the sandbox: ${ran.detail}`, evidence: none(ran.failure === 'no-docker' ? 'no-docker' : 'boot-failed') }
        }
        return summarize(ran.value, hosts)
      } finally {
        await fs.rm(scratch, { recursive: true, force: true })
      }
    },
  }
}
