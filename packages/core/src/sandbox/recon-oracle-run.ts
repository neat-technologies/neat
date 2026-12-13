import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, type GraphNode, type QaStep } from '@neat.is/types'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppRequest, type BeforeStart } from './app.js'
import { buildImage, DEFAULT_LIMITS, removeBuild, removeContainer, spawnExec, type Exec, type SandboxLimits } from './docker.js'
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
export const OTEL_NODE_VERSION = '0.12.6'
/** Wait after the last request so the batch processors flush (recon-oracles.md section 2). */
const FLUSH_MS = 2000

export interface ReconOracleOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  /** Base's deny words (`suiteDenyWords`). */
  denyWords?: readonly string[]
  /** Accepted flows, as the steps check gets them. */
  flows?: { accepted: readonly string[]; selected?: readonly string[] }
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

/** The OTLP variables a planned, attached service gets (recon-oracles.md section 2). */
export function otlpEnv(serviceName: string | null): Record<string, string> {
  return {
    NODE_OPTIONS: '--require @neat.is/otel-node/register',
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://${SINK_ALIAS}:${SINK_PORT}`,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    ...(serviceName ? { OTEL_SERVICE_NAME: serviceName } : {}),
    OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${RECON_ENV}`,
    OTEL_BSP_SCHEDULE_DELAY: '200',
  }
}

/** The attach layer FROM a planned Node image. */
export function attachDockerfile(image: string): string {
  return `FROM ${image}\nRUN npm install --no-save --no-audit --no-fund @neat.is/otel-node@${OTEL_NODE_VERSION}\n`
}

/** The requests a run sends, the same on both sides. */
export async function oracleTraffic(ctx: GateContext, options: ReconOracleOptions): Promise<AppRequest[] | { malformed: string }> {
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
  return [...calls, ...plan.run.map((s) => toRequest(s.step))]
}

type SideRun =
  | { ok: true; side: ScratchSide; unattached: string | null }
  | { ok: false; result: Omit<GateProviderResult, 'name'> }

async function runSide(ctx: GateContext, which: 'base' | 'head', requests: AppRequest[], options: ReconOracleOptions, work: string): Promise<SideRun> {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const dir = which === 'base' ? ctx.baseDir : ctx.headDir
  const extracted = which === 'base' ? ctx.baseGraph : ctx.headGraph
  const service = rootServiceName(extracted)
  let sinkName: string | null = null
  let unattached: string | null = null
  const beforeStart: BeforeStart = async ({ exec: x, network, image, id, scratch, planned }) => {
    sinkName = await startSink(x, network, id)
    if (!sinkName) return null
    const stopSink = async () => removeContainer(x, sinkName!)
    if (planned !== 'node') {
      unattached = service ?? which
      return { teardown: stopSink }
    }
    const layer = path.join(scratch, 'attach')
    await fs.mkdir(layer, { recursive: true })
    await fs.writeFile(path.join(layer, 'Dockerfile'), attachDockerfile(image))
    const tag = `${image}-otel`
    const built = await buildImage(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id, timeoutMs: 600_000 })
    if (built.code !== 0) {
      await stopSink()
      return null
    }
    return { image: tag, env: otlpEnv(service), teardown: async () => { await stopSink(); await removeBuild(x, tag, id) } }
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const ran = await withSandboxedApp(dir, { exec, limits, installScripts: options.installScripts, beforeStart }, async (app) => {
    if (requests.length > 0) await sendAll(app, requests)
    await sleep(FLUSH_MS)
    return readSink(exec, sinkName!, work)
  })
  if (!ran.ok) {
    const reason = bootFailureReason(ran.failure)
    return { ok: false, result: { status: 'unknown', ...(reason ? { reason } : {}), detail: `the ${which} app could not be booted in the sandbox: ${ran.detail}` } }
  }
  if (ran.value === null) return { ok: false, result: { status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${which} run's sink could not be read` } }
  const side = await buildScratchGraph({
    extracted,
    bodies: readSinkBodies(ran.value.text).bodies,
    truncated: ran.value.truncated,
    scanPath: dir,
    errorsPath: path.join(work, `${which}-errors.ndjson`),
  })
  return { ok: true, side, unattached }
}

const ORACLES = ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const
type OracleName = (typeof ORACLES)[number]

/** Both sides booted, the traffic sent, and the three oracles judged (recon-connectors waits on the stub). */
export async function runReconOracles(ctx: GateContext, options: ReconOracleOptions = {}): Promise<Record<OracleName, GateProviderResult>> {
  const all = (r: Omit<GateProviderResult, 'name'>) =>
    Object.fromEntries(ORACLES.map((name) => [name, { ...r, name }])) as Record<OracleName, GateProviderResult>
  const traffic = await oracleTraffic(ctx, options)
  if (!Array.isArray(traffic)) return all({ status: 'unknown', detail: `.neat/qa.json: ${traffic.malformed}` })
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
