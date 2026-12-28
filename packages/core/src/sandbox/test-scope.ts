import { promises as fs } from 'node:fs'
import path from 'node:path'
import { minimatch } from 'minimatch'
import { parseYaml, TextLimitError } from '../safe-parse.js'
import { expandWorkspaceGlobs, workspaceGlobs } from '../extract/services.js'
import { WORKSPACE_LINE } from './tests-ran.js'

// What the `tests` check runs under each scope (sandbox-qa.md section 5, neat#2217, ruled by the
// orchestrator 2026-12-16). `full` runs the checkout's test command. `blast-radius`, on a JS
// workspace monorepo, runs only the workspaces the change reaches: those holding a changed file,
// plus every workspace that depends on one, at most MAX_SCOPED_WORKSPACES of them; each after a
// build of the workspaces it depends on. Anything it can't narrow safely runs `full`.

export type GateScope = 'blast-radius' | 'full'

/** Above this many reached workspaces with tests, a blast-radius run is full. */
export const MAX_SCOPED_WORKSPACES = 5

/**
 * A package name safe to put on a command line: what npm accepts, nothing a shell reads, and no
 * `..` or trailing `.`, which pnpm's `--filter` would read as a selector (`name...` is its dependents).
 */
const PLAIN_NAME = /^(?!.*\.\.)(?!.*\.$)(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn'

export interface Workspace {
  name: string
  /** Relative to the checkout, POSIX. */
  dir: string
  deps: string[]
  hasTest: boolean
  hasBuild: boolean
  /** Its `main` or `exports` names a file the checkout doesn't have, and it has no `build` script: only the root's build makes it. */
  builtByRoot?: boolean
}

/** A workspace a blast-radius run left out: the change doesn't reach it, or it is reached and has no test script. */
export interface SkippedWorkspace {
  name: string
  why: 'not-reached' | 'no-test-script'
}

export type TestScope =
  | { kind: 'full'; why: string }
  | { kind: 'workspaces'; test: string[]; build: string[]; rootBuild?: boolean; total: number; skipped: SkippedWorkspace[] }

/** NEAT_GATE_SCOPE: `blast-radius` or `full`; anything else, or unset, is `full`. */
export function gateScopeFromEnv(env: NodeJS.ProcessEnv = process.env): GateScope {
  return env.NEAT_GATE_SCOPE === 'blast-radius' ? 'blast-radius' : 'full'
}

export async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const v = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** The workspace globs a checkout declares: root `workspaces`, else `pnpm-workspace.yaml`'s `packages`. Null for no monorepo. Throws TextLimitError for a workspace file past a limit, so it never reads as none. */
export async function monorepoGlobs(dir: string): Promise<string[] | null> {
  const root = await readJson(path.join(dir, 'package.json'))
  const fromPkg = root ? workspaceGlobs(root as { workspaces?: string[] | { packages?: string[] } }) : null
  if (fromPkg) return fromPkg
  try {
    const y = parseYaml(await fs.readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')) as { packages?: unknown } | null
    const pk = Array.isArray(y?.packages) ? y!.packages.filter((p): p is string => typeof p === 'string') : []
    return pk.length > 0 ? pk : null
  } catch (err) {
    if (err instanceof TextLimitError) throw err
    return null
  }
}

/**
 * Whether a package's `main`, or the `.` of its `exports`, is a file inside it that a build would make
 * and isn't there. `npm init` writes `"main": "index.js"` whether or not there is one, so an entry in a
 * folder the checkout has counts only with its TypeScript source beside it.
 */
async function entryMissing(dir: string, pkg: Record<string, unknown>): Promise<boolean> {
  let entry: unknown = pkg.exports ?? pkg.main
  for (let depth = 0; depth < 4 && entry && typeof entry === 'object' && !Array.isArray(entry); depth++) {
    const o = entry as Record<string, unknown>
    entry = o['.'] ?? o.import ?? o.require ?? o.node ?? o.default
  }
  if (typeof entry !== 'string' || entry.includes('*')) return false
  const file = path.resolve(dir, entry)
  if (!file.startsWith(`${path.resolve(dir)}${path.sep}`)) return false
  for (const f of [file, ...['.js', '.cjs', '.mjs', '.json', '.ts', '.tsx'].flatMap((x) => [`${file}${x}`, path.join(file, `index${x}`)])]) {
    if (await fs.access(f).then(() => true, () => false)) return false
  }
  if (path.relative(dir, file).split(path.sep).includes('node_modules')) return false
  if (await fs.access(path.dirname(file)).then(() => false, () => true)) return true
  const stem = file.replace(/\.[cm]?js$/, '')
  for (const x of ['.ts', '.tsx', '.mts', '.cts']) if (await fs.access(`${stem}${x}`).then(() => true, () => false)) return true
  return false
}

/** Every workspace of a monorepo checkout, with its workspace dependencies. Null when it isn't one. */
export async function readWorkspaces(dir: string): Promise<Workspace[] | null> {
  const globs = await monorepoGlobs(dir)
  if (!globs) return null
  const excluded = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1).replace(/^\.\//, ''))
  const dirs = (await expandWorkspaceGlobs(dir, globs.filter((g) => !g.startsWith('!')))).filter((abs) => {
    const rel = path.relative(dir, abs).split(path.sep).join('/')
    return !excluded.some((g) => minimatch(rel, g))
  })
  const raw: Array<{ name: string; dir: string; deps: string[]; scripts: Record<string, unknown>; entryMissing: boolean }> = []
  for (const abs of dirs) {
    const pkg = await readJson(path.join(abs, 'package.json'))
    if (!pkg || typeof pkg.name !== 'string') continue
    const deps = new Set<string>()
    for (const f of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const d = pkg[f]
      if (d && typeof d === 'object') for (const k of Object.keys(d)) deps.add(k)
    }
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? (pkg.scripts as Record<string, unknown>) : {}
    raw.push({ name: pkg.name, dir: path.relative(dir, abs).split(path.sep).join('/'), deps: [...deps], scripts, entryMissing: await entryMissing(abs, pkg) })
  }
  const names = new Set(raw.map((w) => w.name))
  const has = (s: unknown) => typeof s === 'string' && s.trim() !== '' && !s.includes('no test specified')
  const root = await readJson(path.join(dir, 'package.json'))
  const rootBuilds = has((root?.scripts as Record<string, unknown> | undefined)?.build)
  return raw.map((w) => ({
    name: w.name,
    dir: w.dir,
    deps: w.deps.filter((d) => names.has(d) && d !== w.name),
    hasTest: has(w.scripts.test),
    hasBuild: has(w.scripts.build),
    ...(rootBuilds && w.entryMissing && !has(w.scripts.build) ? { builtByRoot: true } : {}),
  }))
}

/**
 * The workspaces a blast-radius run tests, and the ones built first, from the changed paths
 * (relative to the checkout). `full` with why, whenever narrowing isn't sound.
 */
export function scopeWorkspaces(workspaces: readonly Workspace[], changedPaths: readonly string[], opts: { truncated?: boolean } = {}): TestScope {
  if (opts.truncated) return { kind: 'full', why: 'the changed-file list was cut at its cap' }
  if (changedPaths.length === 0) return { kind: 'full', why: 'no changed file' }
  // Deepest directory first, so a nested workspace owns its own files.
  const byDepth = [...workspaces].sort((a, b) => b.dir.length - a.dir.length)
  const owner = (p: string): Workspace | undefined => byDepth.find((w) => w.dir !== '' && (p === w.dir || p.startsWith(`${w.dir}/`)))
  const reached = new Set<string>()
  for (const p of changedPaths) {
    const w = owner(p)
    if (!w) return { kind: 'full', why: `a changed file is outside every workspace (${p.split('/')[0]})` }
    reached.add(w.name)
  }
  // Every workspace that depends on a reached one, through any chain.
  const dependents = new Map<string, string[]>()
  for (const w of workspaces) for (const d of w.deps) dependents.set(d, [...(dependents.get(d) ?? []), w.name])
  const queue = [...reached]
  while (queue.length > 0) {
    for (const up of dependents.get(queue.shift()!) ?? []) {
      if (!reached.has(up)) {
        reached.add(up)
        queue.push(up)
      }
    }
  }
  const byName = new Map(workspaces.map((w) => [w.name, w]))
  const test = [...reached].filter((n) => byName.get(n)?.hasTest).sort()
  if (test.length === 0) return { kind: 'full', why: 'no reached workspace has a test script' }
  if (test.length > MAX_SCOPED_WORKSPACES) return { kind: 'full', why: `${test.length} reached workspaces have tests, over the cap of ${MAX_SCOPED_WORKSPACES}` }
  if (test.some((n) => !PLAIN_NAME.test(n))) return { kind: 'full', why: 'a workspace name is not a plain package name' }
  const { build, rootBuild } = buildsFirst(workspaces, test)
  if (build.some((n) => !PLAIN_NAME.test(n))) return { kind: 'full', why: 'a workspace name is not a plain package name' }
  const skipped = workspaces
    .filter((w) => !test.includes(w.name))
    .map((w): SkippedWorkspace => ({ name: w.name, why: reached.has(w.name) ? 'no-test-script' : 'not-reached' }))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
  return { kind: 'workspaces', test, build, ...(rootBuild ? { rootBuild } : {}), total: workspaces.filter((w) => w.hasTest).length, skipped }
}

/**
 * Every workspace's own tests, for a root with no test script (sandbox-qa.md section 3). Null when
 * none has any, or when a name isn't safe on a command line.
 */
export function everyWorkspace(workspaces: readonly Workspace[]): { test: string[]; build: string[]; rootBuild?: boolean } | null {
  const test = workspaces.filter((w) => w.hasTest).map((w) => w.name).sort()
  const { build, rootBuild } = buildsFirst(workspaces, test)
  return test.length === 0 || [...test, ...build].some((n) => !PLAIN_NAME.test(n)) ? null : { test, build, ...(rootBuild ? { rootBuild } : {}) }
}

/** The workspaces to build before `test` runs, and whether only the root's build makes one: that build, once, in place of theirs. */
function buildsFirst(workspaces: readonly Workspace[], test: readonly string[]): { build: string[]; rootBuild: boolean } {
  const byName = new Map(workspaces.map((w) => [w.name, w]))
  // Every workspace a tested one depends on, through any chain, built first in dependency order,
  // tested or not: a dependent imports its dependency's build, so leaving a tested dependency
  // unbuilt would fail its dependents on base and head alike and hide the regression they're
  // here to catch. A tested workspace no other tested one depends on isn't built.
  const needed = new Set<string>()
  const collect = (n: string): void => {
    for (const d of byName.get(n)?.deps ?? []) {
      if (needed.has(d)) continue
      needed.add(d)
      collect(d)
    }
  }
  for (const n of test) collect(n)
  const build: string[] = []
  const seen = new Set<string>()
  const visit = (n: string): void => {
    if (seen.has(n)) return
    seen.add(n)
    for (const d of byName.get(n)?.deps ?? []) visit(d)
    if (needed.has(n) && byName.get(n)?.hasBuild) build.push(n)
  }
  for (const n of [...needed].sort()) visit(n)
  return { build, rootBuild: [...test, ...needed].some((n) => byName.get(n)?.builtByRoot) }
}

/** One workspace script through the package manager's own workspace flag. */
function workspaceRun(pm: PackageManagerName, name: string, script: 'build' | 'test'): string {
  if (pm === 'pnpm') return `pnpm --filter ${name} run ${script}`
  if (pm === 'yarn') return `yarn workspace ${name} run ${script}`
  return `npm run ${script} -w ${name}`
}

/**
 * The scoped test command: build the dependencies, or the root when only its build makes one
 * (stopping at the first that fails), then every
 * tested workspace's tests, each run whatever the one before did, exiting non-zero when any failed.
 */
export function scopedTestCommand(pm: PackageManagerName, scope: { test: readonly string[]; build: readonly string[]; rootBuild?: boolean }): string[] {
  const builds = scope.rootBuild ? [`${pm} run build || exit 1`] : scope.build.map((n) => `${workspaceRun(pm, n, 'build')} || exit 1`)
  // The line says whose output follows, on both streams (tests-ran.ts).
  const tests = scope.test.map((n) => `echo '${WORKSPACE_LINE}${n}'; echo '${WORKSPACE_LINE}${n}' >&2\n${workspaceRun(pm, n, 'test')} || status=1`)
  return ['sh', '-c', ['status=0', ...builds, ...tests, 'exit $status'].join('\n')]
}

/** The package manager a checkout's lockfile names, else its `packageManager` field, else npm (runtime.ts plans the install with it). */
export async function packageManagerOf(dir: string): Promise<PackageManagerName> {
  const exists = (f: string) => fs.access(path.join(dir, f)).then(() => true, () => false)
  if (await exists('pnpm-lock.yaml')) return 'pnpm'
  if (await exists('yarn.lock')) return 'yarn'
  if (await exists('package-lock.json')) return 'npm'
  const named = (await readJson(path.join(dir, 'package.json')))?.packageManager
  const pm = typeof named === 'string' ? named.split('@')[0] : undefined
  return pm === 'pnpm' || pm === 'yarn' ? pm : 'npm'
}
