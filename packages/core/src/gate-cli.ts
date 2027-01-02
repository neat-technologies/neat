import fsSync, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import git from 'isomorphic-git'
import type { GateInput, GateRunRecord, NoRegressionGateVerdict, ReconSubject, ReconSubjectKey } from '@neat.is/types'
import { BLAST_RADIUS_WARNS_TEXT, NEAT_JSON_PATH, blastRadiusWarns, blockingConditions, gateUntested } from '@neat.is/types'
import { gateEvidence, gateProviders, withNote, type EvaluatedCondition, type GateConditionProvider } from './gate-providers.js'
import { SECURITY_SCOPE, gateFromCheckouts, type ObservedEdgeEvidence } from './pr-verdict.js'
import { coverageNote, scanCoverage } from './extract/scan-guard.js'
import { APP_START_AFTER_MERGE, readQaConfig } from './sandbox/qa-config.js'
import { brokenNeatJsonNote, brokenSettingsProvider, neatJsonState, settingsSourceNotes, unknownSettingsNote } from './sandbox/neat-json-read.js'
import { sandboxReplayProvider } from './sandbox/replay-provider.js'
import { reconAgentProvider, reconReproProvider } from './sandbox/recon-repro.js'
import { reconOracleProviders } from './sandbox/recon-oracle-run.js'
import { SAFE_METHODS, sandboxRoutesProvider } from './sandbox/routes-provider.js'
import { openApiCheckRules, sandboxOpenApiProvider } from './sandbox/openapi-provider.js'
import { loadPolicyFile } from './policy.js'
import { POLICY_FILE_NAME, brokenNeatJson } from './policy-text.js'
import { gateSuiteFromBase } from './sandbox/suite-from.js'
import { readReconSuite, resolveReconSuite, suiteDenyWords, suiteFlowRefs, suiteFromUnnamedBase, withholdUnnamedSkips, withSuiteChecks } from './sandbox/recon-suite.js'
import { sandboxStepsProvider } from './sandbox/steps-provider.js'
import { sandboxCasesProvider } from './sandbox/cases-provider.js'
import { n8nWorkflowsProvider } from './sandbox/n8n-run.js'
import { gitRootAbove, leavesRepository, linksNote } from './copy-links.js'
import { markWrittenFromTree } from './sandbox/context.js'
import { sandboxTestsProvider } from './sandbox/tests-provider.js'
import { gateScopeFromEnv } from './sandbox/test-scope.js'
import { readTraffic } from './sandbox/traffic.js'
import { sandboxUiProviders } from './sandbox/ui-run.js'
import { sandboxUiReplayProvider } from './sandbox/ui-replay-run.js'
import { stopSandbox } from './sandbox/cleanup.js'
import { deadlineOverrun, gateDeadlineFromEnv, setProgressSink, stderrProgressSink } from './gate-progress.js'
import { readSubject } from './recon-subject.js'
import { FIRST_POLICIES_NOTE, defaultPoliciesHere, heldPolicies, isFirst, readBasePolicies, readDefaultPolicies, type DefaultBranch } from './formal/policy-sides.js'
import { CONDITIONS_FILE, formalGateProviders, gitRootOf, type HeadConditions } from './formal/gate-providers.js'
import { CopyTooLargeError, holdsCommit, materializeRef, mergeBaseOf, resolveRevision } from './security-diff.js'
import { bold, dim, green, red, amber } from './style.js'

// `neat gate` (docs/contracts/no-regression-gate.md, cli-surface.md). One verdict and
// one exit code for a change: the no-regression gate (ADR-277) over a base and a head.
//
// Two forms share the verb:
// - The ref form, for people and agents: `neat gate [--base <ref>] [--head <ref>]`.
//   The base defaults to where this branch forked from the default branch, the head
//   to the working tree, uncommitted changes included.
// - The checkout form, the CI seam neat-action shells to: `--base` and `--head` are
//   two directories already on disk, and the ceilings are optional (ADR-325). It prints the
//   bare verdict as JSON and nothing else, exactly as before the verb was public.

