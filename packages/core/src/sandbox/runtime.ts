import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { parse as parseToml } from 'smol-toml'
import { leavesRepository } from '../copy-links.js'
import { expandWorkspaceGlobs } from '../extract/services.js'
import { everyWorkspace, monorepoGlobs, packageManagerOf, readWorkspaces, scopedTestCommand } from './test-scope.js'
import type { GateTestRunner } from '@neat.is/types'

// Works out how to run a checkout's own tests in a container (#1777): which runtime it is,
// how its dependencies install, and what the test command is. Node and Python for now. It
// only reads the checkout; the Dockerfile it returns is written somewhere else by the caller.

export type SandboxRuntime = 'node' | 'python'

// An image built from the checkout with its dependencies installed, and what the checkout
// says about testing and starting itself. Either command is null when the checkout names none.
export interface SandboxImagePlan {
  runtime: SandboxRuntime
  dockerfile: string
  testCommand: string[] | null
  // Which runner the test command is, from NEAT's own plan (a host names it without the command).
  testRunner: GateTestRunner | null
  // The workspaces the test command runs, when the root has no test script of its own.
  testWorkspaces: string[] | null
  // Folders with Python tests that the test command doesn't reach.
  testsNotRun?: string[]
  // Why there is no test command, for the condition's detail.
  noTestsReason: string | null
  startCommand: string[] | null
  // The package's own build, run in the app's image when the app starts from the start script
  // (sandbox-qa.md section 3). Null when the package has no build script or no start script.
  buildCommand: string[] | null
  // The browsers the tests drive, installed in a layer of their own on the tests image only.
  browsers: BrowserSetup | null
}

// A Playwright dependency's browsers (sandbox-qa.md section 3). The browsers are installed by a
// playwright-core NEAT fetches itself, never by the repo's own code, at the version the repo's
// lockfile resolved, so they match what its tests import. `version` is null when no single valid
// version could be read, and `why` says why: the tests are then unknown on NEAT's side.
export interface BrowserSetup {
  browsers: Array<'chromium' | 'firefox' | 'webkit'>
  version: string | null
  why: string | null
}

export interface SandboxPlan {
  runtime: SandboxRuntime
  dockerfile: string
  testCommand: string[]
  testRunner: GateTestRunner | null
  testWorkspaces: string[] | null
  testsNotRun?: string[]
  browsers: BrowserSetup | null
}

export type SandboxPlanResult = { ok: true; plan: SandboxPlan } | { ok: false; reason: string; noTests?: true }
export type SandboxImagePlanResult = { ok: true; plan: SandboxImagePlan } | { ok: false; reason: string }

export interface PlanOptions {
  // Whether dependency install scripts run during the image build. On by default (ruled by
  // Deniz 2026-11-30): packages that compile on install need them, and they only ever run in
  // the build container, which has no host mounts and no host environment and is thrown away.
  installScripts?: boolean
}

// The current Node LTS (nodejs/Release schedule.json: 26 since 2026-10-28), and the newest planned.
const NODE_LTS_MAJOR = 26
const OLDEST_NODE_MAJOR = 18
// Every major planned, the ones a range picks from in order: LTS lines newest first, then the rest.
const NODE_MAJORS = [26, 24, 22, 20, 18, 25, 23, 21, 19]
const NODE_CODENAMES: Record<string, number> = { hydrogen: 18, iron: 20, jod: 22, krypton: 24, lithium: 26 }
// Node 25 and later ship no corepack, so NEAT fetches this one for pnpm and Yarn.
const COREPACK_VERSION = '0.37.0'
const COREPACK_DIR = '/opt/neat-corepack'
const DEFAULT_PYTHON = '3.12'

