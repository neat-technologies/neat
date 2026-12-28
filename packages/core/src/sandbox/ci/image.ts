import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GateTestRunner } from '@neat.is/types'
import { GIT_REPO_STEP, NODE_CODENAMES, planImage, type SandboxPlan, type SandboxRuntime } from '../runtime.js'
import { hidesFailure } from './hides.js'
import { limitedTo } from './shell.js'
import type { CiJobPlan, CiRuntime, CiStep } from './plan.js'

// A CI job as a sandbox image and a test command (sandbox-qa.md section 3, ADR-326). The image
// is the one NEAT plans for the checkout today, with two things taken from CI: the runtime's
// version, and the steps after the checkout is copied in. So the base image, the user and the
// caps stay NEAT's, and every CI command runs as that image's unprivileged user.

export type CiImageResult = { ok: true; plan: SandboxPlan; version: string; /** Steps left out because this image has no such runtime. */ leftOut: number } | { ok: false; reason: string }

const quoted = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** A command with the folder, the values and the lines before it that CI gives it. */
function inPlace(step: CiStep): string {
  return [
    ...(step.cwd === '.' ? [] : [`cd ${quoted(step.cwd)}`]),
    // PATH is the image's: CI's own would hide the tools in it.
    ...Object.entries(step.env).filter(([k]) => k !== 'PATH' && k !== 'HOME').map(([k, v]) => `export ${k}=${quoted(v)}`),
    step.script,
  ].join('\n')
}

/**
 * A `RUN` in its JSON form, which Docker neither expands nor reads past its line: the script
 * can't start another instruction, and with `<` escaped it can't read as a here-document. Only an
 * install has the network.
 */
export function runLine(step: CiStep): string {
  const argv = ['bash', '-e', ...(step.pipefail ? ['-o', 'pipefail'] : []), '-c', inPlace(step)]
  return `RUN ${step.kind === 'install' ? '' : '--network=none '}${JSON.stringify(argv).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, ' ')}`
}

const PLAIN_COMMAND = /^[\w@:./=+-]+(?: [\w@:./=+-]+)*$/

/** The test steps as one command: each in CI's order, stopping at the first that fails, a failure in a pipe counted. */
export function testCommandOf(steps: readonly CiStep[]): string[] {
  const only = steps.length === 1 ? steps[0]! : null
  if (only && only.cwd === '.' && Object.keys(only.env).length === 0 && PLAIN_COMMAND.test(only.script) && !/^\w+=/.test(only.script)) return only.script.split(' ')
  return ['bash', '-e', '-o', 'pipefail', '-c', steps.map((s) => `(\n${inPlace(s)}\n)`).join('\n')]
}

/** Which of the two runtimes NEAT runs the tests need, from their own words, else from what the job sets up. */
export function runtimeOf(job: CiJobPlan): SandboxRuntime | 'go' | null {
  const tests = job.steps.filter((s) => s.kind === 'test').map((s) => s.script).join('\n')
  // The command itself, not a word further along it: `pnpm test:coverage` isn't Python's coverage.
  const starts = (names: string): boolean => new RegExp(`(?:^|[\\n;|&(]\\s*)(?:[A-Za-z_]\\w*=\\S*\\s+)*(?:${names})(?=\\s|$)`).test(tests)
  if (starts('go\\s+test|gotestsum')) return 'go'
  if (starts('pytest|py\\.test|python3?|tox|nox|poetry|uv|uvx|pipenv|pdm|hatch|coverage')) return 'python'
  if (starts('npm|npx|pnpm|yarn|node|vitest|jest|mocha|turbo|nx|lerna|playwright|cypress')) return 'node'
  const named = [...new Set(job.runtimes.map((r) => r.name))]
  return named.length === 1 ? named[0]! : null
}

/** The image tag a runtime version means, or null for a range or an alias only a lookup could settle. */
export function imageVersion(runtime: SandboxRuntime, version: string | null): string | null {
  const v = version?.trim().replace(/^v/, '') ?? ''
  if (runtime === 'python') {
    const m = v.match(/^(?:==|~=)?\s*3\.(\d{1,2})(?:\.(?:\d+|x|\*))?$/)
    return m ? `3.${m[1]}` : null
  }
  const named = v.match(/^lts\/(\w+)$/i)
  if (named) return NODE_CODENAMES[named[1]!.toLowerCase()]?.toString() ?? null
  const m = v.match(/^[\^~=]?\s*(\d{2})(?:\.(?:\d+|x|\*)){0,2}$/)
  const major = Number(m?.[1])
  return m && major >= 14 && major <= 40 ? String(major) : null
}

const LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json']
const PYTHON_FILES = ['requirements.txt', 'pyproject.toml', 'setup.py']

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false)

/** The folder the dependencies install in: the nearest one, from the tests' own up to the root, that says how. */
async function installFolder(dir: string, runtime: SandboxRuntime, from: string): Promise<string | null> {
  const marks = runtime === 'node' ? LOCKFILES : PYTHON_FILES
  const parts = from === '.' ? [] : from.split('/')
  const up = Array.from({ length: parts.length + 1 }, (_, i) => parts.slice(0, parts.length - i).join('/') || '.')
  for (const rel of up) for (const m of marks) if (await exists(path.join(dir, rel, m))) return rel
  if (runtime === 'node') for (const rel of up) if (await exists(path.join(dir, rel, 'package.json'))) return rel
  return null
}

/** For a test command that names no runtime (`make test`), the one whose files sit in its folder, when only one's do. */
async function runtimeBeside(dir: string, cwd: string): Promise<SandboxRuntime | null> {
  const has = async (names: readonly string[]): Promise<boolean> => (await Promise.all(names.map((n) => exists(path.join(dir, cwd, n))))).includes(true)
  const node = await has(['package.json'])
  const python = await has(PYTHON_FILES)
  return node === python || (await has(['go.mod'])) ? null : node ? 'node' : 'python'
}

/** An install that is today's rule for the lockfile word for word, but for flags that change nothing here. */
const PLAIN_INSTALL = /^(?:npm (?:ci|clean-install)|pnpm (?:i|install)|yarn(?: install)?)(?: --(?:frozen-lockfile|immutable|no-audit|no-fund|prefer-offline))*$/

const MAX_LINE = 32 * 1024
const TOOL_VERSION = /^\d{1,4}(?:\.\d{1,4}){0,2}$/