// --budget is read by the scan guard (scan-supervisor.ts) before the verb runs; it's accepted here.
const FLAGS: readonly string[] = ['--base', '--head', '--max-files', '--max-services', '--tests', '--steps', '--findings', '--budget', '--conditions', '--proof']
const USAGE = [
  'usage: neat gate [--base <ref>] [--head <ref>] [--tests pass|fail | --sandbox [--steps <file>] [--findings <file>]]',
  '                 [--max-files <N>] [--max-services <N>]',
  '                 [--conditions <file> [--proof <file>]] [--json]',
  '',
  '  One pass or fail verdict for a change: blast radius bounded (the changed files',
  '  plus the files that import or call them), tests green, no new divergence, and',
  '  security, which checks dependency advisories only: no known-vulnerable dependency',
  '  introduced. The change\'s own code is not analysed. A check that could not run fails.',
  '',
  '  --base <ref>        what to compare against (default: where this branch forked',
  '                      from the default branch)',
  '  --head <ref>        the change (default: the working tree, uncommitted changes included)',
  '  --tests pass|fail   the outcome of a test run your CI already made. Recorded as',
  '                      attested by the caller, not run by NEAT',
  '  --sandbox           run the checks in a Docker sandbox: the repo\'s own tests, a call to',
  '                      every extracted route, the QA steps in .neat/qa.json, and a replay',
  '                      of .neat/traffic.json. The app has no network and nothing persists',
  '  --steps <file>      with --sandbox: more QA steps to run, from a JSON file',
  '  --findings <file>   with --sandbox: a Recon QA agent pass\'s findings, replayed on base',
  '                      and head with no model (recon-repro); the agent\'s own call is advisory',
  '  --max-files <N>     blast-radius limit on changed files plus their direct',
  '                      dependents. Unset, over 50 is reported but doesn\'t fail the gate',
  '  --max-services <N>  blast-radius limit on services touched. Unset, over 10 is',
  '                      reported but doesn\'t fail the gate',
  '  --budget <seconds>  stop extracting after this long and report partial coverage',
  '                      (default 900; 0 for none). Partial coverage is a note, except',
  '                      that security is unknown (not passing) if the budget ran out',
  '  --conditions <file> a JSON array of conditions the change states it meets. Each',
  '                      must be proven over NEAT\'s graph of the head, or the gate fails',
  '  --proof <file>      Lean proofs for stated conditions, keyed by index. Tried only',
  '                      where NEAT\'s own proof fails. Needs --conditions',
  '',
  '  When base, head or the default branch has policies, the gate also proves the',
  '  change adds no policy violation. Proofs need Lean, which NEAT installs under NEAT_HOME on first use.',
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
  /** The total a sandboxed run's copy of base or head may hold (FULL_COPY_MAX_BYTES); tests make it small. */
  fullCopyMaxBytes?: number
  now?: () => Date
  out?: (s: string) => void
  err?: (s: string) => void
  // Posts a ref-form run to the daemon this directory resolves to (ADR-282
  // decision 8). Best-effort: whatever it returns or throws, the verdict and the
  // exit code stand. cli.ts supplies it; absent, nothing is posted.
  post?: (run: GateRunRecord, cwd: string) => Promise<{ stored: boolean; reason?: string }>
  // Asks the daemon this directory resolves to for the OBSERVED edges into the given
  // nodes, in the ref form (ADR-291 ruling 3). Best-effort: findings only, never a
  // condition; absent or failing, the verdict is what it would be without them.
  observed?: (nodeIds: string[], cwd: string) => Promise<ObservedEdgeEvidence[]>
  // The checkout's Recon subject (recon-subject.ts); injected so tests never shell out to git.
  readSubject?: (dir: string) => Promise<ReconSubject>
  // Where NEAT_RECON_RUN_ID is read from. Defaults to process.env.
  env?: NodeJS.ProcessEnv
  // How the process ends after a check was stopped at NEAT_GATE_DEADLINE (neat#2208): its sandbox
  // is torn down, the verdict is already printed, and nothing still running may hold the exit.
  exit?: (code: number) => void
}

function parseArgs(argv: string[]): { flags: Map<string, string>; json: boolean; sandbox: boolean } | null {
  const flags = new Map<string, string>()
  let json = false
  let sandbox = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--json') {
      if (json) return null
      json = true
      continue
    }
    if (a === '--sandbox') {
      if (sandbox) return null
      sandbox = true
      continue
    }
    // --budget=N is read by the scan guard too; the gate takes it in either form.
    if (a.startsWith('--budget=')) {
      if (flags.has('--budget')) return null
      flags.set('--budget', a.slice('--budget='.length))
      continue
    }
    const value = argv[i + 1]
    if (!FLAGS.includes(a) || !value || value.startsWith('--') || flags.has(a)) return null
    flags.set(a, value)
    i++
  }
  return { flags, json, sandbox }
}

/**
 * The sandboxed checks for one run (ADR-286). The tests check takes the place of the built-in
 * tests condition. The methods the route calls may use come from the base checkout's QA file,
 * so a change cannot opt itself into more. The steps check is only there when steps were
 * declared, in either checkout's QA file or by the caller. The replay check is only there when
 * a checkout has recorded traffic. The openapi check is only there when a policy the
 * change is held to (formal/policy-sides.ts) has an `openapi` rule covering `violated`.
 */
