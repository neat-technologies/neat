/**
 * The base attach as three steps a caller can take one at a time (ADR-305,
 * docs/contracts/mcp-attach.md): plan it without writing, apply exactly the
 * plan that was shown, and roll it back.
 *
 * Nothing here is a second attach. `planAttach` asks each service's installer
 * for the same plan `neat init` renders, through the same `renderPatch`;
 * `applyAttach` runs the same `applyInstallersOver` the orchestrator and
 * `neat sync` run. What this module adds is the plan id that binds an apply to
 * a dry-run, and the record outside the repo that lets a rollback put the
 * repo's bytes back. Attachment only (ADR-232): `sourceEdit` is never set.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { discoverServices } from '../extract/services.js'
import { findProjectRoot, readProjectBinding, readProjectIdentity } from '../project-identity.js'
import { applyInstallersOver, planOptionsOver, type ApplyInstallersTally, type ApplyLogger } from './apply.js'
import { goAttachMessage } from './go.js'
import { isEmptyPlan, pickInstaller, renderPatch, unservedReason, type PatchSection } from './index.js'
import { startPathNextSteps } from './node-start-path.js'
import { followUpInstallFor } from './python.js'
import {
  detectPackageManager,
  lockfilesIn,
  runCommand,
  runPackageManagerInstall,
  type CommandResult,
  type PackageManagerCommand,
  type PackageManagerInvocation,
} from './package-manager.js'
import type { InstallPlan } from './shared.js'

export class AttachPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AttachPathError'
  }
}

export interface AttachTarget {
  // The directory the attach plans over. Absolute.
  root: string
  // NEAT_PROJECT in each `.env.neat`: the project's name, else the basename.
  project: string
  // How the project is bound (ADR-273); `none` when it has no identity yet.
  binding: 'local' | 'hosted' | 'none'
}

/**
 * Which directory, and which project name. An explicit path must be an existing
 * directory and neither the filesystem root nor the home directory. Without one,
 * the nearest directory at or above `cwd` holding `.neat/project.json`, else `cwd`.
 */
export async function resolveAttachTarget(input: { path?: string; cwd?: string } = {}): Promise<AttachTarget> {
  const cwd = path.resolve(input.cwd ?? process.cwd())
  let root: string
  if (input.path !== undefined) {
    if (!path.isAbsolute(input.path)) throw new AttachPathError(`path must be absolute: ${input.path}`)
    root = path.resolve(input.path)
  } else {
    root = (await findProjectRoot(cwd)) ?? cwd
  }
  const stat = await fs.stat(root).catch(() => null)
  if (!stat || !stat.isDirectory()) throw new AttachPathError(`not a directory: ${root}`)
  if (root === path.parse(root).root) throw new AttachPathError('refusing to attach over the filesystem root')
  if (root === path.resolve(os.homedir())) throw new AttachPathError('refusing to attach over the home directory; name the project directory')
  const projectRoot = await findProjectRoot(root)
  const identity = projectRoot ? await readProjectIdentity(projectRoot).catch(() => undefined) : undefined
  const binding = projectRoot ? await readProjectBinding(projectRoot).catch(() => undefined) : undefined
  return {
    root,
    project: identity?.name ?? path.basename(root),
    binding: identity ? (binding?.binding === 'hosted' ? 'hosted' : 'local') : 'none',
  }
}

export type AttachServiceStatus = 'instrument' | 'skipped'

export interface AttachServicePlan {
  installer: string
  language: string
  serviceDir: string
  status: AttachServiceStatus
  // Why a service is skipped: lib-only, a runtime the installer leaves alone,
  // or Go, whose attach is the eBPF command.
  reason?: string
  files: AttachFileChange[]
}

export interface AttachFileChange {
  path: string
  action: 'create' | 'modify'
}

export interface AttachInstruction {
  dir: string
  command: string
}

// A Python project's own lock tool (`uv lock`, `poetry lock`), which the
// installer runs between the manifest edit and the start edits (ADR-322).
export interface AttachLock {
  cwd: string
  argv: string[]
  lockfile: string
}

export interface AttachPlan extends AttachTarget {
  planId: string
  services: AttachServicePlan[]
  // Every file the apply would write, deduplicated, in plan order.
  files: AttachFileChange[]
  // The plan as `neat init --dry-run` renders it.
  patch: string
  // Package-manager runs the apply would make, one per lockfile root.
  installs: PackageManagerCommand[]
  // Python lock runs the apply would make.
  locks: AttachLock[]
  // What the installers want said and will not fix themselves, such as an
  // older `.env.neat` they keep.
  warnings: string[]
  // Commands the apply names and never runs.
  instructions: AttachInstruction[]
  // Services the installers plan no change for: already attached, or a shape
  // the installer does not plan.
  unchanged: string[]
}

