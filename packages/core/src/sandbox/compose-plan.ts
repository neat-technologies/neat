import { composeDependsOn, type ComposeService } from '../extract/shared.js'
import { DEFAULT_LIMITS } from './docker.js'
import { STUB_LIMITS } from './stub-container.js'

// Planning a compose topology's boot (sandbox-qa.md section 7). Pure: which services, in what
// order, with which image, command, literal environment, ports, aliases and share of the run's
// budget. The run (compose-boot.ts) starts each one itself, under section 1's rules; NEAT never
// runs `docker compose` on the repo's file.

/** Keys the boot honours (section 7). */
export const COMPOSE_HONOURED = ['image', 'build', 'command', 'entrypoint', 'environment', 'expose', 'depends_on', 'profiles'] as const
/** Keys the boot drops, because they would let the host in or need it (section 7). */
export const COMPOSE_DROPPED = [
  'volumes', 'ports', 'env_file', 'networks', 'network_mode', 'privileged', 'cap_add', 'devices',
  'extra_hosts', 'secrets', 'configs', 'healthcheck',
] as const

/** The run's machine (neat#1932 ruling 4): 8 GB and 8 vCPU on Recon. */
export const RUN_BUDGET = { memoryMb: 8192, cpus: 8 } as const
/** Below this, a service can't be given a share: the topology is `capacity` (section 7). */
export const MIN_SERVICE_MB = 256

export interface PlannedService {
  name: string
  source: { image: string } | { build: { context: string; dockerfile?: string; target?: string } }
  /** `--entrypoint` takes one executable; the rest of an entrypoint goes before the command. */
  entrypoint?: string[]
  command?: string[]
  /** Literal values only (section 1). */
  env: Record<string, string>
  /** From `expose`; empty means the image's own `ExposedPorts` decide, read at boot. */
  expose: number[]
  /** The compose name, plus what `extract/aliases.ts` recorded for it. */
  aliases: string[]
  dependsOn: string[]
  /** Its entry has `volumes`, which the boot drops. */
  hadVolumes?: true
  memoryMb: number
  cpus: number
}

export type ComposePlan =
  | {
      ok: true
      /** Start order: every service after the services it depends on. */
      services: PlannedService[]
      /** Services left out because of `profiles`. */
      profiled: string[]
      /** How many of each dropped key were present, and how many other keys were ignored. Never values. */
      dropped: Record<string, number>
      ignored: number
      /** Environment entries left out: a `${...}` interpolation or a bare key, which would read the host. */
      envDropped: number
    }
  | { ok: false; reason: 'capacity' | 'malformed'; detail: string }

/**
 * A Docker image reference: an optional registry host (and port), lowercase path components, an
 * optional tag and an optional sha256 digest. Anything else, a leading `-` included, never
 * reaches `docker pull` or `docker run`, where it could be read as a flag.
 */
const IMAGE_REF = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/

export function isImageReference(ref: string): boolean {
  return ref.length <= 255 && IMAGE_REF.test(ref)
}

/** A compose `command` or `entrypoint` as argv. A string is split the way Compose does, on whitespace, with quotes kept together. Never a shell. */
export function composeArgv(value: unknown): string[] | null {
  if (Array.isArray(value)) return value.every((v) => typeof v === 'string' || typeof v === 'number') ? value.map(String) : null
  if (typeof value !== 'string') return null
  const out: string[] = []
  let cur = ''
  let quote: string | null = null
  let any = false
  for (const ch of value) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      any = true
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur)
      cur = ''
      any = false
    } else cur += ch
  }
  if (quote) return null
  if (cur || any) out.push(cur)
  return out
}

/** The literal environment: a `${...}` value or a bare key (which reads the host's variable) is dropped. */
export function literalEnv(value: unknown): { env: Record<string, string>; dropped: number } {
  const env: Record<string, string> = {}
  let dropped = 0
  const put = (k: string, v: unknown) => {
    if (v === null || v === undefined) return void dropped++
    const s = String(v)
    if (s.includes('${') || /\$[A-Za-z_]/.test(s)) return void dropped++
    env[k] = s
  }
  if (Array.isArray(value)) {
    for (const line of value) {
      const text = String(line)
      const at = text.indexOf('=')
      if (at <= 0) dropped++
      else put(text.slice(0, at), text.slice(at + 1))
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) put(k, v)
  }
  return { env, dropped }
}

function exposePorts(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const ports: number[] = []
  for (const p of value) {
    const m = /^(\d{1,5})(?:\/tcp)?$/.exec(String(p))
    if (m) ports.push(Number(m[1]))
  }
  return ports
}

/**
 * Plan the boot. Services with `profiles` are left out unless a case names one of their
 * profiles. A service must have an `image` or a `build`. `depends_on` gives the start order, and
 * a cycle is malformed. The memory left after the stub and the driver is split evenly, capped at
 * section 1's per-container default; a share under 256 MB is `capacity`.
 */
