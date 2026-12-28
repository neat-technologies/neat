import { spawn } from 'node:child_process'
import path from 'node:path'
import { killGroup, sandboxStopping, watchChild } from './cleanup.js'
import { reportStep } from '../gate-progress.js'

// The Docker calls the gate's sandbox makes (#1777). Everything goes through one `Exec`
// so a test can stand in for the docker binary; the runtime path always spawns the real
// one. Nothing here reads a container's output into a verdict: callers get exit codes and
// timings, and decide what to report.

export interface ExecResult {
  // The process exit code, or null when it could not be spawned or was killed.
  code: number | null
  // True when the time cap ran out and the process was killed.
  timedOut: boolean
  stdout: string
  stderr: string
  durationMs: number
}

// `input`, when given, is written to the process's stdin and then closed: how a value that must never
// sit on a command line (a case's expected recipients) reaches a container. Otherwise stdin is closed.
// `outputCap` raises how much of stdout and stderr is kept, for a caller that reads data back (the
// request container's `json` answers, app.ts).
// `keepTail`: past the cap, keep the last `outputCap` characters as well as the first, joined by a
// marker line, so a run's closing summary survives a chatty run (the tests check reads it).
// `stopAtCap`: end the process once `outputCap` characters of stdout are there, for a caller that needs only
// the start of what it would write.
export type Exec = (cmd: string, args: string[], opts: { timeoutMs: number; input?: string; outputCap?: number; keepTail?: boolean; stopAtCap?: boolean }) => Promise<ExecResult>

// Enough to read an exit summary, small enough that a chatty test run cannot fill memory.
const OUTPUT_CAP = 64 * 1024

export const spawnExec: Exec = (cmd, args, { timeoutMs, input, outputCap = OUTPUT_CAP, keepTail = false, stopAtCap = false }) =>
  new Promise((resolve) => {
    // Once a stop signal has arrived nothing new is started and no call returns (cleanup.ts):
    // the run stays where it is while everything it made is removed, and the process then
    // ends on the signal. Returning here would let the run carry on to a verdict and an exit
    // of its own before the removal is done.
    if (sandboxStopping()) return
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    // With keepTail, what came past the cap, cut to its last `outputCap` characters.
    let stdoutTail = ''
    let stderrTail = ''
    let timedOut = false
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (sandboxStopping()) return
      const joined = (head: string, tail: string): string => (tail ? `${head}\n[... output cut ...]\n${tail}` : head)
      resolve({ code, timedOut, stdout: joined(stdout, stdoutTail), stderr: joined(stderr, stderrTail), durationMs: Date.now() - started })
    }
    // Its own process group, so that ending it ends what it started too. `docker build` hands
    // the work to a separate plugin process, which outlives a client killed on its own and
    // goes on to tag the image.
    const child = spawn(cmd, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true })
    watchChild(child)
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined)
      child.stdin.end(input)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child)
    }, timeoutMs)
    // Both are pipes (stdio: [..., 'pipe', 'pipe']), so they're never null here.
    child.stdout!.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      const room = outputCap - stdout.length
      if (room > 0) stdout += text.slice(0, room)
      if (stopAtCap && stdout.length >= outputCap) killGroup(child)
      if (keepTail && text.length > Math.max(room, 0)) stdoutTail = (stdoutTail + text.slice(Math.max(room, 0))).slice(-outputCap)
    })
    child.stderr!.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      const room = outputCap - stderr.length
      if (room > 0) stderr += text.slice(0, room)
      if (keepTail && text.length > Math.max(room, 0)) stderrTail = (stderrTail + text.slice(Math.max(room, 0))).slice(-outputCap)
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
  })

export interface SandboxLimits {
  memoryMb: number
  cpus: number
  pids: number
  // Docker has no time cap of its own, so these are enforced by killing the client and
  // then removing the container.
  buildTimeoutMs: number
  runTimeoutMs: number
}

export const DEFAULT_LIMITS: SandboxLimits = {
  memoryMb: 2048,
  cpus: 2,
  pids: 512,
  buildTimeoutMs: 10 * 60_000,
  runTimeoutMs: 10 * 60_000,
}

const HOUSEKEEPING_TIMEOUT_MS = 30_000

// What the machine keeps back from a test run, and what one test worker is counted at.
const RESERVED_MB = 2048
const WORKER_MB = 1024

