/**
 * Package-manager detection + install invocation.
 *
 * Issue #381 — the apply phase adds dependencies to package.json but
 * relies on the operator to run `npm install` afterwards. The v0.4.5
 * smoke surfaced this as a hard regression on Brief: the installer
 * adds `@opentelemetry/sdk-node` (and `@prisma/instrumentation` when
 * Prisma is in deps) and the next `npm run dev` fails with
 * `Cannot find module '@opentelemetry/sdk-node'` before the OTel SDK
 * even gets a chance to load.
 *
 * ADR-046's "lockfiles never touched" rule is about NEAT not directly
 * editing lockfile contents; letting the user's own package manager
 * update them as a side effect of `<pm> install` is consistent with
 * that contract. The clarification is documented in
 * docs/contracts/sdk-install.md.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm'

export interface PackageManagerCommand {
  pm: PackageManager
  // The directory the install command runs in. Monorepo workspaces install
  // from the lockfile root, not the per-package directory, so detection
  // walks up from `serviceDir` and reports the lockfile-owning parent.
  cwd: string
  // The argv passed to spawn(). Each entry is one positional token. Selected
  // to keep install output quiet on the happy path; failures still print
  // because stderr is streamed verbatim.
  args: string[]
  // #2373: the lockfile that picked the manager (absolute), when one did. It
  // no longer matches package.json until the install runs.
  lockfile?: string
}

// Lockfile basename → package manager + the install args we run for it.
// Priority order — first match wins when multiple lockfiles coexist (rare,
// but `package-lock.json` alongside `pnpm-lock.yaml` happens during a
// migration). Bun leads because a project that opted into Bun deliberately
// rejects npm; pnpm and yarn follow for similar reasons; npm is the default
// when nothing else applies.
const LOCKFILE_PRIORITY: ReadonlyArray<{
  lockfile: string
  pm: PackageManager
  args: string[]
}> = [
  { lockfile: 'bun.lockb', pm: 'bun', args: ['install', '--no-summary'] },
  // pnpm has no `--no-summary` (bun's flag); pnpm 9 and 10 exit 1 on it.
  { lockfile: 'pnpm-lock.yaml', pm: 'pnpm', args: ['install'] },
  { lockfile: 'yarn.lock', pm: 'yarn', args: ['install', '--silent'] },
  {
    lockfile: 'package-lock.json',
    pm: 'npm',
    args: ['install', '--no-audit', '--no-fund', '--prefer-offline'],
  },
]

// Default when no lockfile is present anywhere in the ancestor chain — a
// fresh project the operator hasn't installed yet. npm is the safe pick:
// it's available on every Node install and produces a `package-lock.json`
// the user can later swap out for pnpm/yarn/bun without losing fidelity.
const NPM_FALLBACK_ARGS = ['install', '--no-audit', '--no-fund', '--prefer-offline']

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

// The lockfiles present in `dir`, by basename, in priority order. Detection
// only: the attach record (ADR-305) notes which existed before an apply, so a
// rollback knows whether re-running the manager restores the lockfile.
export async function lockfilesIn(dir: string): Promise<string[]> {
  const found: string[] = []
  for (const candidate of LOCKFILE_PRIORITY) {
    if (await exists(path.join(dir, candidate.lockfile))) found.push(candidate.lockfile)
  }
  return found
}

// Resolve the package-manager command for a service directory. Walks up from
// `serviceDir` looking for a lockfile — the first ancestor that has one
// owns the install. Monorepos (npm/pnpm/yarn workspaces, Bun workspaces)
// land their lockfile at the workspace root, so this returns the root cwd
// even when `serviceDir` is a per-package subdir.
//
// No lockfile anywhere → npm at the service dir. A fresh `create-next-app`
// run sits in this bucket (no install yet, no lockfile to read).
export async function detectPackageManager(
  serviceDir: string,
): Promise<PackageManagerCommand> {
  let dir = path.resolve(serviceDir)
  const stops = new Set<string>()
  for (let i = 0; i < 64; i++) {
    if (stops.has(dir)) break
    stops.add(dir)
    for (const candidate of LOCKFILE_PRIORITY) {
      const lockPath = path.join(dir, candidate.lockfile)
      if (await exists(lockPath)) {
        return { pm: candidate.pm, cwd: dir, args: [...candidate.args], lockfile: lockPath }
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  // #2373: no lockfile yet, but a `packageManager` field (`pnpm@10.0.0`, the
  // Corepack field) names the manager; the nearest package.json that has one
  // owns the install, as a workspace root does.
  const declared = await declaredPackageManager(serviceDir)
  if (declared) {
    const args = LOCKFILE_PRIORITY.find((c) => c.pm === declared.pm)!.args
    return { pm: declared.pm, cwd: declared.dir, args: [...args] }
  }
  return { pm: 'npm', cwd: path.resolve(serviceDir), args: [...NPM_FALLBACK_ARGS] }
}

// The nearest `packageManager` field walking up from `start`, read as its
// manager name before the `@`. Unknown managers are ignored.
async function declaredPackageManager(start: string): Promise<{ pm: PackageManager; dir: string } | undefined> {
  let dir = path.resolve(start)
  for (let i = 0; i < 64; i++) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')) as { packageManager?: unknown }
      if (typeof raw.packageManager === 'string') {
        const name = raw.packageManager.split('@')[0]!.trim()
        if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun') return { pm: name, dir }
      }
    } catch {
      // no package.json here, or not JSON
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

// #2373: the install command a person runs, without NEAT's quiet flags.
export function installCommand(pm: PackageManager): string {
  return `${pm} install`
}

// #2373: the install that refuses a lockfile not matching package.json, the
// one CI and image builds run.
const FROZEN_INSTALL: Record<PackageManager, string> = {
  npm: '`npm ci`',
  pnpm: '`pnpm install --frozen-lockfile`',
  yarn: '`yarn install --immutable` (Yarn 1: `--frozen-lockfile`)',
  bun: '`bun install --frozen-lockfile`',
}

/**
 * #2373: what the summary says about an install root whose package.json files
 * NEAT edited. `ran` is the install's outcome when NEAT ran it (`neat <path>`),
 * absent when it didn't (`neat init --apply`). NEAT never writes the lockfile;
 * these lines say when it no longer matches package.json.
 */