async function readText(file: string): Promise<string | null> {
  // One that leads out of the repository isn't in the build's copy either, so it is not there for the plan.
  if (await leavesRepository(path.dirname(file), file)) return null
  try {
    return await fs.readFile(file, 'utf8')
  } catch {
    return null
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

/** The major a version file or Volta names (`v22.1.0`, `22`, `lts/jod`, `lts/*`), or null for one NEAT has no plan for. */
function namedNodeMajor(text: unknown): number | null {
  if (typeof text !== 'string') return null
  const word = text.trim().split(/\s/)[0]!.toLowerCase()
  if (word === 'node' || word === 'stable' || word === 'lts/*') return NODE_LTS_MAJOR
  if (word.startsWith('lts/')) return NODE_CODENAMES[word.slice(4)] ?? null
  const major = Number(/^v?(\d+)(?:\.|$)/.exec(word)?.[1])
  return major >= OLDEST_NODE_MAJOR && major <= NODE_LTS_MAJOR ? major : null
}

/** The Node major a checkout runs on (sandbox-qa.md section 3). */
async function nodeMajor(dir: string, pkg: { engines?: { node?: unknown }; volta?: { node?: unknown } }): Promise<number> {
  const named =
    namedNodeMajor(await readText(path.join(dir, '.nvmrc'))) ??
    namedNodeMajor(await readText(path.join(dir, '.node-version'))) ??
    namedNodeMajor(pkg.volta?.node)
  if (named !== null) return named
  const range = typeof pkg.engines?.node === 'string' ? semver.validRange(pkg.engines.node) : null
  return (range === null ? undefined : NODE_MAJORS.find((m) => semver.intersects(range, `${m}.x`))) ?? NODE_LTS_MAJOR
}

/**
 * The tools a CI runner has and a slim base image doesn't: git, what a native module compiles with,
 * and the ones tests call by name. As root, before the checkout enters (sandbox-qa.md section 1).
 */
const TOOLS_STEP = 'apt-get update && apt-get install -y --no-install-recommends git ca-certificates make g++ ' +
  'curl wget gnupg openssl openssh-client unzip zip xz-utils bzip2 file procps patch jq'
const toolsLayer = (extra = ''): string => `RUN ${TOOLS_STEP}${extra} && rm -rf /var/lib/apt/lists/*`

/** Whether a failed build stopped at NEAT's own tools layer, which docker's error quotes: NEAT's side. */
export function toolsLayerFailed(build: { stdout: string; stderr: string }): boolean {
  return `${build.stderr}\n${build.stdout}`.split('\n').some((line) => line.includes(`/bin/sh -c ${TOOLS_STEP}`) && /did not complete successfully|returned a non-zero code/.test(line))
}

/**
 * The build copy as a git repository with one commit: `.git` never enters the context, and an install
 * script or a test may ask git about the checkout it's in. A commit that fails leaves it without one.
 */
const GIT_REPO_STEP =
  "RUN git init -q && { git add -A && git -c user.name=ci -c user.email=ci@localhost -c commit.gpgsign=false commit -q --allow-empty -m checkout || true; }"

// The pnpm major for each lockfile version. 9.0 is read by 9 and every later one; from 11 on, a
// dependency with an install script nobody approved fails the install.
const PNPM_FOR_LOCKFILE: Record<string, number> = { '5.3': 6, '5.4': 7, '6.0': 8, '6.1': 8, '9.0': 10 }
const PNPM_DEFAULT_MAJOR = 10
const PNPM_MAJORS = [10, 9, 8, 7, 6, 11, 12]

/** The pnpm major to pin, or null when `packageManager` names a version, which corepack follows itself. */
async function pnpmMajor(dir: string, pkg: { engines?: { pnpm?: unknown }; packageManager?: unknown }): Promise<number | null> {
  if (typeof pkg.packageManager === 'string' && /^pnpm@\d/.test(pkg.packageManager)) return null
  const written = /^lockfileVersion:\s*['"]?(\d+\.\d+)/m.exec((await readText(path.join(dir, 'pnpm-lock.yaml'))) ?? '')?.[1]
  const byLockfile = PNPM_FOR_LOCKFILE[written ?? ''] ?? PNPM_DEFAULT_MAJOR
  const range = typeof pkg.engines?.pnpm === 'string' ? semver.validRange(pkg.engines.pnpm) : null
  return (range === null ? undefined : [byLockfile, ...PNPM_MAJORS].find((m) => semver.intersects(range, `${m}.x`))) ?? byLockfile
}

/** Corepack for a Node that ships none, fetched as NEAT fetches its own packages. */
function corepackLayer(): string {
  return `RUN ${[
    `test ! -e ${COREPACK_DIR}`,
    `install -d -o root -g root -m 0755 ${COREPACK_DIR}`,
    `cd ${COREPACK_DIR}`,
    `: > ${COREPACK_DIR}/.npm-globalconfig`,
    `npm install ${neatFetchFlags(COREPACK_DIR)} --ignore-scripts corepack@${COREPACK_VERSION}`,
    `ln -s ${COREPACK_DIR}/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack`,
  ].join(' && ')}`
}

async function planNode(dir: string, opts: PlanOptions): Promise<SandboxImagePlanResult | null> {
  const raw = await readText(path.join(dir, 'package.json'))
  if (raw === null) return null
  let pkg: { scripts?: Record<string, unknown>; engines?: { node?: unknown; pnpm?: unknown }; volta?: { node?: unknown }; packageManager?: unknown }
  try {
    pkg = JSON.parse(raw) as typeof pkg
  } catch {
    return { ok: false, reason: 'package.json could not be read' }
  }
  const test = pkg.scripts?.test
  const hasTests = typeof test === 'string' && test.trim() !== '' && !test.includes('no test specified')
  const start = pkg.scripts?.start
  const hasStart = typeof start === 'string' && start.trim() !== ''
  const build = pkg.scripts?.build
  const hasBuild = typeof build === 'string' && build.trim() !== ''
  if ((await exists(path.join(dir, 'bun.lockb'))) || (await exists(path.join(dir, 'bun.lock')))) {
    return { ok: false, reason: 'Bun projects are not supported yet' }
  }
  const noScripts = opts.installScripts === false ? ' --ignore-scripts' : ''
  const pm = await packageManagerOf(dir)
  let install = `npm ${(await exists(path.join(dir, 'package-lock.json'))) ? 'ci' : 'install'} --no-audit --no-fund${noScripts}`
  if (pm === 'pnpm') install = `pnpm install --${(await exists(path.join(dir, 'pnpm-lock.yaml'))) ? '' : 'no-'}frozen-lockfile${noScripts}`
  else if (pm === 'yarn') install = `yarn install${noScripts}`
  const corepack = pm !== 'npm'
  const major = await nodeMajor(dir, pkg)
  const pnpm = pm === 'pnpm' ? await pnpmMajor(dir, pkg) : null
  // A root with no test script: its workspaces' own (sandbox-qa.md section 3).
  const members = hasTests ? null : await readWorkspaces(dir)
  const each = members ? everyWorkspace(members) : null
  const dockerfile = [
    `FROM node:${major}-slim`,
    'ENV CI=true',
    toolsLayer(' python3'),
    ...(corepack && major >= 25 ? [corepackLayer()] : []),
    ...(corepack ? ['RUN corepack enable'] : []),
    'RUN mkdir /app && chown node:node /app',
    'WORKDIR /app',
    'USER node',
    ...(pnpm === null ? [] : [`RUN corepack prepare pnpm@${pnpm} --activate`]),
    'COPY --chown=node:node . .',
    GIT_REPO_STEP,
    `RUN ${install}`,
    '',
  ].join('\n')
  return {
    ok: true,
    plan: {
      runtime: 'node',
      dockerfile,
      testCommand: hasTests ? [pm, 'test'] : each ? scopedTestCommand(pm, each) : null,
      testRunner: hasTests || each ? (`${pm}-test` as GateTestRunner) : null,
      testWorkspaces: each?.test ?? null,
      noTestsReason: hasTests || each
        ? null
        : members?.some((w) => w.hasTest)
          ? 'package.json has no test script, and a workspace name is not a plain package name'
          : members
            ? 'neither package.json nor any workspace has a test script'
            : 'package.json has no test script',
      startCommand: hasStart ? [pm, 'start'] : null,
      buildCommand: hasStart && hasBuild ? [pm, 'run', 'build'] : null,
      browsers: await findBrowsers(dir),
    },
  }
}

const PLAYWRIGHT_PACKAGES = ['@playwright/test', 'playwright', 'playwright-core'] as const
const PLAYWRIGHT_CONFIGS = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']
// A strict exact version: the lockfile is the repo's, so nothing else is ever put in a Dockerfile.
export const EXACT_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/

/** Every playwright-core version the checkout's lockfile resolved: pnpm, npm or Yarn. Null with no lockfile. */
export async function lockedPlaywrightVersions(dir: string): Promise<string[] | null> {
  const found = new Set<string>()
  const pnpm = await readText(path.join(dir, 'pnpm-lock.yaml'))
  if (pnpm !== null) {
    for (const m of pnpm.matchAll(/^ {2}'?playwright-core@([^:('\s]+)'?:/gm)) found.add(m[1]!)
    return [...found]
  }
  const npm = await readText(path.join(dir, 'package-lock.json'))
  if (npm !== null) {
    try {
      const lock = JSON.parse(npm) as { packages?: Record<string, { version?: unknown }> }
      for (const [key, entry] of Object.entries(lock.packages ?? {})) {
        if (key === 'node_modules/playwright-core' || key.endsWith('/node_modules/playwright-core')) {
          if (typeof entry.version === 'string') found.add(entry.version)
        }
      }
    } catch {
      return []
    }
    return [...found]
  }
  const yarn = await readText(path.join(dir, 'yarn.lock'))
  if (yarn !== null) {
    for (const block of yarn.split(/\n(?=\S)/)) {
      if (!/^"?playwright-core@/.test(block)) continue
      const v = block.match(/^[^\S\r\n\u2028\u2029]+version:?\s+"?([^"\s]+)"?\s*$/m)
      if (v) found.add(v[1]!)
    }
    return [...found]
  }
  return null
}

/**
 * Whether the checkout's tests drive a browser, and which: the first package, the root and then
 * each workspace, that has a test script and depends on Playwright. Chromium always; Firefox and
 * WebKit when that package's Playwright config mentions them. The version is the one playwright-core
 * the lockfile resolved, accepted only as a strict exact version. Null when no package does.
 */
export async function findBrowsers(dir: string): Promise<BrowserSetup | null> {
  const globs = await monorepoGlobs(dir)
  const dirs = [dir, ...(globs ? await expandWorkspaceGlobs(dir, globs) : [])]
  for (const abs of dirs) {
    const raw = await readText(path.join(abs, 'package.json'))
    if (raw === null) continue
    let pkg: { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> }
    try {
      pkg = JSON.parse(raw) as typeof pkg
    } catch {
      continue
    }
    const test = pkg.scripts?.test
    if (typeof test !== 'string' || test.trim() === '' || test.includes('no test specified')) continue
    const deps = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})])
    if (!PLAYWRIGHT_PACKAGES.some((p) => deps.has(p))) continue
    let config = ''
    for (const name of PLAYWRIGHT_CONFIGS) config += (await readText(path.join(abs, name))) ?? ''
    const browsers: BrowserSetup['browsers'] = ['chromium']
    if (/firefox/i.test(config)) browsers.push('firefox')
    if (/webkit|safari/i.test(config)) browsers.push('webkit')
    const versions = await lockedPlaywrightVersions(dir)
    if (versions === null) return { browsers, version: null, why: 'no lockfile says which Playwright version to install browsers for' }
    if (versions.length !== 1) {
      return { browsers, version: null, why: versions.length === 0 ? 'the lockfile resolves no playwright-core' : 'the lockfile resolves more than one playwright-core' }
    }
    if (!EXACT_VERSION.test(versions[0]!)) return { browsers, version: null, why: "the lockfile's playwright-core version isn't an exact version" }
    return { browsers, version: versions[0]!, why: null }
  }
  return null
}

