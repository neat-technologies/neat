import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { resolve as registryResolve, list as registryList } from '@neat.is/instrumentation-registry'
import {
  addWithoutScripts,
  detectPackageManager,
  runPackageManagerInstall,
} from '../installers/package-manager.js'
import semver from 'semver'
import { appendLedgerRecords } from '../ledger-write.js'

export interface ExtendContext {
  project: string
  scanPath: string
  // The services the graph knows, each with its scanPath-relative directory
  // (ServiceNode.repoPath). A monorepo usually has no root package.json; its
  // manifests sit in these directories (#1972).
  services?: Array<{ name: string; dir: string }>
}

export interface LibraryCoverageResult {
  library: string
  coverage: 'bundled' | 'first-party' | 'third-party' | 'http-only' | 'gap'
  installedVersion?: string
  instrumentation_package?: string
  package_version?: string
  registration?: string
  notes?: string
  // The service whose package.json declares the library, when it came from a
  // service's own manifest rather than the scan root's.
  service?: string
}

export interface ProjectInstrumentationState {
  hookFiles: string[]
  envNeat: boolean
  installedDeps: Record<string, string>
  // The same OTel deps per service, for each service with its own package.json.
  byService?: Record<string, Record<string, string>>
}

// No package.json at the scan root or in any known service directory: nothing
// to read dependencies from. The routes answer 404 with this message.
export class NoPackageManifestError extends Error {}

export interface ExtensionApplyResult {
  library: string
  filesTouched: string[]
  depsAdded: string[]
  installOutput: string
  alreadyApplied: boolean
}

export interface ExtensionDiff {
  library: string
  filesTouched: string[]
  depsToAdd: string[]
  packageJsonPatch: object
  templatePatch: string
}

interface PackageJson {
  name?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  [key: string]: unknown
}

interface ExtendLogEntry {
  timestamp: string
  project: string
  library: string
  instrumentation_package: string
  version: string
  registration_snippet: string
  filesTouched: string[]
  depsAdded: string[]
  installOutput: string
  // Absent on an apply that went through. A failed one is logged too, with what went wrong.
  outcome?: 'refused' | 'install-failed' | 'install-timed-out'
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function readPackageJson(scanPath: string): Promise<PackageJson> {
  const pkgPath = path.join(scanPath, 'package.json')
  const raw = await fs.readFile(pkgPath, 'utf8')
  return JSON.parse(raw) as PackageJson
}

// The package.json files a project's JS dependencies are declared in: each known
// service's own, then the scan root's. A directory with no package.json (a Python
// service, or a monorepo root) is skipped; one that can't be parsed still throws.
// A service whose directory is the scan root claims the root manifest. Throws
// NoPackageManifestError when none exists anywhere.
async function readManifests(ctx: ExtendContext): Promise<Array<{ service?: string; dir: string; pkg: PackageJson }>> {
  const out: Array<{ service?: string; dir: string; pkg: PackageJson }> = []
  const seen = new Set<string>()
  const candidates = [...(ctx.services ?? []).map((s) => ({ service: s.name, dir: s.dir })), { service: undefined, dir: '' }]
  for (const c of candidates) {
    const dir = path.resolve(ctx.scanPath, c.dir)
    if (seen.has(dir)) continue
    seen.add(dir)
    try {
      out.push({ service: c.service, dir: path.relative(ctx.scanPath, dir), pkg: await readPackageJson(dir) })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  if (out.length === 0) {
    const dirs = (ctx.services ?? []).map((s) => s.dir || '.')
    throw new NoPackageManifestError(
      `no package.json at the project root (${ctx.scanPath})${dirs.length ? ` or in any service directory (${dirs.join(', ')})` : ', and the graph knows no service directories'}`,
    )
  }
  return out
}

const depsOf = (pkg: PackageJson): Record<string, string> => ({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })

// Directories the hook-file walk never descends into: dependency trees, VCS
// metadata, build output, and NEAT's own output dir. None can hold a user's
// instrumentation hook, and node_modules especially would make the walk crawl.
// Every dot-prefixed directory (`.git`, `.next`, `.turbo`, `.vercel`, …) is
// skipped too — a generated hook never lands in one.
const HOOK_WALK_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'neat-out',
])

// Locate every OTel init hook in the project: a file whose basename starts with
// `instrumentation` or `otel-init` in any JS/TS module flavor (js/ts/cjs/mjs).
// The orchestrator writes the hook adjacent to the resolved entry — commonly a
// subdirectory like `src/otel-init.cjs` for an app whose entry is
// `src/index.js` — and the Next branch writes `instrumentation.node.{ts,js}`
// under `src/` for --src-dir layouts, so the search walks the whole tree rather
// than reading the root alone (#823). Paths come back relative to scanPath;
// every caller re-joins them with `path.join(scanPath, file)`.
async function findHookFiles(scanPath: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || HOOK_WALK_SKIP_DIRS.has(entry.name)) continue
        await walk(path.join(dir, entry.name))
      } else if (entry.isFile()) {
        if (
          (entry.name.startsWith('instrumentation') || entry.name.startsWith('otel-init')) &&
          /\.(ts|js|cjs|mjs)$/.test(entry.name)
        ) {
          const rel = path.relative(scanPath, path.join(dir, entry.name))
          // Normalise to forward slashes so the returned path is stable across
          // platforms and re-joins cleanly (path.join accepts `/` everywhere).
          found.push(rel.split(path.sep).join('/'))
        }
      }
    }
  }
  await walk(scanPath)
  return found.sort()
}

