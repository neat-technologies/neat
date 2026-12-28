import { randomBytes } from 'node:crypto'
import type { GateUnknownReason } from '@neat.is/types'
import type { GateProviderResult } from '../gate-providers.js'
import { findComposeFile, readComposeServices } from '../extract/shared.js'
import {
  bootFailureReason,
  DRIVER_IMAGE,
  DRIVER_SCRIPT,
  parseDriverAnswers,
  sendAll,
  withSandboxedApp,
  type AppOptions,
  type AppRequest,
  type AppResponse,
  type BootFailure,
} from './app.js'
import { bootCompose, notReadyText, ranOutWhileRunning, type BootedService, type ServiceState } from './compose-boot.js'
import { composeRootService, planComposeBoot } from './compose-plan.js'
import { leavesRepository } from './context.js'
import { createInternalNetwork, removeContainer, removeNetwork, SANDBOX_LABEL, UNPRIVILEGED_USER, type Exec } from './docker.js'
import { STUB_LIMITS } from './stub-container.js'

// A compose topology for `steps` and `replay` (sandbox-qa.md section 5, "steps and replay on a
// compose topology"): booted through bootCompose with no stub, and a request routed to the
// service it names, else the root service. One place answers "can this service be reached",
// so both checks judge a target the same way.

/** A booted service's state, as the gate's reason (no-regression-gate.md section 5). */
export const SERVICE_STATE_REASON: Record<Exclude<ServiceState, 'ready'>, GateUnknownReason> = {
  'build-failed': 'build-failed',
  'layer-failed': 'sandbox-unavailable',
  'outside-repo': 'sandbox-unavailable',
  'repo-timeout': 'repo-timeout',
  'service-exited': 'service-exited',
  'user-refused': 'sandbox-unavailable',
  'setup-failed': 'sandbox-unavailable',
  'port-guessed': 'sandbox-unavailable',
  'out-of-memory': 'sandbox-unavailable',
}

/** An unknown over a service that stopped, with what may be why as its coverage note: a hosted run sends that, never the detail. */
export const withWhy = (r: GateProviderResult, mayBeWhy?: string): GateProviderResult =>
  mayBeWhy ? ({ ...r, coverage: { note: mayBeWhy } } as GateProviderResult) : r

/** Where one request can go: a sender, or why the target can't be judged. */
export type ComposeTarget =
  | { ok: true; service: string; send: (request: AppRequest) => Promise<AppResponse | null> }
  | { ok: false; service: string; reason?: GateUnknownReason; detail: string; /** BootedService's. */ mayBeWhy?: string }

export interface ComposeTopology {
  /** The services that booted, in start order. */
  services: BootedService[]
  /** The root service's name: the one built from the checkout's root, else the last in start order. */
  root: string
  /** Route to `service`, else the root service. */
  target(service?: string): ComposeTarget
}

export type ComposeRun<T> =
  | { ok: true; value: T; notes: string[] }
  | { ok: false; reason?: GateUnknownReason; detail: string; mayBeWhy?: string; notes: string[] }

/** A compose file that is a link out of the repository is never read: what it names is not the repo's (sandbox-qa.md section 1). */
export const COMPOSE_OUTSIDE_REPO = 'the compose file points outside the repository, so NEAT did not read it'

/** The checkout's compose file, when it has one: the switch between one app and a topology. */
export async function composeFileOf(dir: string): Promise<string | null> {
  return findComposeFile(dir)
}

/**
 * Boot `dir`'s compose topology on a fresh internal network, hand `fn` the router, and tear
 * everything down after. Profiled services aren't booted: that stays a case's (section 7).
 */