export async function sandboxProviders(baseDir: string, headDir: string, callerSteps: unknown, agentPass?: unknown, deadline?: number, defaultBranch?: DefaultBranch): Promise<GateConditionProvider[]> {
  // What the environment says about this run is read here, before the first await.
  const named = gateSuiteFromBase()
  // The run's scope (NEAT_GATE_SCOPE, neat#2217): blast-radius narrows a monorepo's tests to the workspaces the change reaches.
  const providers = [sandboxTestsProvider({ scope: gateScopeFromEnv(), deadline: gateDeadlineFromEnv() })]
  const base = await readQaConfig(baseDir)
  const head = await readQaConfig(headDir)
  // The suite's deny words join core's destructive-GET list for the routes and steps checks. Base's only:
  // a change can't skip routes for itself (recon-suite.md section 5). A relaxation is taken only from a known base.
  const baseRead = await readReconSuite(baseDir)
  const baseSuite = named ? baseRead : suiteFromUnnamedBase(baseRead)
  const guarded = (list: GateConditionProvider[]) => (named ? list : withholdUnnamedSkips(list, baseSuite))
  // Base's methods can only add to what the routes check calls here.
  const baseMethods = base.ok ? base.config.routes?.methods : undefined
  const methods = named || !baseMethods ? baseMethods : [...new Set([...SAFE_METHODS, ...baseMethods])]
  const headSuite = await readReconSuite(headDir)
  const denyWords = suiteDenyWords(baseSuite)
  providers.push(...guarded([sandboxRoutesProvider({ methods, denyWords, deadline: gateDeadlineFromEnv() })]))
  // OpenAPI bodies (sandbox-qa.md section 5, ADR-297 decision 4), for the specs the rules this change is held to
  // opt in: head's, base's that it drops or changes, and the default branch's (formal-proofs.md section 1). A policy.json that doesn't parse adds nothing here: proven-policies already fails on it.
  // Nor does one that leads outside the repository, or sits beside a broken neat.json: neither is read there.
  const policyFile = path.join(headDir, 'policy.json')
  const headPolicies = (await leavesRepository(headDir, policyFile)) || (await brokenNeatJson(headDir)) !== undefined ? undefined : await loadPolicyFile(policyFile).catch(() => undefined)
  const basePolicies = await readBasePolicies(baseDir)
  const onDefault = await readDefaultPolicies(defaultBranch)
  const { here, lent } = await defaultPoliciesHere(defaultBranch, onDefault, baseDir, headDir)
  const openApiPolicies = headPolicies === undefined ? [] : heldPolicies(basePolicies.ok ? basePolicies.policies : [], headPolicies, here).policies
  if (openApiCheckRules(openApiPolicies).length > 0) {
    const check = sandboxOpenApiProvider({ policies: openApiPolicies, methods, denyWords, ...(lent ? { lent } : {}) })
    providers.push(...guarded([isFirst(basePolicies, onDefault) ? { ...sayAlways(check, FIRST_POLICIES_NOTE), required: false } : check]))
  }
  // Accepted Recon flows: their qa.json steps run under `steps`. A local gate has no D4
  // selection, so every accepted flow runs (recon-flows.md section 5).
  const flows = { accepted: suiteFlowRefs(baseSuite, headSuite), skip: baseSuite.ok ? (baseSuite.suite.flows?.skip ?? []) : [] }
  // A malformed QA file still gets the check, so it shows up as unknown and is not skipped.
  const declared = [base, head].some((qa) => !qa.ok || (qa.config.steps?.length ?? 0) > 0)
  if (declared || callerSteps !== undefined) {
    providers.push(...guarded([sandboxStepsProvider({ flows, denyWords, ...(callerSteps !== undefined ? { steps: callerSteps } : {}) })]))
  }
  // Cases (sandbox-qa.md section 9): added when either side declares them, or a QA file is malformed.
  if ([base, head].some((qa) => !qa.ok || (qa.config.cases?.length ?? 0) > 0)) providers.push(sandboxCasesProvider())
  // n8n workflows, base against head on the shared stub (sandbox-qa.md section 5); applies() keeps it out of a run with none.
  providers.push(n8nWorkflowsProvider())
  const traffic = [await readTraffic(baseDir), await readTraffic(headDir)]
  if (traffic.some((t) => !t.ok || t.requests.length > 0)) providers.push(sandboxReplayProvider())
  // Recon's graph oracles (recon-oracles.md): both sides booted beside their own neat-sink, the
  // same traffic sent, and the run's spans read into a scratch graph per side. In the run only
  // when there is traffic to send.
  providers.push(...guarded(reconOracleProviders({ denyWords, flows, methods })))
  // Recon's UI conditions (recon-ui.md). They decide from both graphs whether they're in the run
  // (`applies`), and say why not in a run note: no platform, or no UI driver yet.
  const resolved = resolveReconSuite({ preset: { budgets: { minutes: 30, fixAttempts: 0 }, personas: [], platforms: [] }, base: baseSuite, head: headSuite })
  providers.push(
    ...guarded(sandboxUiProviders({
      suitePlatforms: resolved.suite.platforms,
      checks: resolved.suite.checks,
      denyWords,
      flows,
      ...(resolved.malformed.length > 0 ? { suiteMalformed: resolved.malformed.map((m) => `${m.reason} (${m.side})`).join('; ') } : {}),
      methods,
    })),
    // Recorded UI flows, replayed on base and head with no model (ADR-320, recon-ui-flows.md).
    sandboxUiReplayProvider({ checks: resolved.suite.checks }),
  )
  // A Recon QA agent pass's findings (recon-findings.md), run last so a long replay can't take the other checks'
  // time: it stops itself before the gate's deadline. The agent's call is advisory; the replay is what can block.
  if (agentPass !== undefined) {
    providers.push(reconAgentProvider({ pass: agentPass }), reconReproProvider({ pass: agentPass, denyWords, ...(deadline !== undefined ? { deadline } : {}) }))
  }
  const taken = new Set(providers.map((p) => p.name))
  const said = base.ok && head.ok && base.config.app?.start !== head.config.app?.start ? providers.map(sayStartWaits) : providers
  // A broken neat.json on either side is said on every check of every run (ADR-333 decision 5), and blocks nothing.
  // Where the settings came from, when neat.json and an old file are both there (ADR-333 decision 6).
  const baseValid = (await neatJsonState(baseDir)).state === 'ok'
  const brokenSettings = [
    await brokenNeatJsonNote(baseDir, 'base'),
    await brokenNeatJsonNote(headDir, 'head', baseValid),
    await unknownSettingsNote(baseDir, 'base'),
    await unknownSettingsNote(headDir, 'head'),
    ...(await settingsSourceNotes(baseDir, await gitRootOf(baseDir), 'base')),
    ...(await settingsSourceNotes(headDir, await gitRootOf(headDir), 'head')),
  ].filter((n): n is string => n !== undefined)
  const told = brokenSettings.length > 0 ? said.map((p) => sayAlways(p, brokenSettings.join('; '))) : said
  // A pull request that breaks a valid neat.json reads unknown (ADR-333 decision 5, as amended).
  const settingsCheck = await brokenSettingsProvider(baseDir, headDir)
  return [...gateProviders.list().filter((p) => !taken.has(p.name)), ...settingsCheck, ...withSuiteChecks(told, resolved.suite.checks)]
}

