import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DRIVER_IMAGE } from './app.js'
import { holdResources } from './cleanup.js'
import { copyBuildContext } from './context.js'
import { buildImage, createInternalNetwork, imageRunsAsRoot, labelStagesIfSafe, removeBuild, removeContainer, removeNetwork, SANDBOX_LABEL, UNPRIVILEGED_USER, type Exec, type SandboxLimits } from './docker.js'
import type { PlannedService } from './compose-plan.js'
import { STUB_LIMITS, trustLayerDockerfile } from './stub-container.js'
import { planImage, withBuildStep } from './runtime.js'

// Booting a planned compose topology (sandbox-qa.md section 7). Each service is one
// `docker run` under section 1's rules on one `--internal` network: an alias for its compose
// name and the names extraction recorded, no mount or published port, the unprivileged user
// when its image would run as root, with a tmpfs owned by that user on each declared volume.
// A pulled image and a build both happen in the build phase, the only phase with network. With
// a stub CA, each service runs FROM a thin trust layer (section 8). Readiness is a TCP
// connection from a driver container to the service's port; with no port, five seconds without
// exiting.

export type ServiceState = 'ready' | 'build-failed' | 'repo-timeout' | 'service-exited'

export interface BootedService {
  name: string
  container: string
  state: ServiceState
  /** The port readiness probed: its `expose`, else its image's first `ExposedPorts`. */
  port?: number
  /** The runtime of the image NEAT planned for it (a build context with no Dockerfile), absent for the repo's own image. */
  planned?: 'node' | 'python'
  /** It ran with the attach layer and the OTLP variables (recon-oracles.md section 2). */
  attached?: boolean
}

