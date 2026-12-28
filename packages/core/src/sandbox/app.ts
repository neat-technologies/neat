import type { GateUnknownReason } from '@neat.is/types'
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appArgs,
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
import { monorepoGlobs } from './test-scope.js'
import { currentSettingsRun, leaveSchemaOut, portSetting, withSettingsEnv, writeSettings, type EmptyDatabase, type PrintedLine } from './settings-run.js'
import { BuildContextError, copyBuildContext, envNote, leavesRepository } from './context.js'
import { readQaConfig } from './qa-config.js'
import { withoutOutsideDatabases } from './outside-address.js'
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
}

export interface BootedApp {
  // One status per request, in order, or null when the calls could not be made.
  // `timeoutMs` shortens the run limit they are made under.
  call(requests: AppRequest[], timeoutMs?: number): Promise<AppStatus[] | null>
  // The same calls, with the answer to each request's `contains` question.
  send(requests: AppRequest[], timeoutMs?: number): Promise<AppResponse[] | null>
  // End the app's container and keep its image, for `restart`.
  stop(): Promise<void>
  // Start the app again in a fresh container from the same image, and wait until it answers.
  // Null when it did, else why not. For an app booted with nothing beside it (no `beforeStart`).
  // It stops waiting after `timeoutMs`, when that is less than the app's own ready time.
  restart(timeoutMs?: number): Promise<{ failure: BootFailure; detail: string } | null>
  bootMs: number
  // That and its empty database, when it has one: what `restart` takes.
  startMs: number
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
  // It exited because the sandbox forced it to an unprivileged user (exitedOverForcedUser): NEAT's.
  | 'user-refused'
  // The sandbox's own network, or a container beside the app, couldn't be started, or a file NEAT added to
  // the app's image was missing: NEAT's.
  | 'sandbox-failed'
  | 'not-ready'
  // It never answered on DEFAULT_PORT, NEAT's guess: neither .neat/qa.json nor the Dockerfile named a port.
  | 'port-guessed'
  // The run's own empty database didn't start: NEAT's. The repo's migrations or seed failed on it (section 11).
  | 'database-failed'
  | 'migrations-failed'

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
    case 'migrations-failed':
      return 'service-exited'
    case 'database-failed':
      return 'test-data-unavailable'
  }
}

