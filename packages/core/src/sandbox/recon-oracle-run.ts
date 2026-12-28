import { neatFetchFlags } from './runtime.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, type GraphNode, type QaStep } from '@neat.is/types'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppRequest, type BeforeStart } from './app.js'
import { buildImageRetryingFetch, createInternalNetwork, DEFAULT_LIMITS, removeBuild, removeContainer, removeNetwork, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { findComposeFile, readComposeServices } from '../extract/shared.js'
import { bootCompose, notReadyText, type ServiceState } from './compose-boot.js'
import { composeRootService, planComposeBoot } from './compose-plan.js'
import { COMPOSE_OUTSIDE_REPO, driverSend } from './compose-run.js'
import { leavesRepository } from './context.js'
import { planQaSteps } from './flow-steps.js'
import { readQaConfig } from './qa-config.js'
import { RECON_ENV, buildScratchGraph, readSinkBodies, type ScratchSide } from './recon-scratch.js'
import { needsSecondAttempt, reconDivergences, reconErrors, reconObservedBreaks, type SecondAttempt } from './recon-oracles.js'
import { routeCalls, SAFE_METHODS } from './routes-provider.js'
import { readSink, SINK_ALIAS, SINK_PORT, startSink } from './sink.js'
import { toRequest } from './steps-provider.js'
import { markDeadlineOverrun, MIN_CHECK_START_MS } from '../gate-progress.js'

// Recon's oracles in a real `neat gate --sandbox` (recon-oracles.md sections 1 to 3, neat#1982
// D1b). Each side boots on its own internal network beside its own neat-sink. A planned Node
// image gets @neat.is/otel-node in a layer built FROM it (the build is the only phase with
// network) and the OTLP variables. A repo Dockerfile, and a planned Python image until neat-otel's
// attach is wired, run unattached and are named in the coverage note. The same traffic goes to
// both sides: the routes check's calls on head's graph, then the QA steps planQaSteps runs. Two
// seconds after the last request the sink is read back, and each side's scratch graph is built.

/** The @neat.is/otel-node release a planned Node image installs. */
export const OTEL_NODE_VERSION = '0.14.0'
/** Wait after the last request so the batch processors flush (recon-oracles.md section 2). */
const FLUSH_MS = 2000
// The second attempt's end: its commands stop with a check's start and a minute left, and that minute is for
// removing its containers. With a check's start and ten seconds left the run goes on without it.
const SECOND_STOP_MS = MIN_CHECK_START_MS + 60_000
const SECOND_LEAVE_MS = MIN_CHECK_START_MS + 10_000
/** The longest coverage note a hosted run takes (recon-worker.md rule 6): it drops a longer one whole. */
const NOTE_CHARS = 200

export interface ReconOracleOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  /** Base's deny words (`suiteDenyWords`). */
  denyWords?: readonly string[]
  /** Accepted flows, as the steps check gets them. */
  flows?: { accepted: readonly string[]; selected?: readonly string[]; skip?: readonly string[] }
  /** Methods the routes check calls (`routes.methods` in base's qa.json). */
  methods?: readonly string[]
  sleep?: (ms: number) => Promise<void>
  /** When the run's time is up (epoch ms, NEAT_GATE_DEADLINE): the second attempt is made only when it fits. */
  deadline?: number
}

/** The service name a side's root checkout extracts to: the root service, else the only one. */
export function rootServiceName(graph: NeatGraph): string | null {
  const services: GraphNode[] = []
  graph.forEachNode((_id, a) => {
    if ((a as GraphNode).type === NodeType.ServiceNode) services.push(a as GraphNode)
  })
  const root = services.find((s) => ['', '.', undefined].includes((s as { repoPath?: string }).repoPath))
  const pick = root ?? (services.length === 1 ? services[0] : undefined)
  return pick ? (pick as { name: string }).name : null
}

/**
 * The OTLP variables a planned, attached service gets (recon-oracles.md section 2), the preload included:
 * every planned Node app is attached, also one whose own start loads otel-node (neat#2448).
 */
