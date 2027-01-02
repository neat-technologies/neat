import type { GateUnknownReason } from '@neat.is/types'
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appArgs,
  appMemoryMb,
  DEFAULT_LIMITS,
  buildImage,
  failedPlannedStep,
  createInternalNetwork,
  dockerAvailable,
  exitedOverForcedUser,
  exitedOverNeatFiles,
  imageRunsAsRoot,
  UNPRIVILEGED_USER,
  removeContainer,
  labelStagesIfSafe,
  STAGES_NOT_LABELLED,
  removeBuild,
  removeNetwork,
  type Exec,
  type SandboxLimits,
} from './docker.js'
import { holdResources, type SandboxResources } from './cleanup.js'
import { reportStep } from '../gate-progress.js'
import { monorepoGlobs } from './package-files.js'
import { BuildContextError, copyBuildContext, envNote, leavesRepository } from './context.js'
import { readAppConfig } from './qa-config.js'
import { planImage, toolsLayerFailed, withBuildStep, type PlanOptions } from './runtime.js'

// Boots a checkout's app in the sandbox and calls it (#1777). The app runs on a Docker network
// with no route out and nothing published to the host, so it cannot reach anything and nothing
// outside can reach it. Requests come from a second container on the same network. Everything
// is removed afterwards: both containers, the network and the image.

export interface AppRequest {
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
  // When set, the response body is read inside the sandbox and checked for this text. The
  // body itself never leaves the sandbox.
  contains?: string
  // When set, a JSON answer's body is read back, parsed, for the `openapi` check to validate in
  // the gate's process (sandbox-qa.md section 5). Capped at BODY_CAP; it is dropped once judged
  // and never stored, logged or put in a verdict.
  json?: boolean
  // When set, the answer carries a hash of its content with what changes from call to call taken out
  // (sandbox-qa.md section 5), so two answers can be compared. The content itself never leaves the sandbox.
  print?: boolean
}

// The most of a body the request container reads back for a `json` request.
export const BODY_CAP = 1024 * 1024

/** A JSON answer's body as read back for a `json` request, or why it couldn't be. */
export type AppJsonBody = { value: unknown } | { error: 'empty' | 'not-json' | 'too-large' }

// The HTTP status the app answered with, or null when it did not answer at all.
export type AppStatus = number | null

export interface AppResponse {
  status: AppStatus
  // Whether the body held the text the request asked about. null when it did not ask.
  contains: boolean | null
  // The response's media type, lowercased with its parameters dropped (`text/html`), or null
  // when there was no answer or no Content-Type. Never the body (recon-ui.md section 3).
  contentType?: string | null
  // A redirect's Location header, for a 3xx only (recon-ui.md section 3 follows it within the
  // app's origin). Stays in the run: it can carry a concrete path.
  location?: string | null
  // For a `json` request whose answer has a JSON media type: its body. Stays in the gate's
  // process, for validation only.
  body?: AppJsonBody
  // For a `print` request answered with a 2xx: the hash. Absent when the content couldn't be read in full.
  print?: string
}

export interface BootedApp {
  // One status per request, in order, or null when the calls could not be made.
  // `timeoutMs` shortens the run limit they are made under.
  call(requests: AppRequest[], timeoutMs?: number): Promise<AppStatus[] | null>
  // The same calls, with the answer to each request's `contains` question.
  send(requests: AppRequest[], timeoutMs?: number): Promise<AppResponse[] | null>
  // Whether the app still answers, asked at the path it was ready on.
  alive(timeoutMs?: number): Promise<boolean>
  // End the app's container and keep its image, for `restart`.
  stop(): Promise<void>
  // Start the app again in a fresh container from the same image, and wait until it answers.
  // Null when it did, else why not. For an app booted with nothing beside it (no `beforeStart`).
  // It stops waiting after `timeoutMs`, when that is less than the app's own ready time.
  restart(timeoutMs?: number): Promise<{ failure: BootFailure; detail: string } | null>
  bootMs: number
  // The app's internal Docker network and its address on it, for a second container that drives
  // it from the same network (the UI driver, recon-ui.md section 2). Never reachable from outside.
  network: string
  url: string
}

