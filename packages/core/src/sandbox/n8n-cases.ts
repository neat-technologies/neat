import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { QaCase } from '@neat.is/types'
import type { AppRequest, AppResponse } from './app.js'
import type { GateContext } from '../gate-providers.js'
import { buildImage, createInternalNetwork, removeBuild, removeContainer, removeNetwork, type Exec, type SandboxLimits } from './docker.js'
import type { CaseResult } from './cases-grade.js'
import type { CaseDatabase } from './case-rows.js'
import { driverSend } from './compose-run.js'
import { VENDOR_PACKS, describePacks, type VendorPack } from './packs/index.js'
import { isCovered, N8N_IMAGE, n8nStubHosts, placeholderCredentials, reduceExecuteOutput, stepHostsInGraph, type WorkflowRun } from './n8n-plan.js'
import { n8nEnv, n8nInstanceArgs, readExports, type SideExport } from './n8n-run.js'
import type { StubLogRow } from './stub-server.js'
import { planStub } from './stub-plan.js'
import { startStub, trustLayerDockerfile } from './stub-container.js'
import { n8nPostgresCredential, POSTGRES_SERVICE, startSeededPostgres } from './seeded-postgres.js'
import type { StubFixture } from './stubs.js'

// Cases that reach n8n (sandbox-qa.md section 10, ADR-313 step C). A webhook case names
// `service: n8n` and is sent to a fresh `n8n start` with only the webhook workflows published; a
// workflow case names `workflow: <key>` and runs it once with `n8n execute`. Each case gets a fresh
// instance from an empty database, beside the run's one stub, so section 9's faults, side effects
// and quiet window are unchanged. The instance is section 5's: the pinned image as uid 1000, the
// stub's CA, the placeholder credentials, the same settings.

/** The reserved service name a webhook case targets. */
export const N8N_SERVICE = 'n8n'
const N8N_PORT = 5678
const WEBHOOK = 'n8n-nodes-base.webhook'
/** The log line n8n 3.x writes once a published workflow's triggers are registered (neat#1911). */
export const PUBLISHED_LINE = 'Finished processing workflow publication outbox record'
const READY_TIMEOUT_MS = 120_000
/** The exit code and file the server script uses when a workflow won't publish: the repo's workflow, not NEAT's instance. */
export const PUBLISH_EXIT = 4
export const PUBLISH_FAILED = '/home/node/neat-publish-failed'
/** Where a server instance writes its log, inside the instance. */
export const SERVER_LOG = '/home/node/n8n.log'
/**
 * What the webhook server gets on top of `n8nEnv`. It logs at debug to a file inside the instance,
 * so readiness counts the publication lines there; docker logs is capped and keeps the start, where
 * a late line is lost. n8n listens on `::` unless told otherwise, and exits on a host with no IPv6.
 */
export const SERVER_ENV: Record<string, string> = {
  N8N_LOG_LEVEL: 'debug',
  N8N_LOG_OUTPUT: 'file',
  N8N_LOG_FILE_LOCATION: SERVER_LOG,
  N8N_LISTEN_ADDRESS: '0.0.0.0',
}

export function isN8nCase(c: QaCase): boolean {
  return c.workflow !== undefined || c.service === N8N_SERVICE
}

/** The workflows a webhook case's server publishes: those with an enabled Webhook trigger. */
export function webhookWorkflows(exports: readonly SideExport[]): SideExport[] {
  return exports.filter((e) => e.nodes.some((n) => n.type === WEBHOOK && (n as { disabled?: unknown }).disabled !== true))
}

/** The server script: import, publish the webhook workflows, start. */
export function serverScript(publish: readonly string[], withCredentials: boolean): string {
  return [
    'set -u',
    ...(withCredentials ? ['n8n import:credentials --input=/tmp/neat/credentials.json > /dev/null 2>&1 || exit 3'] : []),
    'n8n import:workflow --separate --input=/tmp/neat/workflows > /dev/null 2>&1 || exit 3',
    ...publish.map((id) => `n8n publish:workflow --id=${id} > /dev/null 2>&1 || { echo ${id} > ${PUBLISH_FAILED}; exit ${PUBLISH_EXIT}; }`),
    'exec n8n start',
    '',
  ].join('\n')
}

/** The execute script for one workflow case. */
export function executeScript(id: string, withCredentials: boolean): string {
  return [
    'set -u',
    'mkdir -p /home/node/neat-out',
    ...(withCredentials ? ['n8n import:credentials --input=/tmp/neat/credentials.json > /dev/null 2>&1 || exit 3'] : []),
    'n8n import:workflow --separate --input=/tmp/neat/workflows > /dev/null 2>&1 || exit 3',
    `timeout 120 n8n execute --id ${id} > /home/node/neat-out/run.out 2>&1; echo $? > /home/node/neat-out/run.code`,
    '',
  ].join('\n')
}

