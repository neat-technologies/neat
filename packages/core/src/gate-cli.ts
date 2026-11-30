import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import git from 'isomorphic-git'
import type { GateInput, GateRunRecord, NoRegressionGateVerdict } from '@neat.is/types'
import { gateEvidence, type EvaluatedCondition } from './gate-providers.js'
import { gateFromCheckouts } from './pr-verdict.js'
import { gateProviders, type GateConditionProvider } from './gate-providers.js'
import { formalGateProviders } from './formal/gate-providers.js'
import { materializeRef, mergeBaseOf, resolveRevision } from './security-diff.js'
import { bold, dim, green, red, amber } from './style.js'

// `neat gate` (docs/contracts/no-regression-gate.md, cli-surface.md). One verdict and
// one exit code for a change: the no-regression gate (ADR-277) over a base and a head.
//
// Two forms share the verb:
// - The ref form, for people and agents: `neat gate [--base <ref>] [--head <ref>]`.
//   The base defaults to where this branch forked from the default branch, the head
//   to the working tree, uncommitted changes included.
// - The checkout form, the CI seam neat-action shells to: `--base` and `--head` are
//   two directories already on disk, and the ceilings are required. It prints the
//   bare verdict as JSON and nothing else, exactly as before the verb was public.

const DEFAULT_CEILING = { maxFiles: 50, maxServices: 10 }
const FLAGS: readonly string[] = ['--base', '--head', '--max-files', '--max-services', '--tests', '--conditions', '--proof']
const USAGE = [
  'usage: neat gate [--base <ref>] [--head <ref>] [--tests pass|fail]',
  '                 [--max-files <N>] [--max-services <N>]',
  '                 [--conditions <file> [--proof <file>]] [--json]',
  '',
  '  One pass or fail verdict for a change: blast radius bounded, tests green, no new',
  '  divergence, no known vulnerability introduced. A check that could not run fails.',
  '',
  '  --base <ref>        what to compare against (default: where this branch forked',
  '                      from the default branch)',
  '  --head <ref>        the change (default: the working tree, uncommitted changes included)',
  '  --tests pass|fail   the outcome of a test run your CI already made. Recorded as',
  '                      attested by the caller, not run by NEAT',
  '  --max-files <N>     blast-radius ceiling on changed files (default 50)',
  '  --max-services <N>  blast-radius ceiling on services touched (default 10)',
  '  --conditions <file> a JSON array of conditions the change states it meets. Each',
  '                      must be proven over NEAT\'s graph of the head, or the gate fails',
  '  --proof <file>      Lean proofs for stated conditions, keyed by index. Tried only',
  '                      where NEAT\'s own proof fails. Needs --conditions',
  '',
  '  When the head has a policy.json, the gate also proves the change adds no policy',
  '  violation. Proofs need Lean, which NEAT installs under NEAT_HOME on first use.',
  '  --json              print the gate run as one JSON object',
  '',
  '  Exit 0 when the gate passes, 1 when it does not, 2 on a usage error.',
  '',
].join('\n')

// Where the default base comes from: the first of these that resolves.
const DEFAULT_BRANCHES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']

// What `--json` prints in the ref form, and what is posted to the daemon: the
// GateRunRecord GET /gate/verdict serves. headSha is absent when the head is the
// working tree. testsSource says where the tests outcome came from.
export type GateRun = GateRunRecord

export interface GateCommandDeps {
  gate?: typeof gateFromCheckouts
  cwd?: string
  tmpRoot?: string
  now?: () => Date
  out?: (s: string) => void
  err?: (s: string) => void
  // Posts a ref-form run to the daemon this directory resolves to (ADR-282
  // decision 8). Best-effort: whatever it returns or throws, the verdict and the
  // exit code stand. cli.ts supplies it; absent, nothing is posted.
  post?: (run: GateRunRecord, cwd: string) => Promise<{ stored: boolean; reason?: string }>
}

function parseArgs(argv: string[]): { flags: Map<string, string>; json: boolean } | null {
  const flags = new Map<string, string>()
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--json') {
      if (json) return null
      json = true
      continue
    }
    const value = argv[i + 1]
    if (!FLAGS.includes(a) || !value || value.startsWith('--') || flags.has(a)) return null
    flags.set(a, value)
    i++
  }
  return { flags, json }
}

// undefined when absent, NaN when malformed.
function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw)) return NaN
  const n = Number(raw)
  return n >= 1 && Number.isSafeInteger(n) ? n : NaN
}

async function isDir(p: string): Promise<boolean> {
  return fs.stat(p).then((s) => s.isDirectory(), () => false)
}