export type BootFailure =
  | 'no-docker'
  | 'bad-qa-config'
  | 'no-plan'
  | 'no-start-command'
  | 'context-failed'
  // The repo's Dockerfile is a link out of the repository, which NEAT never follows.
  | 'outside-repo'
  | 'build-failed'
  | 'build-timed-out'
  | 'start-failed'
  // The app's container started and exited before it answered: the repo's app (neat#2214).
  | 'app-exited'
  // Docker says the app's container ran out of its memory, whatever code it exited with.
  | 'out-of-memory'
  // It exited because the sandbox forced it to an unprivileged user (exitedOverForcedUser): NEAT's.
  | 'user-refused'
  // The sandbox's own network, or a container beside the app, couldn't be started, or a file NEAT added to
  // the app's image was missing: NEAT's.
  | 'sandbox-failed'
  | 'not-ready'
  // It never answered on DEFAULT_PORT, NEAT's guess: neither .neat/qa.json nor the Dockerfile named a port.
  | 'port-guessed'

/**
 * The gate's reason for a boot that failed, where one fits (no-regression-gate.md section 5):
 * no Docker, a sandbox network or sidecar that couldn't start, a container Docker couldn't start
 * and a build context NEAT couldn't copy are NEAT's `sandbox-unavailable`, and so are NEAT's own
 * tools layer failing to build, a Dockerfile NEAT wouldn't follow out of the repository, no answer on the port NEAT guessed, and an exit over the user NEAT
 * forced (neat#2457). The rest are the repo's: a failed or timed-out build, an app that never
 * answered on its declared port (`repo-timeout`), a missing plan or start command or a malformed
 * .neat/qa.json (`no-runtime-plan`), and an app that exits before it answers (`service-exited`,
 * neat#2214). Every failure has one.
 */
export function bootFailureReason(failure: BootFailure): GateUnknownReason {
  // Total over BootFailure: every boot that fails says why and whose it is (neat#2238).
  switch (failure) {
    case 'no-docker':
    case 'sandbox-failed':
    case 'start-failed':
    case 'user-refused':
    case 'out-of-memory':
    case 'port-guessed':
    case 'outside-repo':
      return 'sandbox-unavailable'
    case 'build-failed':
      return 'build-failed'
    // Only NEAT's own git listing of its checkout throws here (context.ts): NEAT's side (neat-c7's review).
    case 'context-failed':
      return 'sandbox-unavailable'
    case 'build-timed-out':
    case 'not-ready':
      return 'repo-timeout'
    case 'no-plan':
    case 'no-start-command':
    case 'bad-qa-config':
      return 'no-runtime-plan'
    case 'app-exited':
      return 'service-exited'
  }
}

// `notes` are things the check's report should say whatever the outcome, such as a
// Dockerfile built without stage labels.
export type AppRunResult<T> =
  | { ok: true; value: T; notes: string[] }
  | AppNotStarted

/** `vague` when the failure doesn't say where the app itself stopped, so it can't be compared with another. */
export type AppNotStarted = { ok: false; failure: BootFailure; detail: string; notes: string[]; vague?: true }

// Failures of the machine or of NEAT's part, or that don't say how far the app got.
const VAGUE: ReadonlySet<BootFailure> = new Set(['no-docker', 'context-failed', 'sandbox-failed', 'start-failed', 'build-timed-out', 'out-of-memory'])
// Killed (137), or aborted (134), as Node does itself when its heap is full, which Docker doesn't report as a kill.
// Either is what running out of memory looks like, and it can hit either side at any step.
const KILLED = /exited (?:with code )?13[47]\b/

/**
 * Whether two sides stopped in the same way: the same kind of failure at the same step. `detail` is NEAT's own
 * sentence, made of the kind, the step and the exit code, and never holds the build's or the app's output.
 */
export function stoppedAlike(a: AppNotStarted, b: AppNotStarted): boolean {
  return !a.vague && !b.vague && a.failure === b.failure && a.detail === b.detail
}