/**
 * A workflow case's run against the case's stub log (sandbox-qa.md section 10). Null when it
 * completed. An error fails the case only at a covered node that made no outside call, or one
 * whose every logged call a repo fixture or one of the case's faults answered. Any default
 * answer, any answer from a NEAT pack (a stand-in that can be wrong about the vendor), an
 * uncovered node, or calls the log can't attribute make it unknown.
 */
export function judgeWorkflowCase(name: string, run: WorkflowRun | null, covered: ReadonlySet<string>, nodeHosts: ReadonlyMap<string, readonly string[]>, rows: readonly StubLogRow[]): CaseResult | null {
  if (!run || run.status === 'not-started') return { name, status: 'unknown', reason: 'sandbox-unavailable', detail: "the workflow couldn't be started" }
  if (run.status === 'not-startable') return { name, status: 'unknown', reason: 'no-runtime-plan', detail: "n8n execute can't start this workflow" }
  if (run.status === 'success') return null
  const at = run.erroredAt
  if (at === undefined) return { name, status: 'unknown', reason: 'sandbox-unavailable', detail: 'the workflow errored, and n8n named no node' }
  if (!covered.has(at)) return { name, status: 'unknown', reason: 'nothing-judged', detail: `the workflow errored at ${at}, which the stub can't serve` }
  // Any call in the case that got the stub's default answer may have fed the error, even at a
  // local node downstream of it (a Code node reading a field `{}` lacks), so it decides nothing.
  if (rows.some((r) => r.template === undefined && r.fault === undefined)) {
    return { name, status: 'unknown', reason: 'nothing-judged', detail: `the workflow errored at ${at}, after the stub's default answer to a call in the case; a fixture for it would decide` }
  }
  // The same holds for a pack's answer: NEAT's stand-in may not be the shape the workflow meets.
  const packed = rows.filter((r) => r.pack !== undefined && r.fault === undefined)
  if (packed.length > 0) {
    return { name, status: 'unknown', detail: `the workflow errored at ${at}, after an answer from ${describePacks(packed.map((r) => r.pack!))}, a stand-in; a repo fixture for it would decide` }
  }
  const hosts = nodeHosts.get(at) ?? []
  if (hosts.length === 0) return { name, status: 'fail', detail: `the workflow errored at ${at}` }
  const calls = rows.filter((r) => hosts.includes(r.host))
  if (calls.length === 0) return { name, status: 'unknown', reason: 'nothing-judged', detail: `the workflow errored at ${at} before any call the stub log shows` }
  if (calls.some((r) => r.template === undefined && r.fault === undefined)) {
    return { name, status: 'unknown', reason: 'nothing-judged', detail: `the workflow errored at ${at}, after the stub's default answer; a fixture for it would decide` }
  }
  return { name, status: 'fail', detail: `the workflow errored at ${at}` }
}

export interface N8nCasesRun {
  results: CaseResult[]
  hosts: { served: number; unservable: number }
}

/**
 * A workflow case's trigger: runs the workflow, and returns how to judge its run once the case's
 * stub log is read. Absent for every other case.
 */
export type WorkflowTrigger = () => Promise<(rows: readonly StubLogRow[]) => CaseResult | null>

type RunCaseFn = (stub: string, kase: QaCase, send: (r: AppRequest) => Promise<AppResponse | null>, workflow?: WorkflowTrigger, rowsIn?: CaseDatabase) => Promise<CaseResult>