// Choose which hook file the registration snippet splices into. A project can
// carry several (Next writes instrumentation.{,node,edge}.{ts,js}; a monorepo
// may keep one per package), but only the file that constructs the SDK has an
// insertion point — the edge file registers via `@vercel/otel` and sorts first
// alphabetically, so `hookFiles[0]` would be the wrong target. Prefer the first
// hook file that splices cleanly and hand back its patched contents; fall back
// to the first hook file so the caller still emits a precise "no insertion
// point" error naming a real file.
async function pickPrimaryHookFile(
  scanPath: string,
  hookFiles: string[],
  snippet: string,
): Promise<{ file: string; content: string; patched: string | null }> {
  let fallback: { file: string; content: string } | null = null
  for (const file of hookFiles) {
    const content = await fs.readFile(path.join(scanPath, file), 'utf8')
    const patched = splicedContent(content, snippet)
    if (patched !== null) return { file, content, patched }
    if (fallback === null) fallback = { file, content }
  }
  return { file: fallback!.file, content: fallback!.content, patched: null }
}

function extendLogPath(): string {
  return process.env.NEAT_EXTEND_LOG ?? path.join(os.homedir(), '.neat', 'extend-log.ndjson')
}

// installOutput is the package manager's stderr when an install fails, which can
// carry a registry URL with credentials or an `_authToken=` line.
async function appendExtendLog(entry: ExtendLogEntry): Promise<void> {
  await appendLedgerRecords(extendLogPath(), [entry])
}

// Insert `snippet` into `fileContent` at the instrumentation array.
// Tries __INSTRUMENTATION_BLOCK__ first, then last instrumentations.push(,
// then before new NodeSDK(. Returns null if no insertion point is found.
function splicedContent(fileContent: string, snippet: string): string | null {
  if (fileContent.includes('__INSTRUMENTATION_BLOCK__')) {
    return fileContent.replace('__INSTRUMENTATION_BLOCK__', `${snippet}\n__INSTRUMENTATION_BLOCK__`)
  }

  const lines = fileContent.split('\n')

  let lastPushIdx = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes('instrumentations.push(')) lastPushIdx = i
  }
  if (lastPushIdx >= 0) {
    lines.splice(lastPushIdx + 1, 0, snippet)
    return lines.join('\n')
  }

  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes('new NodeSDK(')) {
      lines.splice(i, 0, snippet)
      return lines.join('\n')
    }
  }

  return null
}

export async function listUninstrumented(ctx: ExtendContext): Promise<LibraryCoverageResult[]> {
  const results: LibraryCoverageResult[] = []
  for (const { service, pkg } of await readManifests(ctx)) {
    for (const [library, installedVersion] of Object.entries(depsOf(pkg))) {
      const entry = registryResolve(library, installedVersion)
      if (!entry) continue
      if (entry.coverage === 'bundled' || entry.coverage === 'http-only') continue
      results.push({
        library,
        coverage: entry.coverage,
        installedVersion,
        instrumentation_package: entry.instrumentation_package,
        package_version: entry.package_version,
        registration: entry.registration,
        notes: entry.notes,
        ...(service ? { service } : {}),
      })
    }
  }
  return results
}