/**
 * An optional seam before the app starts (sandbox-qa.md sections 8 and 9): given the app's built
 * image and its network, it may start containers beside it (the stub) and hand back an image to
 * run instead (a trust layer FROM the built one) and more environment. Its teardown runs with the
 * app's. Null means it couldn't, and the boot fails. Callers that don't pass it are unchanged.
 */
export type BeforeStart = (ctx: {
  exec: Exec
  network: string
  image: string
  id: string
  scratch: string
  /** Register an image this step will build, before its build starts, so a stopped run removes it. */
  hold: (image: string) => void
  /** The runtime of the image NEAT planned, or null when the image is the repo's own Dockerfile (never edited, sandbox-qa.md section 1). */
  planned: 'node' | 'python' | null
}) => Promise<{
  image?: string
  /** Where that image keeps the files this step added. */
  folder?: string
  env?: Record<string, string>
  teardown?: () => Promise<void>
} | { failed: string } | null>

export interface AppOptions extends PlanOptions {
  exec: Exec
  limits: SandboxLimits
  /** Memory of what `beforeStart` starts beside the app and a database, in MB. Infinity leaves the app the default. */
  besideMb?: number
  beforeStart?: BeforeStart
  /** Base's checkout, whose `app.start` starts both sides. Absent when there is only the one checkout. */
  configDir?: string
  /** Start it as the package itself does, whatever `app.start` says (own-start.ts). */
  packageStart?: true
  /** Up means still running this long after its start, with no answer asked for: an app NEAT knows no route of. */
  staysUpMs?: number
  /** When the build and the wait for an answer are cut short (epoch ms). The caller checks whether they were. */
  stopAt?: number
}

// Requests go to the request container a few at a time, so one call's arguments stay small.
const BATCH = 10

/**
 * Send requests in order until `stopAt` (epoch ms by `now`): no batch starts after it. The answers sent so far, which
 * may be fewer than the requests, or null when a batch could not be sent.
 */
export async function sendUntil(app: BootedApp, requests: AppRequest[], stopAt: number, now: () => number = Date.now): Promise<AppResponse[] | null> {
  const responses: AppResponse[] = []
  for (let i = 0; i < requests.length; i += BATCH) {
    if (now() >= stopAt) break
    const batch = await app.send(requests.slice(i, i + BATCH))
    if (batch === null) return null
    responses.push(...batch)
  }
  return responses
}

/** Send a long list of requests in order. null when any part of it could not be sent. */
export async function sendAll(app: BootedApp, requests: AppRequest[]): Promise<AppResponse[] | null> {
  const responses: AppResponse[] = []
  for (let i = 0; i < requests.length; i += BATCH) {
    const batch = await app.send(requests.slice(i, i + BATCH))
    if (batch === null) return null
    responses.push(...batch)
  }
  return responses
}

// The container that makes the requests. Node is used for its built-in fetch; the app's own
// image may have no HTTP client at all. Pinned by digest, so a run's images are reproducible
// (sandbox-qa.md section 1): the multi-arch index of node:20-slim as of 2026-12-13 (Node 20.20.2).
// The stub image builds FROM it too.
export const DRIVER_IMAGE = 'node:20-slim@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0'

