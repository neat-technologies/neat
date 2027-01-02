import { promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { parse as parseToml } from 'smol-toml'
import { leavesRepository } from '../copy-links.js'
import { packageManagerOf } from './package-files.js'

// Works out how to build and start a checkout in a container (#1777): which runtime it is,
// how its dependencies install, and what its start command is. Node and Python for now. It
// only reads the checkout; the Dockerfile it returns is written somewhere else by the caller.

export type SandboxRuntime = 'node' | 'python'

// An image built from the checkout with its dependencies installed, and what the checkout
// says about starting itself. Either command is null when the checkout names none.
export interface SandboxImagePlan {
  runtime: SandboxRuntime
  dockerfile: string
  startCommand: string[] | null
  // The package's own build, run in the app's image when the app starts from the start script
  // (sandbox-qa.md section 3). Null when the package has no build script or no start script.
  buildCommand: string[] | null
}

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
      startCommand: hasStart ? [pm, 'start'] : null,
      buildCommand: hasStart && hasBuild ? [pm, 'run', 'build'] : null,
    },
  }
}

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

/** The planned image with the package's build after the install, for an app that starts from its start script. */
export function withBuildStep(dockerfile: string, buildCommand: readonly string[] | null): string {
  if (!buildCommand) return dockerfile
  return `${dockerfile.replace(/\n*$/, '\n')}RUN ${buildCommand.join(' ')}\n`
}

const PYTHON_REQUIREMENTS = ['requirements.txt', 'requirements-dev.txt', 'requirements-test.txt', 'dev-requirements.txt']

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

  const pinned = (await readText(path.join(dir, '.python-version')))?.match(/^3\.(\d{1,2})/)
  const version = pinned ? `3.${pinned[1]}` : DEFAULT_PYTHON
  const installable = hasSetup || (pyproject !== null && /^\[(project|build-system)\]/m.test(pyproject))

  const pip = 'pip install --no-cache-dir'
  // A uv project installs from its own lockfile, with its test groups, as its CI does, then what its
  // dev and test requirements files add. One of those that won't install leaves the lockfile's set.
  const uv = pyproject !== null && (await exists(path.join(dir, 'uv.lock')))
  const dockerfile = [
    `FROM python:${version}-slim`,
    `ENV CI=true PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1 PATH=${uv ? '/app/.venv/bin:' : ''}/home/sandbox/.local/bin:$PATH`,
    toolsLayer(),
    'RUN useradd --create-home sandbox && mkdir /app && chown sandbox:sandbox /app',
    'WORKDIR /app',
    'USER sandbox',
    'COPY --chown=sandbox:sandbox . .',
    GIT_REPO_STEP,
    ...(uv
      ? [`RUN ${pip} uv==${UV_VERSION}`, `RUN uv sync --frozen${uvSyncFlags(pyproject ?? '')}`, ...requirements.filter((name) => name !== 'requirements.txt').map((name) => `RUN uv pip install -r ${name} || true`)]
      : [...requirements.map((name) => `RUN ${pip} -r ${name}`), ...(installable ? [`RUN ${pip} -e .`] : [])]),
    '',
  ].join('\n')
  return {
    ok: true,
    plan: {
      runtime: 'python',
      dockerfile,
      // A Python checkout does not name a start command anywhere NEAT can read it.
      startCommand: null,
      buildCommand: null,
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