export function lookupInstrumentation(
  library: string,
  installedVersion?: string,
): LibraryCoverageResult | null {
  const entry = registryResolve(library, installedVersion)
  if (!entry) return null
  return {
    library: entry.library,
    coverage: entry.coverage,
    instrumentation_package: entry.instrumentation_package,
    package_version: entry.package_version,
    registration: entry.registration,
    notes: entry.notes,
  }
}

export async function describeProjectInstrumentation(
  ctx: ExtendContext,
): Promise<ProjectInstrumentationState> {
  const hookFiles = await findHookFiles(ctx.scanPath)
  const envNeat = await fileExists(path.join(ctx.scanPath, '.env.neat'))

  const registryInstrPackages = new Set<string>(
    registryList()
      .map((e) => e.instrumentation_package)
      .filter((p): p is string => !!p),
  )

  const installedDeps: Record<string, string> = {}
  const byService: Record<string, Record<string, string>> = {}
  for (const { service, pkg } of await readManifests(ctx)) {
    const otel: Record<string, string> = {}
    for (const [key, version] of Object.entries(depsOf(pkg))) {
      if (key.startsWith('@opentelemetry/') || registryInstrPackages.has(key)) otel[key] = version
    }
    Object.assign(installedDeps, otel)
    if (service) byService[service] = otel
  }

  return { hookFiles, envNeat, installedDeps, ...(Object.keys(byService).length > 0 ? { byService } : {}) }
}

// An install that runs longer than this is stopped, with everything it started.
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000
// The install ran past its deadline and was stopped; the files are back. The routes answer 504.
export class ExtensionInstallTimeoutError extends Error {}

// The version of `pkg` installed for this project: its node_modules in the member or
// at the workspace root, then a package-lock.json. Undefined when neither says.
async function installedVersion(pkg: string, dirs: string[], lockfile: string | undefined): Promise<string | undefined> {
  for (const d of new Set(dirs)) {
    const raw = await fs.readFile(path.join(d, 'node_modules', pkg, 'package.json'), 'utf8').catch(() => null)
    const v = raw === null ? undefined : (JSON.parse(raw) as { version?: unknown }).version
    if (typeof v === 'string' && semver.valid(v)) return v
  }
  if (lockfile && path.basename(lockfile) === 'package-lock.json') {
    try {
      const lock = JSON.parse(await fs.readFile(lockfile, 'utf8')) as { packages?: Record<string, { version?: string }> }
      const v = lock.packages?.[`node_modules/${pkg}`]?.version
      if (typeof v === 'string' && semver.valid(v)) return v
    } catch {
      // unreadable lockfile: nothing to say
    }
  }
  return undefined
}

// NEAT's own SDK: never installed or changed by an apply. What it instruments, the
// attachment already registers (ADR-232).
const OWN_SDK = '@neat.is/otel-node'
// The library is already covered by NEAT's own instrumentation. The routes answer 200, nothing done.
export class ExtensionAlreadyCoveredError extends Error {}
// The project isn't in a state an extension can be installed into. The routes answer 409.
export class ExtensionPreconditionError extends Error {}
// The package manager failed; every file NEAT touched has been put back. The routes answer 502.
// `output` is what the package manager said, for the extend log (redacted there), never the answer.
export class ExtensionInstallError extends Error {
  constructor(message: string, readonly output = '') {
    super(message)
  }
}

// Whether the project's packages are installed: a node_modules (or Yarn's .pnp.cjs) in
// the member's directory or at the workspace root the lockfile sits in.
async function packagesInstalled(dir: string, root: string): Promise<boolean> {
  for (const d of new Set([dir, root])) {
    for (const marker of ['node_modules', '.pnp.cjs']) {
      if (await fileExists(path.join(d, marker))) return true
    }
  }
  return false
}

// A library NEAT's registry has no installable instrumentation for, or one the
// project doesn't declare. The routes answer 422 with this message.
export class ExtensionNotInRegistryError extends Error {}

/**
 * The extension NEAT's registry lists for `library`, at the version the project
 * declares: the instrumentation package, its version and its registration line.
 * These are the only values the REST routes and the MCP tools apply.
 */