export function otlpEnv(serviceName: string | null): Record<string, string> {
  return {
    // --import, not --require: it installs the ESM loader hook, so an ES-module app's own imports are
    // traced too; a CommonJS app gets the same spans either way (recon-oracles.md, neat#2397).
    NODE_OPTIONS: `--import ${OTEL_PREFIX}/node_modules/@neat.is/otel-node/register.mjs`,
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://${SINK_ALIAS}:${SINK_PORT}`,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    ...(serviceName ? { OTEL_SERVICE_NAME: serviceName } : {}),
    OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${RECON_ENV}`,
    OTEL_BSP_SCHEDULE_DELAY: '200',
  }
}

// NEAT's preload, however it was written: `neat init` writes `--require` or `--import` of
// `@neat.is/otel-node/register`, by name or by a path to register.cjs or register.mjs.
const OWN_PRELOAD = /@neat\.is\/otel-node\/register|otel-node\/register\.(?:c|m)?js/
const OTEL_NODE_NAME = '@neat.is/otel-node'
// The walk's bounds: directories visited, package.json files read, and one file's size. Hitting any
// counts as declared, so a checkout too big to read is guarded rather than trusted.
const DECLARES_MAX_DIRS = 5000
const DECLARES_MAX_MANIFESTS = 500
const DECLARES_MAX_BYTES = 1024 * 1024
const DECLARES_SKIP = new Set(['node_modules', '.git'])

/** One package.json names otel-node: a dependency by name or by an `npm:` alias, or a script that loads it. */
function manifestDeclares(pkg: Record<string, unknown>): boolean {
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[k]
    if (typeof deps !== 'object' || deps === null) continue
    for (const [name, value] of Object.entries(deps)) {
      if (name === OTEL_NODE_NAME || (typeof value === 'string' && value.startsWith(`npm:${OTEL_NODE_NAME}@`))) return true
    }
  }
  const scripts = pkg['scripts']
  return typeof scripts === 'object' && scripts !== null && Object.values(scripts).some((v) => typeof v === 'string' && OWN_PRELOAD.test(v))
}

/**
 * Whether the app may load its own otel-node beside the sandbox's (recon-oracles.md, "An app that loads
 * its own otel-node", neat#2448): any package.json in the checkout outside node_modules (the root,
 * members, nested apps, compose build contexts) declares it, by name or by an `npm:` alias, or a script
 * loads it; or the start that runs, or its NODE_OPTIONS, does (`starts`, a vendored copy). Symlinks are
 * never followed. A walk past its bounds counts as declared. Only for the oracles' guard against a run
 * whose requests can't be told apart.
 */
export async function declaresOtelNode(dir: string, starts: readonly string[] = []): Promise<boolean> {
  if (starts.some((s) => OWN_PRELOAD.test(s))) return true
  const queue = [dir]
  let dirs = 0
  let manifests = 0
  while (queue.length > 0) {
    const d = queue.shift()!
    if (++dirs > DECLARES_MAX_DIRS) return true
    const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (!DECLARES_SKIP.has(e.name)) queue.push(path.join(d, e.name))
        continue
      }
      if (e.name !== 'package.json' || !e.isFile()) continue
      if (++manifests > DECLARES_MAX_MANIFESTS) return true
      const file = path.join(d, e.name)
      const st = await fs.lstat(file).catch(() => null)
      if (!st || !st.isFile()) continue
      if (st.size > DECLARES_MAX_BYTES) return true
      const pkg = await fs.readFile(file, 'utf8').then((t) => JSON.parse(t) as unknown).catch(() => null)
      if (typeof pkg === 'object' && pkg !== null && manifestDeclares(pkg as Record<string, unknown>)) return true
    }
  }
  return false
}

// The two parts the sandbox starts beside a Node app, each with its own words when it fails (neat#2448):
// one shared sentence hid which one it was. Both are NEAT's side.
export const RECEIVER_FAILED = 'the trace receiver could not be started'
export const LAYER_FAILED = 'the tracing layer could not be built'

/**
 * Where the attach layer installs otel-node: a directory of its own in the unprivileged user's
 * home, outside the app's tree, that must not exist yet (a repo's install script could have made it).
 */
export const OTEL_PREFIX = '/home/node/.neat-otel'

/**
 * The attach layer FROM a planned Node image (recon-oracles.md). It runs as the image's
 * unprivileged user, never root: the image already holds the repo's code, and no root step runs
 * after that (sandbox-qa.md section 1). otel-node goes into a directory of its own, never the app's
 * node_modules (npm in a pnpm or Yarn tree re-resolves and rebuilds the app's own dependencies,
 * neat#2375), fetched with no user, project or global npm config, from the public registry.
 */
export function attachDockerfile(image: string): string {
  return [
    `FROM ${image}`,
    `RUN test ! -e ${OTEL_PREFIX} && mkdir -m 0755 ${OTEL_PREFIX} && cd ${OTEL_PREFIX} && : > ${OTEL_PREFIX}/.npm-globalconfig && npm install ${neatFetchFlags(OTEL_PREFIX)} @neat.is/otel-node@${OTEL_NODE_VERSION}`,
    '',
  ].join('\n')
}

/** One request of the run's traffic, with the compose service a QA step names (sandbox-qa.md section 5). */
export type TrafficRequest = AppRequest & { service?: string }

/** The requests a run sends, the same on both sides. */
export async function oracleTraffic(ctx: GateContext, options: ReconOracleOptions): Promise<TrafficRequest[] | { malformed: string }> {
  // Not a handler that serves every method: an error to NEAT's GET could hide the same error on a declared route, when that error can't be compared by route and is keyed by service or file.
  const calls = routeCalls(ctx.headGraph, options.methods ?? SAFE_METHODS, options.denyWords ?? []).filter((c) => !c.everyMethod)
  const sourced: Array<{ step: QaStep; from: 'base' | 'head' }> = []
  const seen = new Set<string>()
  for (const [from, dir] of [['base', ctx.baseDir], ['head', ctx.headDir]] as const) {
    const qa = await readQaConfig(dir)
    if (!qa.ok) return { malformed: `${qa.reason} (${from})` }
    for (const step of qa.config.steps ?? []) {
      const key = JSON.stringify(step)
      if (seen.has(key)) continue
      seen.add(key)
      sourced.push({ step, from })
    }
  }
  const plan = planQaSteps(sourced, options.flows ?? { accepted: [] }, options.denyWords ?? [])
  if (!plan.ok) return { malformed: plan.reason }
  return [...calls, ...plan.run.map((s) => ({ ...toRequest(s.step), ...(s.step.service ? { service: s.step.service } : {}) }))]
}

type SideRun =
  | { ok: true; side: ScratchSide; unattached: string | null }
  | { ok: false; result: Omit<GateProviderResult, 'name'> }

const STATE_REASON: Record<Exclude<ServiceState, 'ready'>, 'build-failed' | 'sandbox-unavailable' | 'repo-timeout' | 'service-exited'> = {
  'build-failed': 'build-failed',
  'layer-failed': 'sandbox-unavailable',
  'outside-repo': 'sandbox-unavailable',
  'repo-timeout': 'repo-timeout',
  'service-exited': 'service-exited',
  'user-refused': 'sandbox-unavailable',
  'setup-failed': 'sandbox-unavailable',
  'port-guessed': 'sandbox-unavailable',
}

/**
 * One side on a compose topology (sandbox-qa.md section 7): a fresh network and sink, the
 * services booted beside it with planned Node services attached, the traffic sent to the root
 * service, then the sink read back. Services NEAT didn't plan run unattached.
 */
async function runComposeSide(
  ctx: GateContext,
  which: 'base' | 'head',
  composeFile: string,
  requests: TrafficRequest[],
  options: ReconOracleOptions,
  work: string,
): Promise<SideRun> {
  const exec = options.exec ?? spawnExec
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
  const extracted = which === 'base' ? ctx.baseGraph : ctx.headGraph
  if (await leavesRepository(dir, composeFile)) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `${which}: ${COMPOSE_OUTSIDE_REPO}` } }
  const services = await readComposeServices(composeFile).catch(() => null)
  if (!services) return { ok: false, result: { status: 'unknown', reason: 'no-runtime-plan', detail: `the ${which} compose file could not be read` } }
  const plan = planComposeBoot({ services })
  if (!plan.ok) {
    return { ok: false, result: { status: 'unknown', reason: plan.reason === 'capacity' ? 'capacity' : 'no-runtime-plan', detail: `${which}: ${plan.detail}` } }
  }
  const id = `${which}-${Math.random().toString(16).slice(2, 10)}`
  const network = `neat-recon-net-${id}`
  if (!(await createInternalNetwork(exec, network))) {
    return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run network could not be created` } }
  }
  let sinkName: string | null = null
  let boot: Awaited<ReturnType<typeof bootCompose>> | null = null
  try {
    sinkName = await startSink(exec, network, id)
    if (!sinkName) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's ${RECEIVER_FAILED.replace(/^the /, '')}` } }
    boot = await bootCompose({ exec, checkout: dir, services: plan.services, network, attach: { dockerfile: attachDockerfile, env: otlpEnv, folder: OTEL_PREFIX } })
    const root = composeRootService(plan.services)
    const target = boot.services.find((s) => s.name === root.name)
    if (!target || target.state !== 'ready' || target.port === undefined) {
      const state = target && target.state !== 'ready' ? target.state : undefined
      // A state says whose; with none, a root the boot never started is NEAT's, and one with no port to reach is the repo's.
      const reason = state ? STATE_REASON[state] : !target ? 'sandbox-unavailable' : 'no-runtime-plan'
      // NEAT's own layer for it didn't build: said in the single app's words (neat#2448).
      const detail = state === 'layer-failed' ? `the ${which} root service ${root.name} is not ready: ${LAYER_FAILED}`
        : state === 'outside-repo' ? notReadyText(`the ${which} root service ${root.name}`, state) : notReadyText(`the ${which} root service ${root.name}`, undefined, target?.mayBeWhy)
      return { ok: false, result: { status: 'unknown', reason, detail, ...(target?.mayBeWhy ? { coverage: { note: target.mayBeWhy } } : {}) } }
    }
    // Each request to the service its step names, else the root, as the steps check sends it.
    // A target that isn't in the topology or isn't ready gets nothing: the oracles judge spans.
    const senders = new Map<string, ReturnType<typeof driverSend> | null>()
    const senderFor = (name: string) => {
      if (!senders.has(name)) {
        const planned = plan.services.find((s) => s.name === name)
        const booted = boot!.services.find((s) => s.name === name)
        senders.set(name, planned && booted?.state === 'ready' && booted.port !== undefined ? driverSend(exec, network, `http://${planned.aliases[0]}:${booted.port}`, id) : null)
      }
      return senders.get(name)!
    }
    for (const { service, ...request } of requests) {
      const send = senderFor(service ?? root.name)
      if (send) await send(request)
    }
    await (options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(FLUSH_MS)
    const read = await readSink(exec, sinkName, work)
    if (!read) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's sink could not be read` } }
    const side = await buildScratchGraph({
      extracted,
      bodies: readSinkBodies(read.text).bodies,
      truncated: read.truncated,
      scanPath: dir,
      errorsPath: path.join(work, `${which}-errors.ndjson`),
    })
    const unattached = boot.services.filter((s) => !s.attached).map((s) => s.name)
    // Every planned service's start and NODE_OPTIONS, as compose runs them, besides the checkout's manifests.
    const starts = plan.services.flatMap((s) => [[...(s.entrypoint ?? []), ...(s.command ?? [])].join(' '), s.env['NODE_OPTIONS'] ?? ''])
    return { ok: true, side: { ...side, ownOtelNode: await declaresOtelNode(dir, starts) }, unattached: unattached.length > 0 ? unattached.join(', ') : null }
  } finally {
    await boot?.teardown()
    if (sinkName) await removeContainer(exec, sinkName)
    await removeNetwork(exec, network)
  }
}