export async function withComposeTopology<T>(
  exec: Exec,
  dir: string,
  composeFile: string,
  fn: (topology: ComposeTopology) => Promise<T>,
): Promise<ComposeRun<T>> {
  if (await leavesRepository(dir, composeFile)) return { ok: false, reason: 'sandbox-unavailable', detail: COMPOSE_OUTSIDE_REPO, notes: [] }
  const raw = await readComposeServices(composeFile).catch(() => null)
  if (!raw) return { ok: false, reason: 'no-runtime-plan', detail: 'the compose file could not be read', notes: [] }
  const plan = planComposeBoot({ services: raw })
  // The repo's compose file: too big for one run, or not one NEAT can boot as written (neat-c7).
  if (!plan.ok) return { ok: false, reason: plan.reason === 'capacity' ? 'capacity' : 'no-runtime-plan', detail: plan.detail, notes: [] }
  const id = randomBytes(6).toString('hex')
  const network = `neat-qa-net-${id}`
  if (!(await createInternalNetwork(exec, network))) {
    return { ok: false, reason: 'sandbox-unavailable', detail: 'the run network could not be created', notes: [] }
  }
  let boot: Awaited<ReturnType<typeof bootCompose>> | null = null
  try {
    boot = await bootCompose({ exec, checkout: dir, services: plan.services, network })
    const booted = new Map(boot.services.map((s) => [s.name, s]))
    const root = composeRootService(plan.services).name
    const senders = new Map<string, ComposeTarget>()
    const target = (service?: string): ComposeTarget => {
      const name = service ?? root
      const known = senders.get(name)
      if (known) return known
      let t: ComposeTarget
      const planned = plan.services.find((s) => s.name === name)
      const b = booted.get(name)
      if (!planned) {
        const profiles = raw[name]?.profiles
        // Both are the repo's to change (ruled by the orchestrator, 2026-12-18): a Re-run can't start a profile
        // NEAT doesn't run, or a service the compose file doesn't have.
        t = profiles && profiles.length > 0
          ? { ok: false, service: name, reason: 'no-runtime-plan', detail: `${name} only runs under a compose profile NEAT doesn't start (${profiles.join(', ')})` }
          : { ok: false, service: name, reason: 'no-runtime-plan', detail: `${name} is not a service in the compose topology` }
      } else if (!b || b.state !== 'ready' || b.port === undefined) {
        const state = b && b.state !== 'ready' ? b.state : undefined
        // A state says whose; with none, a service the boot never started is NEAT's, one with no port the repo's.
        const reason = state ? SERVICE_STATE_REASON[state] : !b ? 'sandbox-unavailable' : 'no-runtime-plan'
        t = { ok: false, service: name, reason, detail: notReadyText(name, state, b?.mayBeWhy), ...(b?.mayBeWhy ? { mayBeWhy: b.mayBeWhy } : {}) }
      } else {
        t = { ok: true, service: name, send: driverSend(exec, network, `http://${planned.aliases[0]}:${b.port}`, id) }
      }
      senders.set(name, t)
      return t
    }
    const value = await fn({ services: boot.services, root, target })
    const ranOut = await ranOutWhileRunning(exec, boot.services, plan.services)
    if (ranOut) return { ok: false, reason: 'sandbox-unavailable', detail: ranOut, mayBeWhy: ranOut, notes: boot.notes }
    return { ok: true, value, notes: boot.notes }
  } finally {
    await boot?.teardown()
    await removeNetwork(exec, network)
  }
}

/** Send one request from a driver container on the network. Shared by `cases`, `steps`, `replay` and the oracle run. */
export function driverSend(exec: Exec, network: string, baseUrl: string, id: string): (r: AppRequest) => Promise<AppResponse | null> {
  let n = 0
  return async (request) => {
    const name = `neat-driver-${id}-${n++}`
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

export type SideAnswers =
  | { ok: true; value: AppResponse[] | null; notes: string[] }
  | { ok: false; failure?: BootFailure; reason?: GateUnknownReason; detail: string; mayBeWhy?: string; notes: string[] }

/**
 * Boot one side and send it `requests` in order (`replay`): the compose topology's root service
 * when the checkout has a compose file, else the checkout's root as one app.
 */
export async function sendToSide(exec: Exec, dir: string, requests: AppRequest[], appOptions: AppOptions): Promise<SideAnswers> {
  const compose = await composeFileOf(dir)
  if (!compose) {
    const ran = await withSandboxedApp(dir, appOptions, (app) => sendAll(app, requests))
    return ran.ok ? ran : { ...ran, ...(bootFailureReason(ran.failure) ? { reason: bootFailureReason(ran.failure)! } : {}) }
  }
  const ran = await withComposeTopology(exec, dir, compose, async (topology) => {
    const root = topology.target()
    if (!root.ok) return root
    const answers: AppResponse[] = []
    for (const r of requests) {
      const answer = await root.send(r)
      if (!answer) return null
      answers.push(answer)
    }
    return answers
  })
  if (!ran.ok) return ran
  const v = ran.value
  if (v !== null && !Array.isArray(v)) return { ok: false, ...(v.reason ? { reason: v.reason } : {}), detail: v.detail, ...(v.mayBeWhy ? { mayBeWhy: v.mayBeWhy } : {}), notes: ran.notes }
  return { ok: true, value: v, notes: ran.notes }
}
