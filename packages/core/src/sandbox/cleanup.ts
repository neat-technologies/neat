import { execFile, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'

// What a sandbox run leaves in Docker and on disk while it is going, and how that is removed
// when the process is told to stop (#1866). Each check removes its own objects in a `finally`,
// which never runs when the process dies on SIGTERM or SIGINT. So while any object is held,
// those two signals are caught here: the docker clients in flight are killed with everything
// they started, no new one is started, every held container, network, image and scratch
// directory is removed along with anything carrying the run's label, and then the process
// ends on the same signal it was sent.

export interface SandboxResources {
  containers: string[]
  networks: string[]
  images: string[]
  // Run ids. Every image a run built, and every container made from one, carries
  // `neat-sandbox=<id>` as a label (docker.ts).
  labels: string[]
  dirs: string[]
}

const SIGNALS = ['SIGTERM', 'SIGINT'] as const
const REMOVE_TIMEOUT_MS = 30_000
const CHILD_WAIT_MS = 10_000
// A build that was past the point of no return when it was stopped can still tag its image a
// moment later, so the labelled leftovers are looked for once more after this long.
const SECOND_LOOK_MS = 1_500

const held = new Set<SandboxResources>()
const children = new Set<ChildProcess>()
let stopping = false
let installed = false

/** True once a stop signal has arrived. No new docker client is started after that. */
export function sandboxStopping(): boolean {
  return stopping
}

/** End a docker client and everything it started. It runs in a process group of its own. */
export function killGroup(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

/** A docker client in flight, so a stop signal can end it before the cleanup starts. */
export function watchChild(child: ChildProcess): void {
  children.add(child)
  const done = (): void => void children.delete(child)
  child.once('close', done)
  child.once('error', done)
}

/**
 * Hold the objects a run is about to create. The list is read when a signal arrives, so names
 * added to it later are covered too. Call the returned function once the run has removed them
 * itself.
 */
export function holdResources(resources: SandboxResources): () => void {
  held.add(resources)
  if (!installed) {
    installed = true
    for (const signal of SIGNALS) process.on(signal, onSignal)
  }
  return () => {
    held.delete(resources)
    if (held.size === 0 && installed && !stopping) uninstall()
  }
}

function uninstall(): void {
  installed = false
  for (const signal of SIGNALS) process.removeListener(signal, onSignal)
}

const docker = (args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile('docker', args, { timeout: REMOVE_TIMEOUT_MS }, (err, stdout) => resolve(err ? '' : String(stdout)))
  })
const listed = async (args: string[]): Promise<string[]> => [...new Set((await docker(args)).split(/\s+/).filter(Boolean))]

async function removeLabelled(id: string): Promise<void> {
  const filter = ['--filter', `label=neat-sandbox=${id}`]
  const containers = await listed(['ps', '--all', '--quiet', ...filter])
  if (containers.length > 0) await docker(['rm', '--force', '--volumes', ...containers])
  for (let pass = 0; pass < 3; pass++) {
    const images = await listed(['images', '--all', '--quiet', ...filter])
    if (images.length === 0) break
    await docker(['rmi', '--force', ...images])
  }
}

async function removeEverything(): Promise<void> {
  // The clients first, each with its whole process group, and nothing is removed until they
  // are gone: a build still running would put back what was just taken away.
  for (const child of children) killGroup(child)
  const waitUntil = Date.now() + CHILD_WAIT_MS
  while (children.size > 0 && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 20))

  const all = [...held]
  const containers = all.flatMap((r) => r.containers)
  const networks = all.flatMap((r) => r.networks)
  const images = all.flatMap((r) => r.images)
  const labels = all.flatMap((r) => r.labels)
  if (containers.length > 0) await docker(['rm', '--force', '--volumes', ...containers])
  for (const id of labels) await removeLabelled(id)
  for (const network of networks) await docker(['network', 'rm', network])
  if (images.length > 0) await docker(['rmi', '--force', ...images])
  for (const dir of all.flatMap((r) => r.dirs)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A directory that will not go is not a reason to keep the process alive.
    }
  }
  if (labels.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, SECOND_LOOK_MS))
    if (images.length > 0) await docker(['rmi', '--force', ...images])
    for (const id of labels) await removeLabelled(id)
  }
}

/**
 * Stop every sandbox object now, without a signal (neat#2208): the gate calls it when it stopped a
 * check at the run's deadline and still has a verdict to print. Docker clients in flight are
 * killed, held objects are removed, and no new client starts after this.
 */
export async function stopSandbox(): Promise<void> {
  if (stopping) return
  stopping = true
  try {
    await removeEverything()
  } finally {
    if (installed) uninstall()
  }
}

function onSignal(signal: NodeJS.Signals): void {
  // A second signal while the cleanup runs changes nothing: a terminal sends SIGINT to the
  // whole process group, and a supervisor may pass the same signal on again.
  if (stopping) return
  stopping = true
  void removeEverything().finally(() => {
    uninstall()
    process.kill(process.pid, signal)
    // Reached only when something else is listening for the signal and chose not to exit.
    setTimeout(() => process.exit(signal === 'SIGINT' ? 130 : 143), 1_000).unref()
  })
}