/** Where the browsers go in the tests image: written before the repo enters it, readable by all. */
export const BROWSERS_PATH = '/ms-playwright'
/** Where NEAT's own playwright-core goes while it runs: root-owned, made fresh, removed after. */
export const PLAYWRIGHT_TOOL_DIR = '/opt/neat-playwright'
// The Node that runs it, whatever Node the repo is on: on Node 26, playwright-core 1.59 and older
// never finishes unpacking a browser (neat#2504). Node 24.24.0, by the digest of its multi-arch index.
export const PLAYWRIGHT_NODE_IMAGE = 'node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202'
const PLAYWRIGHT_NODE = '/opt/neat-node'

/**
 * npm flags for a package NEAT fetches itself into `dir` (sandbox-qa.md section 1): the public
 * registry only (the @neat.is scope pinned too), installed into `dir` itself (--prefix: without it npm
 * installs into a parent holding a package.json), no user, project or global config to steer it,
 * TLS checked and no proxy. npm
 * won't load one file as both user and global config, so the global one is an empty file NEAT
 * makes inside `dir`, which NEAT made fresh; it isn't named .npmrc, so it is never read as project config.
 */
export function neatFetchFlags(dir: string): string {
  return `--no-save --no-package-lock --no-audit --no-fund --prefix ${dir} --userconfig=/dev/null --globalconfig=${dir}/.npm-globalconfig --registry=https://registry.npmjs.org/ --@neat.is:registry=https://registry.npmjs.org/ --strict-ssl=true --proxy=null --https-proxy=null`
}