export async function registryExtension(
  ctx: ExtendContext,
  library: string,
): Promise<{ library: string; instrumentation_package: string; version: string; range: string; registration_snippet: string; manifestDir: string }> {
  let installedVersion: string | undefined
  let manifestDir = ''
  for (const { dir, pkg } of await readManifests(ctx)) {
    const v = depsOf(pkg)[library]
    if (v !== undefined) {
      installedVersion = v
      manifestDir = dir
      break
    }
  }
  if (installedVersion === undefined) {
    throw new ExtensionNotInRegistryError(`${library} isn't a dependency of this project, so there is nothing to instrument`)
  }
  const entry = registryResolve(library, installedVersion)
  if (!entry || !entry.instrumentation_package || !entry.package_version || !entry.registration) {
    throw new ExtensionNotInRegistryError(
      `NEAT's registry has no instrumentation to install for ${library}@${installedVersion}; only libraries it lists can be applied`,
    )
  }
  if (entry.instrumentation_package === OWN_SDK) {
    throw new ExtensionAlreadyCoveredError(`${library} is already covered by NEAT's own instrumentation, which the attachment registers; nothing to do`)
  }
  if (!entry.package_version_exact) {
    throw new ExtensionNotInRegistryError(
      `NEAT doesn't install ${entry.instrumentation_package} for ${library}: it has no checked release of it to install.${entry.notes ? ` ${entry.notes}` : ''}`,
    )
  }
  return {
    library,
    instrumentation_package: entry.instrumentation_package,
    version: entry.package_version_exact,
    range: entry.package_version,
    registration_snippet: entry.registration,
    manifestDir,
  }
}