async function isFile(p: string): Promise<boolean> {
  return fs.stat(p).then((s) => s.isFile(), () => false)
}

// Extraction prints progress, and a warning can quote source. Silence the producers
// around the run so stdout carries only what this verb prints.
async function silenced<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug }
  console.log = console.warn = console.error = console.info = console.debug = () => undefined
  try {
    return await fn()
  } finally {
    Object.assign(console, saved)
  }
}

/**
 * Exit 0 when the gate passed, 1 when it did not or when the verdict could not be built (fail-closed),
 * 2 on a usage error. The checkout form prints exactly one NoRegressionGateVerdict on stdout; the ref
 * form prints a human summary, or with --json one GateRun.
 */
export async function runGateCommand(argv: string[], deps: GateCommandDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => void process.stdout.write(s))
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  const gate = deps.gate ?? gateFromCheckouts
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE)
    return 0
  }
  const parsed = parseArgs(argv)
  const tests = parsed?.flags.get('--tests')
  const maxFiles = positiveInt(parsed?.flags.get('--max-files'))
  const maxServices = positiveInt(parsed?.flags.get('--max-services'))
  if (
    !parsed ||
    Number.isNaN(maxFiles) ||
    Number.isNaN(maxServices) ||
    (tests !== undefined && tests !== 'pass' && tests !== 'fail') ||
    (parsed.flags.has('--proof') && !parsed.flags.has('--conditions'))
  ) {
    err(USAGE)
    return 2
  }
  const cwd = deps.cwd ?? process.cwd()
  const base = parsed.flags.get('--base')
  const head = parsed.flags.get('--head')
  const conditionsFile = parsed.flags.get('--conditions')
  const proofFile = parsed.flags.get('--proof')
  for (const [flag, file] of [['--conditions', conditionsFile], ['--proof', proofFile]] as const) {
    if (file !== undefined && !(await isFile(path.resolve(cwd, file)))) {
      err(`neat gate: ${flag} ${file} is not a file\n`)
      return 2
    }
  }
  // The proof conditions (ADR-281) join the registry's providers for this run only,
  // each registered only when it applies; see formal/gate-providers.ts.
  const providersFor = async (headDir: string): Promise<GateConditionProvider[]> => [
    ...gateProviders.list(),
    ...(await formalGateProviders({
      headDir,
      ...(conditionsFile ? { conditionsFile: path.resolve(cwd, conditionsFile) } : {}),
      ...(proofFile ? { agentProofsFile: path.resolve(cwd, proofFile) } : {}),
    })),
  ]
  const gateInput: GateInput = {
    blastRadius: { maxFiles: maxFiles ?? DEFAULT_CEILING.maxFiles, maxServices: maxServices ?? DEFAULT_CEILING.maxServices },
    ...(tests ? { tests: tests as 'pass' | 'fail' } : {}),
  }

  // The checkout form: either side names a directory. neat-action's seam.
  const baseIsDir = base !== undefined && (await isDir(path.resolve(cwd, base)))
  const headIsDir = head !== undefined && (await isDir(path.resolve(cwd, head)))
  if (baseIsDir || headIsDir) {
    if (!baseIsDir || !headIsDir || maxFiles === undefined || maxServices === undefined || parsed.json) {
      err('neat gate: with checkout directories, pass --base and --head as directories and both ceilings, without --json\n')
      return 2
    }
    let verdict: NoRegressionGateVerdict
    try {
      const headDir = path.resolve(cwd, head!)
      const providers = await providersFor(headDir)
      verdict = await silenced(() => gate({ baseDir: path.resolve(cwd, base!), headDir, gate: gateInput, providers }))
    } catch {
      // No provider, parser or filesystem exception may leak source. An unbuildable
      // graph is reported as unavailable (no verdict), which fails closed.
      err('neat gate: could not build the gate verdict from these checkouts\n')
      return 1
    }
    out(JSON.stringify(verdict) + '\n')
    return verdict.passed ? 0 : 1
  }
  return runRefForm({ cwd, base, head, json: parsed.json, gateInput, gate, providersFor, deps, out, err })
}

