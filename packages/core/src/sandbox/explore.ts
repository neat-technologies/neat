import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  NodeType,
  RECON_EXPLORE_BODY_LIMIT,
  RECON_EXPLORE_HEADER_VALUE_LIMIT,
  RECON_EXPLORE_HEADERS_LIMIT,
  RECON_EXPLORE_HEADERS_TOTAL_LIMIT,
  type ReconExploreHttpAction,
  type ReconExploreHttpResult,
} from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { findComposeFile } from '../extract/shared.js'
import { bootFailureReason, DRIVER_IMAGE, withSandboxedApp, type BeforeStart } from './app.js'
import { buildImage, DEFAULT_LIMITS, removeBuild, removeContainer, SANDBOX_LABEL, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { holdResources } from './cleanup.js'
import { planStub } from './stub-plan.js'
import { startStub, trustLayerDockerfile } from './stub-container.js'
import { readStubFixtures } from './stubs.js'
import { toRequest } from './steps-provider.js'

// The explore pass's sandbox (recon-explore.md, Recon S1, neat-infra#502). The checkout's app is
// booted as the `cases` check boots one app: withSandboxedApp, with the stub beside it and a trust
// layer FROM the app's image. Then one action container starts on the app's internal network, and
// every action the agent takes is carried out in it with `docker exec`. Nothing an action returns
// is kept here: it is parsed and handed to the caller.

export interface ExploreBox {
  /** One HTTP request to the app, from the action container. Null when the container couldn't run it. */
  http(request: ReconExploreHttpAction['request']): Promise<ReconExploreHttpResult | null>
  bootMs: number
}

export type ExploreBootReason = NonNullable<ReturnType<typeof bootFailureReason>> | 'compose-not-built'

export type ExploreOutcome = { ok: true } | { ok: false; reason?: ExploreBootReason; detail: string }

export interface ExploreOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  /**
   * A stand-in for the stub's base image: DRIVER_IMAGE with openssl already installed, for a machine
   * whose builds can't reach apt (stubDockerfile). Set by local tests only; the daemon never does.
   */
  stubBase?: string
}

/** How long one request may take inside the action container, and the exec around it. */
export const EXPLORE_REQUEST_TIMEOUT_MS = 10_000
const EXEC_TIMEOUT_MS = 30_000

// Runs once per action inside the action container. The body is read up to the limit and crosses
// back as base64 on one line, so the exec's 64 KiB output cap always holds it (recon-explore.md
// section 3). Redirects are reported, never followed.
export const EXPLORE_SCRIPT = `
const [base, json] = process.argv.slice(1)
const r = JSON.parse(json)
const LIMIT = ${RECON_EXPLORE_BODY_LIMIT}, HN = ${RECON_EXPLORE_HEADERS_LIMIT}, HV = ${RECON_EXPLORE_HEADER_VALUE_LIMIT}, HT = ${RECON_EXPLORE_HEADERS_TOTAL_LIMIT}
const t0 = Date.now()
const main = async () => {
  try {
    const res = await fetch(base + r.path, { method: r.method, headers: r.headers, body: r.body, redirect: 'manual', signal: AbortSignal.timeout(${EXPLORE_REQUEST_TIMEOUT_MS}) })
    const headers = []
    let total = 0, cut = false
    for (const [k, v] of res.headers) {
      if (headers.length >= HN) { cut = true; break }
      let value = v
      if (value.length > HV) { value = value.slice(0, HV); cut = true }
      if (total + k.length + value.length > HT) { cut = true; break }
      total += k.length + value.length
      headers.push([k.slice(0, 256), value])
    }
    const chunks = []
    let n = 0, truncated = false
    if (res.body) {
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const room = LIMIT - n
        if (value.length > room) {
          chunks.push(value.subarray(0, room)); n += room; truncated = true
          await reader.cancel().catch(() => {})
          break
        }
        chunks.push(value); n += value.length
      }
    }
    console.log(JSON.stringify({ status: res.status, headers, headersTruncated: cut, body: Buffer.concat(chunks).toString('base64'), bodyBytes: n, truncated, ms: Date.now() - t0 }))
  } catch {
    console.log(JSON.stringify({ status: null, ms: Date.now() - t0 }))
  }
}
main()
`

const TEXTUAL = /^(text\/.*|application\/([a-z0-9.+-]*\+)?(json|xml)|application\/(javascript|x-www-form-urlencoded|graphql)|image\/svg\+xml)$/

/** Whether a body of this media type goes back to the agent as UTF-8. No type is read as text. */
export function isTextual(contentType: string | null): boolean {
  if (!contentType) return true
  return TEXTUAL.test(contentType.split(';')[0]!.trim().toLowerCase())
}

