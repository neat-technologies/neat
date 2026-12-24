import { expandWorkspaceGlobs } from '../extract/services.js'
import { monorepoGlobs } from './test-scope.js'
import { neatFetchFlags } from './runtime.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, Provenance, serviceId, type GraphEdge, type GraphNode, type QaStep } from '@neat.is/types'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { isRuntimeEdgeIn } from '../runtime-env.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppRequest, type BeforeStart } from './app.js'
import { buildImage, createInternalNetwork, DEFAULT_LIMITS, removeBuild, removeContainer, removeNetwork, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { findComposeFile, readComposeServices } from '../extract/shared.js'
import { resolveServiceId } from '../ingest/service.js'
import { bootCompose, type BootedService, type ServiceState } from './compose-boot.js'
import { composeRootService, planComposeBoot } from './compose-plan.js'
import { driverSend } from './compose-run.js'
import { planQaSteps } from './flow-steps.js'
import { readQaConfig } from './qa-config.js'
import { RECON_ENV, buildScratchGraph, readSinkBodies, type ScratchSide } from './recon-scratch.js'
import { RECON_ORACLES, reconConnectors, reconDivergences, reconErrors, reconObservedBreaks, type ConnectorSide, type StubCall } from './recon-oracles.js'
import { routeCalls, SAFE_METHODS } from './routes-provider.js'
import { readSink, SINK_ALIAS, SINK_PORT, startSink } from './sink.js'
import { toRequest } from './steps-provider.js'
import { buildTrustLayer, readStubLog, startStub } from './stub-container.js'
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
 * The OTLP variables a planned, attached service gets (recon-oracles.md section 2). With
 * `ownPreload`, the app's own start already loads otel-node, so the sandbox adds no preload of its
 * own: a second copy of the ESM loader hook stops the app at boot.
 */
export function otlpEnv(serviceName: string | null, opts: { ownPreload?: boolean } = {}): Record<string, string> {
  return {
    // --import, not --require: it installs the ESM loader hook, so an ES-module app's own imports are
    // traced too; a CommonJS app gets the same spans either way (recon-oracles.md, neat#2397).
    ...(opts.ownPreload ? {} : { NODE_OPTIONS: `--import ${OTEL_PREFIX}/node_modules/@neat.is/otel-node/register.mjs` }),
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

/**
 * Whether the sandbox must add no preload of its own (recon-oracles.md, "An app that carries its own
 * preload"): the command the app runs or its NODE_OPTIONS names NEAT's register module, or ANY script in
 * its package.json does. Following one script into another misses real starts (`npm start`, a chained
 * `npm run build && npm run start:prod`, `NODE_ENV=... npm run ...`), and a second loader hook stops an
 * ES-module app at boot. So any script counts. If the start that runs doesn't use that script, the side
 * has no spans and is unknown, with `scripts` naming why; it is never a crash, and never a pass.
 */
export async function ownPreloadOf(dir: string, start: { command?: readonly string[]; env?: Readonly<Record<string, string>> } = {}): Promise<{ carries: boolean; scripts: string[] }> {
  const named = async (pkgDir: string, prefix: string): Promise<string[]> => {
    const pkg = await fs.readFile(path.join(pkgDir, 'package.json'), 'utf8').then((t) => JSON.parse(t) as { scripts?: Record<string, unknown> }).catch(() => null)
    return Object.entries(pkg?.scripts ?? {})
      .filter(([, v]) => typeof v === 'string' && OWN_PRELOAD.test(v))
      .map(([k]) => `${prefix}${k}`)
  }
  // A workspace root's start runs a member's (`pnpm --filter api start`, `npm run start -w api`,
  // `turbo run start`), and `neat init` writes the preload into the member's scripts, so every member
  // counts too, named `<dir>:<script>`.
  const globs = await monorepoGlobs(dir)
  const members = globs ? await expandWorkspaceGlobs(dir, globs.filter((g) => !g.startsWith('!'))) : []
  const scripts = [
    ...(await named(dir, '')),
    ...(await Promise.all(members.map((m) => named(m, `${path.relative(dir, m).split(path.sep).join('/')}:`)))).flat(),
  ].sort()
  const inStart = OWN_PRELOAD.test(start.env?.['NODE_OPTIONS'] ?? '') || OWN_PRELOAD.test((start.command ?? []).join(' '))
  return { carries: inStart || scripts.length > 0, scripts: inStart ? [] : scripts }
}

/** Whether the sandbox adds no preload of its own to this start (ownPreloadOf, as a yes or no). */
export async function startCarriesPreload(dir: string, start: { command?: readonly string[]; env?: Readonly<Record<string, string>> } = {}): Promise<boolean> {
  return (await ownPreloadOf(dir, start)).carries
}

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
  const calls = routeCalls(ctx.headGraph, options.methods ?? SAFE_METHODS, options.denyWords ?? [])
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

const STATE_REASON: Record<Exclude<ServiceState, 'ready'>, 'build-failed' | 'repo-timeout' | 'service-exited'> = {
  'build-failed': 'build-failed',
  'repo-timeout': 'repo-timeout',
  'service-exited': 'service-exited',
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
 * service, then the sink read back. Services NEAT didn't plan run unattached.
 */
async function runComposeSide(
  ctx: GateContext,
  which: 'base' | 'head',
  composeFile: string,
  requests: TrafficRequest[],
  stubPlan: StubPlan,
  options: ReconOracleOptions,
  work: string,
): Promise<SideRun> {
  const exec = options.exec ?? spawnExec
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
  const extracted = which === 'base' ? ctx.baseGraph : ctx.headGraph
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
    if (!sinkName) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's sink could not be started` } }
    if (withStub) {
      // Before any service, so a call one makes while booting reaches it.
      const scratch = path.join(work, `stub-${which}`)
      await fs.mkdir(scratch, { recursive: true })
      stub = await startStub(exec, network, stubPlan, id, scratch, options.stubBase)
      if (!stub) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's stub could not be started` } }
    }
    boot = await bootCompose({ exec, checkout: dir, services: plan.services, network, ...(stub ? { caPath: stub.caPath } : {}), attach: { dockerfile: attachDockerfile, env: otlpEnv, ownPreload: startCarriesPreload } })
    const root = composeRootService(plan.services)
    const target = boot.services.find((s) => s.name === root.name)
    if (!target || target.state !== 'ready' || target.port === undefined) {
      const state = target && target.state !== 'ready' ? target.state : undefined
      // A state says whose; with none, a root the boot never started is NEAT's, and one with no port to reach is the repo's.
      const reason = state ? STATE_REASON[state] : !target ? 'sandbox-unavailable' : 'no-runtime-plan'
      return { ok: false, result: { status: 'unknown', reason, detail: `the ${which} root service ${root.name} is not ready` } }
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
    const side = await buildScratchGraph({
      extracted,
      bodies: readSinkBodies(read.text).bodies,
      truncated: read.truncated,
      scanPath: dir,
      errorsPath: path.join(work, `${which}-errors.ndjson`),
    })
    const unattached = boot.services.filter((s) => !s.attached).map((s) => s.name)
    // The root service's own preload, when it came from a script alone, for a side with no spans.
    const rootOwn = 'build' in root.source
      ? await ownPreloadOf(path.resolve(dir, root.source.build.context), { ...(root.entrypoint || root.command ? { command: [...(root.entrypoint ?? []), ...(root.command ?? [])] } : {}), env: root.env })
      : { carries: false, scripts: [] }
    return { ok: true, side: rootOwn.scripts.length > 0 ? { ...side, preloadScripts: rootOwn.scripts } : side, unattached: unattached.length > 0 ? unattached.join(', ') : null, stub: calls }
  } finally {
    await boot?.teardown()
    if (sinkName) await removeContainer(exec, sinkName)
    // By this side's label as well as by name, so a stub that built and never started goes too.
    if (withStub) await removeBuild(exec, `neat-stub-${id}`, id)
    await removeNetwork(exec, network)
  }
}

async function runSide(ctx: GateContext, which: 'base' | 'head', requests: TrafficRequest[], stubPlan: StubPlan, options: ReconOracleOptions, work: string): Promise<SideRun> {
  const compose = await findComposeFile(which === 'base' ? ctx.baseDir : ctx.headDir)
  if (compose) return runComposeSide(ctx, which, compose, requests, stubPlan, options, work)
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
  const extracted = which === 'base' ? ctx.baseGraph : ctx.headGraph
  const service = rootServiceName(extracted)
  let sinkName: string | null = null
  let stubName: string | null = null
  let unattached: string | null = null
  const qaApp = await readQaConfig(dir).catch(() => null)
  const appConfig = qaApp && qaApp.ok ? (qaApp.config.app ?? {}) : {}
  const own = await ownPreloadOf(dir, { ...(appConfig.start ? { command: [appConfig.start] } : {}), ...(appConfig.env ? { env: appConfig.env } : {}) })
  const ownPreload = own.carries
  const beforeStart: BeforeStart = async ({ exec: x, network, image, id, scratch, planned, hold }) => {
    sinkName = await startSink(x, network, id)
    if (!sinkName) return null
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
        return null
      }
      stubName = stub.name
      caPath = stub.caPath
    }
    let run = image
    let env: Record<string, string> | undefined
    if (planned === 'node' && ownPreload) {
      // The app's own start already loads otel-node (what `neat init` writes): no layer and no second
      // preload, only where to send the spans.
      env = otlpEnv(service, { ownPreload: true })
    } else if (planned === 'node') {
      const layer = path.join(scratch, 'attach')
      await fs.mkdir(layer, { recursive: true })
      await fs.writeFile(path.join(layer, 'Dockerfile'), attachDockerfile(image))
      const tag = `${image}-otel`
      hold(tag)
      undo.push(async () => removeBuild(x, tag, id))
      const built = await buildImage(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id, timeoutMs: 600_000 })
      if (built.code !== 0) {
        await teardown()
        return null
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
        return null
      }
      run = tag
    }
    return { image: run, ...(env ? { env } : {}), teardown }
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const ran = await withSandboxedApp(dir, { exec, limits, installScripts: options.installScripts, beforeStart }, async (app) => {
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
  const side = await buildScratchGraph({
    extracted,
    bodies: readSinkBodies(sink.text).bodies,
    truncated: sink.truncated,
    scanPath: dir,
    errorsPath: path.join(work, `${which}-errors.ndjson`),
  })
  return { ok: true, side: own.scripts.length > 0 ? { ...side, preloadScripts: own.scripts } : side, unattached, stub }
}

type OracleName = (typeof RECON_ORACLES)[number]

/** Both sides booted, the traffic sent, and the four oracles judged. */
export async function runReconOracles(ctx: GateContext, options: ReconOracleOptions = {}): Promise<Record<OracleName, GateProviderResult>> {
  const all = (r: Omit<GateProviderResult, 'name'>) =>
    Object.fromEntries(RECON_ORACLES.map((name) => [name, { ...r, name }])) as Record<OracleName, GateProviderResult>
  const traffic = await oracleTraffic(ctx, options)
  if (!Array.isArray(traffic)) return all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/qa.json: ${traffic.malformed}` })
  // One stub plan for both sides (recon-oracles.md section 2), so the logs differ only by the change.
  const fixtures = await readStubFixtures(ctx.baseDir, ctx.headDir)
  if (!fixtures.ok) return all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/stubs.json: ${fixtures.reason}` })
  const booted = [...(await bootedAliases(ctx.baseDir)), ...(await bootedAliases(ctx.headDir))]
  const stubPlan = planRunStub({ baseGraph: ctx.baseGraph, headGraph: ctx.headGraph, ...(ctx.liveGraph ? { liveGraph: ctx.liveGraph } : {}), aliases: booted, fixtures: fixtures.fixtures })
  if (!stubPlan.ok) return all({ status: 'unknown', reason: 'no-runtime-plan', detail: `.neat/stubs.json: ${stubPlan.reason}` })
  const plan = stubPlan.plan
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-'))
  try {
    // Base first, then head: each side its own boot, network and sink, fresh (recon-oracles.md section 2).
    const base = await runSide(ctx, 'base', traffic, plan, options, work)
    if (!base.ok) return all(base.result)
    const head = await runSide(ctx, 'head', traffic, plan, options, work)
    if (!head.ok) return all(head.result)
    const unattached = [...new Set([base.unattached, head.unattached].filter((s): s is string => s !== null))]
    const note = unattached.length > 0 ? { note: `unattached, so its calls are missing from the run graph: ${unattached.join(', ')}` } : null
    const withNote = (r: GateProviderResult): GateProviderResult => (note && !r.coverage ? { ...r, coverage: note } : r)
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
          stubbedPeers: stubbedPeers([base.side.graph, head.side.graph, ...(ctx.liveGraph ? [ctx.liveGraph] : [])], plan),
        }),
      ),
      // An unattached service's calls to a host the stub didn't serve leave no trace, so its note joins this one's.
      'recon-connectors': note && connectors.coverage ? { ...connectors, coverage: { ...connectors.coverage, note: `${connectors.coverage.note}; ${note.note}` } } : connectors,
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

/**
 * The four oracle providers, sharing one run per gate context. Required, in the `sandbox`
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
  return RECON_ORACLES.map((name) => ({
    name,
    required: true,
    section: 'sandbox' as const,
    applies,
    run: async (ctx: GateContext) => (await shared(ctx))[name],
  }))
}
