import { expandWorkspaceGlobs } from '../extract/services.js'
import { monorepoGlobs } from './test-scope.js'
import { neatFetchFlags } from './runtime.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, type GraphNode, type QaStep } from '@neat.is/types'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppRequest, type BeforeStart } from './app.js'
import { buildImage, createInternalNetwork, DEFAULT_LIMITS, removeBuild, removeContainer, removeNetwork, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { findComposeFile, readComposeServices } from '../extract/shared.js'
import { bootCompose, type ServiceState } from './compose-boot.js'
import { composeRootService, planComposeBoot } from './compose-plan.js'
import { driverSend } from './compose-run.js'
import { planQaSteps } from './flow-steps.js'
import { readQaConfig } from './qa-config.js'
import { RECON_ENV, buildScratchGraph, readSinkBodies, type ScratchSide } from './recon-scratch.js'
import { reconDivergences, reconErrors, reconObservedBreaks } from './recon-oracles.js'
import { routeCalls, SAFE_METHODS } from './routes-provider.js'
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

// The first otel-node whose register entries share one claim (sdk-install.md, One copy per process),
// as far as the attach layer is concerned: the sandbox's own copy beside the app's runs, answers and keeps
// its routes from this version on. Below it, an ES-module app's own `--import` registers a second loader
// hook after the sandbox's, and its framework spans (the routes) are lost (neat#2448).
export const SHARED_CLAIM_FROM = '0.13.12'

const semverParts = (v: string): number[] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
/** a < b for plain x.y.z versions; false when either doesn't parse. */
export function versionBelow(a: string, b: string): boolean {
  const x = semverParts(a)
  const y = semverParts(b)
  if (!x || !y) return false
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]!
  return false
}

const OTEL_NODE = '@neat.is/otel-node'

/**
 * The `@neat.is/otel-node` version the checkout's lockfile resolves for one package (`rel`, '' for the
 * root, else a workspace member's directory), from npm's or pnpm's lockfile, or Yarn's when it resolves
 * only one. Undefined when there is no lockfile, it can't be read or parsed, or it doesn't say for that
 * package: the sandbox then attaches (neat#2448).
 */