export function installFollowUpLines(cmd: PackageManagerCommand, ran?: { ok: boolean }): string[] {
  const lock = cmd.lockfile ? path.basename(cmd.lockfile) : undefined
  const install = installCommand(cmd.pm)
  if (ran?.ok) {
    return lock
      ? [`neat: \`${install}\` updated ${cmd.lockfile}; commit it with the package.json changes, or ${FROZEN_INSTALL[cmd.pm]} fails in CI and image builds.`]
      : []
  }
  const out =
    ran === undefined
      ? [`neat: dependencies added to package.json; run \`${install}\` in ${cmd.cwd} to install them.`]
      : [`neat: run \`${install}\` in ${cmd.cwd} once the error above is fixed.`]
  if (lock) {
    out.push(
      `  Until it runs, ${lock} no longer matches package.json: ${FROZEN_INSTALL[cmd.pm]} fails in CI and image builds until the updated ${lock} is committed.`,
    )
  }
  return out
}

export interface PackageManagerInvocation {
  pm: PackageManager
  cwd: string
  args: string[]
  // 0 → success; non-zero → install failed. Reported in the orchestrator
  // summary so the operator can act before the daemon goes hunting for
  // spans that never arrive.
  exitCode: number
  // Stderr captured from the child process, trimmed. Empty on success.
  // Surfaces the underlying failure cause without dumping the entire
  // install log into the summary.
  stderr: string
}

// Run the install command and resolve with the outcome. Stdout is dropped
// (`<pm> install --silent`-style flags already keep it short); stderr is
// captured so a failure can be relayed up to the orchestrator's summary.
export async function runPackageManagerInstall(
  cmd: PackageManagerCommand,
): Promise<PackageManagerInvocation> {
  return new Promise((resolve) => {
    const child = spawn(cmd.pm, cmd.args, {
      cwd: cmd.cwd,
      // Inherit PATH + HOME so the user's installed managers resolve.
      env: process.env,
      // No shell, so the parent stays in control of cleanup if the orchestrator
      // exits before install finishes. Windows is the exception: npm, pnpm, yarn
      // and bun install there as `.cmd` shims, which Node only starts through a
      // shell (without one the spawn fails with ENOENT, or EINVAL on current
      // Node). The command and its args are the fixed values above, never user
      // input, so the shell has nothing to interpret.
      shell: process.platform === 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      resolve({
        pm: cmd.pm,
        cwd: cmd.cwd,
        args: cmd.args,
        exitCode: 127,
        stderr: stderr + `\n${err.message}`,
      })
    })
    child.on('close', (code) => {
      resolve({
        pm: cmd.pm,
        cwd: cmd.cwd,
        args: cmd.args,
        exitCode: code ?? 1,
        stderr: stderr.trim(),
      })
    })
  })
}