/** The image and the test command for a CI job on the checkout at `dir`. */
export async function planFromCi(dir: string, job: CiJobPlan): Promise<CiImageResult> {
  const tests = job.steps.filter((s) => s.kind === 'test')
  if (await hidesFailure(dir, tests)) return { ok: false, reason: 'its test command can exit 0 after a test fails' }
  const runtime = runtimeOf(job) ?? (await runtimeBeside(dir, tests[0]!.cwd))
  if (runtime === null) return { ok: false, reason: "NEAT couldn't tell which runtime its tests need" }
  if (runtime === 'go') return { ok: false, reason: "its tests are Go, which the sandbox doesn't run yet" }
  const limited = limitedTo(tests[0]!.script)
  const from = tests[0]!.cwd === '.' && limited && 'dir' in limited && /^[\w./-]+$/.test(limited.dir) && !limited.dir.includes('..') ? limited.dir.replace(/^\.\//, '') : tests[0]!.cwd
  const folder = await installFolder(dir, runtime, from)
  if (folder === null) return { ok: false, reason: 'nothing in the checkout says how its dependencies install' }
  // One image holds one runtime. A step for the other is left out and said so, and base's run
  // shows whether the tests needed it.
  const other = new RegExp(`(?:^|[\\n;|&(]\\s*)(?:${runtime === 'node' ? 'python3?|pip3?|uv|poetry|pipenv' : 'node|npm|npx|pnpm|yarn|corepack'})\\s`)
  const wanted = job.steps.filter((s) => s.kind !== 'test')
  const setup = wanted.filter((s) => !other.test(s.script))
  const scripts = [...setup, ...tests].map((s) => s.script).join('\n')
  const installsGlobally = [...setup, ...tests].some((s) => s.script.split('\n').some((l) => /\bnpm\s+(?:i|install|add)\s+(?:\S+\s+)*(?:-g|--global)\b|\bnpm\s+(?:-g|--global)\b/.test(l)))

  const said: CiRuntime | undefined = job.runtimes.find((r) => r.name === runtime)
  const image = await planImage(path.join(dir, folder), {
    runtime,
    version: imageVersion(runtime, said?.version ?? null) ?? undefined,
    corepack: /\b(?:pnpm|yarn)\b/.test(scripts),
    otherTestCommand: true,
  })
  if (!image.ok) return { ok: false, reason: image.reason }
  const lines = image.plan.dockerfile.replace(/\n+$/, '').split('\n')
  const copy = lines.findIndex((l) => l.startsWith('COPY '))
  const version = lines[0]!.match(/^FROM (?:node|python):(\d+(?:\.\d+)?)/)?.[1]
  // The git repository is part of the checkout, whoever's install follows it.
  if (copy < 0 || !version || lines[copy + 1] !== GIT_REPO_STEP) return { ok: false, reason: 'the image could not be planned from it' }
  let head = lines.slice(0, copy)
  const todays = lines.slice(copy + 2)

  const before: string[] = []
  if (runtime === 'node') {
    const pm = job.packageManager
    if (pm?.version && TOOL_VERSION.test(pm.version)) {
      head = head.filter((l) => !l.startsWith('RUN corepack prepare '))
      before.push(`RUN corepack prepare ${pm.name}@${pm.version} --activate`)
    }
    if (installsGlobally) before.unshift(`ENV NPM_CONFIG_PREFIX=${NPM_GLOBAL} PATH=${NPM_GLOBAL}/bin:$PATH`)
  } else {
    for (const tool of ['uv', 'poetry', 'pipx'] as const) {
      const given = job.tools.find((t) => t.name === tool)
      if (!given && !new RegExp(`\\b${tool}\\b`).test(scripts)) continue
      const pin = given?.version && TOOL_VERSION.test(given.version) && given.version.split('.').length === 3 ? `==${given.version}` : ''
      before.push(`RUN pip install --no-cache-dir --index-url https://pypi.org/simple ${tool}${pin}`)
    }
  }

  // Today's own install, in the folder it belongs to, when CI names none NEAT read or the same one.
  const inFolder = folder === '.' ? todays : [`WORKDIR /app/${folder}`, ...todays, 'WORKDIR /app']
  if (!/^[\w@./+-]+$/.test(folder)) return { ok: false, reason: "its folder's name isn't one NEAT puts in an image" }
  // uv keeps its environment beside the lockfile, so its commands are found there.
  head = head.map((l) => (l.startsWith('ENV ') && folder !== '.' ? l.replace('PATH=/app/.venv/bin:', `PATH=/app/${folder}/.venv/bin:`) : l))
  const after: string[] = []
  if (!setup.some((s) => s.kind === 'install')) after.push(...inFolder)
  for (const s of setup) {
    const same = s.kind === 'install' && runtime === 'node' && s.cwd === folder && PLAIN_INSTALL.test(s.script)
    if (!same) after.push(runLine(s))
    else if (!after.includes(todays[0]!)) after.push(...inFolder)
  }
  const dockerfile = [...head, ...before, lines[copy]!, GIT_REPO_STEP, ...after, ''].join('\n')
  // BuildKit reads a Dockerfile line by line, up to 64 KB each.
  if (after.some((l) => l.length > MAX_LINE)) return { ok: false, reason: 'one of its steps is too long' }
  return {
    ok: true,
    version,
    leftOut: wanted.length - setup.length,
    plan: {
      runtime,
      dockerfile,
      testCommand: testCommandOf(tests),
      testRunner: runnerOf(tests),
      testWorkspaces: null,
      // Unit tests don't open a browser, so its image isn't built for them.
      browsers: job.suite === 'unit' ? null : image.plan.browsers,
    },
  }
}

/** Where a global npm install goes for the image's unprivileged user. */
const NPM_GLOBAL = '/home/node/.npm-global'

function runnerOf(tests: readonly CiStep[]): GateTestRunner | null {
  if (tests.length !== 1) return null
  const s = tests[0]!.script
  if (/\bpytest\b/.test(s)) return 'pytest'
  if (/\bunittest\b/.test(s)) return 'unittest'
  const pm = s.match(/^(npm|pnpm|yarn) (?:run )?test$/)
  return pm ? (`${pm[1]}-test` as GateTestRunner) : null
}
