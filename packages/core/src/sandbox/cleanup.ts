import { execFile, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'

// What a sandbox run leaves in Docker and on disk while it is going, and how that is removed
// when the process is told to stop (#1866). Each check removes its own objects in a `finally`,
// which never runs when the process dies on SIGTERM or SIGINT. So while any object is held,
// those two signals are caught here: the docker clients in flight are killed, no new one is
// started, every held container, network, image and scratch directory is removed, and then
// the process ends on the same signal it was sent.

export interface SandboxResources {
  containers: string[]
  networks: string[]
  images: string[]
  dirs: string[]
}

const SIGNALS = ['SIGTERM', 'SIGINT'] as const
const REMOVE_TIMEOUT_MS = 30_000
const CHILD_WAIT_MS = 5_000

const held = new Set<SandboxResources>()
const children = new Set<ChildProcess>()
let stopping = false
let installed = false

/** True once a stop signal has arrived. No new docker client is started after that. */
export function sandboxStopping(): boolean {
  return stopping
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

const docker = (args: string[]): Promise<void> =>
  new Promise((resolve) => {
    execFile('docker', args, { timeout: REMOVE_TIMEOUT_MS }, () => resolve())
  })

async function removeEverything(): Promise<void> {
  for (const child of children) child.kill('SIGKILL')
  const waitUntil = Date.now() + CHILD_WAIT_MS
  while (children.size > 0 && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 20))

  const all = [...held]
  const containers = all.flatMap((r) => r.containers)
  const networks = all.flatMap((r) => r.networks)
  const images = all.flatMap((r) => r.images)
  if (containers.length > 0) await docker(['rm', '--force', '--volumes', ...containers])
  for (const network of networks) await docker(['network', 'rm', network])
  if (images.length > 0) await docker(['rmi', '--force', ...images])
  for (const dir of all.flatMap((r) => r.dirs)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A directory that will not go is not a reason to keep the process alive.
    }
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
