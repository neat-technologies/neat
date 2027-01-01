import { neatFetchFlags } from './runtime.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, Provenance, serviceId, type GraphEdge, type GraphNode, type QaStep } from '@neat.is/types'
import { withNote, type GateConditionProvider, type GateContext, type GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { isRuntimeEdgeIn } from '../runtime-env.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppRequest, type BeforeStart } from './app.js'
import { buildImageRetryingFetch, createInternalNetwork, DEFAULT_LIMITS, removeBuild, removeContainer, removeNetwork, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { findComposeFile, readComposeServices } from '../extract/shared.js'
import { resolveServiceId } from '../ingest/service.js'
import { bootCompose, notReadyText, type BootedService, type ServiceState } from './compose-boot.js'
import { composeRootService, planComposeBoot } from './compose-plan.js'
import { COMPOSE_OUTSIDE_REPO, driverSend } from './compose-run.js'
import { leavesRepository } from './context.js'
import { planQaSteps } from './flow-steps.js'
import { namesAppStart, namesCompose, readAppConfig, readQaConfig } from './qa-config.js'
import { RECON_ENV, buildScratchGraph, readSinkBodies, type ScratchSide } from './recon-scratch.js'
import { RECON_ORACLES, hasNewErrors, reconConnectors, reconDivergences, reconErrors, reconObservedBreaks, settleErrors, type ConnectorSide, type StubCall } from './recon-oracles.js'
import { routeCalls, SAFE_METHODS } from './routes-provider.js'
import { readSink, SINK_ALIAS, SINK_PORT, startSink } from './sink.js'
import { toRequest } from './steps-provider.js'
import { STUB_LIMITS, buildTrustLayer, readStubLog, startStub } from './stub-container.js'
import { externalHostOf, planRunStub, serviceIds, type StubPlan } from './stub-plan.js'
import { readStubFixtures } from './stubs.js'

// Recon's oracles in a real `neat gate --sandbox` (recon-oracles.md sections 1 to 3, neat#1982
// D1b). Each side boots on its own internal network beside its own neat-sink. A planned Node
// image gets @neat.is/otel-node in a layer built FROM it (the build is the only phase with
// network) and the OTLP variables. A repo Dockerfile, and a planned Python image until neat-otel's
// attach is wired, run unattached and are named in the coverage note. The same traffic goes to
// both sides: the routes check's calls on head's graph, then the QA steps planQaSteps runs. Two
// seconds after the last request the sink is read back, and each side's scratch graph is built.
// When the graphs or the fixtures name an external host, each side also gets its own stub
// (sandbox-qa.md section 8, neat#2140): no vendor is ever called, and recon-connectors compares
// the two stub logs.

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
  /** An image with openssl for the stub's build, on a machine whose builds can't reach apt. The gate never sets it. */
  stubBase?: string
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

// The two parts the sandbox starts beside every Node app, each with its own words when it fails (neat#2448):
// one shared sentence hid which one it was. Both are NEAT's side.
export const RECEIVER_FAILED = 'the trace receiver could not be started'
export const LAYER_FAILED = 'the tracing layer could not be built'
// The stub's two parts, beside them when the run has outbound hosts.
const STUB_FAILED = 'the stub for outbound hosts could not be started'
const TRUST_FAILED = "the layer that trusts the stub's certificate could not be built"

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
  // Not a handler that serves every method: an error to NEAT's GET would hide the same error on a declared route, since errors are keyed by service or file.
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
  | { ok: true; side: ScratchSide; unattached: string | null; stub: ConnectorSide }
  | { ok: false; result: Omit<GateProviderResult, 'name'> }

/** What one boot of a side sent back: its spans, its stub's log, the starts that could load otel-node, and the services that ran unattached. */
type Spans = { ok: true; text: string; truncated: boolean; starts: string[]; unattached: string[]; stub: ConnectorSide } | Extract<SideRun, { ok: false }>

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

/** A side of a run that needed no stub: nothing was called through one. */
const NO_STUB: ConnectorSide = { calls: [], truncated: false }

/** What a Host header naming no host of the plan reads as: the app wrote it, so it never reaches a verdict. */
const OTHER_HOST = 'a host the stub was not asked to serve'

/** The stub's log as `recon-connectors` reads it: host, method and caller only, no path. Null when it can't be read. */
async function readConnectorSide(exec: Exec, stub: string, plan: StubPlan, callerOf: (from: string | undefined) => StubCall['caller']): Promise<ConnectorSide | null> {
  const log = await readStubLog(exec, stub)
  const served = new Set(plan.hosts.map((h) => h.host))
  return log && { calls: log.rows.map((r) => ({ host: served.has(r.host) ? r.host : OTHER_HOST, method: r.method, caller: callerOf(r.from) })), truncated: log.truncated }
}

/**
 * Who a stub-log address was, on a compose topology: the booted container holding it, matched to
 * head's graph by compose name or alias. A container that exited has no address left, so its calls
 * read as `unknown`.
 */
async function composeCallers(
  exec: Exec,
  booted: readonly BootedService[],
  aliases: ReadonlyMap<string, readonly string[]>,
  headGraph: NeatGraph,
): Promise<(from: string | undefined) => StubCall['caller']> {
  const byAddress = new Map<string, StubCall['caller']>()
  for (const s of booted) {
    if (!s.container) continue
    const r = await exec('docker', ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', s.container], { timeoutMs: 30_000 })
    if (r.code !== 0) continue
    const node = [s.name, ...(aliases.get(s.name) ?? [])].map((n) => resolveServiceId(headGraph, n, RECON_ENV)).find((n) => n !== null)
    for (const address of r.stdout.trim().split(/\s+/)) if (address) byAddress.set(address, node ? { service: node } : 'none')
  }
  return (from) => (from !== undefined ? byAddress.get(from) : undefined) ?? 'unknown'
}

/** The names a side's booted services answer to: none for one app, the compose names and aliases otherwise. */
async function bootedAliases(dir: string): Promise<string[]> {
  const compose = await findComposeFile(dir)
  if (!compose) return []
  const services = await readComposeServices(compose).catch(() => null)
  const plan = services && planComposeBoot({ services })
  return plan?.ok ? plan.services.flatMap((s) => s.aliases) : []
}

/** The external hosts a side's spans show it called. `localhost` and loopback are the app itself. */
function calledHosts(graph: NeatGraph): string[] {
  const hosts = new Set<string>()
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    const host = e.provenance === Provenance.OBSERVED && isRuntimeEdgeIn(e, RECON_ENV) ? externalHostOf(e.target) : null
    if (host !== null && host !== 'localhost' && !host.startsWith('127.') && host !== '::1') hosts.add(host)
  })
  return [...hosts]
}

/** The graph nodes the stub answered for, in every graph a peer could be named in. */
export function stubbedPeers(graphs: readonly NeatGraph[], plan: StubPlan): Set<string> {
  const served = new Set(plan.hosts.map((h) => h.host))
  const peers = new Set<string>()
  for (const g of graphs) {
    g.forEachNode((id) => {
      const host = externalHostOf(id)
      if (host !== null && served.has(host)) peers.add(id)
    })
  }
  return peers
}

/**
 * One side on a compose topology (sandbox-qa.md section 7): a fresh network and sink, the
 * services booted beside it with planned Node services attached, the traffic sent to the root
 * service, then the sink read back. Services NEAT didn't plan run unattached. With `namedOnly`
 * every request names its service, so the root doesn't have to be ready (neat#2548).
 */
async function runComposeSide(
  ctx: GateContext,
  which: 'base' | 'head',
  composeFile: string,
  requests: TrafficRequest[],
  stubPlan: StubPlan,
  options: ReconOracleOptions,
  work: string,
  namedOnly: boolean,
): Promise<Spans> {
  const exec = options.exec ?? spawnExec
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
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
  const withStub = stubPlan.hosts.length > 0
  let stub: Awaited<ReturnType<typeof startStub>> = null
  let boot: Awaited<ReturnType<typeof bootCompose>> | null = null
  try {
    sinkName = await startSink(exec, network, id)
    if (!sinkName) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's ${RECEIVER_FAILED.replace(/^the /, '')}` } }
    if (withStub) {
      // Before any service, so a call one makes while booting reaches it.
      const scratch = path.join(work, `stub-${which}`)
      await fs.mkdir(scratch, { recursive: true })
      stub = await startStub(exec, network, stubPlan, id, scratch, options.stubBase)
      if (!stub) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's stub could not be started` } }
    }
    boot = await bootCompose({ exec, checkout: dir, services: plan.services, network, ...(stub ? { caPath: stub.caPath } : {}), attach: { dockerfile: attachDockerfile, env: otlpEnv, folder: OTEL_PREFIX } })
    const root = composeRootService(plan.services)
    const target = boot.services.find((s) => s.name === root.name)
    if (!namedOnly && (!target || target.state !== 'ready' || target.port === undefined)) {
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
    const aliases = new Map(plan.services.map((s) => [s.name, s.aliases]))
    const calls = stub ? await readConnectorSide(exec, stub.name, stubPlan, await composeCallers(exec, boot.services, aliases, ctx.headGraph)) : NO_STUB
    if (!calls) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} stub's log could not be read` } }
    const read = await readSink(exec, sinkName, work)
    if (!read) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's sink could not be read` } }
    const unattached = boot.services.filter((s) => !s.attached).map((s) => s.name)
    // Every planned service's start and NODE_OPTIONS, as compose runs them, besides the checkout's manifests.
    const starts = plan.services.flatMap((s) => [[...(s.entrypoint ?? []), ...(s.command ?? [])].join(' '), s.env['NODE_OPTIONS'] ?? ''])
    return { ok: true, ...read, starts, unattached, stub: calls }
  } finally {
    await boot?.teardown()
    if (sinkName) await removeContainer(exec, sinkName)
    // By this side's label as well as by name, so a stub that built and never started goes too.
    if (withStub) await removeBuild(exec, `neat-stub-${id}`, id)
    await removeNetwork(exec, network)
  }
}

async function runSide(ctx: GateContext, which: 'base' | 'head', requests: TrafficRequest[], stubPlan: StubPlan, options: ReconOracleOptions, work: string): Promise<SideRun> {
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
  const compose = await findComposeFile(dir)
  const appStart = await namesAppStart(ctx.baseDir)
  // Base's `app.start` takes what names no compose service, and the services only what names them (neat#2548).
  const onCompose = compose ? requests.filter((r) => !appStart || namesCompose(r)) : []
  const parts: Spans[] = []
  if (!compose || appStart) {
    // The app is booted even with nothing to send it, as today: what it does at start is judged too.
    const app = await runAppSide(ctx, which, requests.filter((r) => !onCompose.includes(r)), stubPlan, options, work)
    if (!app.ok) return app
    parts.push(app)
  }
  if (compose && (!appStart || onCompose.length > 0)) {
    const services = await runComposeSide(ctx, which, compose, onCompose, stubPlan, options, work, appStart)
    if (!services.ok) return services
    parts.push(services)
  }
  const ran = parts.filter((p) => p.ok)
  const side = await buildScratchGraph({
    extracted: which === 'base' ? ctx.baseGraph : ctx.headGraph,
    bodies: ran.flatMap((p) => readSinkBodies(p.text).bodies),
    truncated: ran.some((p) => p.truncated),
    scanPath: dir,
    errorsPath: path.join(work, `${which}-errors.ndjson`),
  })
  const unattached = [...new Set(ran.flatMap((p) => p.unattached))]
  return { ok: true, side: { ...side, ownOtelNode: await declaresOtelNode(dir, ran.flatMap((p) => p.starts)) }, unattached: unattached.length > 0 ? unattached.join(', ') : null, stub: { calls: ran.flatMap((p) => p.stub.calls), truncated: ran.some((p) => p.stub.truncated) } }
}

/** One side as one app (sandbox-qa.md section 3), beside its own sink. */
async function runAppSide(ctx: GateContext, which: 'base' | 'head', requests: TrafficRequest[], stubPlan: StubPlan, options: ReconOracleOptions, work: string): Promise<Spans> {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
  const extracted = which === 'base' ? ctx.baseGraph : ctx.headGraph
  const service = rootServiceName(extracted)
  let sinkName: string | null = null
  let stubName: string | null = null
  let unattached: string | null = null
  const qaApp = await readAppConfig(dir, ctx.baseDir).catch(() => null)
  const appConfig = qaApp?.ok ? qaApp.app : {}
  const beforeStart: BeforeStart = async ({ exec: x, network, image, id, scratch, planned, hold }) => {
    sinkName = await startSink(x, network, id)
    if (!sinkName) return { failed: RECEIVER_FAILED }
    // Everything started or built here, the last first. A boot that stops part way drops it all.
    const undo: Array<() => Promise<void>> = [async () => removeContainer(x, sinkName!)]
    const teardown = async () => {
      for (const u of undo.reverse()) await u()
    }
    let caPath: string | null = null
    if (stubPlan.hosts.length > 0) {
      hold(`neat-stub-${id}`)
      undo.push(async () => removeBuild(x, `neat-stub-${id}`, id))
      const stub = await startStub(x, network, stubPlan, id, scratch, options.stubBase)
      if (!stub) {
        await teardown()
        return { failed: STUB_FAILED }
      }
      stubName = stub.name
      caPath = stub.caPath
    }
    let run = image
    let env: Record<string, string> | undefined
    if (planned === 'node') {
      const layer = path.join(scratch, 'attach')
      await fs.mkdir(layer, { recursive: true })
      await fs.writeFile(path.join(layer, 'Dockerfile'), attachDockerfile(image))
      const tag = `${image}-otel`
      hold(tag)
      undo.push(async () => removeBuild(x, tag, id))
      const built = await buildImageRetryingFetch(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id, timeoutMs: 600_000 })
      if (built.code !== 0) {
        await teardown()
        return { failed: LAYER_FAILED }
      }
      run = tag
      env = otlpEnv(service)
    } else unattached = service ?? which
    if (caPath) {
      const tag = `${image}-trust`
      hold(tag)
      undo.push(async () => removeBuild(x, tag, id))
      if (!(await buildTrustLayer(x, { image: run, caPath, dir: path.join(scratch, 'trust'), tag, id }))) {
        await teardown()
        return { failed: TRUST_FAILED }
      }
      run = tag
    }
    return { image: run, ...(env ? { env, folder: OTEL_PREFIX } : {}), teardown }
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  // The stub and the sink are both up beside the app, each with the stub's memory.
  const ran = await withSandboxedApp(dir, { exec, limits, installScripts: options.installScripts, configDir: ctx.baseDir, beforeStart, besideMb: 2 * STUB_LIMITS.memoryMb }, async (app) => {
    if (requests.length > 0) await sendAll(app, requests.map(({ service: _service, ...r }) => r))
    await sleep(FLUSH_MS)
    // The one app made every call; with no service to name it by, who called can't be told.
    const caller: StubCall['caller'] = service === null ? 'unknown' : ctx.headGraph.hasNode(serviceId(service)) ? { service: serviceId(service) } : 'none'
    const stub = stubName ? await readConnectorSide(exec, stubName, stubPlan, () => caller) : NO_STUB
    return { stub, sink: await readSink(exec, sinkName!, work) }
  })
  if (!ran.ok) {
    return { ok: false, result: { status: 'unknown', reason: bootFailureReason(ran.failure), detail: `the ${which} app could not be booted in the sandbox: ${ran.detail}` } }
  }
  const { stub, sink } = ran.value
  if (!stub) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} stub's log could not be read` } }
  if (!sink) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's sink could not be read` } }
  const starts = [appConfig.start ?? '', appConfig.env?.['NODE_OPTIONS'] ?? '']
  return { ok: true, ...sink, starts, unattached: unattached ? [unattached] : [], stub }
}

