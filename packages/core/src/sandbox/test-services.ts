import type { GateUnknownReason } from '@neat.is/types'
import { composeDependsOn, findComposeFile, readComposeServices, type ComposeService } from '../extract/shared.js'
import { bootCompose, type ServiceState } from './compose-boot.js'
import { planComposeBoot, RUN_BUDGET, type PlannedService } from './compose-plan.js'
import { SERVICE_STATE_REASON } from './compose-run.js'
import { type Exec, type SandboxLimits } from './docker.js'
import { readQaConfig } from './qa-config.js'

// The services a repo's tests need (sandbox-qa.md section 5, "Tests that need services",
// neat-infra#491). `tests.services` in `.neat/qa.json` names services of the checkout's compose
// file; they are booted by section 7's boot on an internal network, and the tests run beside them.
// The tests never get a Docker socket. Anything that can't be provided is a reason, never a pass.

type Services = Record<string, ComposeService>

export interface ServiceProblem {
  reason: GateUnknownReason
  detail: string
  /** The services it happened to, when it happened to one. */
  services?: TestServiceState[]
}

/** A service's name and state, for the evidence. `stopped` and `out-of-memory` are after the tests started. */
export interface TestServiceState {
  name: string
  state: ServiceState | 'stopped' | 'out-of-memory'
}

/** One side's services, planned from its compose file. */
export interface TestServicesSide {
  services: PlannedService[]
  /** What the plan left out that a service may have needed. Counts and names only, never a value. */
  leftOut: string[]
}

export type TestServicesPlan =
  /** Nothing declared. `undeclared` names the compose file's image services the tests run without. */
  | { kind: 'none'; undeclared: string[] }
  | { kind: 'services'; env: Record<string, string>; notes: string[]; side(dir: 'base' | 'head'): TestServicesSide | ServiceProblem }
  | { kind: 'unplannable'; problem: ServiceProblem }

export const isProblem = (x: TestServicesSide | ServiceProblem): x is ServiceProblem => 'reason' in x

const own = (services: Services | null, name: string): ComposeService | undefined =>
  services && Object.hasOwn(services, name) ? services[name] : undefined

/** A checkout's compose services: null with no file, `unreadable` for one NEAT can't parse. */
async function composeServicesOf(dir: string): Promise<Services | null | 'unreadable'> {
  const file = await findComposeFile(dir)
  if (!file) return null
  const services = await readComposeServices(file).catch(() => null)
  return services && typeof services === 'object' && !Array.isArray(services) ? services : 'unreadable'
}

/**
 * What the run's tests need, from both checkouts: one list and one environment for both sides, so
 * base is compared under the conditions head ran in. Base's services stay in it whatever head
 * dropped, and head's environment goes over base's.
 */