function isSkipped(plan: InstallPlan): string | undefined {
  if (plan.libOnly) return 'no resolvable entry point (lib-only)'
  if (plan.runtimeKind) return `${plan.runtimeKind} runtime; the installer leaves it to your own OTel setup`
  // An installer that would write nothing says why on the plan itself.
  if (plan.unserved && plan.unserved.length > 0) return plan.unserved.map(unservedReason).join(' ')
  if (plan.startUnplaced) return 'no start command NEAT can put the preload on; the plan names each one and why'
  if (plan.attach === 'go-ebpf') return 'Go is attached at runtime by eBPF; only .env.neat is written'
  return undefined
}

async function fileExists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false,
  )
}

// The files an installer's apply will write for this plan, by the plan's own fields.
async function filesOf(plan: InstallPlan): Promise<AttachFileChange[]> {
  const out: AttachFileChange[] = []
  const add = async (file: string): Promise<void> => {
    out.push({ path: file, action: (await fileExists(file)) ? 'modify' : 'create' })
  }
  if (plan.libOnly || plan.runtimeKind || plan.startUnplaced || (plan.unserved?.length ?? 0) > 0) return out
  for (const dep of plan.dependencyEdits) await add(dep.file)
  for (const edit of plan.entrypointEdits) await add(edit.file)
  for (const gen of plan.generatedFiles ?? []) {
    // An installer keeps a file that is already there when it says so.
    if (gen.skipIfExists && (await fileExists(gen.file))) continue
    await add(gen.file)
  }
  if (plan.nextConfigEdit) await add(plan.nextConfigEdit.file)
  // ADR-322, ADR-335: the start commands and framework hooks, and the service
  // map a start without a name of its own is read from.
  for (const edit of plan.startPath?.edits ?? []) await add(edit.file)
  if (plan.serviceNameEntry) await add(plan.serviceNameEntry.file)
  const seen = new Set<string>()
  return out.filter((f) => (seen.has(f.path) ? false : (seen.add(f.path), true)))
}

const NATIVE_INSTALL: Record<string, string> = {
  Gemfile: 'bundle install',
  'composer.json': 'composer install',
  'go.mod': 'go mod tidy',
}

async function sha256OfFile(p: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await fs.readFile(p)).digest('hex')
  } catch {
    return null
  }
}

/**
 * What the attach would do. Writes nothing and spawns nothing. The plan id is a
 * sha256 over the plans and the current bytes of every file they touch, so an
 * apply can refuse anything other than what this returned.
 */
export async function planAttach(target: AttachTarget): Promise<AttachPlan> {
  const services = await discoverServices(target.root)
  const sections: PatchSection[] = []
  const planned: AttachServicePlan[] = []
  const installs = new Map<string, PackageManagerCommand>()
  const instructions: AttachInstruction[] = []
  const unchanged: string[] = []
  const locks = new Map<string, AttachLock>()
  const warnings: string[] = []
  const planOptions = planOptionsOver(services, target.project, { repoRoot: target.root })
  for (const svc of services) {
    const installer = await pickInstaller(svc.dir)
    if (!installer) continue
    const plan = await installer.plan(svc.dir, planOptions(svc))
    warnings.push(...(plan.warnings ?? []))
    if (isEmptyPlan(plan) && !plan.libOnly && plan.runtimeKind === undefined && plan.attach === undefined) {
      unchanged.push(svc.dir)
      continue
    }
    const files = await filesOf(plan)
    const lock = plan.lockCommand
    // Already attached: every start it has carries the preload, and nothing is left to write.
    const leftAlone = (plan.unplaced?.length ?? 0) + (plan.startPath?.unplaced.length ?? 0)
    if (files.length === 0 && !lock && !isSkipped(plan) && leftAlone === 0) {
      unchanged.push(svc.dir)
      continue
    }
    sections.push({ installer: installer.name, plan })
    const reason =
      isSkipped(plan) ?? (files.length === 0 && !lock ? 'nothing to write; the plan names each start left alone and why' : undefined)
    if (lock && !reason) locks.set(lock.lockfile, { cwd: lock.cwd, argv: [...lock.argv], lockfile: lock.lockfile })
    planned.push({
      installer: installer.name,
      language: plan.language,
      serviceDir: plan.serviceDir,
      status: reason && plan.attach !== 'go-ebpf' ? 'skipped' : 'instrument',
      ...(reason ? { reason } : {}),
      files,
    })
    if (plan.attach === 'go-ebpf') {
      instructions.push({ dir: plan.serviceDir, command: goAttachMessage(plan.serviceDir, plan.attachDirs ?? [plan.serviceDir]) })
    }
    if (plan.dependencyEdits.length > 0 && !reason) {
      const manifest = path.basename(plan.dependencyEdits[0]!.file)
      if (manifest === 'package.json') {
        const cmd = await detectPackageManager(svc.dir)
        const key = `${cmd.pm}:${cmd.cwd}`
        if (!installs.has(key)) installs.set(key, cmd)
      } else {
        const command = plan.language === 'python' ? followUpInstallFor(plan) : NATIVE_INSTALL[manifest]
        if (command) instructions.push({ dir: path.dirname(plan.dependencyEdits[0]!.file), command })
      }
    }
  }
  const files: AttachFileChange[] = []
  const seen = new Set<string>()
  for (const s of planned) {
    for (const f of s.files) {
      if (seen.has(f.path)) continue
      seen.add(f.path)
      files.push(f)
    }
  }
  const fileStates: Array<[string, string | null]> = []
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    fileStates.push([f.path, await sha256OfFile(f.path)])
  }
  for (const l of [...locks.values()].sort((a, b) => a.lockfile.localeCompare(b.lockfile))) {
    fileStates.push([l.lockfile, await sha256OfFile(l.lockfile)])
  }
  const planId = createHash('sha256')
    .update(JSON.stringify({ root: target.root, project: target.project, plans: sections, fileStates }))
    .digest('hex')
    .slice(0, 16)
  return {
    ...target,
    planId,
    services: planned,
    files,
    patch: renderPatch(sections),
    installs: [...installs.values()],
    locks: [...locks.values()],
    warnings,
    instructions,
    unchanged,
  }
}