/** Run the n8n cases on head, with base's fixtures (section 10). */
export async function runN8nCases(input: {
  ctx: GateContext
  cases: readonly QaCase[]
  /** Hosts the cases' faults and side effects name, served beside the workflows' own (section 8). */
  caseHosts: readonly string[]
  fixtures: readonly StubFixture[]
  exec: Exec
  limits: SandboxLimits
  scratch: string
  runCase: RunCaseFn
  /**
   * The run's seeded database (sandbox-qa.md section 10): its seed SQL, or why base's seed can't
   * be loaded. Absent when base asks for none. Each case gets its own fresh database.
   */
  database?: { sql: string } | { unavailable: string }
  /** NEAT's vendor answer packs (section 10). Every shipped pack unless a test gives its own. */
  packs?: readonly VendorPack[]
}): Promise<N8nCasesRun | { unknown: string; reason?: 'sandbox-unavailable' }> {
  const { ctx, exec, limits, scratch } = input
  const exports = await readExports(ctx.headGraph, ctx.headDir)
  const index = new Map(exports.map((e) => [e.w.key, stepHostsInGraph(ctx.headGraph, e.w.wid)]))
  const stubHosts = [...n8nStubHosts(...index.values()), ...input.caseHosts]
  const database = input.database
  // The database answers under its alias, so the stub never serves that name.
  const packs = input.packs ?? VENDOR_PACKS
  const plan = planStub(ctx.headGraph, { services: [], aliases: [N8N_SERVICE, ...(database ? [POSTGRES_SERVICE] : [])], fixtures: input.fixtures, extraHosts: stubHosts, packs })
  if (!plan.ok) return { unknown: `.neat/stubs.json: ${plan.reason}` }
  const hosts = { served: plan.plan.hosts.length, unservable: plan.plan.unservable.length }
  const answers = { hosts: new Set(plan.plan.hosts.map((h) => h.host)), fixtureHosts: new Set(input.fixtures.map((f) => f.host.toLowerCase())), packs }
  const id = `n8nc-${randomBytes(5).toString('hex')}`
  const network = `neat-n8nc-net-${id}`
  if (!(await createInternalNetwork(exec, network))) return { unknown: 'the run network could not be created', reason: 'sandbox-unavailable' }
  let stubImage: string | null = null
  let stubName: string | null = null
  const image = `neat-n8nc-${id}`
  let built = false
  try {
    const stub = await startStub(exec, network, plan.plan, id, scratch)
    if (!stub) return { unknown: 'the stub could not be started', reason: 'sandbox-unavailable' }
    stubName = stub.name
    stubImage = stub.image
    const layer = path.join(scratch, 'n8n-layer')
    await fs.mkdir(layer, { recursive: true })
    await fs.copyFile(stub.caPath, path.join(layer, 'ca.pem'))
    await fs.writeFile(path.join(layer, 'Dockerfile'), trustLayerDockerfile(N8N_IMAGE))
    if ((await buildImage(exec, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag: image, id, timeoutMs: 600_000 })).code !== 0) {
      return { unknown: 'the n8n image did not build', reason: 'sandbox-unavailable' }
    }
    built = true
    const credentials = placeholderCredentials(exports.flatMap((e) => e.nodes), database ? { postgres: n8nPostgresCredential() } : {})
    const results: CaseResult[] = []
    for (const [n, c] of input.cases.entries()) {
      const instance = `neat-n8nc-${id}-${n}`
      let dropDatabase: (() => Promise<void>) | null = null
      let rowsIn: CaseDatabase | undefined
      try {
        // A fresh seeded database per case, ready and seeded before the case runs (section 10).
        if (database) {
          if ('unavailable' in database) {
            results.push({ name: c.name, status: 'unknown', reason: 'test-data-unavailable', detail: database.unavailable })
            continue
          }
          const db = await startSeededPostgres({ exec, network, checkout: ctx.headDir, sql: database.sql })
          dropDatabase = db.teardown
          if (!db.ok) {
            results.push({ name: c.name, status: 'unknown', reason: 'test-data-unavailable', detail: db.detail })
            continue
          }
          rowsIn = db.database
        }
        results.push(await runOne(c, instance, rowsIn))
      } finally {
        await removeContainer(exec, instance)
        if (dropDatabase) await dropDatabase()
      }
    }
    return { results, hosts }

    async function stage(instance: string, script: string, alias?: string): Promise<boolean> {
      const input = path.join(scratch, `in-${instance}`)
      await fs.mkdir(path.join(input, 'workflows'), { recursive: true })
      for (const e of exports) await fs.writeFile(path.join(input, 'workflows', `${e.id}.json`), JSON.stringify({ ...(e.json ?? e.original), id: e.id }))
      if (credentials.length > 0) await fs.writeFile(path.join(input, 'credentials.json'), JSON.stringify(credentials))
      await fs.writeFile(path.join(input, 'run.sh'), script)
      const env = { ...n8nEnv(randomBytes(24).toString('hex')), ...(alias ? SERVER_ENV : {}) }
      const created = await exec('docker', n8nInstanceArgs({ name: instance, id, network, image, env, limits, ...(alias ? { alias } : {}) }), { timeoutMs: 60_000 })
      if (created.code !== 0) return false
      return (await exec('docker', ['cp', `${input}/.`, `${instance}:/tmp/neat`], { timeoutMs: 60_000 })).code === 0
    }

    async function runOne(c: QaCase, instance: string, rowsIn?: CaseDatabase): Promise<CaseResult> {
      if (c.workflow !== undefined) {
        const e = exports.find((x) => x.w.key === c.workflow)
        if (!e) return { name: c.name, status: 'unknown', reason: 'no-runtime-plan', detail: `case ${c.name} names a workflow the checkout doesn't have` }
        if (!e.json) return { name: c.name, status: 'unknown', reason: 'no-runtime-plan', detail: `case ${c.name} names a workflow n8n execute can't start (a webhook or app trigger); give it a webhook case` }
        if (!(await stage(instance, executeScript(e.id, credentials.length > 0)))) return { name: c.name, status: 'unknown', reason: 'sandbox-unavailable', detail: 'the n8n instance could not be created' }
        const stepHosts = index.get(e.w.key) ?? new Map()
        const covered = new Set(e.nodes.filter((nd) => isCovered(nd, stepHosts.get(nd.name), answers, { database: database !== undefined })).map((nd) => nd.name))
        const nodeHosts = new Map([...stepHosts.entries()].map(([k, v]) => [k, v.hosts]))
        return input.runCase(stubName!, c, async () => null, async () => {
          const started = await exec('docker', ['start', '--attach', instance], { timeoutMs: limits.runTimeoutMs })
          let run: WorkflowRun | null = null
          if (!started.timedOut) {
            const out = path.join(scratch, `out-${instance}`)
            if ((await exec('docker', ['cp', `${instance}:/home/node/neat-out/.`, out], { timeoutMs: 60_000 })).code === 0) {
              const code = Number((await fs.readFile(path.join(out, 'run.code'), 'utf8').catch(() => '')).trim())
              const stdout = await fs.readFile(path.join(out, 'run.out'), 'utf8').catch(() => '')
              run = Number.isFinite(code) && stdout !== '' ? reduceExecuteOutput(stdout, code) : null
            }
          }
          return (rows) => judgeWorkflowCase(c.name, run, covered, nodeHosts, rows)
        }, rowsIn)
      }
      // A webhook case: the server with only the webhook workflows published.
      const publish = webhookWorkflows(exports)
      if (publish.length === 0) return { name: c.name, status: 'unknown', reason: 'no-runtime-plan', detail: `case ${c.name} targets n8n, which has no webhook workflow` }
      if (!(await stage(instance, serverScript(publish.map((e) => e.id), credentials.length > 0), N8N_SERVICE))) {
        return { name: c.name, status: 'unknown', reason: 'sandbox-unavailable', detail: 'the n8n instance could not be created' }
      }
      if ((await exec('docker', ['start', instance], { timeoutMs: 60_000 })).code !== 0) return { name: c.name, status: 'unknown', reason: 'sandbox-unavailable', detail: 'the n8n instance did not start' }
      const ready = await waitPublished(exec, instance, publish.length)
      if (ready === 'publish-failed') {
        const failed = await readPublishFailed(exec, instance, scratch)
        const w = publish.find((e) => e.id === failed)
        return { name: c.name, status: 'unknown', reason: 'repo-timeout', detail: `the webhook workflow ${w ? `${w.w.name} (${w.w.key})` : 'it targets'} could not be published` }
      }
      if (ready === 'exited') return { name: c.name, status: 'unknown', reason: 'sandbox-unavailable', detail: 'the n8n instance exited before its webhooks were registered' }
      if (ready === 'timeout') return { name: c.name, status: 'unknown', reason: 'repo-timeout', detail: `the webhook workflows weren't registered within ${READY_TIMEOUT_MS / 1000} s` }
      return input.runCase(stubName!, c, driverSend(exec, network, `http://${N8N_SERVICE}:${N8N_PORT}`, id), undefined, rowsIn)
    }
  } finally {
    if (stubName) await removeContainer(exec, stubName)
    await removeNetwork(exec, network)
    if (built) await removeBuild(exec, image, id)
    if (stubImage) await removeBuild(exec, stubImage, id)
  }
}

