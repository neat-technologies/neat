import { promises as fs } from 'node:fs'
import path from 'node:path'
import { expandWorkspaceGlobs } from '../extract/services.js'
import { monorepoGlobs } from './test-scope.js'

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
  // Why there is no test command, for the condition's detail.
  noTestsReason: string | null
  startCommand: string[] | null
  // The package's own build, run in the app's image when the app starts from the start script
  // (sandbox-qa.md section 3). Null when the package has no build script or no start script.
  buildCommand: string[] | null
  // The browsers the tests drive, installed in a layer of their own on the tests image only.
  browsers: BrowserSetup | null
}

// A Playwright dependency's browsers (sandbox-qa.md section 3): installed with the repo's own
// locked Playwright, from the package that depends on it, so the browser matches what its tests import.
export interface BrowserSetup {
  // The package's directory, relative to the checkout, POSIX; '.' for the root.
  dir: string
  bin: 'playwright' | 'playwright-core'
  browsers: Array<'chromium' | 'firefox' | 'webkit'>
}

export interface SandboxPlan {
  runtime: SandboxRuntime
  dockerfile: string
  testCommand: string[]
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
      noTestsReason: hasTests ? null : 'package.json has no test script',
      startCommand: hasStart ? [pm, 'start'] : null,
      buildCommand: hasStart && hasBuild ? [pm, 'run', 'build'] : null,
      browsers: await findBrowsers(dir),
    },
  }
}

const PLAYWRIGHT_PACKAGES = ['@playwright/test', 'playwright', 'playwright-core'] as const
const PLAYWRIGHT_CONFIGS = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']
// One shell-safe relative directory: what a workspace glob expands to, and nothing a shell reads.
const PLAIN_DIR = /^[A-Za-z0-9._@/-]+$/

/**
 * The first package, the root and then each workspace, that has a test script and depends on
 * Playwright: its directory, the binary to install with, and the browsers its Playwright config
 * names (Chromium always; Firefox and WebKit when the config mentions them). Null when none does.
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
    const found = PLAYWRIGHT_PACKAGES.find((p) => deps.has(p))
    if (!found) continue
    const rel = path.relative(dir, abs).split(path.sep).join('/') || '.'
    if (!PLAIN_DIR.test(rel) || rel.split('/').includes('..')) continue
    let config = ''
    for (const name of PLAYWRIGHT_CONFIGS) config += (await readText(path.join(abs, name))) ?? ''
    const browsers: BrowserSetup['browsers'] = ['chromium']
    if (/firefox/i.test(config)) browsers.push('firefox')
    if (/webkit|safari/i.test(config)) browsers.push('webkit')
    return { dir: rel, bin: found === 'playwright-core' ? 'playwright-core' : 'playwright', browsers }
  }
  return null
}

/** Where the browsers go in the tests image, readable by the unprivileged user the tests run as. */
export const BROWSERS_PATH = '/ms-playwright'

/**
 * The browser layer, FROM the tests image (sandbox-qa.md section 3): root for the system
 * libraries, the repo's own Playwright with no fetch of another (`--no-install`), then back to
 * the unprivileged user. Built while the network is up, like every image build.
 */
export function browserDockerfile(image: string, setup: BrowserSetup): string {
  return [
    `FROM ${image}`,
    'USER root',
    `ENV PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_PATH}`,
    `RUN cd ${setup.dir} && npx --no-install ${setup.bin} install --with-deps ${setup.browsers.join(' ')}`,
    'USER node',
    '',
  ].join('\n')
}

/** The planned image with the package's build after the install, for an app that starts from its start script. */
export function withBuildStep(dockerfile: string, buildCommand: readonly string[] | null): string {
  if (!buildCommand) return dockerfile
  return `${dockerfile.replace(/\n*$/, '\n')}RUN ${buildCommand.join(' ')}\n`
}

const PYTHON_REQUIREMENTS = ['requirements.txt', 'requirements-dev.txt', 'requirements-test.txt', 'dev-requirements.txt']

async function hasPythonTests(dir: string): Promise<boolean> {
  if ((await exists(path.join(dir, 'tests'))) || (await exists(path.join(dir, 'test')))) return true
  const entries = await fs.readdir(dir).catch(() => [] as string[])
  return entries.some((name) => /^test_.*\.py$|_test\.py$/.test(name))
}

async function planPython(dir: string): Promise<SandboxImagePlanResult | null> {
  const pyproject = await readText(path.join(dir, 'pyproject.toml'))
  const hasSetup = await exists(path.join(dir, 'setup.py'))
  const requirements: string[] = []
  for (const name of PYTHON_REQUIREMENTS) {
    if (await exists(path.join(dir, name))) requirements.push(name)
  }
  if (pyproject === null && !hasSetup && requirements.length === 0) return null
  const hasTests = await hasPythonTests(dir)

  const pinned = (await readText(path.join(dir, '.python-version')))?.match(/^3\.(\d{1,2})/)
  const version = pinned ? `3.${pinned[1]}` : DEFAULT_PYTHON
  const installable = hasSetup || (pyproject !== null && /^\[(project|build-system)\]/m.test(pyproject))

  let mentionsPytest = pyproject?.includes('pytest') ?? false
  for (const name of requirements) {
    if ((await readText(path.join(dir, name)))?.includes('pytest')) mentionsPytest = true
  }
  if ((await exists(path.join(dir, 'pytest.ini'))) || (await exists(path.join(dir, 'conftest.py')))) mentionsPytest = true

  const pip = 'pip install --no-cache-dir'
  const dockerfile = [
    `FROM python:${version}-slim`,
    'ENV CI=true PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1 PATH=/home/sandbox/.local/bin:$PATH',
    'RUN useradd --create-home sandbox && mkdir /app && chown sandbox:sandbox /app',
    'WORKDIR /app',
    'USER sandbox',
    'COPY --chown=sandbox:sandbox . .',
    ...requirements.map((name) => `RUN ${pip} -r ${name}`),
    ...(installable ? [`RUN ${pip} -e .`] : []),
    ...(mentionsPytest ? [`RUN python -c "import pytest" || ${pip} pytest`] : []),
    '',
  ].join('\n')
  const testCommand = mentionsPytest ? ['python', '-m', 'pytest', '-q'] : ['python', '-m', 'unittest', 'discover']
  return {
    ok: true,
    plan: {
      runtime: 'python',
      dockerfile,
      testCommand: hasTests ? testCommand : null,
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
  const { runtime, dockerfile, testCommand, noTestsReason, browsers } = image.plan
  if (testCommand === null) return { ok: false, reason: noTestsReason ?? 'no tests were found', noTests: true }
  return { ok: true, plan: { runtime, dockerfile, testCommand, browsers } }
}