// The checks that start no app of the repo's, so a changed `app.start` says nothing about them.
const NO_APP: ReadonlySet<string> = new Set(['tests', 'n8n-workflows', 'recon-agent'])

/** `p`, saying that the change to `app.start` waits for the merge, unless it had nothing to check. */
function sayStartWaits(p: GateConditionProvider): GateConditionProvider {
  if (NO_APP.has(p.name)) return p
  return {
    ...p,
    run: async (ctx) => {
      const r = await p.run(ctx)
      return r.coverage?.empty ? r : withNote(r, APP_START_AFTER_MERGE)
    },
    ...(p.last
      ? {
          last: async (ctx, answer, leftMs) => {
            const r = await p.last!(ctx, answer, leftMs)
            return r && !r.coverage?.empty ? withNote(r, APP_START_AFTER_MERGE) : r
          },
        }
      : {}),
  }
}

/** `p`, with `say` on every result it gives, empty ones included. */
export function sayAlways(p: GateConditionProvider, say: string): GateConditionProvider {
  return {
    ...p,
    run: async (ctx) => withNote(await p.run(ctx), say),
    ...(p.last
      ? {
          last: async (ctx, answer, leftMs) => {
            const r = await p.last!(ctx, answer, leftMs)
            return r ? withNote(r, say) : r
          },
        }
      : {}),
  }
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

/**
 * The head's .neat/conditions.json in the ref form, always at the repository root
 * (formal-proofs.md section 6). A ref head reads the committed blob into the run's temp
 * directory. The working tree reads the file in place, marked uncommitted when it differs
 * from the copy committed at HEAD or has none.
 */
async function refHeadConditions(repoRoot: string, headSha: string | undefined, tmp: string): Promise<HeadConditions | null> {
  const blobAt = async (oid: string): Promise<Uint8Array | null> =>
    git
      .readBlob({ fs: fsSync, dir: repoRoot, oid, filepath: CONDITIONS_FILE.split(path.sep).join('/') })
      .then((r) => r.blob, () => null)
  if (headSha) {
    const blob = await blobAt(headSha)
    if (!blob) return null
    const file = path.join(tmp, 'head-conditions.json')
    await fs.writeFile(file, blob)
    return { file }
  }
  const file = path.join(repoRoot, CONDITIONS_FILE)
  if (await leavesRepository(repoRoot, file)) return { file }
  if (!(await isFile(file))) return null
  const head = await resolveRevision(repoRoot, 'HEAD').catch(() => null)
  const committed = head ? await blobAt(head) : null
  const current = await fs.readFile(file)
  const uncommitted = !committed || Buffer.compare(Buffer.from(committed), current) !== 0
  return uncommitted ? { file, uncommitted } : { file }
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
  // NEAT_GATE_PROGRESS=1: where the run is, as NEAT-PROGRESS lines on stderr, for the hosted Recon
  // worker (recon-worker.md). NEAT_GATE_DEADLINE: the epoch ms by which the verdict is printed.
  const env = deps.env ?? process.env
  if (env.NEAT_GATE_PROGRESS === '1') setProgressSink(stderrProgressSink(deps.err))
  const deadline = gateDeadlineFromEnv(env)
  const code = await runGate(argv, deps, deadline)
  if (deadlineOverrun()) {
    // A check was stopped mid-run: its docker clients may still be going. Remove what the
    // sandbox holds, then end here, so the printed verdict is what the caller reads.
    await stopSandbox().catch(() => undefined)
    ;(deps.exit ?? ((c: number) => process.exit(c)))(code)
  }
  return code
}

async function runGate(argv: string[], deps: GateCommandDeps, deadline: number | undefined): Promise<number> {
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
    // The sandbox runs the tests itself, so a reported outcome cannot ride along with it.
    (parsed.sandbox && tests !== undefined) ||
    (!parsed.sandbox && (parsed.flags.has('--steps') || parsed.flags.has('--findings'))) ||
    (parsed.flags.has('--proof') && !parsed.flags.has('--conditions'))
  ) {
    err(USAGE)
    return 2
  }
  const cwd = deps.cwd ?? process.cwd()
  let callerSteps: unknown
  if (parsed.flags.has('--steps')) {
    try {
      callerSteps = JSON.parse(await fs.readFile(path.resolve(cwd, parsed.flags.get('--steps')!), 'utf8'))
    } catch {
      err('neat gate: --steps must be a readable JSON file\n')
      return 2
    }
  }
  let agentPass: unknown
  if (parsed.flags.has('--findings')) {
    try {
      agentPass = JSON.parse(await fs.readFile(path.resolve(cwd, parsed.flags.get('--findings')!), 'utf8'))
    } catch {
      err('neat gate: --findings must be a readable JSON file\n')
      return 2
    }
  }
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
  // One list for the run: the registry's providers (or the sandbox's, which include the
  // registry's, with --sandbox), then the proof conditions (ADR-281), each registered
  // only when it applies; see formal/gate-providers.ts.
  // `headConditions` is where the head's .neat/conditions.json is: the ref form works it
  // out from the repository, and the checkout form leaves it to the git root above headDir.
  // With the sandbox `openapi` check in the run, `proven-policies` counts each `openapi` rule's
  // `violated` check as held by it; without it a `block` rule covering `violated` fails closed
  // (formal-proofs.md section 7).
  const providersFor = async (baseDir: string, headDir: string, headConditions?: HeadConditions | null, defaultBranch?: DefaultBranch): Promise<GateConditionProvider[]> => {
    const checks = parsed.sandbox ? await sandboxProviders(baseDir, headDir, callerSteps, agentPass, deadline, defaultBranch) : gateProviders.list()
    // The agent findings' replay runs after the proof checks too, so it can't take their time (recon-findings.md section 3).
    const replay = checks.filter((p) => p.name === 'recon-agent' || p.name === 'recon-repro')
    return [
      ...checks.filter((p) => !replay.includes(p)),
      ...(await formalGateProviders({
        headDir,
        baseDir,
        sandbox: { openapiViolated: checks.some((p) => p.name === 'openapi') },
        ...(headConditions !== undefined ? { headConditions } : {}),
        ...(defaultBranch !== undefined ? { defaultBranch } : {}),
        ...(conditionsFile ? { conditionsFile: path.resolve(cwd, conditionsFile) } : {}),
        ...(proofFile ? { agentProofsFile: path.resolve(cwd, proofFile) } : {}),
      })),
      ...replay,
    ]
  }
  // Only the ceilings the caller set: an unset one is measured at its default and only warns (ADR-325).
  const gateInput: GateInput = {
    ...(maxFiles !== undefined || maxServices !== undefined
      ? { blastRadius: { ...(maxFiles !== undefined ? { maxFiles } : {}), ...(maxServices !== undefined ? { maxServices } : {}) } }
      : {}),
    ...(tests ? { tests: tests as 'pass' | 'fail' } : {}),
  }

  // The checkout form: either side names a directory. neat-action's seam.
  const baseIsDir = base !== undefined && (await isDir(path.resolve(cwd, base)))
  const headIsDir = head !== undefined && (await isDir(path.resolve(cwd, head)))
  if (baseIsDir || headIsDir) {
    if (!baseIsDir || !headIsDir || parsed.json) {
      err('neat gate: with checkout directories, pass --base and --head as directories, without --json\n')
      return 2
    }
    let verdict: NoRegressionGateVerdict
    const tmp = await fs.mkdtemp(path.join(deps.tmpRoot ?? os.tmpdir(), 'neat-gate-'))
    try {
      const baseDir = path.resolve(cwd, base!)
      const headDir = path.resolve(cwd, head!)
      const providers = await providersFor(baseDir, headDir, undefined, await checkoutDefaultBranch(baseDir, path.join(tmp, 'default'), cwd, deps.env ?? process.env))
      verdict = await silenced(() => gate({ baseDir, headDir, gate: gateInput, providers, headHoldsBase: () => checkoutHoldsBase(baseDir, headDir), ...(deadline !== undefined ? { deadline } : {}) }))
    } catch {
      // No provider, parser or filesystem exception may leak source. An unbuildable
      // graph is reported as unavailable (no verdict), which fails closed.
      err('neat gate: could not build the gate verdict from these checkouts\n')
      return 1
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
    verdict = withCoverage(verdict, err)
    out(JSON.stringify(verdict) + '\n')
    return verdict.passed ? 0 : 1
  }
  return runRefForm({ cwd, base, head, json: parsed.json, sandbox: parsed.sandbox, gateInput, gate, providersFor, deps, out, err, deadline })
}

/** The same question for two checkouts, asked of the repository head is in. */
async function checkoutHoldsBase(baseDir: string, headDir: string): Promise<boolean> {
  const [baseRoot, headRoot] = [await gitRootAbove(baseDir), await gitRootAbove(headDir)]
  if (!baseRoot || !headRoot || baseRoot === headRoot) return false
  return holdsCommit(headRoot, 'HEAD', await resolveRevision(baseRoot, 'HEAD'))
}

async function runRefForm(a: {
  cwd: string
  base: string | undefined
  head: string | undefined
  json: boolean
  sandbox: boolean
  gateInput: GateInput
  gate: typeof gateFromCheckouts
  providersFor: (baseDir: string, headDir: string, headConditions?: HeadConditions | null, defaultBranch?: DefaultBranch) => Promise<GateConditionProvider[]>
  deps: GateCommandDeps
  out: (s: string) => void
  err: (s: string) => void
  deadline?: number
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

  // A sandbox run on the working tree is a Recon run's local half: it records the subject it ran
  // on, read before the run so a later edit can't move it, so GET /recon/verdict can find it
  // (rest-api.md, the Recon run routes). Its scope is `full` until D4's selection reaches it. A
  // run the daemon started (POST /recon/runs) carries the id the daemon handed it.
  let subject: ReconSubjectKey | undefined
  if (a.sandbox && !headSha) {
    const s = await (a.deps.readSubject ?? readSubject)(repoRoot).catch(() => null)
    if (s) subject = { owner: s.owner, name: s.name, commit: s.commit, subjectDigest: s.subjectDigest, scope: 'full' }
  }
  const envRunId = (a.deps.env ?? process.env).NEAT_RECON_RUN_ID
  const reconRunId = envRunId && /^[0-9a-f]{16}$/.test(envRunId) ? envRunId : undefined

  // Both sides get the same leaf directory name, so a nameless package.json is the
  // same service on both (#1557). The working tree is read in place.
  const name = path.basename(path.resolve(cwd))
  const tmp = await fs.mkdtemp(path.join(a.deps.tmpRoot ?? os.tmpdir(), 'neat-gate-'))
  let verdict: NoRegressionGateVerdict
  let evaluated: EvaluatedCondition[] = []
  try {
    const baseDir = path.join(tmp, 'base', name)
    // A sandboxed run builds and tests these copies, so they hold the whole tree as git has it,
    // base and head alike (sandbox-qa.md section 1, neat#2375).
    const full = { full: a.sandbox, ...(a.deps.fullCopyMaxBytes !== undefined ? { maxBytes: a.deps.fullCopyMaxBytes } : {}) }
    const linksLeftOut: string[] = []
    let tooLarge: string | null = null
    const copy = async (sha: string, dir: string): Promise<void> => {
      try {
        markWrittenFromTree(dir)
        const r = await materializeRef(repoRoot, sha, subdir, dir, full)
        markWrittenFromTree(dir, r.linksLeftOut, r.leftOut)
        linksLeftOut.push(...r.linksLeftOut)
      } catch (e) {
        if (!(e instanceof CopyTooLargeError)) throw e
        tooLarge = e.message
      }
    }
    await copy(baseSha, baseDir)
    let headDir = path.resolve(cwd)
    if (headSha) {
      headDir = path.join(tmp, 'head', name)
      await copy(headSha, headDir)
    }
    const headConditions = await refHeadConditions(repoRoot, headSha, tmp)
    const defaultBranch = await refDefaultBranch(repoRoot, subdir, baseSha, path.join(tmp, 'default'), a.deps.env ?? process.env)
    let providers = await a.providersFor(baseDir, headDir, headConditions, defaultBranch)
    if (tooLarge !== null) {
      // Nothing is judged on a partial copy: every condition is unknown with capacity, the repo's size.
      const why = tooLarge
      providers = providers.map((p) => ({ ...p, last: undefined, run: async () => ({ name: p.name, status: 'unknown' as const, reason: 'capacity' as const, detail: why }) }))
    } else if (linksLeftOut.length > 0) {
      // One link on both sides is one link. A check on the working tree has said it of its own copy already.
      const note = linksNote([...new Set(linksLeftOut)])!
      providers = providers.map((p) => ({ ...p, run: async (ctx) => { const r = await p.run(ctx); return r.detail.includes(note) ? r : { ...r, detail: `${r.detail}; ${note}` } } }))
    }
    verdict = await silenced(() =>
      a.gate({
        baseDir,
        headDir,
        headHoldsBase: () => holdsCommit(repoRoot, headSha ?? 'HEAD', baseSha),
        gate: a.gateInput,
        providers,
        onEvaluated: (e) => void (evaluated = e),
        ...(a.deps.observed ? { observedInto: (ids: string[]) => a.deps.observed!(ids, cwd) } : {}),
        ...(a.deadline !== undefined ? { deadline: a.deadline } : {}),
      }),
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
  verdict = withCoverage(verdict, err)
  // The build and extraction read the tree during the run, so a tree that moved meanwhile was
  // tested as something other than the subject read before it. Then the run records no subject,
  // which fails closed: no verdict for that commit and digest.
  if (subject) {
    const after = await (a.deps.readSubject ?? readSubject)(repoRoot).catch(() => null)
    if (!after || after.commit !== subject.commit || after.subjectDigest !== subject.subjectDigest) {
      err('neat gate: the working tree changed during the run, so the run is not recorded against it\n')
      subject = undefined
    }
  }
  // The verdict's own list: non-required providers and an advisory blast radius (ADR-325).
  const advisory = verdict.advisory ?? []
  const run: GateRun = {
    verdict,
    baseSha,
    ...(headSha ? { headSha } : {}),
    computedAt: (a.deps.now ?? (() => new Date()))().toISOString(),
    ...gateEvidence(evaluated),
    ...(testsSource ? { testsSource } : {}),
    ...(reconRunId ? { reconRunId } : {}),
    ...(subject ? { subject } : {}),
    ...(advisory.length > 0 ? { advisory } : {}),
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

/**
 * The default branch's policy files, copied into `outDir`, or undefined when base is that branch's commit or the caller
 * says base is the default branch (formal-proofs.md section 1). `NEAT_GATE_DEFAULT_BRANCH` names it when the repository
 * has no name for it, as in a Recon worker's checkout.
 */
async function refDefaultBranch(repoRoot: string, subdir: string, baseSha: string, outDir: string, env: NodeJS.ProcessEnv): Promise<DefaultBranch | undefined> {
  const named = env.NEAT_GATE_DEFAULT_BRANCH
  if (named === undefined && env.NEAT_GATE_SUITE_FROM === 'base') return undefined
  return defaultBranchFrom(repoRoot, subdir, named === undefined ? DEFAULT_BRANCHES : [named], outDir, baseSha)
}

/**
 * The same for the checkout form. `NEAT_GATE_DEFAULT_BRANCH` may be a directory. Without it, base is taken for the
 * default branch unless the GitHub event or `NEAT_GATE_SUITE_FROM` says it may not be.
 */
async function checkoutDefaultBranch(baseDir: string, outDir: string, cwd: string, env: NodeJS.ProcessEnv): Promise<DefaultBranch | undefined> {
  const named = env.NEAT_GATE_DEFAULT_BRANCH
  if (named !== undefined && (await isDir(path.resolve(cwd, named)))) return { dir: path.resolve(cwd, named) }
  const other = named === undefined ? await eventDefaultBranch(env) : undefined
  if (named === undefined && other === undefined && (env.NEAT_GATE_SUITE_FROM ?? 'base') === 'base') return undefined
  const root = await gitRootAbove(baseDir)
  if (!root) return { why: NO_DEFAULT_BRANCH }
  const refs = named !== undefined ? [named] : other !== undefined ? [`origin/${other}`, other] : DEFAULT_BRANCHES
  return defaultBranchFrom(root, path.relative(root, baseDir), refs, outDir)
}

const NO_DEFAULT_BRANCH = "NEAT can't find that branch here"

async function defaultBranchFrom(repoRoot: string, subdir: string, refs: readonly string[], outDir: string, baseSha?: string): Promise<DefaultBranch | undefined> {
  const ref = await firstResolving(repoRoot, refs)
  if (ref === null) return { why: NO_DEFAULT_BRANCH }
  const sha = await resolveRevision(repoRoot, ref)
  if (sha === baseSha) return undefined
  const only = [POLICY_FILE_NAME, NEAT_JSON_PATH]
  const copy = async (opts: { only?: string[] }): Promise<void> => {
    markWrittenFromTree(outDir)
    // Whole files: one left out for its size would read as no policies.
    const r = await materializeRef(repoRoot, sha, subdir, outDir, { ...opts, full: true })
    markWrittenFromTree(outDir, r.linksLeftOut, r.leftOut)
  }
  try {
    await copy({ only })
    // A policy file that is a link needs what it points at, and an `openapi` rule may need its spec, so then the
    // whole tree is copied.
    const links = await Promise.all(only.map((f) => fs.lstat(path.join(outDir, f)).then((s) => s.isSymbolicLink(), () => false)))
    const read = await readBasePolicies(outDir)
    if (links.includes(true) || (read.ok && read.policies.some((p) => p.rule.type === 'openapi'))) {
      await fs.rm(outDir, { recursive: true, force: true })
      await copy({})
    }
    return { dir: outDir }
  } catch {
    return { why: "its files can't be opened" }
  }
}

/** The default branch's name when a GitHub event says the pull request goes into another branch. */
async function eventDefaultBranch(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!env.GITHUB_EVENT_PATH) return undefined
  try {
    const event = JSON.parse(await fs.readFile(env.GITHUB_EVENT_PATH, 'utf8')) as { pull_request?: { base?: { ref?: unknown } }; repository?: { default_branch?: unknown } } | null
    const into = event?.pull_request?.base?.ref
    const main = event?.repository?.default_branch
    return typeof into === 'string' && typeof main === 'string' && into !== main ? main : undefined
  } catch {
    return undefined
  }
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
  const untested = gateUntested(v)
  // The wire name stays `security`; what a person reads says what it measures (ADR-291).
  const label = (name: string): string => (name === 'security' ? `security (${SECURITY_SCOPE})` : name)
  const width = Math.max(...v.conditions.map((c) => label(c.name).length))
  const lines = [
    `${bold('neat gate')} ${dim(`base ${(run.baseSha ?? "").slice(0, 7)} (${baseLabel}), head ${headLabel}`)}`,
    '',
    ...(untested ? [`  ${amber(untested)}`, ''] : []),
    ...v.conditions.map((c) => `  ${STATUS_COLOR[c.status](c.status.padEnd(7))} ${label(c.name).padEnd(width)}  ${dim(c.detail)}${blastRadiusWarns(v, c) ? amber(` ${BLAST_RADIUS_WARNS_TEXT}`) : ''}`),
    '',
  ]
  if (v.findings.length > 0) lines.push(`  ${v.findings.length} finding(s). --json lists them.`, '')
  const note = coverageNote(v.coverage)
  if (note) lines.push(`  ${amber(note)}`, '')
  const notPassing = blockingConditions(v).filter((c) => c.status !== 'pass').length
  lines.push(v.passed ? (untested ? amber(`passed what NEAT tested. ${untested}.`) : green('passed.')) : red(`did not pass: ${notPassing} condition(s) not passing.`), '')
  return lines.join('\n')
}

// The scan guard's coverage on the verdict (coverage.ts), when a guard ran, with a note
// on stderr when it is incomplete. Partial coverage is a note for every condition but
// one (ADR-282 decision 3): when the time budget ran out at all, a passing `security`
// is unknown instead, so a tiny budget can't pass it on what wasn't read (ruled by
// Deniz 2026-12-01). A security fail stands: what was read found it.
const SECURITY_CUT_DETAIL = 'the time budget ran out before NEAT finished reading the code and dependencies'
function withCoverage(verdict: NoRegressionGateVerdict, err: (s: string) => void): NoRegressionGateVerdict {
  const coverage = scanCoverage()
  if (!coverage) return verdict
  // Keep any notes the verdict already carries (unlinked workspace imports, ADR-291).
  if (verdict.coverage?.notes?.length) coverage.notes = [...(coverage.notes ?? []), ...verdict.coverage.notes]
  const note = coverageNote(coverage)
  if (note) err(`neat gate: ${note}\n`)
  if (!coverage.budget) return { ...verdict, coverage }
  let changed = false
  const conditions = verdict.conditions.map((c) => {
    if (c.name !== 'security' || c.status !== 'pass') return c
    changed = true
    return { ...c, status: 'unknown' as const, detail: SECURITY_CUT_DETAIL }
  })
  return changed ? { ...verdict, conditions, passed: false, coverage } : { ...verdict, coverage }
}