/** The action container's one output line as a result, or null when it isn't one. */
export function parseExploreAnswer(stdout: string): ReconExploreHttpResult | null {
  let raw: unknown
  try {
    raw = JSON.parse(stdout.trim().split('\n').pop() ?? '')
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  const ms = typeof a.ms === 'number' && a.ms >= 0 ? Math.round(a.ms) : 0
  if (a.status === null) {
    return { kind: 'http', status: null, headers: [], headersTruncated: false, body: '', encoding: 'utf8', bodyBytes: 0, truncated: false, ms }
  }
  if (typeof a.status !== 'number' || !Array.isArray(a.headers) || typeof a.body !== 'string') return null
  const headers = a.headers.filter((h): h is [string, string] => Array.isArray(h) && h.length === 2 && typeof h[0] === 'string' && typeof h[1] === 'string')
  const bytes = Buffer.from(a.body, 'base64')
  const type = headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? null
  const textual = isTextual(type)
  return {
    kind: 'http',
    status: a.status,
    headers,
    headersTruncated: a.headersTruncated === true,
    body: textual ? bytes.toString('utf8') : a.body,
    encoding: textual ? 'utf8' : 'base64',
    bodyBytes: bytes.length,
    truncated: a.truncated === true,
    ms,
  }
}

function serviceIds(graph: NeatGraph): string[] {
  const ids: string[] = []
  graph.forEachNode((id, a) => {
    if ((a as { type?: string }).type === NodeType.ServiceNode) ids.push(id)
  })
  return ids.sort()
}

/** The action container: the pinned driver image, idle, with the driver's caps, on the app's network only. */
export function actionContainerArgs(name: string, network: string, id: string): string[] {
  return [
    'run', '--detach', '--name', name,
    '--label', `${SANDBOX_LABEL}=${id}`,
    '--network', network,
    '--memory', '256m', '--memory-swap', '256m',
    '--cpus', '1', '--pids-limit', '128',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', 'node',
    DRIVER_IMAGE,
    'node', '-e', 'setInterval(() => {}, 1 << 30)',
  ]
}

/**
 * Boot `dir`'s app for an explore session, hand `use` the box, and tear everything down when `use`
 * resolves (recon-explore.md section 2). The caller holds the session open by holding `use`'s
 * promise; its deadline and action cap are the caller's.
 */
export async function withExploreBox(dir: string, graph: NeatGraph, options: ExploreOptions, use: (box: ExploreBox) => Promise<void>): Promise<ExploreOutcome> {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  if (await findComposeFile(dir)) {
    return { ok: false, reason: 'compose-not-built', detail: 'the checkout has a compose file, and an explore session boots one app for now' }
  }
  const fixtures = await readStubFixtures(dir, dir)
  if (!fixtures.ok) return { ok: false, detail: `.neat/stubs.json: ${fixtures.reason}` }
  const stubPlan = planStub(graph, { services: serviceIds(graph), aliases: [], fixtures: fixtures.fixtures })
  if (!stubPlan.ok) return { ok: false, detail: `.neat/stubs.json: ${stubPlan.reason}` }

  let appId = ''
  const beforeStart: BeforeStart = async ({ exec: x, network, image, id, scratch }) => {
    appId = id
    const stub = await startStub(x, network, stubPlan.plan, id, scratch, options.stubBase)
    if (!stub) return null
    const dropStub = async () => {
      await removeContainer(x, stub.name)
      await removeBuild(x, stub.image, id)
    }
    const layer = path.join(scratch, 'trust')
    await fs.mkdir(layer, { recursive: true })
    await fs.copyFile(stub.caPath, path.join(layer, 'ca.pem'))
    await fs.writeFile(path.join(layer, 'Dockerfile'), trustLayerDockerfile(image))
    const tag = `${image}-trust`
    const built = await buildImage(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id, timeoutMs: limits.buildTimeoutMs })
    if (built.code !== 0) {
      await dropStub()
      return null
    }
    return { image: tag, teardown: async () => { await removeBuild(x, tag, id); await dropStub() } }
  }

  // Several sessions can be open at once, so none takes the machine's share.
  const ran = await withSandboxedApp(dir, { exec, limits, ...(options.installScripts !== undefined ? { installScripts: options.installScripts } : {}), beforeStart, besideMb: Infinity }, async (app): Promise<ExploreOutcome> => {
    const name = `neat-explore-act-${appId}`
    const release = holdResources({ containers: [name], networks: [], images: [], labels: [], dirs: [] })
    try {
      const started = await exec('docker', actionContainerArgs(name, app.network, appId), { timeoutMs: 60_000 })
      if (started.code !== 0) return { ok: false, reason: 'sandbox-unavailable', detail: 'the action container did not start' }
      const box: ExploreBox = {
        bootMs: app.bootMs,
        async http(request) {
          const wire = toRequest({ request })
          const result = await exec('docker', ['exec', name, 'node', '-e', EXPLORE_SCRIPT, app.url, JSON.stringify(wire)], { timeoutMs: EXEC_TIMEOUT_MS }).catch(() => null)
          if (!result || result.code !== 0 || result.timedOut) return null
          return parseExploreAnswer(result.stdout)
        },
      }
      await use(box)
      return { ok: true }
    } finally {
      await removeContainer(exec, name)
      release()
    }
  })
  if (!ran.ok) {
    const reason = bootFailureReason(ran.failure)
    return { ok: false, ...(reason ? { reason } : {}), detail: ran.detail }
  }
  return ran.value
}