// ── The record a rollback reads ───────────────────────────────────────

interface RecordedFile {
  path: string
  existed: boolean
  // Prior bytes, base64. Absent when the file did not exist.
  before?: string
  // sha256 of the file once the apply finished; null when the apply left none.
  after?: string | null
}

interface RecordedInstall {
  pm: string
  cwd: string
  args: string[]
  lockfilesBefore: string[]
}

export interface AttachRecord {
  version: 1
  applyId: string
  root: string
  project: string
  planId: string
  createdAt: string
  status: 'applying' | 'applied' | 'rolled-back' | 'failed'
  files: RecordedFile[]
  // Directories the apply created (a generated initializer's parent), deepest last.
  createdDirs: string[]
  installs: RecordedInstall[]
  // The Python lock runs, each with its lockfile's sha256 before the apply, so
  // a rollback can say whether re-locking brought it back. Absent on a record
  // written before the installers ran a lock.
  locks?: Array<AttachLock & { before: string | null }>
  rolledBackAt?: string
}

function neatHome(): string {
  const override = process.env.NEAT_HOME
  if (override && override.length > 0) return path.resolve(override)
  return path.join(os.homedir(), '.neat')
}

/** Where an apply over `root` keeps its records: outside the repo. */
export function attachRecordDir(root: string): string {
  const key = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 16)
  return path.join(neatHome(), 'attach', key)
}

async function writeRecord(record: AttachRecord): Promise<string> {
  const dir = attachRecordDir(record.root)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `${record.applyId}.json`)
  const tmp = `${file}.tmp-${process.pid}`
  await fs.writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
  await fs.rename(tmp, file)
  return file
}

async function readRecords(root: string): Promise<AttachRecord[]> {
  const dir = attachRecordDir(root)
  const names = await fs.readdir(dir).catch(() => [] as string[])
  const out: AttachRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const rec = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as AttachRecord
      if (rec.version === 1 && rec.root === path.resolve(root)) out.push(rec)
    } catch {
      // A record that does not parse is not one this module wrote whole.
    }
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// The highest missing ancestor of `file` below `root`, which an apply that
// writes `file` creates.
function firstMissingDir(root: string, file: string): string | undefined {
  let missing: string | undefined
  let dir = path.dirname(file)
  while (dir.startsWith(root + path.sep) && !existsSync(dir)) {
    missing = dir
    dir = path.dirname(dir)
  }
  return missing
}

// ── Apply ─────────────────────────────────────────────────────────────

export interface ApplyAttachOptions {
  log?: ApplyLogger
  // Test seams, the same ones applyInstallersOver takes.
  runInstall?: (cmd: PackageManagerCommand) => Promise<PackageManagerInvocation>
  resolveManager?: (serviceDir: string) => Promise<PackageManagerCommand>
}

