import { spawn } from 'node:child_process'
import { sandboxStopping, watchChild } from './cleanup.js'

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

export type Exec = (cmd: string, args: string[], opts: { timeoutMs: number }) => Promise<ExecResult>

// Enough to read an exit summary, small enough that a chatty test run cannot fill memory.
const OUTPUT_CAP = 64 * 1024

export const spawnExec: Exec = (cmd, args, { timeoutMs }) =>
  new Promise((resolve) => {
    // Once a stop signal has arrived nothing new is started and no call returns (cleanup.ts):
    // the run stays where it is while everything it made is removed, and the process then
    // ends on the signal. Returning here would let the run carry on to a verdict and an exit
    // of its own before the removal is done.
    if (sandboxStopping()) return
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (sandboxStopping()) return
      resolve({ code, timedOut, stdout, stderr, durationMs: Date.now() - started })
    }
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    watchChild(child)
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk.toString('utf8').slice(0, OUTPUT_CAP - stdout.length)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk.toString('utf8').slice(0, OUTPUT_CAP - stderr.length)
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

export async function dockerAvailable(exec: Exec): Promise<boolean> {
  // Asking for the server version fails when the CLI is installed but the daemon is down.
  const result = await exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 })
  return result.code === 0 && !result.timedOut
}

export function buildImage(
  exec: Exec,
  opts: { contextDir: string; dockerfile: string; tag: string; timeoutMs: number },
): Promise<ExecResult> {
  return exec('docker', ['build', '--quiet', '--file', opts.dockerfile, '--tag', opts.tag, opts.contextDir], {
    timeoutMs: opts.timeoutMs,
  })
}

// The flags every sandboxed run gets. No network, no added capabilities, no volumes and no
// host environment: the container sees the image and nothing else. The file system stays
// writable because test runners write caches and snapshots; it is thrown away with the
// container.
export function runArgs(opts: { image: string; name: string; command: string[]; limits: SandboxLimits }): string[] {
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
  opts: { image: string; name: string; command: string[]; limits: SandboxLimits },
): Promise<SandboxRunResult> {
  try {
    const result = await exec('docker', runArgs(opts), { timeoutMs: opts.limits.runTimeoutMs })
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

export async function removeImage(exec: Exec, tag: string): Promise<void> {
  await exec('docker', ['rmi', '--force', tag], { timeoutMs: HOUSEKEEPING_TIMEOUT_MS })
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