// Calls each request in turn and prints one result per request: the status, the media type
// (lowercased, parameters dropped), and the answer to a `contains` question when one was asked.
// For a `json` request with a JSON answer, the parsed body, read up to the cap and no further.
// Redirects are reported, not followed, so a redirect to an outside host is never chased.
export const DRIVER_SCRIPT = `
const [base, json] = process.argv.slice(1)
const { createHash } = require('node:crypto')
const out = []
const capped = async (res) => {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > ${BODY_CAP}) { await reader.cancel().catch(() => {}); return null }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}
const main = async () => {
  for (const r of JSON.parse(json)) {
    try {
      const res = await fetch(base + r.path, { method: r.method, headers: r.headers, body: r.body, redirect: 'manual', signal: AbortSignal.timeout(10000) })
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || null
      const answer = { status: res.status, type }
      if (res.status >= 300 && res.status < 400) answer.location = res.headers.get('location')
      if (r.contains !== undefined) answer.contains = (await res.text()).includes(r.contains)
      else if (r.json && type && (type === 'application/json' || type.endsWith('+json'))) {
        const text = await capped(res)
        if (text === null) answer.body = { error: 'too-large' }
        else if (text.trim() === '') answer.body = { error: 'empty' }
        else { try { answer.body = { value: JSON.parse(text) } } catch { answer.body = { error: 'not-json' } } }
      }
      else if (r.print && res.ok) {
        // A stream that never ends is no reason to lose the status.
        const text = await capped(res).catch(() => null)
        const last = r.path.split('/').pop()
        const same = text && [r.path, encodeURIComponent(r.path), last].filter((p) => p.length > 1).reduce((t, p) => t.split(p).join('#'), text)
        if (text !== null) answer.print = createHash('sha256').update(same.replace(/[\\w+/=.:-]*\\d[\\w+/=.:-]*|[\\w+=-]{20,}/g, '#')).digest('hex')
      }
      out.push(answer)
    } catch { out.push(null) }
  }
  console.log(JSON.stringify(out))
}
main()
`

/**
 * The driver's last stdout line as one AppResponse per request, or null when it isn't a list
 * of the right length. A bare number (the older form) is a status alone; anything unreadable
 * is no answer.
 */
export function parseDriverAnswers(stdout: string, count: number): AppResponse[] | null {
  let answers: unknown
  try {
    answers = JSON.parse(stdout.trim().split('\n').pop() ?? '')
  } catch {
    return null
  }
  if (!Array.isArray(answers) || answers.length !== count) return null
  return answers.map((answer: unknown): AppResponse => {
    if (typeof answer === 'number') return { status: answer, contains: null, contentType: null }
    if (answer && typeof answer === 'object') {
      const { status, contains, type, location, body, print } = answer as { print?: unknown; status?: unknown; contains?: unknown; type?: unknown; location?: unknown; body?: unknown }
      if (typeof status === 'number') {
        const read = jsonBodyOf(body)
        return {
          status,
          contains: typeof contains === 'boolean' ? contains : null,
          contentType: typeof type === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type) ? type : null,
          ...(typeof location === 'string' && location.length > 0 && location.length <= 2048 ? { location } : {}),
          ...(read ? { body: read } : {}),
          ...(typeof print === 'string' && /^[0-9a-f]{64}$/.test(print) ? { print } : {}),
        }
      }
    }
    return { status: null, contains: null, contentType: null }
  })
}

function jsonBodyOf(body: unknown): AppJsonBody | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  if ('value' in body) return { value: (body as { value: unknown }).value }
  const error = (body as { error?: unknown }).error
  return error === 'empty' || error === 'not-json' || error === 'too-large' ? { error } : undefined
}

// Room on the driver's stdout for a batch of `json` answers (sendAll's ten, each up to BODY_CAP).
const JSON_OUTPUT_CAP = 32 * 1024 * 1024

const DEFAULT_PORT = 3000
const DEFAULT_READY_SECONDS = 60
const READY_POLL_MS = 500

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function exposedPort(dockerfile: string): Promise<number | null> {
  const text = await fs.readFile(dockerfile, 'utf8').catch(() => '')
  const match = text.match(/^[^\S\r\n\u2028\u2029]*EXPOSE\s+(\d{1,5})/im)
  return match ? Number(match[1]) : null
}

/**
 * Build the checkout at `dir`, start its app, wait until it answers, hand it to `use`, and
 * clean up. How the app starts comes from `.neat/qa.json` first, then the package's start
 * script, then the repo's own Dockerfile. With none of those there is nothing to boot.
 */