/**
 * The browser base image (sandbox-qa.md section 3): FROM the plain runtime image, before any of the
 * repo's content enters, so its root steps run with nothing of the repo's to steer them. NEAT
 * fetches playwright-core at the locked version into a root-owned directory that must not exist
 * yet, installs the system libraries and the browsers, and removes the tool. The tests image is
 * then built FROM this one. Throws for a setup with no valid version.
 */
export function browserDockerfile(baseImage: string, setup: BrowserSetup): string {
  if (setup.version === null || !EXACT_VERSION.test(setup.version)) throw new Error('no valid Playwright version to install browsers for')
  const names = setup.browsers.filter((b) => b === 'chromium' || b === 'firefox' || b === 'webkit').join(' ')
  const cli = `${PLAYWRIGHT_NODE} ${PLAYWRIGHT_TOOL_DIR}/node_modules/playwright-core/cli.js`
  return [
    `FROM ${baseImage}`,
    'USER root',
    `COPY --from=${PLAYWRIGHT_NODE_IMAGE} /usr/local/bin/node ${PLAYWRIGHT_NODE}`,
    [
      `test ! -e ${PLAYWRIGHT_TOOL_DIR}`,
      `install -d -o root -g root -m 0755 ${PLAYWRIGHT_TOOL_DIR}`,
      `cd ${PLAYWRIGHT_TOOL_DIR}`,
      `: > ${PLAYWRIGHT_TOOL_DIR}/.npm-globalconfig`,
      `npm install ${neatFetchFlags(PLAYWRIGHT_TOOL_DIR)} --ignore-scripts playwright-core@${setup.version}`,
      `${cli} install-deps ${names}`,
      `PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_PATH} ${cli} install ${names}`,
      `rm -rf ${PLAYWRIGHT_TOOL_DIR} ${PLAYWRIGHT_NODE}`,
      `chmod -R a+rX ${BROWSERS_PATH}`,
    ].reduce((line, step) => (line ? `${line} && ${step}` : `RUN ${step}`), ''),
    `ENV PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_PATH}`,
    '',
  ].join('\n')
}

