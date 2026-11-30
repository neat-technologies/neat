import { promises as fs } from 'node:fs'
import path from 'node:path'

// Works out how to run a checkout's own tests in a container (#1777): which runtime it is,
// how its dependencies install, and what the test command is. Node and Python for now. It
// only reads the checkout; the Dockerfile it returns is written somewhere else by the caller.

export type SandboxRuntime = 'node' | 'python'

// An image built from the checkout with its dependencies installed, and what the checkout
// says about testing and starting itself. Either command is null when the checkout names none.
export interface SandboxImagePlan {
  runtime: SandboxRuntime
  dockerfile: string
  dockerignore: string
  testCommand: string[] | null
  // Why there is no test command, for the condition's detail.
  noTestsReason: string | null
  startCommand: string[] | null
}

export interface SandboxPlan {
  runtime: SandboxRuntime
  dockerfile: string
  dockerignore: string
  testCommand: string[]
}

export type SandboxPlanResult = { ok: true; plan: SandboxPlan } | { ok: false; reason: string }
export type SandboxImagePlanResult = { ok: true; plan: SandboxImagePlan } | { ok: false; reason: string }

export interface PlanOptions {
  // Whether dependency install scripts run during the image build. On by default (ruled by
  // Deniz 2026-11-30): packages that compile on install need them, and they only ever run in
  // the build container, which has no host mounts and no host environment and is thrown away.
  installScripts?: boolean
}

// Kept out of the image: installed dependencies from the host (the wrong platform, and stale),
// version control, and env files, which hold secrets a test run should not be handed.
export const DOCKERIGNORE = [
  '.git',
  '**/node_modules',
  '**/.venv',
  '**/venv',
  '**/__pycache__',
  '**/.env',
  '**/.env.*',
  '',
].join('\n')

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
      dockerignore: DOCKERIGNORE,
      testCommand: hasTests ? [pm, 'test'] : null,
      noTestsReason: hasTests ? null : 'package.json has no test script',
      startCommand: hasStart ? [pm, 'start'] : null,
    },
  }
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
      dockerignore: DOCKERIGNORE,
      testCommand: hasTests ? testCommand : null,
      noTestsReason: hasTests ? null : 'no Python tests were found',
      // A Python checkout does not name a start command anywhere NEAT can read it.
      startCommand: null,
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
  const { runtime, dockerfile, dockerignore, testCommand, noTestsReason } = image.plan
  if (testCommand === null) return { ok: false, reason: noTestsReason ?? 'no tests were found' }
  return { ok: true, plan: { runtime, dockerfile, dockerignore, testCommand } }
}
