import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { expandWorkspaceGlobs } from '../extract/services.js'
import { monorepoGlobs } from './test-scope.js'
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

const DEFAULT_NODE_MAJOR = 20
const DEFAULT_PYTHON = '3.12'

async function readText(file: string): Promise<string | null> {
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

function nodeMajor(nvmrc: string | null, engines: unknown): number {
  const candidates = [nvmrc, typeof engines === 'string' ? engines : null]
  for (const text of candidates) {
    const match = text?.match(/(\d{2})/)
    if (!match) continue
    const major = Number(match[1])
    if (major >= 18 && major <= 24) return major
  }
  return DEFAULT_NODE_MAJOR
}

async function planNode(dir: string, opts: PlanOptions): Promise<SandboxImagePlanResult | null> {
  const raw = await readText(path.join(dir, 'package.json'))
  if (raw === null) return null
  let pkg: { scripts?: Record<string, unknown>; engines?: { node?: unknown } }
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
  let pm = 'npm'
  let install = `npm install --no-audit --no-fund${noScripts}`
  let corepack = false
  if (await exists(path.join(dir, 'pnpm-lock.yaml'))) {
    pm = 'pnpm'
    install = `pnpm install --frozen-lockfile${noScripts}`
    corepack = true
  } else if (await exists(path.join(dir, 'yarn.lock'))) {
    pm = 'yarn'
    install = `yarn install${noScripts}`
    corepack = true
  } else if (await exists(path.join(dir, 'package-lock.json'))) {
    install = `npm ci --no-audit --no-fund${noScripts}`
  }
  const major = nodeMajor(await readText(path.join(dir, '.nvmrc')), pkg.engines?.node)
  const dockerfile = [
    `FROM node:${major}-slim`,
    'ENV CI=true',
    ...(corepack ? ['RUN corepack enable'] : []),
    'RUN mkdir /app && chown node:node /app',
    'WORKDIR /app',
    'USER node',
    'COPY --chown=node:node . .',
    `RUN ${install}`,
    '',
  ].join('\n')
  return {
    ok: true,
    plan: {
      runtime: 'node',
      dockerfile,
      testCommand: hasTests ? [pm, 'test'] : null,
      testRunner: hasTests ? (`${pm}-test` as GateTestRunner) : null,
      noTestsReason: hasTests ? null : 'package.json has no test script',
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
      const v = block.match(/^\s+version:?\s+"?([^"\s]+)"?\s*$/m)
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
  const dirs = [dir, ...(globs ? await expandWorkspaceGlobs(dir, globs.filter((g) => !g.startsWith('!'))) : [])]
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
  const cli = `node ${PLAYWRIGHT_TOOL_DIR}/node_modules/playwright-core/cli.js`
  return [
    `FROM ${baseImage}`,
    'USER root',
    [
      `test ! -e ${PLAYWRIGHT_TOOL_DIR}`,
      `install -d -o root -g root -m 0755 ${PLAYWRIGHT_TOOL_DIR}`,
      `cd ${PLAYWRIGHT_TOOL_DIR}`,
      `: > ${PLAYWRIGHT_TOOL_DIR}/.npm-globalconfig`,
      `npm install ${neatFetchFlags(PLAYWRIGHT_TOOL_DIR)} --ignore-scripts playwright-core@${setup.version}`,
      `${cli} install-deps ${names}`,
      `PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_PATH} ${cli} install ${names}`,
      `rm -rf ${PLAYWRIGHT_TOOL_DIR}`,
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

/** The test files and conftest.py files under `rel`, at most PYTHON_SCAN_FILES, skipping dot and venv directories. */
async function pythonTestFiles(dir: string, rel: string, out: string[], depth = 0): Promise<void> {
  if (out.length >= PYTHON_SCAN_FILES || depth > 6) return
  const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (out.length >= PYTHON_SCAN_FILES) return
    const child = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (!e.name.startsWith('.') && e.name !== '__pycache__' && e.name !== 'node_modules' && !/^(venv|env)$/.test(e.name)) await pythonTestFiles(dir, child, out, depth + 1)
    } else if (e.isFile() && (PYTHON_TEST_FILE.test(e.name) || e.name === 'conftest.py')) {
      out.push(child)
    }
  }
}

/** `tests.py` where Django and small apps keep it: the root, one folder down, or `src/<app>/`. */
async function testsPyFiles(dir: string): Promise<string[]> {
  const folders = async (rel: string) =>
    (await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory() && PLAIN_FOLDER.test(e.name) && !/^(venv|env|node_modules)$/.test(e.name))
      .map((e) => (rel ? `${rel}/${e.name}` : e.name))
      .sort()
  const out: string[] = []
  for (const folder of ['', ...(await folders('')), ...(await folders('src'))]) {
    const file = folder ? `${folder}/tests.py` : 'tests.py'
    if (out.length < PYTHON_SCAN_FILES && (await exists(path.join(dir, file)))) out.push(file)
  }
  return out
}
// A folder name safe on a command line, and one a Python package can have.
const PLAIN_FOLDER = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/

interface PythonTestLayout {
  // The folder test discovery starts in ('.' for test modules at the root), or null with no tests.
  root: string | null
  // Test modules named `tests.py`, read only when no other test was found: pytest collects them by name only.
  testsPy: string[]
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
  const root = usual ?? (testsPy.length === 0 ? null : testsPy.every((f) => f.startsWith('src/')) ? 'src' : '.')
  let pytestByFiles = false
  for (const f of files) {
    if (path.basename(f) === 'conftest.py') {
      pytestByFiles = true
      break
    }
    const text = await readHead(path.join(dir, f))
    if (text !== null && (/^\s*(import pytest\b|from pytest\b)/m.test(text) || /^(async\s+)?def test_\w*\s*\(/m.test(text))) {
      pytestByFiles = true
      break
    }
  }
  return { root, testsPy, pytestByFiles }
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

  let mentionsPytest = pyproject?.includes('pytest') ?? false
  for (const name of requirements) {
    if ((await readText(path.join(dir, name)))?.includes('pytest')) mentionsPytest = true
  }
  if ((await exists(path.join(dir, 'pytest.ini'))) || (await exists(path.join(dir, 'conftest.py')))) mentionsPytest = true
  if (/^\[(tool:pytest|pytest)\]/m.test(((await readText(path.join(dir, 'setup.cfg'))) ?? '') + '\n' + ((await readText(path.join(dir, 'tox.ini'))) ?? ''))) mentionsPytest = true
  if (layout.pytestByFiles) mentionsPytest = true

  const pip = 'pip install --no-cache-dir'
  // A uv project installs from its own lockfile, with its test groups, as its CI does, then what its
  // dev and test requirements files add. One of those that won't install leaves the lockfile's set.
  const uv = pyproject !== null && (await exists(path.join(dir, 'uv.lock')))
  const dockerfile = [
    `FROM python:${version}-slim`,
    // COLUMNS: pytest cuts its short summary to the terminal width, and the tests check reads it whole.
    `ENV CI=true PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1 COLUMNS=10000 PATH=${uv ? '/app/.venv/bin:' : ''}/home/sandbox/.local/bin:$PATH`,
    'RUN useradd --create-home sandbox && mkdir /app && chown sandbox:sandbox /app',
    'WORKDIR /app',
    'USER sandbox',
    'COPY --chown=sandbox:sandbox . .',
    ...(uv
      ? [`RUN ${pip} uv==${UV_VERSION}`, `RUN uv sync --frozen${uvSyncFlags(pyproject ?? '')}`, ...requirements.filter((name) => name !== 'requirements.txt').map((name) => `RUN uv pip install -r ${name} || true`)]
      : [...requirements.map((name) => `RUN ${pip} -r ${name}`), ...(installable ? [`RUN ${pip} -e .`] : [])]),
    ...(mentionsPytest ? [`RUN python -c "import pytest" || ${uv ? 'uv pip install' : pip} pytest`] : []),
    '',
  ].join('\n')
  // unittest only when nothing says pytest: its discovery starts in the tests folder, which needs no
  // __init__.py there (a plain `discover` from the root only walks packages).
  // A Django project's tests.py files need its own runner, which sets the project up first.
  let manage: string | null = null
  if (layout.testsPy.length > 0 && !mentionsPytest) {
    for (const d of ['.', 'src']) if (manage === null && (await exists(path.join(dir, d, 'manage.py')))) manage = d
  }
  const testCommand = mentionsPytest
    ? ['python', '-m', 'pytest', '-q', ...layout.testsPy]
    : manage !== null ? ['sh', '-c', `cd ${manage} && python manage.py test`] : ['python', '-m', 'unittest', 'discover', ...(layout.root && layout.root !== '.' ? ['-s', layout.root] : [])]
  return {
    ok: true,
    plan: {
      runtime: 'python',
      dockerfile,
      testCommand: hasTests ? testCommand : null,
      testRunner: hasTests ? (mentionsPytest ? 'pytest' : 'unittest') : null,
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
  const { runtime, dockerfile, testCommand, testRunner, noTestsReason, browsers } = image.plan
  if (testCommand === null) return { ok: false, reason: noTestsReason ?? 'no tests were found', noTests: true }
  return { ok: true, plan: { runtime, dockerfile, testCommand, testRunner, browsers } }
}