export async function lockedOtelNodeVersion(dir: string, rel: string): Promise<string | undefined> {
  const read = (f: string) => fs.readFile(path.join(dir, f), 'utf8').catch(() => null)
  const npm = await read('package-lock.json')
  if (npm !== null) {
    try {
      const pkgs = (JSON.parse(npm) as { packages?: Record<string, { version?: unknown; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> }> }).packages ?? {}
      const own = pkgs[rel ? `${rel}/node_modules/${OTEL_NODE}` : `node_modules/${OTEL_NODE}`]
      if (typeof own?.version === 'string') return own.version
      // A member's dependency hoisted to the root's node_modules, when the member declares it.
      const member = pkgs[rel]
      const hoisted = pkgs[`node_modules/${OTEL_NODE}`]
      if (rel && member && (member.dependencies?.[OTEL_NODE] !== undefined || member.devDependencies?.[OTEL_NODE] !== undefined) && typeof hoisted?.version === 'string') return hoisted.version
      return undefined
    } catch {
      return undefined
    }
  }
  const pnpm = await read('pnpm-lock.yaml')
  if (pnpm !== null) return pnpmImporterVersion(pnpm, rel || '.')
  const yarn = await read('yarn.lock')
  if (yarn !== null) {
    const versions = new Set([...yarn.matchAll(/^"?@neat\.is\/otel-node@[^\n]*:\n\s+version:? "?(\d+\.\d+\.\d+[^"\s]*)"?/gm)].map((m) => m[1]!))
    return versions.size === 1 ? [...versions][0] : undefined
  }
  return undefined
}

// pnpm's lockfile, `importers.<rel>.(dev)dependencies['@neat.is/otel-node']`: `version: x.y.z` (v9) or
// the value itself (v6), read by indentation without a YAML parser. A peer suffix `(…)` is dropped.
function pnpmImporterVersion(text: string, rel: string): string | undefined {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => /^importers:\s*$/.test(l))
  if (start < 0) return undefined
  const indent = (l: string) => l.length - l.trimStart().length
  const key = (l: string) => l.trim().replace(/:\s*.*$/, '').replace(/^['"]|['"]$/g, '')
  let i = start + 1
  // The importer's own block.
  for (; i < lines.length && (lines[i]!.trim() === '' || indent(lines[i]!) > 0); i++) if (indent(lines[i]!) === 2 && key(lines[i]!) === rel) break
  if (i >= lines.length || indent(lines[i]!) === 0) return undefined
  for (i++; i < lines.length && (lines[i]!.trim() === '' || indent(lines[i]!) > 2); i++) {
    const l = lines[i]!
    if (indent(l) !== 6 || key(l) !== OTEL_NODE) continue
    const inline = /:\s*['"]?(\d+\.\d+\.\d+[^'"\s(]*)/.exec(l.trim().slice(l.trim().indexOf(':')))
    if (inline) return inline[1]
    for (let j = i + 1; j < lines.length && indent(lines[j]!) > 6; j++) {
      const v = /^version:\s*['"]?(\d+\.\d+\.\d+[^'"\s(]*)/.exec(lines[j]!.trim())
      if (v) return v[1]
    }
    return undefined
  }
  return undefined
}

/**
 * Whether the sandbox must add no preload of its own (recon-oracles.md, "An app that carries its own
 * preload"). The sandbox attaches by default, also to an app whose start loads its own copy: from
 * SHARED_CLAIM_FROM on, the two copies share one claim, and the app boots, answers and exports each
 * request once with its routes (neat#2448). It skips only where that isn't so: NEAT's register module is
 * named (by the start command, its NODE_OPTIONS, or any script in the package.json or a workspace
 * member's), AND the checkout's lockfile resolves an otel-node below SHARED_CLAIM_FROM. `scripts` names
 * the scripts that carry it, for a side with no spans. A workspace whose members carry a current copy is
 * attached to whichever member the start runs, so a member that isn't traced is still judged.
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
  const rels = members.map((m) => path.relative(dir, m).split(path.sep).join('/'))
  const byPackage = [
    { rel: '', scripts: await named(dir, '') },
    ...(await Promise.all(members.map(async (m, i) => ({ rel: rels[i]!, scripts: await named(m, `${rels[i]}:`) })))),
  ]
  const inStart = OWN_PRELOAD.test(start.env?.['NODE_OPTIONS'] ?? '') || OWN_PRELOAD.test((start.command ?? []).join(' '))
  // The packages that name the preload: the root when its start does, and each whose script does.
  const matched = byPackage.filter((p) => p.scripts.length > 0 || (p.rel === '' && inStart))
  if (matched.length === 0) return { carries: false, scripts: [] }
  // Only a package's own copy, too old to share the claim, keeps the sandbox's off (neat#2448).
  const tooOld = async (rel: string) => {
    const v = await lockedOtelNodeVersion(dir, rel)
    return v !== undefined && versionBelow(v, SHARED_CLAIM_FROM)
  }
  const old: typeof matched = []
  for (const p of matched) if (await tooOld(p.rel)) old.push(p)
  if (old.length === 0) return { carries: false, scripts: [] }
  // The start that runs names it itself: no script to point at.
  return { carries: true, scripts: inStart ? [] : old.flatMap((p) => p.scripts).sort() }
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
  | { ok: true; side: ScratchSide; unattached: string | null }
  | { ok: false; result: Omit<GateProviderResult, 'name'> }

const STATE_REASON: Record<Exclude<ServiceState, 'ready'>, 'build-failed' | 'repo-timeout' | 'service-exited'> = {
  'build-failed': 'build-failed',
  'repo-timeout': 'repo-timeout',
  'service-exited': 'service-exited',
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
    if (!sinkName) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's sink could not be started` } }
    boot = await bootCompose({ exec, checkout: dir, services: plan.services, network, attach: { dockerfile: attachDockerfile, env: otlpEnv, ownPreload: startCarriesPreload } })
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
    return { ok: true, side: rootOwn.scripts.length > 0 ? { ...side, preloadScripts: rootOwn.scripts } : side, unattached: unattached.length > 0 ? unattached.join(', ') : null }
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
  const own = await ownPreloadOf(dir, { ...(appConfig.start ? { command: [appConfig.start] } : {}), ...(appConfig.env ? { env: appConfig.env } : {}) })
  const ownPreload = own.carries
  const beforeStart: BeforeStart = async ({ exec: x, network, image, id, scratch, planned, hold }) => {
    sinkName = await startSink(x, network, id)
    if (!sinkName) return null
    const stopSink = async () => removeContainer(x, sinkName!)
    if (planned !== 'node') {
      unattached = service ?? which
      return { teardown: stopSink }
    }
    // The app's own start already loads otel-node (what `neat init` writes): no layer and no second
    // preload, only where to send the spans.
    if (ownPreload) return { env: otlpEnv(service, { ownPreload: true }), teardown: stopSink }
    const layer = path.join(scratch, 'attach')
    await fs.mkdir(layer, { recursive: true })
    await fs.writeFile(path.join(layer, 'Dockerfile'), attachDockerfile(image))
    const tag = `${image}-otel`
    hold(tag)
    const built = await buildImage(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id, timeoutMs: 600_000 })
    if (built.code !== 0) {
      await stopSink()
      return null
    }
    return { image: tag, env: otlpEnv(service), teardown: async () => { await stopSink(); await removeBuild(x, tag, id) } }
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
  return { ok: true, side: own.scripts.length > 0 ? { ...side, preloadScripts: own.scripts } : side, unattached }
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
    const base = await runSide(ctx, 'base', traffic, options, work)
    if (!base.ok) return all(base.result)
    const head = await runSide(ctx, 'head', traffic, options, work)
    if (!head.ok) return all(head.result)
    const unattached = [...new Set([base.unattached, head.unattached].filter((s): s is string => s !== null))]
    const note = unattached.length > 0 ? { note: `unattached, so its calls are missing from the run graph: ${unattached.join(', ')}` } : null
    const withNote = (r: GateProviderResult): GateProviderResult => (note && !r.coverage ? { ...r, coverage: note } : r)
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