async function applyExtensionAttempt(
  ctx: ExtendContext,
  args: {
    library: string
    instrumentation_package: string
    version: string
    registration_snippet: string
    // The directory, relative to scanPath, whose package.json declares the library. Default: scanPath.
    manifestDir?: string
    // The registry's range for the package; a declared version outside it isn't used.
    range?: string
  },
  options?: {
    runInstall?: typeof runPackageManagerInstall
  },
): Promise<ExtensionApplyResult> {
  const hookFiles = await findHookFiles(ctx.scanPath)

  if (hookFiles.length === 0) {
    throw new Error(
      `No instrumentation hook files found in ${ctx.scanPath}. Run \`neat init\` first.`,
    )
  }

  // Idempotency check: scan all hook files for the snippet
  for (const file of hookFiles) {
    const content = await fs.readFile(path.join(ctx.scanPath, file), 'utf8')
    if (content.includes(args.registration_snippet)) {
      return { library: args.library, filesTouched: [], depsAdded: [], installOutput: '', alreadyApplied: true }
    }
  }

  // Resolve the hook file to splice into, and confirm it has an insertion point
  // BEFORE touching package.json — otherwise a snippet that can't splice would
  // leave a dep added with no matching registration.
  const primary = await pickPrimaryHookFile(ctx.scanPath, hookFiles, args.registration_snippet)
  if (primary.patched === null) {
    throw new Error(
      `Could not find instrumentation insertion point in ${hookFiles.join(', ')}. ` +
        'Expected __INSTRUMENTATION_BLOCK__, instrumentations.push(, or new NodeSDK(.',
    )
  }
  const primaryFile = primary.file
  const primaryPath = path.join(ctx.scanPath, primaryFile)
  const filesTouched: string[] = []
  const depsAdded: string[] = []

  // The package goes into the workspace member that declares the library, and the
  // install runs there. A project whose packages aren't installed yet is refused: an
  // install there would fetch every package with no install scripts run.
  const manifestDir = path.resolve(ctx.scanPath, args.manifestDir ?? '')
  const detected = await detectPackageManager(manifestDir)
  if (!(await packagesInstalled(manifestDir, detected.cwd))) {
    throw new ExtensionPreconditionError(
      `this project's packages aren't installed yet: run \`${detected.pm} install\` first, then apply again (NEAT installs only the one package, and runs no install scripts)`,
    )
  }
  const cmd = addWithoutScripts(detected, `${args.instrumentation_package}@${args.version}`, manifestDir)

  // A package the member already declares is never changed, up or down. At or above
  // the pin, and inside the registry's range, it is used as it is and only the
  // registration is added; anything else is refused and the person updates it.
  const declared = depsOf(await readPackageJson(manifestDir))[args.instrumentation_package]
  let installNeeded = true
  if (declared !== undefined) {
    // The version really installed, from node_modules, then the lockfile; the declared
    // range's floor only when neither says.
    const installed =
      (await installedVersion(args.instrumentation_package, [manifestDir, detected.cwd], detected.lockfile)) ??
      (semver.validRange(declared) ? semver.minVersion(declared)?.version : undefined)
    if (installed === undefined) {
      throw new ExtensionPreconditionError(
        `this project already declares ${args.instrumentation_package}@${declared}, and NEAT can't tell which version that is; NEAT never changes a declared version, so set it to ${args.version} yourself, then apply again`,
      )
    }
    if (semver.lt(installed, args.version)) {
      throw new ExtensionPreconditionError(
        `this project has ${args.instrumentation_package} ${installed}, older than the ${args.version} NEAT installs; NEAT never changes a declared version, so update it to ${args.version} or later yourself, then apply again`,
      )
    }
    if (args.range !== undefined && !semver.satisfies(installed, args.range)) {
      throw new ExtensionPreconditionError(
        `this project has ${args.instrumentation_package} ${installed}, newer than the ${args.range} NEAT's registry has a registration for; NEAT changes nothing for it yet`,
      )
    }
    installNeeded = false
  }

  // What the files held before, kept in memory, so a failed install leaves nothing
  // behind. A daemon killed in the middle of an apply doesn't put them back; `git diff`
  // shows what changed.
  const pkgPath = path.join(manifestDir, 'package.json')
  const before = await snapshotFiles([pkgPath, primaryPath, ...(detected.lockfile ? [detected.lockfile] : [])])
  const restore = (): Promise<void> => restoreFiles(before)

  // 1. Add the dep, at the exact version, to the member's package.json if not already present
  const pkg = await readPackageJson(manifestDir)
  const relPkg = path.relative(ctx.scanPath, pkgPath).split(path.sep).join('/')
  if (!(pkg.dependencies ?? {})[args.instrumentation_package]) {
    pkg.dependencies = { ...(pkg.dependencies ?? {}), [args.instrumentation_package]: args.version }
    await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    filesTouched.push(relPkg)
    depsAdded.push(`${args.instrumentation_package}@${args.version}`)
  }

  // 2. Splice registration snippet into the resolved hook file
  await fs.writeFile(primaryPath, primary.patched, 'utf8')
  filesTouched.push(primaryFile)

  // 3. Install that one package, exact, with no install scripts run (its own or any
  // other package's): the instrumentation needs none, and a script is code.
  let installOutput = `${args.instrumentation_package}@${declared} is already declared; nothing installed`
  if (installNeeded) {
    const installer = options?.runInstall ?? runPackageManagerInstall
    const timeoutMs = Number(process.env.NEAT_EXTEND_INSTALL_TIMEOUT_MS) > 0 ? Number(process.env.NEAT_EXTEND_INSTALL_TIMEOUT_MS) : INSTALL_TIMEOUT_MS
    const install = await installer({ ...cmd, timeoutMs }).catch((err: Error) => ({ exitCode: 1, stderr: err.message, timedOut: false }))
    if ('timedOut' in install && install.timedOut) {
      await restore()
      throw new ExtensionInstallTimeoutError(
        `installing ${args.instrumentation_package}@${args.version} with ${cmd.pm} took longer than ${Math.round(timeoutMs / 1000)} s, so NEAT stopped it and put package.json, ${primaryFile} and the lockfile back; run \`${cmd.pm} install\` to bring node_modules back in line`,
      )
    }
    if (install.exitCode !== 0) {
      await restore()
      const why = (install.stderr ?? '').trim().split('\n').slice(-3).join(' ').slice(0, 400)
      throw new ExtensionInstallError(
        `installing ${args.instrumentation_package}@${args.version} with ${cmd.pm} failed, so package.json, ${primaryFile} and the lockfile are back as they were; run \`${cmd.pm} install\` to bring node_modules back in line${why ? `. ${cmd.pm} said: ${why}` : ''}`,
        install.stderr ?? '',
      )
    }
    installOutput = `${cmd.pm} installed ${args.instrumentation_package}@${args.version} (no install scripts run)`
  }

  // 4. Log the apply
  await appendExtendLog({
    timestamp: new Date().toISOString(),
    project: ctx.project,
    library: args.library,
    instrumentation_package: args.instrumentation_package,
    version: args.version,
    registration_snippet: args.registration_snippet,
    filesTouched,
    depsAdded,
    installOutput,
  })

  return { library: args.library, filesTouched, depsAdded, installOutput, alreadyApplied: false }
}