export async function planTestServices(dirs: { baseDir: string; headDir: string }, limits: Pick<SandboxLimits, 'memoryMb' | 'cpus'>): Promise<TestServicesPlan> {
  const head = await readQaConfig(dirs.headDir)
  if (!head.ok) return { kind: 'unplannable', problem: { reason: 'no-runtime-plan', detail: `the services the tests need can't be read: ${head.reason}` } }
  // A malformed file on base has nothing to hold head to; `steps` already reports it.
  const base = await readQaConfig(dirs.baseDir)
  const onHead = head.config.tests
  const onBase = base.ok ? base.config.tests : undefined
  const headCompose = await composeServicesOf(dirs.headDir)
  if (!onHead && !onBase) {
    const services = headCompose === 'unreadable' ? null : headCompose
    const undeclared = Object.keys(services ?? {}).filter((n) => typeof services![n]?.image === 'string' && !services![n]!.build && !services![n]!.profiles?.length)
    return { kind: 'none', undeclared: undeclared.sort() }
  }

  const names = [...new Set([...(onBase?.services ?? []), ...(onHead?.services ?? [])])].sort()
  const env = { ...onBase?.env, ...onHead?.env }
  const baseCompose = await composeServicesOf(dirs.baseDir)
  const notes: string[] = []
  // A service base's tests ran with that the change took out of the compose file altogether.
  const gone = headCompose === 'unreadable' ? [] : names.filter((n) => !onHead?.services.includes(n) && !own(headCompose, n))
  if (gone.length > 0) notes.push(`${gone.join(', ')} ran beside base's tests and is no longer in the compose file`)

  const side = (which: 'base' | 'head'): TestServicesSide | ServiceProblem => {
    const file = which === 'head' ? headCompose : baseCompose
    if (file === 'unreadable') return { reason: 'no-runtime-plan', detail: `the tests need ${names.join(', ')}, and the compose file could not be read` }
    // Base has no definition of a service this change adds: head's stands in when it's an image.
    const fromHead = which === 'base' && headCompose !== 'unreadable' ? headCompose : null
    const chosen: Services = {}
    const queue = which === 'head' ? names.filter((n) => !gone.includes(n)) : [...names]
    while (queue.length > 0) {
      const name = queue.shift()!
      if (Object.hasOwn(chosen, name)) continue
      const borrowed = own(fromHead, name)
      const service = own(file, name) ?? (borrowed && !borrowed.build ? borrowed : undefined)
      if (!service) {
        return {
          reason: 'no-runtime-plan',
          detail: file ? `the tests need ${name}, which is not a service in the compose file` : `the tests need ${names.join(', ')}, and the checkout has no compose file`,
        }
      }
      // Named, so its profile is on, as `docker compose up <name>` has it.
      const { profiles: _profiles, ...rest } = service
      chosen[name] = rest
      queue.push(...composeDependsOn(service))
    }
    if (Object.keys(chosen).length === 0) return { services: [], leftOut: [] }
    const plan = planComposeBoot({
      services: chosen,
      budget: { memoryMb: RUN_BUDGET.memoryMb - limits.memoryMb, cpus: RUN_BUDGET.cpus - limits.cpus },
    })
    if (!plan.ok) return { reason: plan.reason === 'capacity' ? 'capacity' : 'no-runtime-plan', detail: `the services the tests need can't be booted: ${plan.detail}` }
    const leftOut: string[] = []
    if (plan.envDropped > 0) leftOut.push(`${plan.envDropped} environment value(s) that aren't literal`)
    for (const key of ['env_file', 'volumes'] as const) if (plan.dropped[key]) leftOut.push(`${key} on ${plan.dropped[key]} service(s)`)
    return { services: plan.services, leftOut }
  }
  return { kind: 'services', env, notes, side }
}

/** What was left out of the services, as a detail's tail. Empty when nothing was. */
export const leftOutNote = (side: TestServicesSide): string => (side.leftOut.length > 0 ? `; the sandbox leaves out ${side.leftOut.join(' and ')}` : '')

export type WithServices<T> = { ok: true; value: T; states: TestServiceState[] } | ({ ok: false } & ServiceProblem)

/**
 * Boot one side's services, run `fn` on their network, and check they were all still up when it
 * ended: a service that stopped leaves the result meaning nothing, whichever way it went.
 * Everything is removed after, on every path.
 */
export async function withTestServices<T>(o: { exec: Exec; checkout: string; side: TestServicesSide; note: (line: string) => void }, fn: (network: string) => Promise<T>): Promise<WithServices<T>> {
  const boot = await bootCompose({ exec: o.exec, checkout: o.checkout, services: o.side.services })
  for (const line of boot.notes) o.note(line)
  try {
    const states: TestServiceState[] = boot.services.map((s) => ({ name: s.name, state: s.state }))
    // bootCompose reads a network it couldn't make as every service unbuilt, with no container.
    if (boot.networkFailed) return { ok: false, reason: 'sandbox-unavailable', detail: "the tests' network could not be created" }
    const down = boot.services.find((s) => s.state !== 'ready')
    if (down) {
      const reason = SERVICE_STATE_REASON[down.state as Exclude<ServiceState, 'ready'>]
      return { ok: false, reason, detail: `the tests need ${down.name}, which is not ready (${down.state})${leftOutNote(o.side)}`, services: states }
    }
    const value = await fn(boot.network)
    for (const s of boot.services) {
      const r = await o.exec('docker', ['inspect', '--format', '{{.State.Running}} {{.State.OOMKilled}}', s.container], { timeoutMs: 30_000 })
      const [running, oom] = r.stdout.trim().split(' ')
      if (r.code === 0 && running === 'true') continue
      const state = oom === 'true' ? ('out-of-memory' as const) : ('stopped' as const)
      return {
        ok: false,
        // The cap is NEAT's (neat#2457).
        reason: oom === 'true' ? 'sandbox-unavailable' : 'service-exited',
        detail: `${s.name} ${oom === 'true' ? 'was killed at its memory cap' : 'stopped'} while the tests ran, so their result says nothing`,
        services: states.map((x) => (x.name === s.name ? { ...x, state } : x)),
      }
    }
    return { ok: true, value, states }
  } finally {
    await boot.teardown()
  }
}