async function runRefForm(a: {
  cwd: string
  base: string | undefined
  head: string | undefined
  json: boolean
  gateInput: GateInput
  gate: typeof gateFromCheckouts
  providersFor: (headDir: string) => Promise<GateConditionProvider[]>
  deps: GateCommandDeps
  out: (s: string) => void
  err: (s: string) => void
}): Promise<number> {
  const { cwd, err, out } = a
  let repoRoot: string
  try {
    repoRoot = await git.findRoot({ fs, filepath: path.resolve(cwd) })
  } catch {
    err('neat gate: not inside a git repository. Run it from a checkout, or pass --base and --head as directories\n')
    return 2
  }
  const subdir = path.relative(repoRoot, path.resolve(cwd))

  let baseSha: string
  let baseLabel: string
  if (a.base) {
    try {
      baseSha = await resolveRevision(repoRoot, a.base)
    } catch {
      err(`neat gate: could not resolve --base ${a.base}\n`)
      return 2
    }
    baseLabel = a.base
  } else {
    const branch = await firstResolving(repoRoot, DEFAULT_BRANCHES)
    if (!branch) {
      err('neat gate: no default branch found to compare against. Pass --base <ref>\n')
      return 2
    }
    const fork = await mergeBaseOf(repoRoot, branch, a.head ?? 'HEAD').catch(() => null)
    if (!fork) {
      err(`neat gate: could not find where this branch forked from ${branch}. Pass --base <ref>\n`)
      return 2
    }
    baseSha = fork
    baseLabel = `fork point with ${branch}`
  }
  let headSha: string | undefined
  if (a.head) {
    try {
      headSha = await resolveRevision(repoRoot, a.head)
    } catch {
      err(`neat gate: could not resolve --head ${a.head}\n`)
      return 2
    }
  }

  // Both sides get the same leaf directory name, so a nameless package.json is the
  // same service on both (#1557). The working tree is read in place.
  const name = path.basename(path.resolve(cwd))
  const tmp = await fs.mkdtemp(path.join(a.deps.tmpRoot ?? os.tmpdir(), 'neat-gate-'))
  let verdict: NoRegressionGateVerdict
  let evaluated: EvaluatedCondition[] = []
  try {
    const baseDir = path.join(tmp, 'base', name)
    await materializeRef(repoRoot, baseSha, subdir, baseDir)
    let headDir = path.resolve(cwd)
    if (headSha) {
      headDir = path.join(tmp, 'head', name)
      await materializeRef(repoRoot, headSha, subdir, headDir)
    }
    const providers = await a.providersFor(headDir)
    verdict = await silenced(() =>
      a.gate({ baseDir, headDir, gate: a.gateInput, providers, onEvaluated: (e) => void (evaluated = e) }),
    )
  } catch {
    err('neat gate: could not build the gate verdict, so the gate does not pass\n')
    return 1
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }

  // A `tests` provider replaces the built-in condition, so when one ran it is the
  // source, and a --tests flag given alongside it decided nothing.
  const testsSource = evaluated.some((e) => e.condition.name === 'tests')
    ? ('provider' as const)
    : a.gateInput.tests
      ? ('attested' as const)
      : undefined
  const run: GateRun = {
    verdict,
    baseSha,
    ...(headSha ? { headSha } : {}),
    computedAt: (a.deps.now ?? (() => new Date()))().toISOString(),
    ...gateEvidence(evaluated),
    ...(testsSource ? { testsSource } : {}),
  }
  out(a.json ? JSON.stringify(run) + '\n' : renderHuman(run, baseLabel, a.head ?? 'working tree'))
  if (a.deps.post) {
    try {
      const posted = await a.deps.post(run, cwd)
      if (!posted.stored) err(`neat gate: run not stored${posted.reason ? ` (${posted.reason})` : ''}\n`)
    } catch {
      err('neat gate: run not stored (the daemon could not be reached)\n')
    }
  }
  return verdict.passed ? 0 : 1
}

async function firstResolving(repoRoot: string, refs: readonly string[]): Promise<string | null> {
  for (const ref of refs) {
    if (await resolveRevision(repoRoot, ref).then(() => true, () => false)) return ref
  }
  return null
}

const STATUS_COLOR = { pass: green, fail: red, unknown: amber } as const

function renderHuman(run: GateRun, baseLabel: string, headLabel: string): string {
  const v = run.verdict
  const width = Math.max(...v.conditions.map((c) => c.name.length))
  const lines = [
    `${bold('neat gate')} ${dim(`base ${(run.baseSha ?? "").slice(0, 7)} (${baseLabel}), head ${headLabel}`)}`,
    '',
    ...v.conditions.map((c) => `  ${STATUS_COLOR[c.status](c.status.padEnd(7))} ${c.name.padEnd(width)}  ${dim(c.detail)}`),
    '',
  ]
  if (v.findings.length > 0) lines.push(`  ${v.findings.length} finding(s). --json lists them.`, '')
  const notPassing = v.conditions.filter((c) => c.status !== 'pass').length
  lines.push(v.passed ? green('passed.') : red(`did not pass: ${notPassing} condition(s) not passing.`), '')
  return lines.join('\n')
}