export function planComposeBoot(input: {
  services: Record<string, ComposeService>
  aliasesOf?: (name: string) => readonly string[]
  activeProfiles?: readonly string[]
  budget?: { memoryMb: number; cpus: number }
}): ComposePlan {
  const active = new Set(input.activeProfiles ?? [])
  const budget = input.budget ?? RUN_BUDGET
  const dropped: Record<string, number> = {}
  let ignored = 0
  let envDropped = 0
  const profiled: string[] = []
  const chosen: Array<[string, ComposeService]> = []
  for (const [name, svc] of Object.entries(input.services).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const profiles = Array.isArray(svc.profiles) ? svc.profiles : []
    if (profiles.length > 0 && !profiles.some((p) => active.has(p))) {
      profiled.push(name)
      continue
    }
    chosen.push([name, svc])
  }
  if (chosen.length === 0) return { ok: false, reason: 'malformed', detail: 'the compose file has no service to boot' }

  const names = new Set(chosen.map(([n]) => n))
  const planned = new Map<string, Omit<PlannedService, 'memoryMb' | 'cpus'>>()
  for (const [name, svc] of chosen) {
    for (const key of Object.keys(svc)) {
      if ((COMPOSE_DROPPED as readonly string[]).includes(key)) dropped[key] = (dropped[key] ?? 0) + 1
      else if (!(COMPOSE_HONOURED as readonly string[]).includes(key)) ignored++
    }
    let source: PlannedService['source']
    if (svc.build !== undefined) {
      const b = typeof svc.build === 'string' ? { context: svc.build } : svc.build
      source = { build: { context: b.context ?? '.', ...(b.dockerfile ? { dockerfile: b.dockerfile } : {}), ...(b.target ? { target: b.target } : {}) } }
    } else if (typeof svc.image === 'string' && svc.image) {
      // The value is never echoed: it could be anything the file says.
      if (!isImageReference(svc.image)) return { ok: false, reason: 'malformed', detail: `compose service ${name} has an image that isn't an image reference` }
      source = { image: svc.image }
    }
    else return { ok: false, reason: 'malformed', detail: `compose service ${name} has neither image nor build` }
    const entrypoint = svc.entrypoint === undefined ? undefined : composeArgv(svc.entrypoint)
    const command = svc.command === undefined ? undefined : composeArgv(svc.command)
    if (entrypoint === null || command === null) return { ok: false, reason: 'malformed', detail: `compose service ${name} has a command or entrypoint NEAT can't read` }
    const { env, dropped: d } = literalEnv(svc.environment)
    envDropped += d
    const { volumes } = svc as { volumes?: unknown }
    const aliases = [...new Set([name, ...(input.aliasesOf?.(name) ?? [])])]
    planned.set(name, {
      name,
      source,
      ...(entrypoint ? { entrypoint } : {}),
      ...(command ? { command } : {}),
      env,
      expose: exposePorts(svc.expose),
      aliases,
      dependsOn: composeDependsOn(svc).filter((n) => names.has(n)),
      ...(Array.isArray(volumes) && volumes.length > 0 ? { hadVolumes: true as const } : {}),
    })
  }

  // Start order by depends_on (a stable topological order); a cycle is malformed.
  const order: string[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (n: string): boolean => {
    if (state.get(n) === 'done') return true
    if (state.get(n) === 'visiting') return false
    state.set(n, 'visiting')
    for (const dep of planned.get(n)!.dependsOn) if (!visit(dep)) return false
    state.set(n, 'done')
    order.push(n)
    return true
  }
  for (const n of [...planned.keys()]) if (!visit(n)) return { ok: false, reason: 'malformed', detail: 'the compose services depend on each other in a cycle' }

  const freeMb = budget.memoryMb - 2 * STUB_LIMITS.memoryMb
  const freeCpus = budget.cpus - 2 * STUB_LIMITS.cpus
  const memoryMb = Math.min(DEFAULT_LIMITS.memoryMb, Math.floor(freeMb / order.length))
  if (memoryMb < MIN_SERVICE_MB) {
    return { ok: false, reason: 'capacity', detail: `${order.length} services would get ${memoryMb} MB each, under ${MIN_SERVICE_MB} MB` }
  }
  const cpus = Math.min(DEFAULT_LIMITS.cpus, Math.floor((freeCpus / order.length) * 100) / 100)
  return {
    ok: true,
    services: order.map((n) => ({ ...planned.get(n)!, memoryMb, cpus })),
    profiled,
    dropped,
    ignored,
    envDropped,
  }
}

/** The service the run's traffic goes to: the one built from the checkout's root, else the last in start order. */
export function composeRootService(services: readonly PlannedService[]): PlannedService {
  return services.find((s) => 'build' in s.source && s.source.build.context.replace(/^\.\/?$/, '') === '') ?? services.at(-1)!
}