/** The planned Dockerfile built FROM another image in place of its own first `FROM`. */
export function fromImage(dockerfile: string, image: string): { dockerfile: string; base: string } | null {
  const m = dockerfile.match(/^FROM (\S+)\n/)
  if (!m) return null
  return { dockerfile: `FROM ${image}\n${dockerfile.slice(m[0].length)}`, base: m[1]! }
}

/** The planned image with the package's build after the install, for an app that starts from its start script. */
export function withBuildStep(dockerfile: string, buildCommand: readonly string[] | null): string {
  if (!buildCommand) return dockerfile
  return `${dockerfile.replace(/\n*$/, '\n')}RUN ${buildCommand.join(' ')}\n`
}

const PYTHON_REQUIREMENTS = ['requirements.txt', 'requirements-dev.txt', 'requirements-test.txt', 'dev-requirements.txt']

// Where a Python checkout keeps its tests: `tests/`, `test/`, or test modules at the root.
const PYTHON_TEST_DIRS = ['tests', 'test']
const PYTHON_TEST_FILE = /^test_.*\.py$|_test\.py$/
// How much of a checkout the test-runner choice reads (sandbox-qa.md section 3).
const PYTHON_SCAN_FILES = 200
const PYTHON_SCAN_BYTES = 64 * 1024
// How many folders the look through a Django project's apps opens.
const DJANGO_SCAN_FOLDERS = 2_000
// Django's runner takes test*.py; a project's pytest settings often add *_tests.py.
const DJANGO_TEST_FILE = /^test.*\.py$|_tests?\.py$/

/** The test files and conftest.py files under `rel`, at most PYTHON_SCAN_FILES, skipping dot and venv directories. */
async function pythonTestFiles(dir: string, rel: string, out: string[], depth = 0, named = (file: string): boolean => PYTHON_TEST_FILE.test(path.basename(file)), folders = { left: Infinity }): Promise<void> {
  if (out.length >= PYTHON_SCAN_FILES || depth > 6 || folders.left-- <= 0) return
  // Sorted, so a limit cuts at the same place on base and on head.
  const entries = (await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])).sort((a, b) => (a.name < b.name ? -1 : 1))
  for (const e of entries) {
    if (out.length >= PYTHON_SCAN_FILES) return
    const child = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (!e.name.startsWith('.') && e.name !== '__pycache__' && e.name !== 'node_modules' && !/^(venv|env)$/.test(e.name)) await pythonTestFiles(dir, child, out, depth + 1, named, folders)
    } else if (e.isFile() && (named(child) || e.name === 'conftest.py')) {
      out.push(child)
    }
  }
}

/** The folders in `rel` a Python package could sit in, sorted. */
async function plainFolders(dir: string, rel: string): Promise<string[]> {
  return (await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && PLAIN_FOLDER.test(e.name) && !/^(venv|env|node_modules)$/.test(e.name))
    .map((e) => (rel ? `${rel}/${e.name}` : e.name))
    .sort()
}

/** `tests.py` where Django and small apps keep it: the root, one folder down, or `src/<app>/`. */
async function testsPyFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const folder of ['', ...(await plainFolders(dir, '')), ...(await plainFolders(dir, 'src'))]) {
    const file = folder ? `${folder}/tests.py` : 'tests.py'
    if (out.length < PYTHON_SCAN_FILES && (await exists(path.join(dir, file)))) out.push(file)
  }
  return out
}
// A folder name safe on a command line, and one a Python package can have.
const PLAIN_FOLDER = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/