async function runSide(ctx: GateContext, which: 'base' | 'head', requests: TrafficRequest[], options: ReconOracleOptions, work: string): Promise<SideRun> {
  const compose = await findComposeFile(which === 'base' ? ctx.baseDir : ctx.headDir)
  if (compose) return runComposeSide(ctx, which, compose, requests, options, work)
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
  const extracted = which === 'base' ? ctx.baseGraph : ctx.headGraph
  const service = rootServiceName(extracted)
  let sinkName: string | null = null
  let unattached: string | null = null
  const qaApp = await readQaConfig(dir).catch(() => null)
  const appConfig = qaApp && qaApp.ok ? (qaApp.config.app ?? {}) : {}
  const beforeStart: BeforeStart = async ({ exec: x, network, image, id, scratch, planned, hold }) => {
    sinkName = await startSink(x, network, id)
    if (!sinkName) return { failed: RECEIVER_FAILED }
    const stopSink = async () => removeContainer(x, sinkName!)
    if (planned !== 'node') {
      unattached = service ?? which
      return { teardown: stopSink }
    }
    const layer = path.join(scratch, 'attach')
    await fs.mkdir(layer, { recursive: true })
    await fs.writeFile(path.join(layer, 'Dockerfile'), attachDockerfile(image))
    const tag = `${image}-otel`
    hold(tag)
    const built = await buildImageRetryingFetch(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id, timeoutMs: 600_000 })
    if (built.code !== 0) {
      await stopSink()
      return { failed: LAYER_FAILED }
    }
    return { image: tag, folder: OTEL_PREFIX, env: otlpEnv(service), teardown: async () => { await stopSink(); await removeBuild(x, tag, id) } }
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const ran = await withSandboxedApp(dir, { exec, limits, installScripts: options.installScripts, beforeStart }, async (app) => {
    if (requests.length > 0) await sendAll(app, requests.map(({ service: _service, ...r }) => r))
    await sleep(FLUSH_MS)
    return readSink(exec, sinkName!, work)
  })
  if (!ran.ok) {
    return { ok: false, result: { status: 'unknown', reason: bootFailureReason(ran.failure), detail: `the ${which} app could not be booted in the sandbox: ${ran.detail}` } }
  }
  if (ran.value === null) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's sink could not be read` } }
  const side = await buildScratchGraph({
    extracted,
    bodies: readSinkBodies(ran.value.text).bodies,
    truncated: ran.value.truncated,
    scanPath: dir,
    errorsPath: path.join(work, `${which}-errors.ndjson`),
  })
  const starts = [appConfig.start ?? '', appConfig.env?.['NODE_OPTIONS'] ?? '']
  return { ok: true, side: { ...side, ownOtelNode: await declaresOtelNode(dir, starts) }, unattached }
}

