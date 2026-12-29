import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { serviceId, type ServiceNode } from '@neat.is/types'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { buildImage, createInternalNetwork, DEFAULT_LIMITS, removeContainer, removeNetwork, SANDBOX_LABEL, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { planStub } from './stub-plan.js'
import { readStubFixtures } from './stubs.js'
import { startStub, trustLayerDockerfile } from './stub-container.js'
import { VENDOR_PACKS, type VendorPack } from './packs/index.js'
import {
  nodeCoverage,
  judgeN8nWorkflows,
  N8N_IMAGE,
  N8N_USER,
  n8nStubHosts,
  n8nWorkflows,
  placeholderCredentials,
  reduceExecuteOutput,
  startableCopy,
  startedBy,
  withWebhookIds,
  stepHostsInGraph,
  type ExportNode,
  type PackUse,
  type PlannedWorkflow,
  type WorkflowJudged,
  type WorkflowRun,
} from './n8n-plan.js'

// The `n8n-workflows` check in Docker (sandbox-qa.md sections 1, 5 and 8, ADR-294, ADR-313 step B).
// Each side: an `--internal` network, the shared stub serving the covered nodes' hosts with
// base's fixtures, and an n8n instance FROM the pinned image with the stub's CA trusted. The
// workflows and placeholder credentials are copied in, imported, and each is run with
// `n8n execute --id`. Each run's output stays in a file inside the run until it is reduced to a
// status and per-node item counts; no output body is kept.

/** Settings the instance gets, and nothing else (sandbox-qa.md section 1). */
export function n8nEnv(encryptionKey: string): Record<string, string> {
  return {
    N8N_ENV_FEAT_ENCRYPTION_KEY_ROTATION: 'false',
    N8N_ENCRYPTION_KEY: encryptionKey,
    N8N_DIAGNOSTICS_ENABLED: 'false',
    N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
    N8N_RUNNERS_ENABLED: 'true',
    EXECUTIONS_TIMEOUT: '120',
  }
}

/** The `docker create` for one side's instance (sandbox-qa.md section 1): capped, unprivileged, nothing mounted. */
export function n8nInstanceArgs(opts: { name: string; id: string; network: string; image: string; env: Record<string, string>; limits: SandboxLimits; alias?: string }): string[] {
  const memory = `${Math.max(opts.limits.memoryMb, 1024)}m`
  return [
    'create', '--name', opts.name, '--label', `${SANDBOX_LABEL}=${opts.id}`, '--network', opts.network,
    ...(opts.alias ? ['--network-alias', opts.alias] : []),
    '--memory', memory, '--memory-swap', memory,
    '--cpus', String(opts.limits.cpus), '--pids-limit', String(Math.max(opts.limits.pids, 256)),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', N8N_USER,
    ...Object.entries(opts.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    '--entrypoint', 'sh', opts.image, '/tmp/neat/run.sh',
  ]
}

/** Per-workflow time limit inside the run, seconds. */
const EXECUTE_TIMEOUT_S = 120

/** The id a workflow is imported under: its own when it keyed by platform id, else one derived from its key. */
export function importId(w: PlannedWorkflow, ownId: string | null): string {
  if (ownId && ownId === w.key && /^[A-Za-z0-9_-]{1,36}$/.test(ownId)) return ownId
  return `neat${createHash('sha256').update(w.key).digest('hex').slice(0, 12)}`
}

/** The script the instance runs: import, then execute each workflow, each output to its own file. */
export function n8nRunScript(ids: readonly string[], withCredentials: boolean): string {
  return [
    'set -u',
    'mkdir -p /home/node/neat-out',
    ...(withCredentials ? ['n8n import:credentials --input=/tmp/neat/credentials.json > /home/node/neat-out/import-credentials.log 2>&1 || echo credentials > /home/node/neat-out/import-failed'] : []),
    'n8n import:workflow --separate --input=/tmp/neat/workflows > /home/node/neat-out/import-workflows.log 2>&1 || echo workflows >> /home/node/neat-out/import-failed',
    ...ids.map((id) => `timeout ${EXECUTE_TIMEOUT_S} n8n execute --id ${id} > /home/node/neat-out/${id}.out 2>&1; echo $? > /home/node/neat-out/${id}.code`),
    '',
  ].join('\n')
}

export interface SideExport {
  w: PlannedWorkflow
  id: string
  /** The copy imported, or null when `n8n execute` can't start it (sandbox-qa.md section 5). */
  json: Record<string, unknown> | null
  /** The export as read, imported as it stands when it isn't started (a callee still resolves). */
  original: Record<string, unknown>
  nodes: ExportNode[]
}

/** Read one side's exports from its checkout, each given the id it imports under. */
export async function readExports(graph: NeatGraph, dir: string): Promise<SideExport[]> {
  const out: SideExport[] = []
  for (const w of n8nWorkflows(graph)) {
    const svc = graph.hasNode(serviceId(w.service)) ? (graph.getNodeAttributes(serviceId(w.service)) as ServiceNode) : null
    const file = path.join(dir, svc?.repoPath ?? '', w.file)
    let json: Record<string, unknown>
    try {
      json = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const ownId = typeof json.id === 'string' || typeof json.id === 'number' ? String(json.id) : null
    const nodes = Array.isArray(json.nodes) ? (json.nodes as ExportNode[]).filter((n) => n && typeof n.name === 'string' && typeof n.type === 'string') : []
    const copy = withWebhookIds(json, w.key)
    out.push({ w, id: importId(w, ownId), json: startableCopy(copy), original: copy, nodes })
  }
  return out
}

export interface N8nRunOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  /** NEAT's vendor answer packs (sandbox-qa.md section 10). Every shipped pack unless a test gives its own. */
  packs?: readonly VendorPack[]
}

type SideResult = { ok: true; runs: Map<string, WorkflowRun> } | { ok: false; detail: string }

/** One side's run on its own network beside its own stub. */
async function runSide(graph: NeatGraph, exports: SideExport[], stubHosts: string[], fixtures: Parameters<typeof planStub>[1]['fixtures'], options: N8nRunOptions): Promise<SideResult> {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const id = `n8n-${process.pid}-${randomBytes(4).toString('hex')}`
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-'))
  const network = `neat-net-${id}`
  const instance = `neat-n8n-${id}`
  const image = `neat-n8n-${id}`
  let stubName: string | null = null
  let stubImage: string | null = null
  let networkMade = false
  try {
    // No booted service: the stub serves the index's hosts and base's fixtures only.
    const plan = planStub(graph, { services: [], aliases: [], fixtures, extraHosts: stubHosts, packs: options.packs ?? VENDOR_PACKS })
    if (!plan.ok) return { ok: false, detail: plan.reason }
    if (!(await createInternalNetwork(exec, network))) return { ok: false, detail: 'the run network could not be created' }
    networkMade = true
    const stub = await startStub(exec, network, plan.plan, id, scratch)
    if (!stub) return { ok: false, detail: 'the stub could not be started' }
    stubName = stub.name
    stubImage = stub.image
    // The instance's image: the pinned n8n image with the stub's CA trusted.
    const layer = path.join(scratch, 'layer')
    await fs.mkdir(layer, { recursive: true })
    await fs.copyFile(stub.caPath, path.join(layer, 'ca.pem'))
    await fs.writeFile(path.join(layer, 'Dockerfile'), trustLayerDockerfile(N8N_IMAGE))
    if ((await buildImage(exec, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag: image, id, timeoutMs: 600_000 })).code !== 0) {
      return { ok: false, detail: 'the n8n image did not build' }
    }
    // What the instance gets: the exports under their import ids, the placeholder credentials, the script.
    const input = path.join(scratch, 'input')
    await fs.mkdir(path.join(input, 'workflows'), { recursive: true })
    // Every workflow is imported, so a sub-workflow call can reach its callee; only startable ones are run.
    for (const e of exports) await fs.writeFile(path.join(input, 'workflows', `${e.id}.json`), JSON.stringify({ ...(e.json ?? e.original), id: e.id }))
    const credentials = placeholderCredentials(exports.flatMap((e) => e.nodes))
    if (credentials.length > 0) await fs.writeFile(path.join(input, 'credentials.json'), JSON.stringify(credentials))
    const startable = exports.filter((e) => e.json !== null)
    await fs.writeFile(path.join(input, 'run.sh'), n8nRunScript(startable.map((e) => e.id), credentials.length > 0))
    const env = n8nEnv(randomBytes(24).toString('hex'))
    const created = await exec('docker', n8nInstanceArgs({ name: instance, id, network, image, env, limits }), { timeoutMs: 60_000 })
    if (created.code !== 0) return { ok: false, detail: 'the n8n instance could not be created' }
    if ((await exec('docker', ['cp', `${input}/.`, `${instance}:/tmp/neat`], { timeoutMs: 60_000 })).code !== 0) return { ok: false, detail: 'the workflows could not be copied in' }
    const started = await exec('docker', ['start', '--attach', instance], { timeoutMs: limits.runTimeoutMs })
    if (started.timedOut) return { ok: false, detail: 'the n8n run timed out' }
    const outDir = path.join(scratch, 'out')
    if ((await exec('docker', ['cp', `${instance}:/home/node/neat-out/.`, outDir], { timeoutMs: 60_000 })).code !== 0) return { ok: false, detail: 'the n8n results could not be read' }
    const failedImport = await fs.readFile(path.join(outDir, 'import-failed'), 'utf8').catch(() => '')
    if (failedImport.includes('workflows')) return { ok: false, detail: 'the workflows could not be imported' }
    if (failedImport.includes('credentials')) return { ok: false, detail: 'the placeholder credentials could not be imported' }
    const runs = new Map<string, WorkflowRun>()
    for (const e of exports) {
      if (e.json === null) {
        runs.set(e.w.key, { status: 'not-startable', startedBy: startedBy(e.original), nodes: {} })
        continue
      }
      const code = Number((await fs.readFile(path.join(outDir, `${e.id}.code`), 'utf8').catch(() => '')).trim())
      const stdout = await fs.readFile(path.join(outDir, `${e.id}.out`), 'utf8').catch(() => '')
      runs.set(e.w.key, Number.isFinite(code) && stdout !== '' ? reduceExecuteOutput(stdout, code) : { status: 'not-started', nodes: {} })
    }
    return { ok: true, runs }
  } finally {
    await removeContainer(exec, instance)
    if (stubName) await removeContainer(exec, stubName)
    if (networkMade) await removeNetwork(exec, network)
    for (const tag of [image, stubImage]) if (tag) await exec('docker', ['rmi', '--force', tag], { timeoutMs: 60_000 })
    // Scratch held the exports and every run's raw output; it goes with the run.
    await fs.rm(scratch, { recursive: true, force: true })
  }
}

/** Base and head run, and the condition judged (sandbox-qa.md section 5). */
export async function runN8nWorkflows(ctx: GateContext, options: N8nRunOptions = {}): Promise<GateProviderResult> {
  const name = 'n8n-workflows'
  const baseExports = await readExports(ctx.baseGraph, ctx.baseDir)
  const headExports = await readExports(ctx.headGraph, ctx.headDir)
  const baseIndex = new Map<string, Map<string, { hosts: string[]; unknown: boolean; type: string }>>()
  const headIndex = new Map<string, Map<string, { hosts: string[]; unknown: boolean; type: string }>>()
  for (const e of baseExports) baseIndex.set(e.w.key, stepHostsInGraph(ctx.baseGraph, e.w.wid))
  for (const e of headExports) headIndex.set(e.w.key, stepHostsInGraph(ctx.headGraph, e.w.wid))
  const stubHosts = n8nStubHosts(...baseIndex.values(), ...headIndex.values())
  const fixtures = await readStubFixtures(ctx.baseDir, ctx.baseDir)
  if (!fixtures.ok) return { name, status: 'unknown', detail: `.neat/stubs.json: ${fixtures.reason}` }
  const base = await runSide(ctx.baseGraph, baseExports, stubHosts, fixtures.fixtures, options)
  if (!base.ok) return { name, status: 'unknown', reason: 'sandbox-unavailable', detail: `base: ${base.detail}` }
  const head = await runSide(ctx.headGraph, headExports, stubHosts, fixtures.fixtures, options)
  if (!head.ok) return { name, status: 'unknown', reason: 'sandbox-unavailable', detail: `head: ${head.detail}` }
  const answers = { hosts: new Set(stubHosts), fixtureHosts: new Set(fixtures.fixtures.map((f) => f.host.toLowerCase())), packs: options.packs ?? VENDOR_PACKS }
  const judged: WorkflowJudged[] = []
  const headByKey = new Map(headExports.map((e) => [e.w.key, e]))
  for (const b of baseExports) {
    const h = headByKey.get(b.w.key)
    if (!h) continue
    // Covered on both sides: a node either side can't serve is never judged.
    const covered = new Set<string>()
    const packs = new Map<string, PackUse[]>()
    const headNodes = new Map(h.nodes.map((n) => [n.name, n]))
    for (const n of b.nodes) {
      const hn = headNodes.get(n.name)
      if (!hn) continue
      const onBase = nodeCoverage(n, baseIndex.get(b.w.key)?.get(n.name), answers)
      const onHead = nodeCoverage(hn, headIndex.get(h.w.key)?.get(n.name), answers)
      if (!onBase.covered || !onHead.covered) continue
      covered.add(n.name)
      // The packs either side rests on: a node is named with every pack its answers may have come from.
      const uses = new Map([...(onBase.packs ?? []), ...(onHead.packs ?? [])].map((u) => [u.ref, u]))
      if (uses.size > 0) packs.set(n.name, [...uses.values()].sort((x, y) => x.ref.localeCompare(y.ref)))
    }
    judged.push({ key: b.w.key, name: b.w.name, base: base.runs.get(b.w.key) ?? null, head: head.runs.get(h.w.key) ?? null, covered, packs, ...nodeNamesOf(b.nodes, h.nodes) })
  }
  // A workflow the change adds: judged on head alone (sandbox-qa.md section 5, neat#2211).
  const baseKeys = new Set(baseExports.map((e) => e.w.key))
  for (const h of headExports) {
    if (baseKeys.has(h.w.key)) continue
    const covered = new Set<string>()
    const packs = new Map<string, PackUse[]>()
    for (const n of h.nodes) {
      const onHead = nodeCoverage(n, headIndex.get(h.w.key)?.get(n.name), answers)
      if (!onHead.covered) continue
      covered.add(n.name)
      if (onHead.packs) packs.set(n.name, onHead.packs)
    }
    judged.push({ key: h.w.key, name: h.w.name, base: null, head: head.runs.get(h.w.key) ?? null, covered, packs, isNew: true, ...nodeNamesOf([], h.nodes) })
  }
  return judgeN8nWorkflows(judged)
}

/** Every node name of a workflow, base's and head's: the coverage total and the evidence's node list. */
function nodeNamesOf(base: readonly ExportNode[], head: readonly ExportNode[]): { nodeCount: number; nodeNames: string[] } {
  const nodeNames = [...new Set([...base, ...head].map((n) => n.name))]
  return { nodeCount: nodeNames.length, nodeNames }
}

/** The provider: required, in the `sandbox` section, added only when either graph holds an n8n workflow. */
export function n8nWorkflowsProvider(options: N8nRunOptions = {}): GateConditionProvider {
  return {
    name: 'n8n-workflows',
    required: true,
    section: 'sandbox',
    applies: (ctx) => n8nWorkflows(ctx.baseGraph).length > 0 || n8nWorkflows(ctx.headGraph).length > 0,
    run: (ctx) => runN8nWorkflows(ctx, options),
  }
}