// `notes` are things the check's report should say whatever the outcome, such as a
// Dockerfile built without stage labels.
export type AppRunResult<T> =
  | { ok: true; value: T; notes: string[] }
  | { ok: false; failure: BootFailure; detail: string; notes: string[] }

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
  beforeStart?: BeforeStart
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
      const { status, contains, type, location, body } = answer as { status?: unknown; contains?: unknown; type?: unknown; location?: unknown; body?: unknown }
      if (typeof status === 'number') {
        const read = jsonBodyOf(body)
        return {
          status,
          contains: typeof contains === 'boolean' ? contains : null,
          contentType: typeof type === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type) ? type : null,
          ...(typeof location === 'string' && location.length > 0 && location.length <= 2048 ? { location } : {}),
          ...(read ? { body: read } : {}),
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

const LOG_CAP = 256 * 1024
/** All an exited app printed, and whether that is all of it. Read inside the run and never kept (section 11). */
async function printed(exec: Exec, container: string): Promise<{ lines: PrintedLine[]; whole: boolean }> {
  const r = await exec('docker', ['logs', '--timestamps', container], { timeoutMs: 10_000, outputCap: LOG_CAP })
  const lines = inOrder(r.stdout, r.stderr)
  return { lines: lines ?? [], whole: lines !== null && r.code === 0 && !r.timedOut && r.stdout.length < LOG_CAP && r.stderr.length < LOG_CAP }
}

/** Two streams' lines by when Docker recorded each one. Null when a line has no time. */
export function inOrder(stdout: string, stderr: string): PrintedLine[] | null {
  const out: PrintedLine[] = []
  for (const [stream, text] of [['stdout', stdout], ['stderr', stderr]] as const) {
    for (const line of text.split('\n')) {
      if (line === '') continue
      const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z ?(.*)$/s.exec(line)
      if (!m) return null
      out.push({ text: m[3]!, at: Date.parse(`${m[1]}Z`) * 1000 + Number((m[2] ?? '').padEnd(6, '0').slice(0, 6)), stream })
    }
  }
  // Equal times keep each stream's own order.
  return out.sort((a, b) => a.at - b.at)
}

async function exposedPort(dockerfile: string): Promise<number | null> {
  const text = await fs.readFile(dockerfile, 'utf8').catch(() => '')
  const match = text.match(/^\s*EXPOSE\s+(\d{1,5})/im)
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
  const { exec, limits } = options
  const notes: string[] = []
  const fail = (failure: BootFailure, detail: string): AppRunResult<T> => ({ ok: false, failure, detail, notes })

  if (!(await dockerAvailable(exec))) return fail('no-docker', 'Docker is not available')
  const qa = await readQaConfig(dir)
  if (!qa.ok) return fail('bad-qa-config', qa.reason)
  const appConfig = qa.config.app ?? {}

  // The repo's example settings and an empty database, in a check's second way only (section 11).
  const way = currentSettingsRun()
  const settings = way?.forDir(dir) ?? null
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
  // With no port declared, the app's own setting may say one (section 11). Compose may only publish on it, so NEAT's default is asked too.
  const fromSettings = declaredPort === null && settings ? portSetting(settings.env) : null
  const firstPort = declaredPort ?? fromSettings?.port ?? DEFAULT_PORT
  const ports = fromSettings ? [...new Set([firstPort, DEFAULT_PORT])] : [firstPort]
  let port = firstPort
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
  let database: EmptyDatabase | undefined
  // An app in its database's network namespace answers at the database's address.
  let host = appName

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
          `http://${host}:${port}`,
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
    if (settings) await writeSettings(contextDir, settings)
    // The build has no database, so what a build script does to one is the migrations' to do.
    if (way && settings?.database && buildFirst && (await leaveSchemaOut(contextDir))) way.schemaLeftOut = true
    const dockerfile = path.join(scratch, 'Dockerfile')
    const source = useRepoDockerfile
      ? await fs.readFile(repoDockerfile, 'utf8')
      : planned.ok
        ? withBuildStep(settings ? withSettingsEnv(planned.plan.dockerfile, settings.env) : planned.plan.dockerfile, buildFirst ? planned.plan.buildCommand : null)
        : null
    if (source !== null) {
      const labelled = labelStagesIfSafe(source, id)
      if (!labelled.labelled) notes.push(STAGES_NOT_LABELLED)
      await fs.writeFile(dockerfile, labelled.dockerfile)
    }
    const build = await buildImage(exec, { contextDir, dockerfile, tag: image, id, timeoutMs: limits.buildTimeoutMs })
    if (build.timedOut) return fail('build-timed-out', 'the sandbox image did not build in time')
    if (build.code !== 0 && !useRepoDockerfile && toolsLayerFailed(build)) return fail('sandbox-failed', "NEAT's own build tools could not be installed in the sandbox image")
    if (build.code !== 0) {
      const step = useRepoDockerfile || source === null ? '' : failedPlannedStep(build, source)
      return fail('build-failed', `the sandbox image did not build${step ? ` (${step})` : ''}`)
    }

    if (!(await createInternalNetwork(exec, network))) return fail('sandbox-failed', 'the sandbox network could not be created')
    // A repo's own Dockerfile may leave the image running as root. The sandbox does not.
    const user = useRepoDockerfile && (await imageRunsAsRoot(exec, image)) ? UNPRIVILEGED_USER : undefined
    way?.otherUser.set(dir, user !== undefined)
    let databaseMs = 0
    // A new, empty one with the repo's migrations and seed, for each start of the app.
    const newDatabase = async (withinMs = Infinity): Promise<{ failure: BootFailure; detail: string } | null> => {
      if (!way || !settings?.database) return null
      const began = Date.now()
      await database?.teardown()
      database = await way.database({ exec, dir, settings: { ...settings, database: settings.database }, run: way, image, limits: { ...limits, runTimeoutMs: Math.min(limits.runTimeoutMs, withinMs) }, network, ...(user ? { user } : {}), hold: (kind, name) => void (kind === 'container' ? resources.containers : resources.networks).push(name) })
      databaseMs = Date.now() - began
      if (!database.ok && database.why === 'database') return { failure: 'database-failed', detail: database.unfinished ? `the repo's own ${database.unfinished} did not run to an end in the sandbox` : "the run's empty database did not become ready" }
      if (!database.ok) return { failure: 'migrations-failed', detail: `the repo's own ${database.why === 'seed' ? 'seed' : 'migrations'} failed on an empty database` }
      host = database.container
      return null
    }
    const noDatabase = await newDatabase()
    if (noDatabase) return fail(noDatabase.failure, noDatabase.detail)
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
    const env = { PORT: String(firstPort), ...(settings ? withoutOutsideDatabases(appConfig.env ?? {}).values : (appConfig.env ?? {})), ...(settings?.env ?? {}), ...extraEnv }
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
      const start = await exec('docker', appArgs({ image: runImage, name: appName, network: database?.ok ? database.network : network, command, env, limits, user }), {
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

      let ready = false
      while (Date.now() - started < Math.min(readyMs, withinMs)) {
        const running = await exec('docker', ['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', appName], { timeoutMs: 10_000 })
        const [state, exitCode] = running.stdout.trim().split(/\s+/)
        if (state !== 'true') {
          if (await overUser()) return refusal('user-refused', refused)
          if (neatFolder && (await exitedOverNeatFiles(exec, appName, neatFolder))) return refusal('sandbox-failed', `the app stopped because a file NEAT added to its image was missing (${startedBy})`)
          if (way) way.exited.set(dir, { ...(await printed(exec, appName)), code: /^\d+$/.test(exitCode ?? '') ? Number(exitCode) : null })
          const exited = exitCode !== undefined && /^\d+$/.test(exitCode) ? `exited with code ${exitCode}` : 'exited'
          return refusal('app-exited', `the app ${exited} before it answered (${startedBy}, in ${imageBy})`)
        }
        for (const candidate of ports) {
          port = candidate
          const probe = await drive([{ method: 'GET', path: readyPath }], Math.min(20_000, Math.max(1, withinMs - (Date.now() - started))))
          ready = probe?.[0] !== undefined && probe[0].status !== null
          if (ready) break
        }
        if (ready) break
        await sleep(READY_POLL_MS)
      }
      if (!ready) {
        // On NEAT's own guess at the port, the repo has a port to say, not an app that's too slow (neat-c7's review).
        if (fromSettings) {
          return refusal('port-guessed', `the app did not answer on the port ${fromSettings.name} names in its example settings, or on ${DEFAULT_PORT}, NEAT's default, within ${Math.round(readyMs / 1000)}s: set app.port in .neat/qa.json`)
        }
        if (declaredPort === null) {
          return refusal('port-guessed', `the app did not answer on port ${port}, NEAT's default, within ${Math.round(readyMs / 1000)}s: set app.port in .neat/qa.json`)
        }
        return refusal('not-ready', `the app did not answer on port ${port} within ${Math.round(readyMs / 1000)}s`)
      }
      bootMs = Date.now() - started
      return null
    }
    const booted = await boot()
    if (booted) return fail(booted.failure, booted.detail)

    const send = (requests: AppRequest[], timeoutMs = Infinity): Promise<AppResponse[] | null> => drive(requests, Math.min(limits.runTimeoutMs, timeoutMs))
    const app: BootedApp = {
      send: (requests, timeoutMs) => send(requests, timeoutMs),
      call: async (requests, timeoutMs) => (await send(requests, timeoutMs))?.map((response) => response.status) ?? null,
      stop: () => removeContainer(exec, appName),
      restart: async (timeoutMs) => {
        const began = Date.now()
        await removeContainer(exec, appName)
        return (await newDatabase(timeoutMs)) ?? boot(timeoutMs === undefined ? undefined : Math.max(1, timeoutMs - (Date.now() - began)))
      },
      bootMs,
      startMs: databaseMs + bootMs,
      network,
      get url() {
        return `http://${host}:${port}`
      },
    }
    return { ok: true, value: await use(app), notes }
  } finally {
    await removeContainer(exec, appName)
    if (beforeTeardown) await beforeTeardown().catch(() => undefined)
    if (database) await database.teardown().catch(() => undefined)
    await removeNetwork(exec, network)
    await removeBuild(exec, image, id)
    await fs.rm(scratch, { recursive: true, force: true })
    release()
  }
}