export type ApplyAttachResult =
  | { status: 'stale'; plan: AttachPlan }
  | { status: 'nothing'; plan: AttachPlan }
  | { status: 'refused'; plan: AttachPlan; reason: string }
  | {
      status: 'applied' | 'failed'
      plan: AttachPlan
      applyId: string
      recordPath: string
      written: string[]
      tally?: ApplyInstallersTally
      // How to start the Node services so the attach is loaded (ADR-322).
      nextSteps: string[]
      error?: string
    }

/**
 * Apply the plan `planId` names, and nothing else. Re-plans first and refuses,
 * writing nothing, when the id no longer matches. Records the touched files'
 * prior bytes outside the repo before writing, so `rollbackAttach` can restore them.
 */
export async function applyAttach(
  target: AttachTarget,
  planId: string,
  options: ApplyAttachOptions = {},
): Promise<ApplyAttachResult> {
  const plan = await planAttach(target)
  if (plan.planId !== planId) return { status: 'stale', plan }
  const toInstrument = plan.services.filter((s) => s.status === 'instrument')
  if (toInstrument.length === 0 || (plan.files.length === 0 && plan.locks.length === 0)) return { status: 'nothing', plan }

  // The record never holds .env contents; the installers never overwrite an
  // existing .env.neat, so a pre-existing .env file in the plan is not ours to touch.
  const envFile = plan.files.find((f) => f.action === 'modify' && path.basename(f.path).startsWith('.env'))
  if (envFile) return { status: 'refused', plan, reason: `the plan would overwrite ${envFile.path}` }

  // A failed installer apply writes neat-rollback.patch beside the service; record it too.
  const paths = [...plan.files.map((f) => f.path), ...toInstrument.map((s) => path.join(s.serviceDir, 'neat-rollback.patch'))]
  const files: RecordedFile[] = []
  for (const p of [...new Set(paths)]) {
    const bytes = await fs.readFile(p).catch(() => null)
    files.push(bytes ? { path: p, existed: true, before: bytes.toString('base64') } : { path: p, existed: false })
  }
  const createdDirs = [
    ...new Set(plan.files.filter((f) => f.action === 'create').map((f) => firstMissingDir(target.root, f.path)).filter((d): d is string => !!d)),
  ]
  const installs: RecordedInstall[] = []
  for (const cmd of plan.installs) {
    installs.push({ pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, lockfilesBefore: await lockfilesIn(cmd.cwd) })
  }
  const locks: NonNullable<AttachRecord['locks']> = []
  for (const l of plan.locks) locks.push({ ...l, before: await sha256OfFile(l.lockfile) })
  const record: AttachRecord = {
    version: 1,
    applyId: `att_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
    root: target.root,
    project: target.project,
    planId,
    createdAt: new Date().toISOString(),
    status: 'applying',
    files,
    createdDirs,
    installs,
    locks,
  }
  const recordPath = await writeRecord(record)

  // Every service, as the dry-run planned them: a plan can name its neighbours
  // (an Nx target, the shared service map), and the installers write nothing
  // for the ones shown as skipped.
  const services = await discoverServices(target.root)
  let tally: ApplyInstallersTally | undefined
  let error: string | undefined
  try {
    tally = await applyInstallersOver(services, target.project, {
      repoRoot: target.root,
      ...(options.log ? { log: options.log } : {}),
      ...(options.runInstall ? { runInstall: options.runInstall } : {}),
      ...(options.resolveManager ? { resolveManager: options.resolveManager } : {}),
    })
  } catch (err) {
    error = (err as Error).message
  }
  for (const f of record.files) f.after = await sha256OfFile(f.path)
  const written = record.files.filter((f) => f.after !== (f.before ? createHash('sha256').update(Buffer.from(f.before, 'base64')).digest('hex') : null)).map((f) => f.path)
  // An installer that fails restores its own files and is counted, not thrown.
  // With nothing written by any service, the whole apply failed.
  if (!error && tally && tally.failed > 0 && tally.instrumented === 0 && tally.goAttach === 0) {
    error = `${tally.failed} service${tally.failed === 1 ? '' : 's'} could not be attached`
  }
  record.status = error ? 'failed' : 'applied'
  await writeRecord(record)
  if (error) {
    // Put the repo back from the record rather than leave half an attach.
    await restoreFiles(record)
    record.status = 'rolled-back'
    record.rolledBackAt = new Date().toISOString()
    await writeRecord(record)
    return { status: 'failed', plan, applyId: record.applyId, recordPath, written: [], nextSteps: [], error }
  }
  return {
    status: 'applied',
    plan,
    applyId: record.applyId,
    recordPath,
    written,
    nextSteps: tally && tally.startPaths.length > 0 ? startPathNextSteps(tally.startPaths).map((l) => l.replace(/^ {6}/, '')) : [],
    ...(tally ? { tally } : {}),
  }
}

// ── Rollback ──────────────────────────────────────────────────────────

async function restoreFiles(record: AttachRecord): Promise<{ restored: string[]; removed: string[] }> {
  const restored: string[] = []
  const removed: string[] = []
  for (const f of record.files) {
    if (f.existed && f.before !== undefined) {
      const before = Buffer.from(f.before, 'base64')
      if ((await sha256OfFile(f.path)) === createHash('sha256').update(before).digest('hex')) continue
      await fs.writeFile(f.path, before)
      restored.push(f.path)
    } else if (await fileExists(f.path)) {
      await fs.rm(f.path, { force: true })
      removed.push(f.path)
    }
  }
  for (const dir of [...record.createdDirs].sort((a, b) => b.length - a.length)) {
    await removeEmptyDirs(dir)
  }
  return { restored, removed }
}

// Remove `dir` and anything under it that is empty, bottom up. Leaves any
// directory that still holds a file.
async function removeEmptyDirs(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null)
  if (!entries) return
  for (const e of entries) if (e.isDirectory()) await removeEmptyDirs(path.join(dir, e.name))
  if ((await fs.readdir(dir).catch(() => ['x'])).length === 0) await fs.rmdir(dir).catch(() => undefined)
}

export interface RollbackAttachOptions {
  applyId?: string
  runInstall?: (cmd: PackageManagerCommand) => Promise<PackageManagerInvocation>
  runLock?: (argv: readonly string[], cwd: string) => Promise<CommandResult>
}

export interface RollbackLock extends AttachLock {
  exitCode: number
  stderr: string
  // Whether the lockfile is byte-identical to the one before the apply.
  restored: boolean
}

export type RollbackAttachResult =
  | { status: 'nothing' }
  | { status: 'refused'; applyId: string; changed: string[] }
  | {
      status: 'rolled-back'
      applyId: string
      restored: string[]
      removed: string[]
      installs: PackageManagerInvocation[]
      locks: RollbackLock[]
      // Lockfiles the apply's install created where none existed. NEAT never
      // writes or removes a lockfile, so these are named for the developer.
      lockfilesCreated: string[]
    }

/**
 * Undo the newest apply over `root` not yet rolled back, or the one `applyId`
 * names. Refuses, changing nothing, when a file the apply touched has changed
 * since. Restores bytes, removes created files, then lets the package manager
 * bring the lockfile back to the restored manifest. Where no lockfile existed
 * before the apply, the one its install created is named, never removed.
 */
export async function rollbackAttach(root: string, options: RollbackAttachOptions = {}): Promise<RollbackAttachResult> {
  const records = (await readRecords(root)).filter((r) => r.status === 'applied')
  const record = options.applyId ? records.find((r) => r.applyId === options.applyId) : records[records.length - 1]
  if (!record) return { status: 'nothing' }
  const changed: string[] = []
  for (const f of record.files) {
    if ((await sha256OfFile(f.path)) !== (f.after ?? null)) changed.push(f.path)
  }
  if (changed.length > 0) return { status: 'refused', applyId: record.applyId, changed }

  const { restored, removed } = await restoreFiles(record)
  const runInstall = options.runInstall ?? runPackageManagerInstall
  const installs: PackageManagerInvocation[] = []
  const lockfilesCreated: string[] = []
  for (const inst of record.installs) {
    if (inst.lockfilesBefore.length > 0) {
      installs.push(await runInstall({ pm: inst.pm as PackageManagerCommand['pm'], cwd: inst.cwd, args: inst.args }))
      continue
    }
    // No lockfile before the apply: its install made one. Re-running would make
    // it again, and NEAT never removes a lockfile (ADR-046), so name it instead.
    for (const lf of await lockfilesIn(inst.cwd)) lockfilesCreated.push(path.join(inst.cwd, lf))
  }
  // The same rule for Python: the project's own tool re-locks the restored
  // manifest, and the answer says whether the lockfile came back to its bytes.
  const runLock = options.runLock ?? runCommand
  const locks: RollbackLock[] = []
  for (const { before, ...lock } of record.locks ?? []) {
    const res = await runLock(lock.argv, lock.cwd)
    locks.push({ ...lock, exitCode: res.exitCode, stderr: res.stderr, restored: (await sha256OfFile(lock.lockfile)) === before })
  }
  record.status = 'rolled-back'
  record.rolledBackAt = new Date().toISOString()
  await writeRecord(record)
  return { status: 'rolled-back', applyId: record.applyId, restored, removed, installs, locks, lockfilesCreated }
}