/**
 * A test run's memory and CPUs (sandbox-qa.md section 1): the machine Docker runs on, less what the
 * gate's own process needs, since checks run one at a time and nothing else of the run is up. The
 * defaults when Docker can't say.
 */
export async function testRunSize(exec: Exec): Promise<Pick<SandboxLimits, 'memoryMb' | 'cpus'>> {
  const info = await exec('docker', ['info', '--format', '{{.MemTotal}} {{.NCPU}}'], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
  const m = info.code === 0 ? /^(\d+) (\d+)$/.exec(info.stdout.trim()) : null
  const totalMb = m ? Math.floor(Number(m[1]) / (1024 * 1024)) : 0
  const cpus = m ? Number(m[2]) : 0
  if (totalMb <= 0 || cpus <= 0) return { memoryMb: DEFAULT_LIMITS.memoryMb, cpus: DEFAULT_LIMITS.cpus }
  return { memoryMb: Math.max(DEFAULT_LIMITS.memoryMb, totalMb - Math.max(RESERVED_MB, Math.ceil(totalMb / 4))), cpus }
}

/** How many test workers fit: one per WORKER_MB, never more than the CPUs. */
export function testWorkers(limits: Pick<SandboxLimits, 'memoryMb' | 'cpus'>): number {
  return Math.max(1, Math.min(Math.floor(limits.cpus), Math.floor(limits.memoryMb / WORKER_MB)))
}

/**
 * The variables that go with a worker cap. The cap itself is the CPUs the container sees (`pinCpus`),
 * which every runner sizes itself by, because Vitest's maximum is an override: it would raise a repo
 * that asks for one worker. Its minimum is lowered to 1, since a minimum above the maximum makes
 * Vitest 2 run nothing. pytest-xdist's applies only to `-n auto`, which may count the
 * machine's CPUs instead.
 */
export function workerEnv(workers: number): Record<string, string> {
  return { VITEST_MIN_THREADS: '1', VITEST_MIN_FORKS: '1', PYTEST_XDIST_AUTO_NUM_WORKERS: String(workers) }
}

export async function dockerAvailable(exec: Exec): Promise<boolean> {
  // Asking for the server version fails when the CLI is installed but the daemon is down.
  const result = await exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 })
  return result.code === 0 && !result.timedOut
}

// Every image a sandbox build makes carries this label with the run's id as its value, so
// what a build leaves can be found without knowing its name: the layers an interrupted build
// got as far as have no tag.
export const SANDBOX_LABEL = 'neat-sandbox'

/**
 * The Dockerfile with a LABEL line after each FROM. The `--label` flag alone is not enough:
 * the older builder applies it only at the end, so the layers and the build container of a
 * build that never finished would carry nothing. Under BuildKit a LABEL line changes no
 * later layer's cache key; the older builder misses the cache for the steps after it. Lines
 * inside a continued instruction or a here-document are left alone. Only call this on a
 * Dockerfile `stageLabelsAreSafe` accepts; `labelStagesIfSafe` does both.
 */