export async function withSandboxedApp<T>(
  dir: string,
  options: AppOptions,
  use: (app: BootedApp) => Promise<T>,
): Promise<AppRunResult<T>> {
  const { exec } = options
  const notes: string[] = []
  const fail = (failure: BootFailure, detail: string, unnamed = false): AppRunResult<T> => ({
    ok: false,
    failure,
    detail,
    notes,
    ...(unnamed || VAGUE.has(failure) || KILLED.test(detail) ? { vague: true as const } : {}),
  })
  const msLeft = (): number => Math.max(1, (options.stopAt ?? Infinity) - Date.now())

  if (!(await dockerAvailable(exec))) return fail('no-docker', 'Docker is not available')
  // Sized to the machine, unless the caller set a limit of its own.
  const sized = options.limits.memoryMb === DEFAULT_LIMITS.memoryMb
  const limits = sized ? { ...options.limits, memoryMb: await appMemoryMb(exec, options.besideMb) } : options.limits
  const qa = await readAppConfig(dir, options.configDir)
  if (!qa.ok) return fail('bad-qa-config', qa.reason)
  const appConfig = options.packageStart ? { ...qa.app, start: undefined } : qa.app

  const planned = await planImage(dir, options)
  const repoDockerfile = path.join(dir, 'Dockerfile')
  const hasRepoDockerfile = await fs.access(repoDockerfile).then(
    () => true,
    () => false,
  )

  // null means "run the image's own command", which only the repo's Dockerfile has.
  let command: string[] | null
  let useRepoDockerfile = false
  // The package's build runs in the image only for a start from its start script (sandbox-qa.md section 3).
  let buildFirst = false
  if (appConfig.start) {
    if (!planned.ok) return fail('no-plan', planned.reason)
    command = ['sh', '-c', appConfig.start]
  } else if (planned.ok && planned.plan.startCommand) {
    command = planned.plan.startCommand
    buildFirst = true
  } else if (hasRepoDockerfile && (await monorepoGlobs(dir)) === null) {
    command = null
    useRepoDockerfile = true
  } else if (hasRepoDockerfile) {
    // A workspace monorepo's root is a container, not an app: its Dockerfile builds something
    // else (on neat itself, NEAT's own daemon image), so it is never booted (neat#2217).
    return fail('no-start-command', 'no start command for this monorepo root: set app.start in .neat/qa.json')
  } else {
    return fail('no-start-command', 'no start command was found (.neat/qa.json, a start script, or a Dockerfile)')
  }

  // The repo's own Dockerfile is read from the checkout, so one git ignores is still used, but never through a link
  // out of the repository (context.ts).
  if (useRepoDockerfile && (await leavesRepository(dir, repoDockerfile))) return fail('outside-repo', "the repo's Dockerfile points outside the repository, so NEAT did not build from it")
  const declaredPort = appConfig.port ?? (useRepoDockerfile ? await exposedPort(repoDockerfile) : null)
  const port = declaredPort ?? DEFAULT_PORT
  const readyPath = appConfig.ready?.path ?? '/'
  const readyMs = (appConfig.ready?.timeoutSeconds ?? DEFAULT_READY_SECONDS) * 1000

  const id = randomBytes(6).toString('hex')
  const image = `neat-sandbox-${id}`
  const network = `neat-sandbox-net-${id}`
  const appName = `neat-sandbox-app-${id}`
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-'))
  const resources: SandboxResources = { containers: [appName], networks: [network], images: [image], labels: [id], dirs: [scratch] }
  const release = holdResources(resources)
  let driverRuns = 0
  let beforeTeardown: (() => Promise<void>) | undefined

  const drive = async (requests: AppRequest[], timeoutMs: number): Promise<AppResponse[] | null> => {
    const name = `neat-sandbox-driver-${id}-${driverRuns++}`
    resources.containers.push(name)
    try {
      const result = await exec(
        'docker',
        [
          'run',
          '--name',
          name,
          '--network',
          network,
          '--memory',
          '256m',
          '--memory-swap',
          '256m',
          '--cpus',
          '1',
          '--pids-limit',
          '128',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--user',
          'node',
          DRIVER_IMAGE,
          'node',
          '-e',
          DRIVER_SCRIPT,
          `http://${appName}:${port}`,
          JSON.stringify(requests),
        ],
        { timeoutMs, ...(requests.some((r) => r.json) ? { outputCap: JSON_OUTPUT_CAP } : {}) },
      )
      if (result.code !== 0 || result.timedOut) return null
      return parseDriverAnswers(result.stdout, requests.length)
    } catch {
      return null
    } finally {
      await removeContainer(exec, name)
    }
  }

  try {
    // The build reads a filtered copy of the checkout, never the checkout (context.ts). The
    // Dockerfile sits outside that copy, the repo's own included.
    const contextDir = path.join(scratch, 'context')
    try {
      const left = envNote(await copyBuildContext(dir, contextDir))
      if (left) notes.push(left)
    } catch (err) {
      if (err instanceof BuildContextError) return fail('context-failed', err.message)
      throw err
    }
    const dockerfile = path.join(scratch, 'Dockerfile')
    const source = useRepoDockerfile
      ? await fs.readFile(repoDockerfile, 'utf8')
      : planned.ok
        ? withBuildStep(planned.plan.dockerfile, buildFirst ? planned.plan.buildCommand : null)
        : null
    if (source !== null) {
      const labelled = labelStagesIfSafe(source, id)
      if (!labelled.labelled) notes.push(STAGES_NOT_LABELLED)
      await fs.writeFile(dockerfile, labelled.dockerfile)
    }
    const build = await buildImage(exec, { contextDir, dockerfile, tag: image, id, timeoutMs: Math.min(limits.buildTimeoutMs, msLeft()) })
    if (build.timedOut) return fail('build-timed-out', 'the sandbox image did not build in time')
    if (build.code !== 0 && !useRepoDockerfile && toolsLayerFailed(build)) return fail('sandbox-failed', "NEAT's own build tools could not be installed in the sandbox image")
    if (build.code !== 0) {
      const step = useRepoDockerfile || source === null ? '' : failedPlannedStep(build, source)
      return fail('build-failed', `the sandbox image did not build${step ? ` (${step})` : ''}`, step === '')
    }

    if (!(await createInternalNetwork(exec, network))) return fail('sandbox-failed', 'the sandbox network could not be created')
    let runImage = image
    let extraEnv: Record<string, string> = {}
    let neatFolder: string | undefined
    if (options.beforeStart) {
      const plannedRuntime = !useRepoDockerfile && planned.ok ? planned.plan.runtime : null
      const before = await options.beforeStart({ exec, network, image, id, scratch, planned: plannedRuntime, hold: (img) => void resources.images.push(img) }).catch(() => null)
      if (!before) return fail('sandbox-failed', 'the containers beside the app could not be started')
      // A step that says which part failed is reported as that, so one sentence never covers two problems.
      if ('failed' in before) return fail('sandbox-failed', before.failed)
      if (before.teardown) beforeTeardown = before.teardown
      if (before.image) runImage = before.image
      neatFolder = before.folder
      extraEnv = before.env ?? {}
    }
    const env = { PORT: String(port), ...(appConfig.env ?? {}), ...extraEnv }
    // A repo's own Dockerfile may leave the image running as root. The sandbox does not.
    const user = useRepoDockerfile && (await imageRunsAsRoot(exec, image)) ? UNPRIVILEGED_USER : undefined
    // What started the app, for a reason that says exactly what ran (neat#2214): never the
    // command's text, which is the repo's, only where it came from and as whom.
    const startedBy = appConfig.start
      ? 'the start command in .neat/qa.json'
      : useRepoDockerfile
        ? `the repo's Dockerfile's own command${user ? ', run as an unprivileged user since the image runs as root' : ''} (no start script or .neat/qa.json start was found)`
        : 'the start script'
    // Whose image it was, for the ruling on a planned image's side: NEAT's plan, or the repo's own Dockerfile.
    const imageBy = useRepoDockerfile ? "the repo's own Dockerfile" : buildFirst && planned.ok && planned.plan.buildCommand ? "NEAT's planned image, built with the package's build script" : "NEAT's planned image"
    let bootMs = 0
    const refusal = (failure: BootFailure, detail: string): { failure: BootFailure; detail: string } => ({ failure, detail })
    const boot = async (withinMs = Infinity): Promise<{ failure: BootFailure; detail: string } | null> => {
      reportStep('boot')
      const started = Date.now()
      const start = await exec('docker', appArgs({ image: runImage, name: appName, network, command, env, limits, user }), {
        timeoutMs: Math.min(60_000, withinMs),
      })
      // 126 and 127 are Docker saying the image's command can't be run or isn't there: the repo's
      // image, so the repo's side (service-exited). Any other refusal is the sandbox's.
      const overUser = async (): Promise<boolean> => user !== undefined && (await exitedOverForcedUser(exec, appName))
      const refused = `the app was refused something its image's own user is allowed, because the sandbox runs it as an unprivileged user (${startedBy})`
      if (start.code === 126 || start.code === 127) {
        return refusal('app-exited', `the app's command could not be run in its image (docker exit ${start.code}; ${startedBy}, in ${imageBy})`)
      }
      if (start.code !== 0) return refusal('start-failed', `the app container did not start (${startedBy})`)

      const outOfMemory = refusal('out-of-memory', `the app ran out of the ${limits.memoryMb} MB of memory NEAT's sandbox gives it, before it answered (${startedBy})`)
      let ready = false
      let oom = false
      while (Date.now() - started < Math.min(readyMs, withinMs)) {
        const running = await exec('docker', ['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}', appName], { timeoutMs: 10_000 })
        const [state, exitCode, killed] = running.stdout.trim().split(/\s+/)
        oom = killed === 'true'
        if (state !== 'true') {
          // Before the exit code: with only a child process killed, the app exits with a code of its own.
          if (oom) return outOfMemory
          if (await overUser()) return refusal('user-refused', refused)
          if (neatFolder && (await exitedOverNeatFiles(exec, appName, neatFolder))) return refusal('sandbox-failed', `the app stopped because a file NEAT added to its image was missing (${startedBy})`)
          const exited = exitCode !== undefined && /^\d+$/.test(exitCode) ? `exited with code ${exitCode}` : 'exited'
          return refusal('app-exited', `the app ${exited} before it answered (${startedBy}, in ${imageBy})`)
        }
        if (options.staysUpMs !== undefined) {
          if (Date.now() - started >= options.staysUpMs) {
            ready = true
            break
          }
          await sleep(Math.min(READY_POLL_MS, options.staysUpMs))
          continue
        }
        const probe = await drive([{ method: 'GET', path: readyPath }], Math.min(20_000, Math.max(1, withinMs - (Date.now() - started))))
        if (probe && probe[0] && probe[0].status !== null) {
          ready = true
          break
        }
        await sleep(READY_POLL_MS)
      }
      if (!ready) {
        if (oom) return outOfMemory
        // On NEAT's own guess at the port, the repo has a port to say, not an app that's too slow (neat-c7's review).
        if (declaredPort === null) {
          return refusal('port-guessed', `the app did not answer on port ${port}, NEAT's default, within ${Math.round(readyMs / 1000)}s: set app.port in .neat/qa.json`)
        }
        return refusal('not-ready', `the app did not answer on port ${port} within ${Math.round(readyMs / 1000)}s`)
      }
      bootMs = Date.now() - started
      return null
    }
    const booted = await boot(msLeft())
    if (booted) return fail(booted.failure, booted.detail)

    const send = (requests: AppRequest[], timeoutMs = Infinity): Promise<AppResponse[] | null> => drive(requests, Math.min(limits.runTimeoutMs, timeoutMs))
    const app: BootedApp = {
      send: (requests, timeoutMs) => send(requests, timeoutMs),
      call: async (requests, timeoutMs) => (await send(requests, timeoutMs))?.map((response) => response.status) ?? null,
      alive: async (timeoutMs) => ((await send([{ method: 'GET', path: readyPath }], timeoutMs))?.[0]?.status ?? null) !== null,
      stop: () => removeContainer(exec, appName),
      restart: async (timeoutMs) => {
        await removeContainer(exec, appName)
        return boot(timeoutMs)
      },
      bootMs,
      network,
      url: `http://${appName}:${port}`,
    }
    return { ok: true, value: await use(app), notes }
  } finally {
    await removeContainer(exec, appName)
    if (beforeTeardown) await beforeTeardown().catch(() => undefined)
    await removeNetwork(exec, network)
    await removeBuild(exec, image, id)
    await fs.rm(scratch, { recursive: true, force: true })
    release()
  }
}