/** The folder of a Django project's `manage.py`, or null when the checkout isn't clearly one project. */
async function djangoProject(dir: string): Promise<string | null> {
  const isManage = async (folder: string): Promise<boolean> => {
    const text = await readHead(path.join(dir, folder, 'manage.py'))
    return text !== null && /\bdjango\.core\.management\b/.test(text) && /\bexecute_from_command_line\s*\(/.test(text)
  }
  for (const folder of ['.', 'src']) if (await isManage(folder)) return folder
  const found: string[] = []
  for (const folder of await plainFolders(dir, '')) if (await isManage(folder)) found.push(folder)
  return found.length === 1 ? found[0]! : null
}

const isDjangoTest = (file: string): boolean => DJANGO_TEST_FILE.test(path.basename(file))

/** Whether a file defines a test. Its name alone doesn't say: `test_settings.py` is a common settings module. */
async function definesTest(dir: string, file: string): Promise<boolean> {
  return path.basename(file) !== 'conftest.py' && /^\s*(async\s+)?def test/m.test((await readHead(path.join(dir, file))) ?? '')
}

/**
 * The folders that hold tests and that a run from `start` doesn't reach, outermost only. `unittest` and Django's
 * runner take `test*.py` in `start` and in the packages below it; pytest takes all of `start`, or only `named` files.
 */
async function testsNotRun(dir: string, run: { start: string; pytest: boolean; named: readonly string[] }): Promise<string[]> {
  const top = run.start === '.' ? '' : `${run.start}/`
  const inPackages = (file: string): boolean => {
    for (let at = path.posix.dirname(file); at !== '.' && `${at}/` !== top; at = path.posix.dirname(at)) if (!existsSync(path.join(dir, at, '__init__.py'))) return false
    return true
  }
  const reached = (file: string): boolean => {
    if (run.named.length > 0) return run.named.includes(file)
    if (!file.startsWith(top)) return false
    return run.pytest || (/^test.*\.py$/.test(path.basename(file)) && inPackages(file))
  }
  const left: string[] = []
  await pythonTestFiles(dir, '', left, 0, (file) => isDjangoTest(file) && !reached(file), { left: DJANGO_SCAN_FOLDERS })
  const folders = new Set<string>()
  for (const file of left) if (await definesTest(dir, file)) folders.add(path.posix.dirname(file))
  return [...folders].filter((f) => ![...folders].some((other) => f.startsWith(`${other}/`))).sort()
}

/** The test files in a Django project's app folders, conftest.py included, or none when no file defines a test. */
async function djangoTestFiles(dir: string, project: string): Promise<string[]> {
  const files: string[] = []
  await pythonTestFiles(dir, project === '.' ? '' : project, files, 0, isDjangoTest, { left: DJANGO_SCAN_FOLDERS })
  for (const f of files) {
    if (await definesTest(dir, f)) return files
  }
  return []
}

interface PythonTestLayout {
  // The folder test discovery starts in ('.' for test modules at the root), or null with no tests.
  root: string | null
  // Test modules named `tests.py`, read only when no other test was found: pytest collects them by name only.
  testsPy: string[]
  // The folder of a Django project's `manage.py`, when its tests were found only in its app folders.
  django: string | null
  // Something in the tests themselves says pytest: a conftest.py, `import pytest`, or a top-level
  // `def test_` function, which unittest's discovery never collects.
  pytestByFiles: boolean
}

async function pythonTestLayout(dir: string): Promise<PythonTestLayout> {
  const files: string[] = []
  // The first of tests/ and test/ that holds a test module, else the first that exists (running it
  // says what it found), else the root when test modules sit there.
  let withTests: string | null = null
  let present: string | null = null
  for (const d of PYTHON_TEST_DIRS) {
    if (!(await exists(path.join(dir, d)))) continue
    present ??= d
    const before = files.length
    await pythonTestFiles(dir, d, files)
    if (withTests === null && files.slice(before).some((f) => PYTHON_TEST_FILE.test(path.basename(f)))) withTests = d
  }
  const rootModules = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => PYTHON_TEST_FILE.test(n) || n === 'conftest.py')
  files.push(...rootModules)
  const usual = withTests ?? present ?? (rootModules.some((n) => PYTHON_TEST_FILE.test(n)) ? '.' : null)
  const testsPy = usual === null ? await testsPyFiles(dir) : []
  files.push(...testsPy)
  // Only when nothing runs today: unittest's discovery in tests/ takes any test*.py, and pytest from
  // the root collects the whole checkout.
  let django: string | null = null
  const besides: string[] = []
  for (const d of PYTHON_TEST_DIRS) await pythonTestFiles(dir, d, besides, 0, (file) => /^test.*\.py$/.test(path.basename(file)))
  const runsToday = besides.some((f) => path.basename(f) !== 'conftest.py') || (present !== null && (files.length > 0 || (await namesPytest(dir))))
  if (withTests === null && usual !== '.' && testsPy.length === 0 && !runsToday) {
    const project = await djangoProject(dir)
    const inApps = project === null ? [] : await djangoTestFiles(dir, project)
    if (inApps.length > 0) django = project
    files.push(...inApps)
  }
  const root = django ?? usual ?? (testsPy.length === 0 ? null : testsPy.every((f) => f.startsWith('src/')) ? 'src' : '.')
  let pytestByFiles = false
  for (const f of files) {
    if (path.basename(f) === 'conftest.py') {
      pytestByFiles = true
      break
    }
    const text = await readHead(path.join(dir, f))
    if (text !== null && (/^[^\S\r\n\u2028\u2029]*(import pytest\b|from pytest\b)/m.test(text) || /^(async\s+)?def test_\w*\s*\(/m.test(text))) {
      pytestByFiles = true
      break
    }
  }
  return { root, testsPy, django, pytestByFiles }
}

async function readHead(file: string): Promise<string | null> {
  const handle = await fs.open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    const buf = Buffer.alloc(PYTHON_SCAN_BYTES)
    const { bytesRead } = await handle.read(buf, 0, PYTHON_SCAN_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

// Where a project lists what its tests need beyond uv's default groups.
const UV_TEST_GROUPS = ['test', 'tests', 'testing']
const UV_VERSION = '0.14.0'

/** The flags `uv sync` needs for a checkout's tests: every workspace member, and its test groups and extras. */
function uvSyncFlags(pyproject: string): string {
  type Table = Record<string, unknown>
  const table = (v: unknown): Table => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Table) : {})
  let doc: Table = {}
  try {
    doc = table(parseToml(pyproject))
  } catch {
    return ''
  }
  const groups = table(doc['dependency-groups'])
  const extras = table(table(doc.project)['optional-dependencies'])
  return [
    ...(table(table(doc.tool).uv).workspace ? [' --all-packages'] : []),
    ...UV_TEST_GROUPS.filter((g) => g in groups).map((g) => ` --group ${g}`),
    ...[...UV_TEST_GROUPS, 'dev'].filter((e) => e in extras).map((e) => ` --extra ${e}`),
  ].join('')
}

/** Whether a folder holds settings for pytest: a file of its own, or a section in one it reads. */
async function pytestSettings(dir: string): Promise<boolean> {
  if ((await exists(path.join(dir, 'pytest.ini'))) || (await exists(path.join(dir, 'conftest.py')))) return true
  const ini = `${(await readText(path.join(dir, 'setup.cfg'))) ?? ''}\n${(await readText(path.join(dir, 'tox.ini'))) ?? ''}`
  return /^\[(tool:pytest|pytest)\]/m.test(ini) || /^\[tool\.pytest\b/m.test((await readText(path.join(dir, 'pyproject.toml'))) ?? '')
}

/** Whether the project names pytest: the word in pyproject or a requirements file, or settings at the root. */
async function namesPytest(dir: string): Promise<boolean> {
  for (const name of ['pyproject.toml', ...PYTHON_REQUIREMENTS]) if ((await readText(path.join(dir, name)))?.includes('pytest')) return true
  return pytestSettings(dir)
}

async function planPython(dir: string): Promise<SandboxImagePlanResult | null> {
  const pyproject = await readText(path.join(dir, 'pyproject.toml'))
  const hasSetup = await exists(path.join(dir, 'setup.py'))
  const requirements: string[] = []
  for (const name of PYTHON_REQUIREMENTS) {
    if (await exists(path.join(dir, name))) requirements.push(name)
  }
  if (pyproject === null && !hasSetup && requirements.length === 0) return null
  const layout = await pythonTestLayout(dir)
  const hasTests = layout.root !== null

  const pinned = (await readText(path.join(dir, '.python-version')))?.match(/^3\.(\d{1,2})/)
  const version = pinned ? `3.${pinned[1]}` : DEFAULT_PYTHON
  const installable = hasSetup || (pyproject !== null && /^\[(project|build-system)\]/m.test(pyproject))

  // The word in a requirements file is enough, but not for a Django project's app tests: those pytest
  // runs only with pytest-django or settings of its own.
  const word = layout.django !== null ? 'pytest-django' : 'pytest'
  let mentionsPytest = pyproject !== null && pyproject.includes(word)
  for (const name of requirements) {
    if ((await readText(path.join(dir, name)))?.includes(word)) mentionsPytest = true
  }
  const atRoot = await pytestSettings(dir)
  if (atRoot) mentionsPytest = true
  // A project one folder down can keep its pytest settings beside its manage.py.
  const down = layout.django !== null && layout.django !== '.' ? layout.django : null
  if (down !== null && (await pytestSettings(path.join(dir, down)))) mentionsPytest = true
  if (layout.pytestByFiles) mentionsPytest = true

  const pip = 'pip install --no-cache-dir'
  // A uv project installs from its own lockfile, with its test groups, as its CI does, then what its
  // dev and test requirements files add. One of those that won't install leaves the lockfile's set.
  const uv = pyproject !== null && (await exists(path.join(dir, 'uv.lock')))
  const dockerfile = [
    `FROM python:${version}-slim`,
    // COLUMNS: pytest cuts its short summary to the terminal width, and the tests check reads it whole.
    `ENV CI=true PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1 COLUMNS=10000 PATH=${uv ? '/app/.venv/bin:' : ''}/home/sandbox/.local/bin:$PATH`,
    toolsLayer(),
    'RUN useradd --create-home sandbox && mkdir /app && chown sandbox:sandbox /app',
    'WORKDIR /app',
    'USER sandbox',
    'COPY --chown=sandbox:sandbox . .',
    GIT_REPO_STEP,
    ...(uv
      ? [`RUN ${pip} uv==${UV_VERSION}`, `RUN uv sync --frozen${uvSyncFlags(pyproject ?? '')}`, ...requirements.filter((name) => name !== 'requirements.txt').map((name) => `RUN uv pip install -r ${name} || true`)]
      : [...requirements.map((name) => `RUN ${pip} -r ${name}`), ...(installable ? [`RUN ${pip} -e .`] : [])]),
    ...(mentionsPytest ? [`RUN python -c "import pytest" || ${uv ? 'uv pip install' : pip} pytest`] : []),
    '',
  ].join('\n')
  // unittest only when nothing says pytest: its discovery starts in the tests folder, which needs no
  // __init__.py there (a plain `discover` from the root only walks packages).
  // A Django project's tests need its own runner, which sets the project up first.
  let manage: string | null = layout.django
  if (layout.testsPy.length > 0 && !mentionsPytest) {
    for (const d of ['.', 'src']) if (manage === null && (await exists(path.join(dir, d, 'manage.py')))) manage = d
  }
  const testCommand = mentionsPytest
    ? // From the root when its settings are there, else from the folder of manage.py, where pytest-django looks for it.
      down !== null && !atRoot ? ['sh', '-c', `cd ${down} && python -m pytest -q`] : ['python', '-m', 'pytest', '-q', ...layout.testsPy]
    : manage !== null ? ['sh', '-c', `cd ${manage} && python manage.py test`] : ['python', '-m', 'unittest', 'discover', ...(layout.root && layout.root !== '.' ? ['-s', layout.root] : [])]
  // pytest from the root collects what the project tells it to.
  const everywhere = mentionsPytest && layout.testsPy.length === 0 && (down === null || atRoot)
  const notRun = !hasTests || everywhere ? [] : await testsNotRun(dir, { start: manage ?? down ?? layout.root ?? '.', pytest: mentionsPytest, named: mentionsPytest ? layout.testsPy : [] })
  return {
    ok: true,
    plan: {
      runtime: 'python',
      ...(notRun.length > 0 ? { testsNotRun: notRun } : {}),
      dockerfile,
      testCommand: hasTests ? testCommand : null,
      testRunner: hasTests ? (mentionsPytest ? 'pytest' : 'unittest') : null,
      testWorkspaces: null,
      noTestsReason: hasTests ? null : 'no Python tests were found',
      // A Python checkout does not name a start command anywhere NEAT can read it.
      startCommand: null,
      buildCommand: null,
      browsers: null,
    },
  }
}

/**
 * Plan an image for the checkout at `dir`. A checkout with a package.json is read as Node,
 * otherwise as Python when it has a Python manifest. Anything else has no plan, and the caller
 * reports that as a check it could not run.
 */
export async function planImage(dir: string, opts: PlanOptions = {}): Promise<SandboxImagePlanResult> {
  return (
    (await planNode(dir, opts)) ??
    (await planPython(dir)) ?? { ok: false, reason: 'no supported runtime was found (Node and Python are supported)' }
  )
}

/** Plan a test run: the image plan, when the checkout has tests to run. */
export async function planTests(dir: string, opts: PlanOptions = {}): Promise<SandboxPlanResult> {
  const image = await planImage(dir, opts)
  if (!image.ok) return image
  const { runtime, dockerfile, testCommand, testRunner, testWorkspaces, testsNotRun, noTestsReason, browsers } = image.plan
  if (testCommand === null) return { ok: false, reason: noTestsReason ?? 'no tests were found', noTests: true }
  return { ok: true, plan: { runtime, dockerfile, testCommand, testRunner, testWorkspaces, ...(testsNotRun ? { testsNotRun } : {}), browsers } }
}
