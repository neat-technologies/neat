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
import { reconDivergences, reconErrors, reconObservedBreaks } from './recon-oracles.js'
import { newEveryMethod, routeCalls, SAFE_METHODS } from './routes-provider.js'
import { readSink, SINK_ALIAS, SINK_PORT, startSink } from './sink.js'
import { toRequest } from './steps-provider.js'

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
 * neat#2375), fetched with no user, project or global npm config, from the public registry. Node 26's image
 * keeps the home folder to its owner, and a compose service runs as another user, so others may pass through it.
 */
export function attachDockerfile(image: string): string {
  return [
    `FROM ${image}`,
    `RUN test ! -e ${OTEL_PREFIX} && chmod o+x ${path.posix.dirname(OTEL_PREFIX)} && mkdir -m 0755 ${OTEL_PREFIX} && cd ${OTEL_PREFIX} && : > ${OTEL_PREFIX}/.npm-globalconfig && npm install ${neatFetchFlags(OTEL_PREFIX)} @neat.is/otel-node@${OTEL_NODE_VERSION}`,
    '',
  ].join('\n')
}

/** One request of the run's traffic, with the compose service a QA step names (sandbox-qa.md section 5). */
export type TrafficRequest = AppRequest & { service?: string; everyMethod?: true }

/** The requests a run sends, the same on both sides. */
export async function oracleTraffic(ctx: GateContext, options: ReconOracleOptions): Promise<TrafficRequest[] | { malformed: string }> {
  // Not a new handler that serves every method: NEAT chose its GET, and an error to it would read as the change's.
  const isNew = newEveryMethod(ctx.baseGraph)
  const calls = routeCalls(ctx.headGraph, options.methods ?? SAFE_METHODS, options.denyWords ?? []).filter((c) => !isNew(c))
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
  const steps = plan.run.map((s) => ({ ...toRequest(s.step), ...(s.step.service ? { service: s.step.service } : {}) }))
  // Handlers that serve every method last: one that goes down on NEAT's GET costs nothing before it.
  return [...calls.filter((c) => !c.everyMethod), ...steps, ...calls.filter((c) => c.everyMethod)]
}

/**
 * Send the traffic and give the batch processors time to flush: once at the end, and once before the
 * handlers that serve every method, since one that takes the app down would lose the spans still waiting.
 */
async function sendAndFlush(requests: readonly TrafficRequest[], options: ReconOracleOptions, send: (list: TrafficRequest[]) => Promise<unknown>): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const chosen = requests.filter((r) => r.everyMethod)
  await send(requests.filter((r) => !r.everyMethod))
  await sleep(FLUSH_MS)
  if (chosen.length === 0) return
  await send(chosen)
  await sleep(FLUSH_MS)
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
    boot = await bootCompose({ exec, checkout: dir, services: plan.services, network, attach: { dockerfile: attachDockerfile, env: otlpEnv } })
    const root = composeRootService(plan.services)
    const target = boot.services.find((s) => s.name === root.name)
    if (!target || target.state !== 'ready' || target.port === undefined) {
      const state = target && target.state !== 'ready' ? target.state : undefined
      // A state says whose; with none, a root the boot never started is NEAT's, and one with no port to reach is the repo's.
      const reason = state ? STATE_REASON[state] : !target ? 'sandbox-unavailable' : 'no-runtime-plan'
      // NEAT's own layer for it didn't build: said in the single app's words (neat#2448).
      const detail = state === 'layer-failed' ? `the ${which} root service ${root.name} is not ready: ${LAYER_FAILED}`
        : state === 'outside-repo' ? notReadyText(`the ${which} root service ${root.name}`, state) : `the ${which} root service ${root.name} is not ready`
      return { ok: false, result: { status: 'unknown', reason, detail } }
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
    await sendAndFlush(requests, options, async (list) => {
      for (const { service, everyMethod: _everyMethod, ...request } of list) {
        const send = senderFor(service ?? root.name)
        if (send) await send(request)
      }
    })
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
    return { image: tag, env: otlpEnv(service), teardown: async () => { await stopSink(); await removeBuild(x, tag, id) } }
  }
  const ran = await withSandboxedApp(dir, { exec, limits, installScripts: options.installScripts, beforeStart }, async (app) => {
    await sendAndFlush(requests, options, async (list) => {
      if (list.length > 0) await sendAll(app, list.map(({ service: _service, everyMethod: _everyMethod, ...r }) => r))
    })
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

const ORACLES = ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const
type OracleName = (typeof ORACLES)[number]

/** Why the three were left out of a run whose only routes serve every method. */
export const NO_TRAFFIC = "Recon's checks had no traffic to look at: the only routes NEAT could call serve every method, and nobody declared a GET for them. The routes check called them."

/** Both sides booted, the traffic sent, and the three oracles judged (recon-connectors waits on the stub). */
export async function runReconOracles(ctx: GateContext, options: ReconOracleOptions = {}): Promise<Record<OracleName, GateProviderResult>> {
  const all = (r: Omit<GateProviderResult, 'name'>) =>
    Object.fromEntries(ORACLES.map((name) => [name, { ...r, name }])) as Record<OracleName, GateProviderResult>
  const traffic = await oracleTraffic(ctx, options)
  if (!Array.isArray(traffic)) return all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/qa.json: ${traffic.malformed}` })
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-'))
  try {
    // Base first, then head: each side its own boot, network and sink, fresh (recon-oracles.md section 2).
    const base = await runSide(ctx, 'base', traffic, options, work)
    if (!base.ok) return all(base.result)
    const head = await runSide(ctx, 'head', traffic, options, work)
    if (!head.ok) return all(head.result)
    const unattached = [...new Set([base.unattached, head.unattached].filter((s): s is string => s !== null))]
    const note = unattached.length > 0 ? { note: `unattached, so its calls are missing from the run graph: ${unattached.join(', ')}` } : null
    // Only a result with no coverage note gets this one, so it never meets an empty pass's note.
    const withNote = (r: GateProviderResult): GateProviderResult => (note && !r.coverage ? ({ ...r, coverage: note } as GateProviderResult) : r)
    return {
      'recon-errors': withNote(reconErrors(base.side, head.side)),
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
 * section, and in the run only when there is declared traffic to send (recon-oracles.md section 3).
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
    if (!Array.isArray(t) || t.some((r) => !r.everyMethod)) return true
    // Handlers that serve every method don't bring these checks in on their own. Base's declared GETs
    // do, so a change can't drop the checks by turning its routes into such handlers.
    return t.length > 0 && routeCalls(ctx.baseGraph, options.methods ?? SAFE_METHODS, options.denyWords ?? []).some((c) => !c.everyMethod)
  }
  const note = async (ctx: GateContext): Promise<string | null> =>
    routeCalls(ctx.headGraph, options.methods ?? SAFE_METHODS, options.denyWords ?? []).length > 0 && !(await applies(ctx)) ? NO_TRAFFIC : null
  return ORACLES.map((name) => ({
    name,
    required: true,
    section: 'sandbox' as const,
    applies,
    // One note for the three.
    ...(name === ORACLES[0] ? { note } : {}),
    run: async (ctx: GateContext) => (await shared(ctx))[name],
  }))
}