export interface ComposeBootOptions {
  exec: Exec
  /** The checkout the compose file belongs to; build contexts are read from its filtered copy. */
  checkout: string
  services: readonly PlannedService[]
  /** The run's network, created by the caller with the stub on it, or made here. */
  network?: string
  /** The run's CA (PEM path), when a stub serves external hosts. */
  caPath?: string
  /**
   * Telemetry for a service whose image NEAT planned for Node (recon-oracles.md section 2): the
   * attach layer's Dockerfile FROM its built image, and the variables it runs with. Applied to
   * planned Node services only; every other service runs unattached.
   */
  attach?: {
    dockerfile: (image: string) => string
    env: (serviceName: string, opts?: { ownPreload?: boolean }) => Record<string, string>
    /**
     * Whether a service's own start already loads otel-node (recon-oracles.md, "An app that carries its
     * own preload"). Such a service gets no layer and no second preload, only the OTLP variables.
     */
    ownPreload?: (contextDir: string, start: { command?: readonly string[]; env?: Readonly<Record<string, string>> }) => Promise<boolean>
  }
  readyTimeoutMs?: number
  buildTimeoutMs?: number
  /** Seconds a portless service must run without exiting. Section 7 says 5. */
  portlessSettleMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface ComposeBoot {
  network: string
  services: BootedService[]
  /** Docker couldn't create the network, so nothing was built or started. */
  networkFailed?: true
  /** Things the report should say whatever the outcome, such as a Dockerfile built without stage labels. Never a value. */
  notes: string[]
  /** Remove every container, image and the network this boot made. */
  teardown(): Promise<void>
}

const DEFAULT_READY_MS = 60_000
/** The port a planned service listens on when compose names none (sandbox-qa.md section 3's default). */
const PLANNED_PORT = 3000
const PORTLESS_SETTLE_MS = 5_000

/** The `docker run` for one planned service. */
export function serviceRunArgs(o: {
  service: PlannedService
  image: string
  name: string
  network: string
  user?: string
  tmpfs: readonly string[]
  id: string
  limits: Pick<SandboxLimits, 'pids'>
}): string[] {
  const s = o.service
  const [ep0, ...epRest] = s.entrypoint ?? []
  return [
    'run', '--detach', '--name', o.name, '--label', `${SANDBOX_LABEL}=${o.id}`,
    '--network', o.network,
    ...s.aliases.flatMap((a) => ['--network-alias', a]),
    '--memory', `${s.memoryMb}m`, '--memory-swap', `${s.memoryMb}m`,
    '--cpus', String(s.cpus), '--pids-limit', String(o.limits.pids),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(o.user ? ['--user', o.user] : []),
    // A declared volume, owned by the unprivileged user (section 1; experiment 4: load-bearing).
    ...o.tmpfs.flatMap((v) => ['--tmpfs', `${v}:uid=65534,gid=65534`]),
    ...Object.entries(s.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    ...(ep0 !== undefined ? ['--entrypoint', ep0] : []),
    o.image,
    ...epRest,
    ...(s.command ?? []),
  ]
}

/** The script a driver container runs to wait for a TCP port. Fixed text; the target goes in argv. */
export const PORT_PROBE_SCRIPT = `
const net = require('net')
const [host, port, ms] = process.argv.slice(1)
const deadline = Date.now() + Number(ms)
const tryOnce = () => {
  const s = net.connect({ host, port: Number(port) })
  s.setTimeout(2000)
  s.once('connect', () => { s.destroy(); process.exit(0) })
  const retry = () => { s.destroy(); if (Date.now() > deadline) process.exit(1); setTimeout(tryOnce, 500) }
  s.once('error', retry)
  s.once('timeout', retry)
}
tryOnce()
`

async function inspectImage(exec: Exec, image: string): Promise<{ volumes: string[]; ports: number[] }> {
  const r = await exec('docker', ['image', 'inspect', '--format', '{{json .Config.Volumes}}|{{json .Config.ExposedPorts}}', image], { timeoutMs: 30_000 })
  if (r.code !== 0) return { volumes: [], ports: [] }
  const [v, p] = r.stdout.trim().split('|')
  const parse = (s: string | undefined): Record<string, unknown> => {
    try {
      return (JSON.parse(s ?? 'null') as Record<string, unknown> | null) ?? {}
    } catch {
      return {}
    }
  }
  const ports = Object.keys(parse(p))
    .map((k) => /^(\d+)\/tcp$/.exec(k)?.[1])
    .filter((x): x is string => x !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
  return { volumes: Object.keys(parse(v)).sort(), ports }
}

/**
 * Boot the planned services in order. A service whose dependency isn't ready isn't started, and
 * reads as its dependency's state. The caller reads each service's state against a case's flow
 * (section 7): a service off every flow changes no case.
 */
export async function bootCompose(o: ComposeBootOptions): Promise<ComposeBoot> {
  const { exec } = o
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const id = randomBytes(6).toString('hex')
  const network = o.network ?? `neat-compose-net-${id}`
  const ownNetwork = o.network === undefined
  const containers: string[] = []
  // Images this boot built (service builds and trust layers), removed by tag and by this boot's
  // label, so multi-stage intermediates go too. Pulled images are the host's and stay.
  const images: string[] = []
  const notes: string[] = []
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-'))
  // A run stopped by a signal never reaches teardown, so what this boot makes is held (section 1).
  const release = holdResources({ containers, networks: ownNetwork ? [network] : [], images, labels: [id], dirs: [scratch] })
  const teardown = async () => {
    for (const c of containers) await removeContainer(exec, c)
    // removeBuild also sweeps every container and image carrying this boot's label: a probe left
    // by a timed-out run, and the intermediate stages of a labelled multi-stage build.
    for (const img of images) await removeBuild(exec, img, id).catch(() => undefined)
    if (images.length === 0) await removeBuild(exec, `neat-compose-${id}-none`, id).catch(() => undefined)
    if (ownNetwork) await removeNetwork(exec, network)
    await fs.rm(scratch, { recursive: true, force: true })
    release()
  }
  if (ownNetwork && !(await createInternalNetwork(exec, network))) {
    await teardown()
    return { network, services: o.services.map((s) => ({ name: s.name, container: '', state: 'build-failed' as const })), networkFailed: true, notes, teardown }
  }

  // Names carry the service's index in the plan, so two services whose names differ only in
  // case or punctuation (API and api) never collide.
  const slug = (s: PlannedService): string => `${o.services.indexOf(s)}-${s.name.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}`

  // Build phase, the only phase with network: the driver image for the readiness probe, then
  // every service's image and its trust layer.
  await exec('docker', ['pull', DRIVER_IMAGE], { timeoutMs: o.buildTimeoutMs ?? 600_000 }).catch(() => undefined)
  const built = new Map<string, string | null>()
  // Services whose image NEAT planned (sandbox-qa.md section 3, applied per service by section 7's
  // rule): their runtime and the start command the plan found.
  const plannedFor = new Map<string, { runtime: 'node' | 'python'; startCommand: string[] | null }>()
  // Planned Node services whose own start loads otel-node: the variables without a preload.
  const ownPreloaded = new Set<string>()
  // Services that run with the attach layer, so they get its variables.
  const attached = new Set<string>()
  let copied: string | null = null
  for (const s of o.services) {
    let image: string | null = null
    if ('image' in s.source) {
      const pulled = await exec('docker', ['pull', s.source.image], { timeoutMs: o.buildTimeoutMs ?? 600_000 })
      image = pulled.code === 0 ? s.source.image : null
    } else {
      if (!copied) {
        copied = path.join(scratch, 'checkout')
        await copyBuildContext(o.checkout, copied).catch(() => undefined)
      }
      const ctx = path.resolve(copied, s.source.build.context)
      const inside = ctx === copied || ctx.startsWith(copied + path.sep)
      const tag = `neat-compose-${id}-${slug(s)}`
      const dockerfile = path.resolve(ctx, s.source.build.dockerfile ?? 'Dockerfile')
      if (inside && dockerfile.startsWith(ctx + path.sep)) {
        // The repo's Dockerfile, its stages labelled when that's safe, so teardown finds every
        // intermediate by this boot's label (the same path the tests provider takes). It sits
        // outside the context, like app.ts's.
        const source = await fs.readFile(dockerfile, 'utf8').catch(() => null)
        if (source === null && s.source.build.dockerfile === undefined) {
          // No Dockerfile of its own: NEAT plans the image from the context, as for one app
          // (sandbox-qa.md sections 3 and 7). The plan sits outside the context, like the repo's.
          const plan = await planImage(ctx)
          if (plan.ok) {
            const written = path.join(scratch, `Dockerfile-${slug(s)}`)
            // A service with no command of its own starts from the start script, so its build runs first (sandbox-qa.md section 3).
            const fromStartScript = s.command === undefined && !s.entrypoint && plan.plan.startCommand !== null
            await fs.writeFile(written, withBuildStep(plan.plan.dockerfile, fromStartScript ? plan.plan.buildCommand : null))
            images.push(tag)
            const r = await buildImage(exec, { contextDir: ctx, dockerfile: written, tag, id, timeoutMs: o.buildTimeoutMs ?? 600_000 })
            if (r.code === 0) {
              image = tag
              plannedFor.set(s.name, { runtime: plan.plan.runtime, startCommand: plan.plan.startCommand })
            }
          } else notes.push(`${s.name}: no Dockerfile, and no image could be planned for it`)
        } else if (source !== null) {
          const labelled = labelStagesIfSafe(source, id)
          if (!labelled.labelled) notes.push(`${s.name}: stages not labelled`)
          const written = path.join(scratch, `Dockerfile-${slug(s)}`)
          await fs.writeFile(written, labelled.dockerfile)
          images.push(tag)
          const target = s.source.build.target
          const r = target
            ? await exec('docker', ['build', '--quiet', '--label', `${SANDBOX_LABEL}=${id}`, '--file', written, '--target', target, '--tag', tag, ctx], { timeoutMs: o.buildTimeoutMs ?? 600_000 })
            : await buildImage(exec, { contextDir: ctx, dockerfile: written, tag, id, timeoutMs: o.buildTimeoutMs ?? 600_000 })
          if (r.code === 0) image = tag
        }
      }
    }
    // A planned Node service whose own start already loads otel-node: no layer, no second preload.
    const ownCtx = 'build' in s.source && copied ? path.resolve(copied, s.source.build.context) : null
    const owns =
      image && o.attach?.ownPreload && ownCtx && plannedFor.get(s.name)?.runtime === 'node'
        ? await o.attach.ownPreload(ownCtx, { ...(s.entrypoint || s.command ? { command: [...(s.entrypoint ?? []), ...(s.command ?? [])] } : {}), env: s.env })
        : false
    if (owns) {
      attached.add(s.name)
      ownPreloaded.add(s.name)
    }
    // The attach layer, FROM the planned image (the build is the only phase with network).
    if (image && o.attach && !owns && plannedFor.get(s.name)?.runtime === 'node') {
      const layerDir = path.join(scratch, `attach-${slug(s)}`)
      await fs.mkdir(layerDir, { recursive: true })
      await fs.writeFile(path.join(layerDir, 'Dockerfile'), o.attach.dockerfile(image))
      const tag = `neat-compose-${id}-${slug(s)}-otel`
      images.push(tag)
      const r = await buildImage(exec, { contextDir: layerDir, dockerfile: path.join(layerDir, 'Dockerfile'), tag, id, timeoutMs: o.buildTimeoutMs ?? 600_000 })
      if (r.code === 0) attached.add(s.name)
      image = r.code === 0 ? tag : null
    }
    if (image && o.caPath) {
      const layerDir = path.join(scratch, `trust-${slug(s)}`)
      await fs.mkdir(layerDir, { recursive: true })
      await fs.copyFile(o.caPath, path.join(layerDir, 'ca.pem'))
      await fs.writeFile(path.join(layerDir, 'Dockerfile'), trustLayerDockerfile(image))
      const tag = `neat-compose-${id}-${slug(s)}-trust`
      images.push(tag)
      const r = await buildImage(exec, { contextDir: layerDir, dockerfile: path.join(layerDir, 'Dockerfile'), tag, id, timeoutMs: o.buildTimeoutMs ?? 600_000 })
      image = r.code === 0 ? tag : null
    }
    built.set(s.name, image)
  }

  // Run phase, in start order.
  const states = new Map<string, ServiceState>()
  const out: BootedService[] = []
  for (const s of o.services) {
    const container = `neat-compose-${id}-${slug(s)}`
    const blocked = s.dependsOn.map((d) => states.get(d)).find((st) => st !== 'ready')
    const image = built.get(s.name) ?? null
    if (blocked) {
      states.set(s.name, blocked)
      out.push({ name: s.name, container: '', state: blocked })
      continue
    }
    if (!image) {
      states.set(s.name, 'build-failed')
      out.push({ name: s.name, container: '', state: 'build-failed' })
      continue
    }
    // A planned image has no command of its own: compose's, else the plan's start command, on
    // the planned port (its `expose`, else 3000), as one app gets (sandbox-qa.md section 3).
    const plan = plannedFor.get(s.name)
    let run = s
    if (plan) {
      const command = s.command ?? (s.entrypoint ? undefined : plan.startCommand ?? undefined)
      if (!command && !s.entrypoint) {
        notes.push(
          `${s.name}: its planned ${plan.runtime} image has no start command NEAT can read (a package.json start script for Node); give the compose service a command`,
        )
        states.set(s.name, 'build-failed')
        out.push({ name: s.name, container: '', state: 'build-failed', planned: plan.runtime })
        continue
      }
      // The port it listens on: compose's expose, else a literal PORT compose sets, else 3000.
      // Readiness probes the same one, so a service compose moved to another port isn't a timeout.
      const envPort = /^\d{1,5}$/.test(s.env['PORT'] ?? '') ? Number(s.env['PORT']) : undefined
      const port = s.expose[0] ?? envPort ?? PLANNED_PORT
      run = { ...s, ...(command ? { command } : {}), expose: [port], env: { PORT: String(port), ...s.env } }
    }
    if (attached.has(s.name) && o.attach) run = { ...run, env: { ...run.env, ...o.attach.env(s.name, { ownPreload: ownPreloaded.has(s.name) }) } }
    const asRoot = await imageRunsAsRoot(exec, image)
    const { volumes, ports } = await inspectImage(exec, image)
    const args = serviceRunArgs({ service: run, image, name: container, network, ...(asRoot ? { user: UNPRIVILEGED_USER } : {}), tmpfs: asRoot ? volumes : [], id, limits: { pids: 512 } })
    containers.push(container)
    const started = await exec('docker', args, { timeoutMs: 60_000 })
    let state: ServiceState
    const port = run.expose[0] ?? ports[0]
    if (started.code !== 0) state = 'service-exited'
    else {
      if (port === undefined) {
        await sleep(o.portlessSettleMs ?? PORTLESS_SETTLE_MS)
        const running = await exec('docker', ['inspect', '--format', '{{.State.Running}}', container], { timeoutMs: 10_000 })
        state = running.stdout.trim() === 'true' ? 'ready' : 'service-exited'
      } else {
        const ms = o.readyTimeoutMs ?? DEFAULT_READY_MS
        const probe = `neat-compose-${id}-probe-${slug(s)}`
        const r = await exec(
          'docker',
          ['run', '--rm', '--name', probe, '--label', `${SANDBOX_LABEL}=${id}`, '--network', network, '--memory', `${STUB_LIMITS.memoryMb}m`, '--cpus', String(STUB_LIMITS.cpus), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', UNPRIVILEGED_USER, DRIVER_IMAGE, 'node', '-e', PORT_PROBE_SCRIPT, s.aliases[0]!, String(port), String(ms)],
          { timeoutMs: ms + 30_000 },
        )
        if (r.code === 0) state = 'ready'
        else {
          const running = await exec('docker', ['inspect', '--format', '{{.State.Running}}', container], { timeoutMs: 10_000 })
          state = running.stdout.trim() === 'true' ? 'repo-timeout' : 'service-exited'
        }
      }
    }
    states.set(s.name, state)
    out.push({ name: s.name, container, state, ...(port !== undefined ? { port } : {}), ...(plan ? { planned: plan.runtime } : {}), ...(attached.has(s.name) ? { attached: true } : {}) })
  }
  return { network, services: out, notes, teardown }
}