// ── Python lock tools (ADR-322) ──────────────────────────────────────────
//
// A uv or Poetry project's image installs from its lockfile, so a manifest
// edit only reaches the image once the project's own lock tool has run. NEAT
// runs that tool, as it runs `<pm> install` for Node, and never writes the
// lockfile itself. Detection only reads lockfile names and contents.

export type PythonLockTool = 'uv' | 'poetry' | 'pdm'

export interface PythonLock {
  tool: PythonLockTool
  // Absolute path of the lockfile, and the directory the lock tool runs in.
  lockfile: string
  dir: string
}

// In each directory, the first of these that exists wins.
const PYTHON_LOCKFILES: ReadonlyArray<readonly [string, PythonLockTool]> = [
  ['uv.lock', 'uv'],
  ['poetry.lock', 'poetry'],
  ['pdm.lock', 'pdm'],
]

// The lockfile governing a manifest: in its directory or the nearest one
// above it (a uv workspace keeps one `uv.lock` at its root), at most 8 levels.
export async function findPythonLock(manifestDir: string): Promise<PythonLock | undefined> {
  let dir = path.resolve(manifestDir)
  for (let i = 0; i < 8; i++) {
    for (const [name, tool] of PYTHON_LOCKFILES) {
      const lockfile = path.join(dir, name)
      try {
        await fs.stat(lockfile)
        return { tool, lockfile, dir }
      } catch {
        // not here
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

// True when the lockfile already names the package (`name = "<pkg>"`, the
// shape uv.lock, poetry.lock and pdm.lock all use).
export async function lockfileHasPackage(lockfile: string, pkg: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(lockfile, 'utf8')
    return raw.split(/\r?\n/).some((line) => line.trim() === `name = "${pkg}"`)
  } catch {
    return false
  }
}

export interface CommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type CommandRunner = (argv: readonly string[], cwd: string) => Promise<CommandResult>

// Runs a fixed command with no shell. A missing binary resolves with exit 127.
export const runCommand: CommandRunner = (argv, cwd) =>
  new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')))
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')))
    child.on('error', (err) => resolve({ exitCode: 127, stdout, stderr: (err as Error).message }))
    child.on('close', (code) => resolve({ exitCode: code ?? 1, stdout, stderr: stderr.trim() }))
  })

// The command shown to a person for each tool.
export const PYTHON_LOCK_DISPLAY: Record<PythonLockTool, string> = {
  uv: 'uv lock',
  poetry: 'poetry lock',
  pdm: 'pdm lock',
}

// The lock command NEAT runs for this lockfile, or why it can't. `uv lock` and
// Poetry 2's `poetry lock` keep locked versions by default (Poetry 2.0 release
// notes: "`poetry lock` now defaults to `--no-update`"); Poetry 1 needs
// `--no-update`. NEAT doesn't run PDM's lock.
export async function pythonLockInvocation(
  lock: PythonLock,
  run: CommandRunner = runCommand,
): Promise<{ argv: string[] } | { missing: string }> {
  if (lock.tool === 'pdm') return { missing: 'NEAT does not run `pdm lock`' }
  const probe = await run([lock.tool, '--version'], lock.dir)
  if (probe.exitCode !== 0) return { missing: `\`${lock.tool}\` is not on PATH` }
  if (lock.tool === 'uv') return { argv: ['uv', 'lock'] }
  const m = `${probe.stdout} ${probe.stderr}`.match(/(\d+)\.\d+/)
  const major = m ? Number(m[1]) : 2
  return { argv: major >= 2 ? ['poetry', 'lock'] : ['poetry', 'lock', '--no-update'] }
}

// What's left for the operator after a successful lock.
export const PYTHON_SYNC_COMMAND: Record<PythonLockTool, string> = {
  uv: 'uv sync',
  poetry: 'poetry install',
  pdm: 'pdm install',
}