/** `exec` until `stopAt`: a command is cut there and none starts after it, but for those that remove or list what there is to remove. */
function until(exec: Exec, stopAt: number): Exec {
  return (cmd, args, opts) => {
    if (['rm', 'rmi', 'ps', 'images'].includes(args[0]!) || (args[0] === 'network' && args[1] === 'rm')) return exec(cmd, args, opts)
    const leftMs = stopAt - Date.now()
    if (leftMs <= 0) return Promise.resolve({ code: null, timedOut: true, stdout: '', stderr: '', durationMs: 0 })
    return exec(cmd, args, { ...opts, timeoutMs: Math.min(opts.timeoutMs, leftMs) })
  }
}

/**
 * Both sides started again, for an error on a route that worked on base (recon-oracles.md section 3,
 * neat#2543). It never costs the run the answers it already has: whatever goes wrong here is a reason, and it
 * ends while the checks after it can still start.
 */
async function secondAttempt(ctx: GateContext, traffic: TrafficRequest[], options: ReconOracleOptions, work: string, tookMs: number): Promise<SecondAttempt> {
  const deadline = options.deadline ?? Infinity
  const stopAt = deadline - SECOND_STOP_MS
  if (stopAt - Date.now() < tookMs * 1.1) return { why: 'no time for a second run' }
  const exec = until(options.exec ?? spawnExec, stopAt)
  const attempt = async (): Promise<SecondAttempt> => {
    try {
      const again = path.join(work, 'again')
      await fs.mkdir(again)
      const base = await runSide(ctx, 'base', traffic, { ...options, exec }, again)
      const head = base.ok ? await runSide(ctx, 'head', traffic, { ...options, exec }, again) : base
      if (base.ok && head.ok) return { base: base.side, head: head.side }
    } catch {
      // The same answer as a side that didn't run.
    }
    return { why: Date.now() >= stopAt ? 'the second run was cut short' : 'a second run could not be made' }
  }
  if (deadline === Infinity) return attempt()
  let timer: ReturnType<typeof setTimeout> | undefined
  const leave = new Promise<SecondAttempt>((resolve) => {
    timer = setTimeout(() => {
      // Its removal is still going: the gate finishes that before it exits.
      markDeadlineOverrun()
      resolve({ why: 'the second run was cut short' })
    }, deadline - SECOND_LEAVE_MS - Date.now())
  })
  return Promise.race([attempt(), leave]).finally(() => clearTimeout(timer))
}