type OracleName = (typeof RECON_ORACLES)[number]

/** Both sides' first run, kept for the second one `recon-errors` may ask for. */
interface OracleRun {
  results: Record<OracleName, GateProviderResult>
  sides?: { traffic: TrafficRequest[]; stubPlan: StubPlan; base: ScratchSide; head: ScratchSide; tookMs: number; note: string | null }
}

/** Both sides booted, the traffic sent, and the four oracles judged. */
export async function runReconOracles(ctx: GateContext, options: ReconOracleOptions = {}): Promise<Record<OracleName, GateProviderResult>> {
  return (await runOracles(ctx, options)).results
}

async function runOracles(ctx: GateContext, options: ReconOracleOptions): Promise<OracleRun> {
  const all = (r: Omit<GateProviderResult, 'name'>) =>
    Object.fromEntries(RECON_ORACLES.map((name) => [name, { ...r, name }])) as Record<OracleName, GateProviderResult>
  const traffic = await oracleTraffic(ctx, options)
  if (!Array.isArray(traffic)) return { results: all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/qa.json: ${traffic.malformed}` }) }
  // One stub plan for both sides (recon-oracles.md section 2), so the logs differ only by the change.
  const fixtures = await readStubFixtures(ctx.baseDir, ctx.headDir)
  if (!fixtures.ok) return { results: all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/stubs.json: ${fixtures.reason}` }) }
  const booted = [...(await bootedAliases(ctx.baseDir)), ...(await bootedAliases(ctx.headDir))]
  const stubPlan = planRunStub({ baseGraph: ctx.baseGraph, headGraph: ctx.headGraph, ...(ctx.liveGraph ? { liveGraph: ctx.liveGraph } : {}), aliases: booted, fixtures: fixtures.fixtures })
  if (!stubPlan.ok) return { results: all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/stubs.json: ${stubPlan.reason}` }) }
  const plan = stubPlan.plan
  const startedAt = Date.now()
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-'))
  try {
    // Base first, then head: each side its own boot, network and sink, fresh (recon-oracles.md section 2).
    const base = await runSide(ctx, 'base', traffic, plan, options, work)
    if (!base.ok) return { results: all(base.result) }
    const head = await runSide(ctx, 'head', traffic, plan, options, work)
    if (!head.ok) return { results: all(head.result) }
    const unattached = [...new Set([base.unattached, head.unattached].filter((s): s is string => s !== null))]
    const note = unattached.length > 0 ? `unattached, so its calls are missing from the run graph: ${unattached.join(', ')}` : null
    // What the runs called that the stub didn't answer for: said on recon-connectors, never passed over.
    const answered = new Set([...plan.hosts.map((h) => h.host), ...booted.map((a) => a.toLowerCase())])
    const unserved = [...plan.unservable, ...calledHosts(base.side.graph), ...calledHosts(head.side.graph)].filter((h) => !answered.has(h))
    const connectors = reconConnectors({
      base: base.stub,
      head: head.stub,
      headExtracted: ctx.headGraph,
      headServices: serviceIds(ctx.headGraph),
      hosts: { served: plan.hosts.length, unserved },
    })
    const results = {
      'recon-errors': sayUnattached(reconErrors(base.side, head.side), note),
      'recon-divergences': sayUnattached(reconDivergences(base.side, head.side), note),
      'recon-observed-breaks': sayUnattached(
        reconObservedBreaks({
          ...(ctx.liveGraph ? { production: ctx.liveGraph } : {}),
          baseExtracted: ctx.baseGraph,
          headExtracted: ctx.headGraph,
          base: base.side,
          head: head.side,
          stubbedPeers: stubbedPeers([base.side.graph, head.side.graph, ...(ctx.liveGraph ? [ctx.liveGraph] : [])], plan),
        }),
        note,
      ),
      // An unattached service's calls to a host the stub didn't serve leave no trace, so its note joins this one's.
      'recon-connectors': note && connectors.coverage ? ({ ...connectors, coverage: { ...connectors.coverage, note: `${connectors.coverage.note}; ${note}` } } as GateProviderResult) : connectors,
    }
    return { results, sides: { traffic, stubPlan: plan, base: base.side, head: head.side, tookMs: Date.now() - startedAt, note } }
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

/** Beside a note of the result's own, joined to it; never on a pass that checked nothing. */
function sayUnattached(r: GateProviderResult, note: string | null): GateProviderResult {
  if (note === null || r.coverage?.empty) return r
  return r.coverage ? withNote(r, note) : ({ ...r, coverage: { note } } as GateProviderResult)
}

/**
 * `recon-errors`' second run (sandbox-qa.md section 5, Flakes; neat#2543), asked once every check has answered:
 * head again, then base, each its own boot and sink. Null when the first answer stands.
 */
async function errorsAgain(ctx: GateContext, options: ReconOracleOptions, run: OracleRun, first: GateProviderResult, leftMs: number): Promise<GateProviderResult | null> {
  const { sides } = run
  if (!sides || run.results['recon-errors'].status === 'unknown' || !hasNewErrors(sides.base, sides.head)) return null
  const failed = first.status === 'fail'
  // An error only the route tells apart was no fail to begin with, so what stops the second run leaves it said.
  const stopped = (r: Pick<GateProviderResult, 'reason'>, why: string): GateProviderResult | null =>
    failed ? sayUnattached({ name: first.name, status: 'unknown', reason: r.reason, detail: `${first.detail}; ${why}`, evidence: first.evidence }, sides.note) : null
  if (leftMs < sides.tookMs * 1.1) return stopped({ reason: 'budget' }, 'the run had no time left to raise it a second time')
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-'))
  try {
    const head = await runSide(ctx, 'head', sides.traffic, sides.stubPlan, options, work)
    if (!head.ok) return stopped(head.result, `a second run was not made: ${head.result.detail}`)
    if (head.side.spans === 0 || head.side.truncated) return stopped({ reason: head.side.truncated ? 'sink-truncated' : 'no-run-spans' }, "a second run of head could not be read")
    const settle = (base: ScratchSide): GateProviderResult | null => {
      const r = settleErrors(first, [sides.base, base], [sides.head, head.side])
      return r && sayUnattached(r, sides.note)
    }
    // Nothing came again on head, so base has nothing to say.
    const once = settle(sides.base)
    if (once?.status !== 'fail') return once
    const base = await runSide(ctx, 'base', sides.traffic, sides.stubPlan, options, work)
    if (!base.ok) return stopped(base.result, `a second run of base was not made: ${base.result.detail}`)
    if (base.side.spans === 0 || base.side.truncated) return stopped({ reason: base.side.truncated ? 'sink-truncated' : 'no-run-spans' }, 'a second run of base could not be read')
    return settle(base.side)
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

/**
 * The four oracle providers, sharing one run per gate context. Required, in the `sandbox`
 * section, and in the run only when there is traffic to send (recon-oracles.md section 3).
 */
export function reconOracleProviders(options: ReconOracleOptions = {}): GateConditionProvider[] {
  const runs = new WeakMap<GateContext, Promise<OracleRun>>()
  const shared = (ctx: GateContext) => {
    let r = runs.get(ctx)
    if (!r) {
      r = runOracles(ctx, options)
      runs.set(ctx, r)
    }
    return r
  }
  const applies = async (ctx: GateContext): Promise<boolean> => {
    const t = await oracleTraffic(ctx, options)
    return !Array.isArray(t) || t.length > 0
  }
  return RECON_ORACLES.map((name) => ({
    name,
    required: true,
    section: 'sandbox' as const,
    applies,
    run: async (ctx: GateContext) => (await shared(ctx)).results[name],
    ...(name === 'recon-errors'
      ? {
          // Nothing ran a first time, so there is nothing to run again.
          last: async (ctx: GateContext, answer: GateProviderResult, leftMs: number) => {
            const first = runs.get(ctx)
            return first ? errorsAgain(ctx, options, await first, answer, leftMs) : null
          },
        }
      : {}),
  }))
}