/**
 * A failed apply is written to the extend log too, whatever stopped it: a refusal, a
 * failed install or one past its deadline. The ledger writer redacts it before it
 * reaches disk. Writing the log never changes the outcome: if it fails, the files are
 * already back and the original error is still the one thrown.
 */
async function applyExtensionNow(...a: Parameters<typeof applyExtensionAttempt>): ReturnType<typeof applyExtensionAttempt> {
  const [ctx, args] = a
  try {
    return await applyExtensionAttempt(...a)
  } catch (err) {
    const outcome =
      err instanceof ExtensionInstallTimeoutError ? 'install-timed-out'
        : err instanceof ExtensionInstallError ? 'install-failed'
          : err instanceof ExtensionPreconditionError ? 'refused'
            : undefined
    if (outcome) {
      await logFailedExtension(ctx, args, outcome, err instanceof ExtensionInstallError && err.output ? err.output : (err as Error).message)
    }
    throw err
  }
}

/** Log a failed or refused apply; a log that can't be written is reported on stderr and otherwise ignored. */
export async function logFailedExtension(
  ctx: ExtendContext,
  args: { library: string; instrumentation_package?: string; version?: string; registration_snippet?: string },
  outcome: NonNullable<ExtendLogEntry['outcome']>,
  output: string,
): Promise<void> {
  // What a request supplied is cut short: the log keeps what was asked for, not an essay.
  const cap = (v: string | undefined): string => (typeof v === 'string' ? v.slice(0, 200) : '')
  try {
    await appendExtendLog({
      timestamp: new Date().toISOString(),
      project: ctx.project,
      library: cap(args.library),
      instrumentation_package: cap(args.instrumentation_package),
      version: cap(args.version),
      registration_snippet: cap(args.registration_snippet),
      filesTouched: [],
      depsAdded: [],
      installOutput: output.slice(0, 4000),
      outcome,
    })
  } catch (logErr) {
    console.warn(`neat: the extend log could not be written (${(logErr as Error).message})`)
  }
}

async function dryRunExtensionNow(
  ctx: ExtendContext,
  args: {
    library: string
    instrumentation_package: string
    version: string
    registration_snippet: string
  },
): Promise<ExtensionDiff> {
  const hookFiles = await findHookFiles(ctx.scanPath)

  if (hookFiles.length === 0) {
    return {
      library: args.library,
      filesTouched: [],
      depsToAdd: [],
      packageJsonPatch: {},
      templatePatch: "No hook files found. Run 'neat init' first.",
    }
  }

  for (const file of hookFiles) {
    const content = await fs.readFile(path.join(ctx.scanPath, file), 'utf8')
    if (content.includes(args.registration_snippet)) {
      return {
        library: args.library,
        filesTouched: [],
        depsToAdd: [],
        packageJsonPatch: {},
        templatePatch: 'Already applied — no changes would be made.',
      }
    }
  }

  const primary = await pickPrimaryHookFile(ctx.scanPath, hookFiles, args.registration_snippet)
  const filesTouched: string[] = []
  const depsToAdd: string[] = []
  let packageJsonPatch: object = {}
  let templatePatch = ''

  const pkg = await readPackageJson(ctx.scanPath)
  if (!(pkg.dependencies ?? {})[args.instrumentation_package]) {
    packageJsonPatch = { dependencies: { [args.instrumentation_package]: args.version } }
    depsToAdd.push(`${args.instrumentation_package}@${args.version}`)
    filesTouched.push('package.json')
  }

  if (primary.patched !== null) {
    filesTouched.push(primary.file)
    templatePatch = `+ ${args.registration_snippet}`
  } else {
    templatePatch = 'Could not find insertion point in hook file.'
  }

  return { library: args.library, filesTouched, depsToAdd, packageJsonPatch, templatePatch }
}