/** The import id of the workflow the server script couldn't publish, read from the stopped instance. */
async function readPublishFailed(exec: Exec, instance: string, scratch: string): Promise<string | null> {
  const dest = path.join(scratch, `publish-failed-${instance}`)
  if ((await exec('docker', ['cp', `${instance}:${PUBLISH_FAILED}`, dest], { timeoutMs: 30_000 })).code !== 0) return null
  return (await fs.readFile(dest, 'utf8').catch(() => '')).trim() || null
}

/** Wait for every published workflow's publication line, or the instance to exit, or the bound. */
async function waitPublished(exec: Exec, instance: string, count: number): Promise<'ready' | 'exited' | 'publish-failed' | 'timeout'> {
  const until = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < until) {
    const counted = await exec('docker', ['exec', instance, 'grep', '-c', PUBLISHED_LINE, SERVER_LOG], { timeoutMs: 30_000 })
    const seen = Number(counted.stdout.trim())
    if (Number.isFinite(seen) && seen >= count) return 'ready'
    const state = await exec('docker', ['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', instance], { timeoutMs: 30_000 })
    const [running, code] = state.stdout.trim().split(' ')
    if (running !== 'true') return Number(code) === PUBLISH_EXIT ? 'publish-failed' : 'exited'
    await new Promise((r) => setTimeout(r, 1000))
  }
  return 'timeout'
}