/** Which services' calls are missing, in the words that fit in `room`. */
export function unattachedNote(names: readonly string[], room: number): string {
  const list = names.join(', ')
  const short = `not traced: ${list}`
  const count = `${names.length} ${names.length === 1 ? 'service' : 'services'} not traced`
  return [`unattached, so its calls are missing from the run graph: ${list}`, short].find((n) => n.length <= room) ?? count
}

const ORACLES = ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const
type OracleName = (typeof ORACLES)[number]

/** Both sides booted, the traffic sent, and the three oracles judged (recon-connectors waits on the stub). */
export async function runReconOracles(ctx: GateContext, options: ReconOracleOptions = {}): Promise<Record<OracleName, GateProviderResult>> {
  const all = (r: Omit<GateProviderResult, 'name'>) =>
    Object.fromEntries(ORACLES.map((name) => [name, { ...r, name }])) as Record<OracleName, GateProviderResult>
  const traffic = await oracleTraffic(ctx, options)
  if (!Array.isArray(traffic)) return all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/qa.json: ${traffic.malformed}` })
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-'))
  try {
    // Base first, then head: each side its own boot, network and sink, fresh (recon-oracles.md section 2).
    const started = Date.now()
    const base = await runSide(ctx, 'base', traffic, options, work)
    if (!base.ok) return all(base.result)
    const head = await runSide(ctx, 'head', traffic, options, work)
    if (!head.ok) return all(head.result)
    const second = needsSecondAttempt(base.side, head.side) ? await secondAttempt(ctx, traffic, options, work, Date.now() - started) : undefined
    const unattached = [...new Set([base.unattached, head.unattached].flatMap((s) => s?.split(', ') ?? []))]
    // Beside a note on what recon-errors compared, never beside an empty pass's note.
    const withNote = (r: GateProviderResult): GateProviderResult => {
      if (unattached.length === 0 || r.coverage?.empty) return r
      const before = r.coverage ? `${r.coverage.note}; ` : ''
      return { ...r, coverage: { ...r.coverage, note: before + unattachedNote(unattached, NOTE_CHARS - before.length) } } as GateProviderResult
    }
    return {
      'recon-errors': withNote(reconErrors(base.side, head.side, second)),
      'recon-divergences': withNote(reconDivergences(base.side, head.side)),
      'recon-observed-breaks': withNote(
        reconObservedBreaks({
          ...(ctx.liveGraph ? { production: ctx.liveGraph } : {}),
          baseExtracted: ctx.baseGraph,
          headExtracted: ctx.headGraph,
          base: base.side,
          head: head.side,
        }),
      ),
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

/**
 * The three oracle providers, sharing one run per gate context. Required, in the `sandbox`
 * section, and in the run only when there is traffic to send (recon-oracles.md section 3).
 */
export function reconOracleProviders(options: ReconOracleOptions = {}): GateConditionProvider[] {
  const runs = new WeakMap<GateContext, ReturnType<typeof runReconOracles>>()
  const shared = (ctx: GateContext) => {
    let r = runs.get(ctx)
    if (!r) {
      r = runReconOracles(ctx, options)
      runs.set(ctx, r)
    }
    return r
  }
  const applies = async (ctx: GateContext): Promise<boolean> => {
    const t = await oracleTraffic(ctx, options)
    return !Array.isArray(t) || t.length > 0
  }
  return ORACLES.map((name) => ({
    name,
    required: true,
    section: 'sandbox' as const,
    applies,
    run: async (ctx: GateContext) => (await shared(ctx))[name],
  }))
}