async function rollbackExtensionNow(
  ctx: ExtendContext,
  args: { library: string },
): Promise<{ undone: boolean; message: string }> {
  const logPath = extendLogPath()

  if (!(await fileExists(logPath))) {
    return { undone: false, message: 'no apply found for library' }
  }

  const raw = await fs.readFile(logPath, 'utf8')
  const entries: ExtendLogEntry[] = raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ExtendLogEntry)

  // The last apply that went through: a failed or refused attempt is in the log too, with
  // an `outcome`, and never counts, since it changed nothing (or put everything back).
  const match = [...entries]
    .reverse()
    .find((e) => e.project === ctx.project && e.library === args.library && e.outcome === undefined)

  // An entry with no snippet or package can't say what to take out, so nothing is touched.
  if (!match || !match.registration_snippet?.trim() || !match.instrumentation_package?.trim()) {
    return { undone: false, message: 'no apply found for library' }
  }

  // Take the dependency out of the package.json the apply wrote it to, and only when the
  // apply added it: one the project already declared stays, as the apply left it.
  if ((match.depsAdded ?? []).some((d) => d.startsWith(`${match.instrumentation_package}@`))) {
    const relPkg = (match.filesTouched ?? []).find((f) => f === 'package.json' || f.endsWith('/package.json')) ?? 'package.json'
    const pkgDir = path.dirname(path.resolve(ctx.scanPath, relPkg))
    const pkgPath = path.join(pkgDir, 'package.json')
    const inside = pkgDir === path.resolve(ctx.scanPath) || pkgDir.startsWith(path.resolve(ctx.scanPath) + path.sep)
    if (inside && (await fileExists(pkgPath))) {
      const pkg = await readPackageJson(pkgDir)
      if (pkg.dependencies?.[match.instrumentation_package]) {
        const { [match.instrumentation_package]: _removed, ...rest } = pkg.dependencies
        pkg.dependencies = rest
        await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      }
    }
  }

  // Remove the registration snippet from hook files (no re-install — user owns the lockfile)
  const hookFiles = await findHookFiles(ctx.scanPath)
  for (const file of hookFiles) {
    const filePath = path.join(ctx.scanPath, file)
    const content = await fs.readFile(filePath, 'utf8')
    if (content.includes(match.registration_snippet)) {
      const filtered = content
        .split('\n')
        .filter((line) => !line.includes(match.registration_snippet))
        .join('\n')
      await fs.writeFile(filePath, filtered, 'utf8')
      break
    }
  }

  return {
    undone: true,
    message: `rolled back ${match.library} (${match.instrumentation_package})`,
  }
}

// One extend call at a time per project: agents call tools in parallel, and two applies
// in one tree would interleave their package.json edits and their installs, and one
// failure's restore could undo the other's success.
const projectQueues = new Map<string, Promise<unknown>>()
function inProjectQueue<T>(scanPath: string, run: () => Promise<T>): Promise<T> {
  const key = path.resolve(scanPath)
  const prev = projectQueues.get(key) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(run)
  const settled = next.catch(() => {})
  projectQueues.set(key, settled)
  void settled.then(() => {
    if (projectQueues.get(key) === settled) projectQueues.delete(key)
  })
  return next
}

export function applyExtension(...a: Parameters<typeof applyExtensionAttempt>): ReturnType<typeof applyExtensionAttempt> {
  return inProjectQueue(a[0].scanPath, () => applyExtensionNow(...a))
}
export function dryRunExtension(...a: Parameters<typeof dryRunExtensionNow>): ReturnType<typeof dryRunExtensionNow> {
  return inProjectQueue(a[0].scanPath, () => dryRunExtensionNow(...a))
}
export function rollbackExtension(...a: Parameters<typeof rollbackExtensionNow>): ReturnType<typeof rollbackExtensionNow> {
  return inProjectQueue(a[0].scanPath, () => rollbackExtensionNow(...a))
}

// The files an apply is about to touch, as they were, so a failed install can put
// them back. Kept as bytes, so a binary lockfile (bun.lockb) survives.
type Snapshot = Array<{ file: string; content: Buffer | null }>

async function snapshotFiles(files: string[]): Promise<Snapshot> {
  const out: Snapshot = []
  for (const file of new Set(files)) out.push({ file, content: await fs.readFile(file).catch(() => null) })
  return out
}

async function restoreFiles(snapshot: Snapshot): Promise<void> {
  for (const { file, content } of snapshot) {
    if (content === null) await fs.rm(file, { force: true })
    else await fs.writeFile(file, content)
  }
}