export function labelStages(dockerfile: string, id: string): string {
  const out: string[] = []
  // Inside an instruction that a trailing backslash carries onto the next line.
  let continued = false
  // The instruction being continued is a FROM, and its label is still owed.
  let owed = false
  let heredocEnd: string | null = null
  for (const line of dockerfile.split('\n')) {
    out.push(line)
    const text = line.replace(/\r$/, '')
    if (heredocEnd !== null) {
      if (text.trim() === heredocEnd) heredocEnd = null
      continue
    }
    if (/^\s*#/.test(text)) continue
    const isFrom = !continued && /^\s*FROM\s/i.test(text)
    continued = /\\\s*$/.test(text)
    if (isFrom) owed = true
    if (owed) {
      if (!continued) {
        out.push(`LABEL ${SANDBOX_LABEL}=${id}`)
        owed = false
      }
      continue
    }
    const heredoc = /<<-?\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/.exec(text)
    if (heredoc) {
      heredocEnd = heredoc[1]!
      continued = false
    }
  }
  return out.join('\n')
}

// Shapes the LABEL writer can't follow for certain (#1890, #1891): an escape directive (a
// backtick continuation), any here-document or `<<` at all (two on one line, `<<<word`,
// `$((x<<N))`), and a backslash continuation that runs into a blank line, a comment or the
// end of the file. A Dockerfile with any of them is built exactly as written.
function stageLabelsAreSafe(dockerfile: string): boolean {
  const lines = dockerfile.split('\n').map((l) => l.replace(/\r$/, ''))
  for (const line of lines) {
    if (!/^\s*#/.test(line)) break
    if (/^\s*#\s*escape\s*=/i.test(line)) return false
  }
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!
    if (/^\s*#/.test(text)) continue
    if (text.includes('<<')) return false
    if (/\\\s*$/.test(text)) {
      const next = lines[i + 1]
      if (next === undefined || next.trim() === '' || /^\s*#/.test(next)) return false
    }
  }
  return true
}

/** The note a check's detail carries when the Dockerfile was built without stage labels. */
export const STAGES_NOT_LABELLED = 'stages not labelled: NEAT could not parse the Dockerfile safely, so it was built as written'

/**
 * Label each stage when the Dockerfile is one `labelStages` reads for certain, and leave it
 * exactly as written otherwise (Deniz, 2026-12-07, #1890 and #1891). An unlabelled build is
 * still found by `--label` once it finishes and by name, and the caller says "stages not
 * labelled" in its report.
 */
export function labelStagesIfSafe(dockerfile: string, id: string): { dockerfile: string; labelled: boolean } {
  if (!stageLabelsAreSafe(dockerfile)) return { dockerfile, labelled: false }
  return { dockerfile: labelStages(dockerfile, id), labelled: true }
}

export function buildImage(
  exec: Exec,
  opts: { contextDir: string; dockerfile: string; tag: string; id: string; timeoutMs: number },
): Promise<ExecResult> {
  reportStep('build')
  return exec(
    'docker',
    ['build', '--quiet', '--label', `${SANDBOX_LABEL}=${opts.id}`, '--file', opts.dockerfile, '--tag', opts.tag, opts.contextDir],
    { timeoutMs: opts.timeoutMs },
  )
}

/**
 * Which command of an image NEAT planned failed its build, with the exit code, or '' when docker's error
 * names none of them. The text is `planned`'s own line, never the build's log, which can hold the
 * repo's code or a secret (sandbox-qa.md section 2). Never call it with the repo's own Dockerfile.
 */
export function failedPlannedStep(build: { stdout: string; stderr: string }, planned: string): string {
  const said = `${build.stderr}\n${build.stdout}`.split('\n').flatMap((line) => {
    const m = /\/bin\/sh -c (.*)["'] (?:did not complete successfully: exit code|returned a non-zero code): (\d+)/.exec(line)
    return m ? [{ command: m[1]!.replaceAll('\\"', '"'), code: m[2]! }] : []
  })
  for (const line of planned.split('\n')) {
    const hit = line.startsWith('RUN ') ? said.find((s) => s.command === line.slice(4)) : undefined
    if (hit) return `\`${hit.command}\` exited ${hit.code}`
  }
  return ''
}

// A build that failed fetching from a registry, its only network step (an attach layer's npm install).
const FETCH_FAILURE = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|network (?:is )?unreachable|fetch failed|ERR_SOCKET_TIMEOUT/i

/** buildImage, once more when the first build failed on a network fetch (neat#2448). Any other failure stands. */
export async function buildImageRetryingFetch(
  exec: Exec,
  opts: { contextDir: string; dockerfile: string; tag: string; id: string; timeoutMs: number },
): Promise<ExecResult & { retried: boolean }> {
  const first = await buildImage(exec, opts)
  if (first.code === 0 || first.timedOut || !FETCH_FAILURE.test(`${first.stderr}\n${first.stdout}`)) return { ...first, retried: false }
  return { ...(await buildImage(exec, opts)), retried: true }
}

// The flags every sandboxed run gets. No network, no added capabilities, no volumes and no
// host environment: the container sees the image and nothing else, but for `env`, which NEAT sets
// (workerEnv). `pinCpus` shows it only that many CPUs, for a runner that counts them. The file system stays
// writable because test runners write caches and snapshots; it is thrown away with the
// container.
export function runArgs(opts: { image: string; name: string; command: string[]; limits: SandboxLimits; env?: Record<string, string>; pinCpus?: number }): string[] {
  const { limits } = opts
  return [
    'run',
    '--name',
    opts.name,
    '--network',
    'none',
    '--memory',
    `${limits.memoryMb}m`,
    '--memory-swap',
    `${limits.memoryMb}m`,
    '--cpus',
    String(limits.cpus),
    '--pids-limit',
    String(limits.pids),
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...(opts.pinCpus ? ['--cpuset-cpus', `0-${opts.pinCpus - 1}`] : []),
    ...Object.entries(opts.env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    opts.image,
    ...opts.command,
  ]
}

export interface SandboxRunResult extends ExecResult {
  // True when the kernel killed the container at its memory cap.
  outOfMemory: boolean
}

/**
 * Run a command in a fresh container and remove the container afterwards, whatever happened.
 * Killing the docker client on timeout leaves the container running, so the removal is forced.
 */
export async function runInSandbox(
  exec: Exec,
  opts: { image: string; name: string; command: string[]; limits: SandboxLimits; env?: Record<string, string>; pinCpus?: number; keepTail?: boolean },
): Promise<SandboxRunResult> {
  reportStep('run')
  try {
    const result = await exec('docker', runArgs(opts), { timeoutMs: opts.limits.runTimeoutMs, ...(opts.keepTail ? { keepTail: true } : {}) })
    let outOfMemory = false
    if (!result.timedOut) {
      const inspect = await exec('docker', ['inspect', '--format', '{{.State.OOMKilled}}', opts.name], {
        timeoutMs: HOUSEKEEPING_TIMEOUT_MS,
      })
      outOfMemory = inspect.code === 0 && inspect.stdout.trim() === 'true'
    }
    return { ...result, outOfMemory }
  } finally {
    await exec('docker', ['rm', '--force', '--volumes', opts.name], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
  }
}

const listed = (result: ExecResult): string[] => (result.code === 0 ? result.stdout.split(/\s+/).filter(Boolean) : [])

/**
 * Remove what a build made: the tagged image, and whatever else carries the run's label. A
 * build that was cut short leaves untagged layers, and under the older builder a stopped
 * build container, and only the label finds those.
 */
export async function removeBuild(exec: Exec, tag: string, id: string): Promise<void> {
  const filter = ['--filter', `label=${SANDBOX_LABEL}=${id}`]
  const opts = { timeoutMs: HOUSEKEEPING_TIMEOUT_MS }
  const containers = listed(await exec('docker', ['ps', '--all', '--quiet', ...filter], opts))
  if (containers.length > 0) await exec('docker', ['rm', '--force', '--volumes', ...containers], opts)
  await exec('docker', ['rmi', '--force', tag], opts)
  // A layer goes only once the layer built on it has gone, so a few passes.
  for (let pass = 0; pass < 3; pass++) {
    const images = [...new Set(listed(await exec('docker', ['images', '--all', '--quiet', ...filter], opts)))]
    if (images.length === 0) break
    await exec('docker', ['rmi', '--force', ...images], opts)
  }
}

// A network with no route out. Containers on it reach each other and nothing else, and
// nothing is published to the host, so the only way to call the app is from a second
// container on the same network.
export async function createInternalNetwork(exec: Exec, name: string): Promise<boolean> {
  const result = await exec('docker', ['network', 'create', '--internal', name], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
  return result.code === 0
}

export async function removeNetwork(exec: Exec, name: string): Promise<void> {
  await exec('docker', ['network', 'rm', name], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
}

export async function removeContainer(exec: Exec, name: string): Promise<void> {
  await exec('docker', ['rm', '--force', '--volumes', name], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
}

// The flags for the app under test: the same caps as a test run, on the internal network
// rather than none, started in the background. `env` is what the repo's own QA file declares,
// never the host's environment.
export function appArgs(opts: {
  image: string
  name: string
  network: string
  command: string[] | null
  env: Record<string, string>
  limits: SandboxLimits
  // Run as this user, overriding the image's own. Set when the image declares none.
  user?: string
}): string[] {
  const { limits } = opts
  return [
    'run',
    '--detach',
    '--name',
    opts.name,
    '--network',
    opts.network,
    '--memory',
    `${limits.memoryMb}m`,
    '--memory-swap',
    `${limits.memoryMb}m`,
    '--cpus',
    String(limits.cpus),
    '--pids-limit',
    String(limits.pids),
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...(opts.user ? ['--user', opts.user] : []),
    ...Object.entries(opts.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    opts.image,
    ...(opts.command ?? []),
  ]
}

// The unprivileged user a container is forced to when its image would run as root.
export const UNPRIVILEGED_USER = '65534:65534'

/**
 * Whether an image may run as root: it declares no user, uid 0, or a user by name. A repo's own
 * Dockerfile may do any of those, and then the sandbox does not let it keep its user. An image
 * that cannot be inspected is treated the same way.
 */
export async function imageRunsAsRoot(exec: Exec, image: string): Promise<boolean> {
  try {
    const inspected = await exec('docker', ['image', 'inspect', '--format', '{{.Config.User}}', image], { timeoutMs: 30_000 })
    const user = inspected.code === 0 ? inspected.stdout.trim() : ''
    // Only a numeric, non-zero uid is known not to be root. A named user can be mapped to
    // uid 0 inside the image, so a name is treated as root.
    const uid = user.split(':')[0] ?? ''
    return !/^\d+$/.test(uid) || Number(uid) === 0
  } catch {
    return true
  }
}

/** How long the question below may take. */
const IMAGE_USER_TIMEOUT_MS = 20_000

/**
 * The user an image runs as, by number (`uid:gid`), for `--user` (sandbox-qa.md section 1). Null when either
 * is 0 or isn't one plain number. The container that answers has no network and the sandbox's lockdown.
 * A caller starts the image with these numbers, never with the image's own user.
 */
export async function imageUser(exec: Exec, image: string, name: string, id: string): Promise<string | null> {
  const numbers: string[] = []
  for (const flag of ['-u', '-g']) {
    const container = `${name}${flag}`
    const r = await exec(
      'docker',
      ['run', '--rm', '--name', container, '--label', `${SANDBOX_LABEL}=${id}`, '--network', 'none', '--memory', '128m', '--memory-swap', '128m', '--cpus', '1', '--pids-limit', '64', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', '/usr/bin/id', image, flag],
      { timeoutMs: IMAGE_USER_TIMEOUT_MS },
    )
    if (r.timedOut) await removeContainer(exec, container)
    const answer = r.stdout.trim()
    if (r.code !== 0 || !/^[1-9]\d{0,9}$/.test(answer)) return null
    numbers.push(answer)
  }
  return numbers.join(':')
}

// What a program says when it was refused something root would have been allowed.
const REFUSED = /\bEACCES\b|\bEPERM\b|permission denied|operation not permitted|must be (?:run|started|executed) (?:as|by) root/i

/** What NEAT says of an image it forced to UNPRIVILEGED_USER that stopped before it was ready (sandbox-qa.md section 3). */
export const FORCED_USER_MAY_BE_WHY = 'NEAT runs this image as an unprivileged user, not the one it asks for; that may be why it stopped.'

interface TarEntry { type: string; mode: number; uid: number; gid: number; body: string }

// The first file or folder of a tar stream, past any extended header before it.
function firstTarEntry(tar: string): TarEntry | null {
  for (let at = 0; at + 512 <= tar.length; ) {
    const field = (from: number, to: number) => tar.slice(at + from, at + to).replace(/[\0 ]+$/, '')
    if (field(257, 262) !== 'ustar') return null
    const [mode, uid, gid, size] = [field(100, 108), field(108, 116), field(116, 124), field(124, 136)].map((n) => parseInt(n, 8))
    if ([mode, uid, gid, size].some((n) => !Number.isFinite(n))) return null
    const type = field(156, 157)
    if (type !== 'x' && type !== 'g') return { type, mode: mode!, uid: uid!, gid: gid!, body: tar.slice(at + 512, at + 512 + size!) }
    at += 512 + Math.ceil(size! / 512) * 512
  }
  return null
}

type Entries = (file: string, bytes?: number) => Promise<TarEntry | null>

// The question is asked once a run, and all of it together may take this long.
const ENTRIES_TIMEOUT_MS = 15_000
// Room for a file's header and an extended one before it.
const HEADER_BYTES = 8 * 1024

// Read out of the stopped container by Docker itself, so nothing of the image's runs. A folder comes with all that
// is in it, so the copy ends once its header is there. Each is read once, and never kept past the question.
function entriesOf(exec: Exec, container: string): Entries {
  const deadline = Date.now() + ENTRIES_TIMEOUT_MS
  const read = new Map<string, Promise<TarEntry | null>>()
  const ask = async (file: string, bytes: number): Promise<TarEntry | null> => {
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0) return null
    return firstTarEntry((await exec('docker', ['cp', `${container}:${file}`, '-'], { timeoutMs, outputCap: bytes, stopAtCap: true })).stdout)
  }
  return (file, bytes = HEADER_BYTES) => {
    const known = read.get(file) ?? ask(file, bytes)
    read.set(file, known)
    return known
  }
}

/** The home folder of the user an image asks for: its own passwd entry, else root's usual one. Null when it can't be told. */
async function homeOfImageUser(exec: Exec, entryIn: Entries, image: string): Promise<string | null> {
  const inspected = await exec('docker', ['image', 'inspect', '--format', '{{.Config.User}}', image], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
  const user = inspected.stdout.trim().split(':')[0] || '0'
  const passwd = (await entryIn('/etc/passwd', OUTPUT_CAP))?.body ?? ''
  const row = passwd.split('\n').map((l) => l.split(':')).find((f) => f[0] === user || (/^\d+$/.test(user) && f[2] === String(Number(user))))
  const home = row?.[5] ?? (user === 'root' || Number(user) === 0 ? '/root' : '')
  return home.length <= MAX_PATH_CHARS && /^\/[\w.-][\w./-]*$/.test(home) && !home.includes('..') ? home.replace(/\/+$/, '') : null
}

const MAX_NAMED_PATHS = 5
// The passwd file and the output are the repository's. A longer path than this is skipped.
const MAX_PATH_CHARS = 300

/** Whether the output names something in the image user's home folder that is there and that NEAT's user can't read. */
async function namesUnreadableHomePath(exec: Exec, container: string, image: string, output: string): Promise<boolean> {
  const entryIn = entriesOf(exec, container)
  const home = await homeOfImageUser(exec, entryIn, image)
  if (!home) return false
  const [forcedUid, forcedGid] = UNPRIVILEGED_USER.split(':').map(Number)
  const closed = (e: TarEntry): boolean => {
    const bits = e.uid === forcedUid ? e.mode >> 6 : e.gid === forcedGid ? e.mode >> 3 : e.mode
    // A folder has to be entered, a file read. A link says nothing of what it points at.
    return e.type === '5' ? (bits & 1) === 0 : e.type === '0' || e.type === '' ? (bits & 4) === 0 : false
  }
  const escaped = home.replace(/[.]/g, '\\$&')
  const named = [...output.matchAll(new RegExp(`(?<![\\w./-])${escaped}(?:/[\\w.@+-]+)+`, 'g'))].filter((m) => m[0].length <= MAX_PATH_CHARS).map((m) => m[0].replace(/\.+$/, ''))
  for (const file of [...new Set(named)].filter((f) => !f.split('/').includes('..')).slice(0, MAX_NAMED_PATHS)) {
    const entry = await entryIn(file)
    if (!entry) continue
    if (closed(entry)) return true
    for (let dir = path.posix.dirname(file); dir.length >= home.length; dir = path.posix.dirname(dir)) {
      const above = await entryIn(dir)
      if (above && closed(above)) return true
    }
  }
  return false
}

/**
 * Whether a container NEAT forced to UNPRIVILEGED_USER exited over that (sandbox-qa.md section 3):
 * its output shows a refused permission, or names something in the image user's home folder that NEAT's
 * user can't read. Read here, never kept.
 */
export async function exitedOverForcedUser(exec: Exec, container: string, image: string): Promise<boolean> {
  // 126: the command can't be executed, almost always a script without its executable bit, which root
  // couldn't run either. The repo's (sandbox-qa.md section 3).
  const exit = await exec('docker', ['inspect', '--format', '{{.State.ExitCode}}', container], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
  if (exit.stdout.trim() === '126') return false
  const logs = await exec('docker', ['logs', '--tail', '200', container], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
  const output = `${logs.stdout}\n${logs.stderr}`
  return REFUSED.test(output) || (await namesUnreadableHomePath(exec, container, image, output))
}

/**
 * Whether a container with NEAT's own files in `folder` exited because one of them wasn't there
 * (sandbox-qa.md section 3). Read here, never kept.
 */
export async function exitedOverNeatFiles(exec: Exec, container: string, folder: string): Promise<boolean> {
  const logs = await exec('docker', ['logs', '--tail', '200', container], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
  return `${logs.stdout}\n${logs.stderr}`.includes(`Cannot find module '${folder}/`)
}
