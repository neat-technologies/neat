import { minimatch } from 'minimatch'
import { isImageReference } from '../compose-plan.js'
import type { CiFiles, CiJobPlan, CiMatrixChoice, CiPackageManager, CiPathFilter, CiRead, CiRuntime, CiRuntimeName, CiService, CiStep, CiSuite, CiTool, CiUnread, CiUnreadWhy } from './plan.js'
import { condition, resolveText, WORKSPACE, type Scope } from './expressions.js'
import { blocker, bySuite, classify, ignoresFailure, installsOnly, limitedTo, splitScript, suiteOf, suiteRank, usesGitHistory, usesRunnerVariable, type Unit } from './shell.js'
import { isRec, own, parseCiYaml, scalarText, type Rec } from './yaml.js'

// The GitHub Actions reader (sandbox-qa.md section 3, ADR-326). Pure: it is given the workflow
// files' text and returns the jobs that test the repo, each with its steps in order, and what it
// couldn't read. It never runs an action, never uses a secret, and never fills in a value the
// file doesn't spell out.

export const GITHUB_WORKFLOWS_DIR = '.github/workflows'

export interface ReadOptions {
  /** The branch a push has to reach. The usual names when the caller doesn't know it. */
  defaultBranch?: string
}

const USUAL_DEFAULTS = ['main', 'master', 'develop', 'development', 'dev', 'trunk', 'canary', 'next']
const RELEASE_BRANCH = /^(?:releases?|hotfix|stable|v?\d|v\*|gh-)/i
const MAX_ENTRIES = 64
const MAX_STEPS = 100
const MAX_SCRIPT = 8 * 1024
/** A job's, a step's or a runner's name, and any other one-line value. */
const MAX_LABEL = 1024
const MAX_JOB_ID = 200
const MAX_AXES = 20
const MAX_INCLUDES = 256
const MAX_MATRIX = 32 * 1024
/**
 * What the reader does for one checkout, in characters of script looked at, with a flat charge
 * for each step, each command and each value in scope. YAML aliases and a matrix make a small file say a lot,
 * and this runs outside the sandbox.
 */
const MAX_WORK = 2_000_000
const STEP_WORK = 200
/** Each command of a script is matched against every kind there is, which costs more than its length says. */
const COMMAND_WORK = 150
const VALUE_WORK = 20

interface Work {
  left: number
}
/** Takes from what is left. False once it is gone. */
const spend = (work: Work, n: number): boolean => (work.left -= n) >= 0

export function readGithubActions(files: CiFiles, opts: ReadOptions = {}): CiRead {
  const jobs: Array<CiJobPlan & { order: number; penalty: number }> = []
  const unread: CiUnread[] = []
  const work: Work = { left: MAX_WORK }
  if (files.truncated) unread.push({ file: GITHUB_WORKFLOWS_DIR, why: 'too-many-files' })
  for (const { path: file, text, why } of files.workflows) {
    if (text === null) {
      unread.push({ file, why: why ?? 'unreadable-file' })
      continue
    }
    const doc = parseCiYaml(text)
    if (!isRec(doc)) {
      unread.push({ file, why: 'bad-yaml' })
      continue
    }
    const trigger = readTrigger(own(doc, 'on'), opts.defaultBranch)
    const wanted = own(doc, 'jobs')
    if (trigger === 'privileged') {
      const tests = isRec(wanted) && Object.entries(wanted).some(([job, raw]) => namesMainTests(job, raw))
      unread.push({ file, why: 'privileged-trigger', ...(tests ? { tests: true as const } : {}) })
      continue
    }
    if (!trigger || !isRec(wanted)) continue
    for (const [job, raw] of Object.entries(wanted)) {
      if (!isRec(raw)) continue
      if (job.length > MAX_JOB_ID) {
        unread.push({ file, why: 'too-much', tests: true })
        continue
      }
      const read = readJob({ file, job, raw, workflow: doc, trigger, files, work })
      if ('why' in read) unread.push({ file, job, why: read.why, ...(read.why !== 'deploy-step' && namesMainTests(job, raw) ? { tests: true as const } : {}) })
      else {
        unread.push(...read.lost)
        if (read.plan) jobs.push({ ...read.plan, order: jobs.length, penalty: penaltyOf(read.plan) })
      }
    }
  }
  jobs.sort((a, b) => suiteGroup(a.suite) - suiteGroup(b.suite) || a.penalty - b.penalty || a.order - b.order)
  return { found: files.workflows.length > 0, jobs: jobs.map(({ order: _order, penalty: _penalty, ...j }) => j), unread }
}

interface Trigger {
  event: Scope['eventName']
  paths: CiPathFilter
}

/** What starts the workflow, when a pull request or a push to the default branch does. */
function readTrigger(on: unknown, defaultBranch: string | undefined): Trigger | 'privileged' | null {
  const events: Rec = {}
  if (typeof on === 'string') events[on] = null
  else if (Array.isArray(on)) for (const e of on) typeof e === 'string' && (events[e] = null)
  else if (isRec(on)) for (const [k, v] of Object.entries(on)) events[k] = v
  if ('pull_request_target' in events) return 'privileged'
  const list = (v: unknown): string[] | null => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null)
  const branches = defaultBranch ? [defaultBranch] : USUAL_DEFAULTS
  const reaches = (e: Rec, event: string): boolean => {
    const only = list(own(e, 'branches'))
    const not = list(own(e, 'branches-ignore'))
    if (!only && !not) return true
    // A repo's default branch can have any name. A pull request workflow kept to branches that
    // aren't all for releases runs on it, whatever it is called.
    if (event === 'pull_request' && !defaultBranch && only?.some((b) => !b.startsWith('!') && !RELEASE_BRANCH.test(b))) return true
    return branches.some((b) => (only ? filterMatches(only, b) : true) && !(not && filterMatches(not, b)))
  }
  for (const event of ['pull_request', 'push'] as const) {
    if (!(event in events)) continue
    const e = isRec(events[event]) ? (events[event] as Rec) : {}
    if (event === 'push' && !own(e, 'branches') && !own(e, 'branches-ignore') && (own(e, 'tags') || own(e, 'tags-ignore'))) continue
    const types = list(own(e, 'types'))
    if (event === 'pull_request' && types && !types.some((t) => t === 'opened' || t === 'synchronize' || t === 'reopened')) continue
    if (!reaches(e, event)) continue
    return { event, paths: { include: list(own(e, 'paths')), ignore: list(own(e, 'paths-ignore')) } }
  }
  return null
}

const MAX_PATTERNS = 200
const MAX_PATH = 1024
/** A matcher tries every way to split a name among a pattern's stars, so a pattern with many is left out. Real ones have two or three. */
const slowPattern = (p: string): boolean => /[{}()]/.test(p) || p.split('/').some((s) => (s.match(/\*+/g)?.length ?? 0) > 3) || p.split('/').filter((s) => s === '**').length > 3

/** GitHub's filter patterns, in order, a leading `!` taking back an earlier match. */
export function filterMatches(patterns: readonly string[], value: string): boolean {
  let on = false
  if (value.length > MAX_PATH) return false
  for (const p of patterns.slice(0, MAX_PATTERNS)) {
    if (p.length > 300 || slowPattern(p)) continue
    const not = p.startsWith('!')
    if (minimatch(value, not ? p.slice(1) : p, { dot: true, nonegate: true, nocomment: true, noext: true })) on = !not
  }
  return on
}

/** Whether CI would start the job for a change to these files. */
export function pathsReach(filter: CiPathFilter, changed: readonly string[]): boolean {
  if (changed.length === 0) return true
  if (filter.include) return changed.some((c) => filterMatches(filter.include!, c))
  if (filter.ignore) return changed.some((c) => !filterMatches(filter.ignore!, c))
  return true
}

interface JobInput {
  file: string
  job: string
  raw: Rec
  workflow: Rec
  trigger: Trigger
  files: CiFiles
  work: Work
}

const DEPLOY_JOB = /(?:^|[^a-z])(?:deploy\w*|publish\w*|release|releases)(?:[^a-z]|$)/i

function readJob(input: JobInput): { why: CiUnreadWhy } | { plan: CiJobPlan | null; lost: CiUnread[] } {
  const { raw, job } = input
  if (own(raw, 'uses') !== undefined) return { why: 'reusable-workflow' }
  const title = `${job} ${label(own(raw, 'name'))}`
  if (DEPLOY_JOB.test(title)) return { why: 'deploy-step' }
  const entries = matrixEntries(own(raw, 'strategy'))
  if (!entries) return { why: 'dynamic-matrix' }
  if (entries === 'too-much') return { why: entries }
  let best: { plan: CiJobPlan | null; lost: CiUnread[] } | null = null
  let refused: CiUnreadWhy | null = null
  const tests = new Set<string>()
  for (const entry of entries) {
    const read = readEntry(input, entry, entries.length)
    if ('why' in read) {
      // Entries nobody looked at could test something else.
      if (read.why === 'too-much') return read
      refused ??= read.why
      continue
    }
    const better = !best || (read.plan && (!best.plan || suiteGroup(read.plan.suite) < suiteGroup(best.plan.suite)))
    if (better) best = read
    if (read.plan) tests.add(JSON.stringify(testsOf(read.plan)))
  }
  if (best?.plan?.matrix) best.plan.matrix.same = tests.size === 1
  return best ?? { why: refused ?? 'not-linux' }
}

/** What a job's tests are: their commands and where they run. */
export const testsOf = (plan: CiJobPlan): string[] => plan.steps.filter((s) => s.kind === 'test').map((s) => `${s.cwd}\n${s.script}`)

/** Every entry of a literal matrix, the axes' first values first. One empty entry with no matrix. */
function matrixEntries(strategy: unknown): Rec[] | 'too-much' | null {
  if (!isRec(strategy)) return strategy === undefined || strategy === null ? [{}] : null
  const matrix = own(strategy, 'matrix')
  if (matrix === undefined || matrix === null) return [{}]
  if (!isRec(matrix)) return null
  const listed = [own(matrix, 'include'), own(matrix, 'exclude')]
  if (Object.keys(matrix).length > MAX_AXES || listed.some((l) => Array.isArray(l) && l.length > MAX_INCLUDES) || JSON.stringify(matrix).length > MAX_MATRIX) return 'too-much'
  let entries: Rec[] = [{}]
  let axes = 0
  for (const [axis, values] of Object.entries(matrix)) {
    if (axis === 'include' || axis === 'exclude') continue
    if (!Array.isArray(values)) return null
    axes++
    const next: Rec[] = []
    for (const e of entries) for (const v of values) if (next.length < MAX_ENTRIES) next.push({ ...e, [axis]: v })
    entries = next
  }
  const matches = (e: Rec, pattern: Rec): boolean => Object.entries(pattern).every(([k, v]) => JSON.stringify(own(e, k)) === JSON.stringify(v))
  const exclude = own(matrix, 'exclude')
  if (exclude !== undefined && exclude !== null) {
    if (!Array.isArray(exclude)) return null
    entries = entries.filter((e) => !exclude.some((x) => isRec(x) && matches(e, x)))
  }
  const include = own(matrix, 'include')
  if (include !== undefined && include !== null) {
    if (!Array.isArray(include)) return null
    if (axes === 0) entries = []
    const original = entries.map((e) => ({ ...e }))
    for (const inc of include) {
      if (!isRec(inc)) return null
      // An include joins the entries it doesn't contradict; otherwise it is one of its own.
      const joins = original.map((e, i) => (Object.entries(inc).every(([k, v]) => own(e, k) === undefined || JSON.stringify(own(e, k)) === JSON.stringify(v)) && Object.keys(inc).some((k) => own(e, k) !== undefined) ? i : -1)).filter((i) => i >= 0)
      if (joins.length > 0) for (const i of joins) entries[i] = { ...entries[i], ...inc }
      else if (entries.length < MAX_ENTRIES) entries.push({ ...inc })
    }
  }
  return entries.length > 0 ? entries : null
}

type EnvRead = { env: Record<string, string>; dropped: Map<string, boolean> }

/** `env:` at one level over the levels above it: literals kept, the rest dropped by name. */
function readEnv(raw: unknown, over: EnvRead, scope: Omit<Scope, 'env' | 'dropped'>): EnvRead {
  const out: EnvRead = { env: { ...over.env }, dropped: new Map(over.dropped) }
  if (raw === undefined || raw === null) return out
  if (!isRec(raw)) return out
  const outer: Scope = { ...scope, env: over.env, dropped: over.dropped }
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue
    const text = v === null ? '' : scalarText(v)
    const r = text === null ? { ok: false as const, why: 'expression' as const } : resolveText(text, outer)
    if (r.ok && !r.text.includes('\0')) {
      out.env[k] = r.text
      out.dropped.delete(k)
    } else {
      delete out.env[k]
      out.dropped.set(k, !r.ok && r.why === 'secret')
    }
  }
  return out
}

/** A folder CI names, relative to the checkout. Null when it leaves it. */
export function insideCheckout(cwd: string, to: string): string | null {
  let p = to.trim()
  if (p === WORKSPACE || p.startsWith(`${WORKSPACE}/`)) {
    cwd = '.'
    p = p.slice(WORKSPACE.length + 1)
  } else if (/^[/~]/.test(p)) return null
  if (/[\0\n\r$`\\]/.test(p)) return null
  const out = cwd === '.' ? [] : cwd.split('/')
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length === 0) return null
      out.pop()
    } else out.push(part)
  }
  return out.length === 0 ? '.' : out.join('/')
}

interface JobState {
  runtimes: CiRuntime[]
  pm: CiPackageManager | null
  tools: CiTool[]
  steps: Array<CiStep & { at: number; order: number }>
  /** `order` counts commands read so far, so two commands of one step can be told apart. */
  unread: Array<Omit<CiUnread, 'tests'> & { at: number; tests: boolean; order: number }>
}

function readEntry(input: JobInput, entry: Rec, of: number): { why: CiUnreadWhy } | { plan: CiJobPlan | null; lost: CiUnread[] } {
  const { raw, workflow, file, job, trigger, files, work } = input
  const base = { matrix: entry, jobTotal: of, eventName: trigger.event }
  const none: EnvRead = { env: {}, dropped: new Map() }
  const wfEnv = readEnv(own(workflow, 'env'), none, base)
  const jobEnv = readEnv(own(raw, 'env'), wfEnv, base)
  const inScope = Object.values(jobEnv.env).reduce((n, v) => n + VALUE_WORK + v.length, VALUE_WORK * jobEnv.dropped.size)
  if (!spend(work, STEP_WORK + inScope)) return { why: 'too-much' }
  const scope = (e: EnvRead): Scope => ({ ...base, env: e.env, dropped: e.dropped })

  const runs = condition(own(raw, 'if'), scope(wfEnv))
  if (runs === 'no') return { plan: null, lost: [] }
  if (!onLinux(own(raw, 'runs-on'), scope(jobEnv))) return { why: 'not-linux' }

  const jobMayFail = own(raw, 'continue-on-error')
  if (jobMayFail !== undefined && jobMayFail !== null && condition(jobMayFail, scope(jobEnv)) !== 'no') return { why: 'ignored-failure' }

  const st: JobState = { runtimes: [], pm: null, tools: [], steps: [], unread: [] }
  const container = own(raw, 'container')
  if (container !== undefined && container !== null) {
    const named = isRec(container) ? own(container, 'image') : container
    const image = resolveText(scalarText(named) ?? '', scope(jobEnv))
    const official = image.ok ? image.text.match(/^(?:docker\.io\/)?(?:library\/)?(node|python|golang):v?(\d+(?:\.\d+)*)/) : null
    if (official) st.runtimes.push({ name: official[1] === 'golang' ? 'go' : (official[1] as CiRuntimeName), version: official[2]!, file: null })
    else st.unread.push({ file, job, why: 'own-container', at: 0, tests: false, order: 0 })
  }

  const defaults = runDefaults(own(raw, 'defaults')) ?? {}
  const wfDefaults = runDefaults(own(workflow, 'defaults')) ?? {}
  const steps = own(raw, 'steps')
  if (!Array.isArray(steps)) return { plan: null, lost: [] }
  const jobTitle = `${job} ${resolvedOr(own(raw, 'name'), scope(jobEnv))} ${file.split('/').pop()}`

  for (const [i, step] of steps.slice(0, MAX_STEPS).entries()) {
    if (!isRec(step)) continue
    const at = i + 1
    const lose = (why: CiUnreadWhy, tests = false): void => void st.unread.push({ file, job, step: at, why, at, tests, order: st.steps.length })
    const uses = scalarText(own(step, 'uses'))
    const run = scalarText(own(step, 'run'))
    const stepValues = own(step, 'env')
    if (!spend(work, STEP_WORK + Math.min(run?.length ?? 0, MAX_SCRIPT) + inScope + (isRec(stepValues) ? Object.values(stepValues).reduce<number>((n, v) => n + VALUE_WORK + (scalarText(v)?.length ?? 0), 0) : 0))) return { why: 'too-much' }
    const name = resolvedOr(own(step, 'name'), scope(jobEnv))
    // Past the limit nobody looks inside it, so it may hold the tests.
    if (run !== null && run.length > MAX_SCRIPT) {
      lose('script', true)
      continue
    }
    // A browser suite that can't be read says nothing about the unit tests beside it.
    const commands = run === null ? [] : splitUnits(run.replace(/\$\{\{[\s\S]*?\}\}/g, 'x'))
    if (!spend(work, COMMAND_WORK * commands.length)) return { why: 'too-much' }
    const looksLikeTests = commands.some((u) => {
      const k = classify(u.script)
      return k.kind === 'test' && suiteGroup(stepSuite(k.suite, name, name)) === 0
    })
    const cond = condition(own(step, 'if'), scope(jobEnv))
    if (cond === 'no') continue
    if (uses !== null) {
      if (cond === 'unknown' && !harmless(uses)) lose('condition')
      else {
        const why = readAction(uses, isRec(own(step, 'with')) ? (own(step, 'with') as Rec) : {}, scope(jobEnv), st, files)
        if (why === 'other-checkout') return { why }
        if (why) lose(why)
      }
      continue
    }
    if (run === null) continue
    if (cond === 'unknown') {
      lose('condition', looksLikeTests)
      continue
    }
    const mayFail = own(step, 'continue-on-error')
    if (mayFail !== undefined && mayFail !== null && condition(mayFail, scope(jobEnv)) !== 'no') {
      lose('ignored-failure', looksLikeTests)
      continue
    }
    const shell = scalarText(own(step, 'shell')) ?? defaults.shell ?? wfDefaults.shell
    if (shell !== undefined && !/^(?:bash|sh)(?:\s|$)/.test(shell)) {
      lose('shell', looksLikeTests)
      continue
    }
    const stepEnv = readEnv(own(step, 'env'), jobEnv, base)
    // A value of the step's own that isn't literal is the step's to need: nothing stands in for it.
    const ownDropped = isRec(own(step, 'env')) ? Object.keys(own(step, 'env') as Rec).filter((k) => stepEnv.dropped.has(k)) : []
    if (ownDropped.length > 0) {
      lose(stepEnv.dropped.get(ownDropped[0]!) ? 'secret' : 'expression', looksLikeTests)
      continue
    }
    const text = resolveText(run, scope(stepEnv))
    if (!text.ok) {
      lose(text.why, looksLikeTests)
      continue
    }
    if (text.text.length > MAX_SCRIPT || /[\0\x01-\x08\x0b\x0c\x0e-\x1f]/.test(text.text)) {
      lose('script', looksLikeTests)
      continue
    }
    const where = resolveText(scalarText(own(step, 'working-directory')) ?? defaults.cwd ?? wfDefaults.cwd ?? '.', scope(stepEnv))
    const cwd = where.ok ? insideCheckout('.', where.text) : null
    if (cwd === null) {
      lose(where.ok ? 'outside-checkout' : where.why, looksLikeTests)
      continue
    }
    readScript({ text: text.text, cwd, env: stepEnv, pipefail: shell?.startsWith('bash') ?? false, name, words: `${name} ${jobTitle}`, at }, st, lose)
  }

  // The job's best suite, with every test step that isn't a slower kind of its own.
  const tests = st.steps.filter((s) => s.kind === 'test')
  // Tests that all sit in a dot folder are the repo's own tooling's.
  const beside = isBeside(file, job, resolvedOr(own(raw, 'name'), scope(jobEnv))) || (tests.length > 0 && tests.every((t) => /^\.[^/.]/.test(t.cwd)))
  const main = !beside && suiteGroup(suiteOf(jobTitle) ?? 'plain') === 0
  const seen = ({ at: _at, order: _order, tests, ...u }: JobState['unread'][number]): CiUnread => (tests && main ? { ...u, tests: true as const } : u)
  const lost = st.unread.filter((u) => u.tests).map(seen)
  // A job named for the unit tests, with none found in it, holds them in the step that says so.
  if (tests.length === 0 && lost.length === 0 && namesMainTests(job, raw)) {
    const why = st.unread.find((u) => {
      const step = steps[u.at - 1]
      return RUNS_TESTS.test(isRec(step) ? (scalarText(own(step, 'run')) ?? '').slice(0, MAX_SCRIPT) : '')
    })
    if (why) lost.push(seen({ ...why, tests: true }))
  }
  if (tests.length === 0) return { plan: null, lost }
  const suite = tests.map((t) => t.suite!).sort(bySuite)[0]!
  // Integration tests go too when the unit tests beside them would run and they couldn't: CI
  // starts something for them, as a service or in a step before them that wasn't read.
  const services = readServices(own(raw, 'services'), scope(jobEnv))
  const started = (at: number): boolean => services.list.length > 0 || services.lost || st.unread.some((u) => u.at < at && (u.why === 'needs-docker' || u.why === 'local-action' || u.why === 'background-process'))
  const kept = tests.filter((t) => t.suite === suite || (t.suite !== 'e2e' && !(suiteGroup(suite) === 0 && t.suite === 'integration' && started(t.at))))
  for (const t of tests) if (!kept.includes(t)) st.unread.push({ file, job, step: t.at, why: t.suite === 'integration' ? 'needs-service' : 'slower-suite', at: 0, tests: false, order: 0 })
  const end = kept[kept.length - 1]!
  // One command outside the closed list before the tests, and none of the job is used.
  const stranger = st.unread.find((u) => u.why === 'unknown-command' && u.order <= end.order)
  if (stranger) return { plan: null, lost: [seen({ ...stranger, tests: true })] }
  const last = end.at
  const keep = st.steps.filter((s) => (s.kind === 'test' ? kept.includes(s) : s.order < end.order))
  const unread = st.unread.filter((u) => u.why !== 'unknown-command' && (u.at <= last || u.tests)).map(seen)
  if (services.lost) unread.push({ file, job, why: 'service' })
  const matrix: CiMatrixChoice | null = Object.keys(entry).length > 0 ? { entry: flat(entry), of, same: true } : null
  return {
    lost: [],
    plan: {
      system: 'github-actions',
      file,
      job,
      runtimes: st.runtimes,
      packageManager: st.pm,
      tools: st.tools,
      steps: keep.map(({ at: _at, order: _order, ...s }) => s),
      services: services.list,
      matrix,
      paths: trigger.paths,
      conditional: runs === 'unknown',
      suite,
      beside,
      unread,
    },
  }
}

/** A one-line value, cut to a name's length. */
const label = (v: unknown): string => (scalarText(v) ?? '').slice(0, MAX_LABEL)

const resolvedOr = (v: unknown, scope: Scope): string => {
  const text = label(v)
  const r = resolveText(text, scope)
  return r.ok ? r.text : text.replace(/\$\{\{[\s\S]*?\}\}/g, ' ')
}

/** An entry's values as text; one that isn't a scalar is shown by its key alone. */
function flat(entry: Rec): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(entry)) out[k] = scalarText(v) ?? '(…)'
  return out
}

function runDefaults(raw: unknown): { shell?: string; cwd?: string } | null {
  const run = isRec(raw) ? own(raw, 'run') : null
  if (!isRec(run)) return null
  const shell = scalarText(own(run, 'shell'))
  const cwd = scalarText(own(run, 'working-directory'))
  return { ...(shell ? { shell } : {}), ...(cwd ? { cwd } : {}) }
}

/** A runner this can stand in for. A label nobody can place (a self-hosted name) counts as Linux. */
function onLinux(raw: unknown, scope: Scope): boolean {
  const labels = (Array.isArray(raw) ? raw : isRec(raw) ? [own(raw, 'labels'), own(raw, 'group')].flat() : [raw]).map((l) => resolvedOr(l, scope)).join(' ')
  return !/windows|macos|mac-|win-/i.test(labels)
}

/** A test step's suite: its own name when that says unit tests, then its command, then its job's name. */
function stepSuite(command: CiSuite, name: string, words: string): CiSuite {
  if (suiteOf(name) === 'unit') return 'unit'
  return command === 'plain' ? (suiteOf(words) ?? 'plain') : command
}

function splitUnits(run: string): Unit[] {
  const s = splitScript(run)
  return s.ok ? s.units : [{ script: s.whole, prelude: [], cd: [] }]
}

function readScript(
  s: { text: string; cwd: string; env: EnvRead; pipefail: boolean; name: string; words: string; at: number },
  st: JobState,
  lose: (why: CiUnreadWhy, tests?: boolean) => void,
): void {
  const split = splitScript(s.text)
  if (!split.ok) {
    // A script with a loop or a function in it is one command, when it does one kind of thing.
    const kinds = new Set(split.whole.split('\n').map((l) => classify(l.trim())).filter((k) => k.kind !== 'skip' && k.kind !== 'prepare' && !(k.kind === 'unread' && k.why === 'unknown-command')).map((k) => k.kind))
    const tests = kinds.has('test')
    const why = stopper(split.whole, s.env, tests, true)
    if (why) return lose(why, tests)
    if (tests && kinds.size > 1) return lose('script', true)
    const step = { script: split.whole, cwd: s.cwd, env: s.env.env, pipefail: s.pipefail, at: s.at, order: st.steps.length }
    if (tests) {
      const suite = split.whole.split('\n').map((l) => classify(l.trim())).flatMap((k) => (k.kind === 'test' ? [k.suite] : [])).sort(bySuite)[0]!
      st.steps.push({ ...step, kind: 'test', suite: stepSuite(suite, s.name, s.words) })
    } else lose('unknown-command')
    return
  }
  for (const u of split.units) {
    const kind = classify(u.script)
    if (kind.kind === 'skip') continue
    const tests = kind.kind === 'test'
    if (kind.kind === 'unread' && kind.why !== 'unknown-command') {
      lose(kind.why, kind.why === 'other-runtime')
      continue
    }
    const why = stopper([...u.prelude, u.script].join('\n'), s.env, tests)
    if (why) {
      lose(why, tests)
      continue
    }
    let cwd: string | null = s.cwd
    for (const to of u.cd) cwd = cwd === null ? null : insideCheckout(cwd, to)
    if (cwd === null) {
      lose('outside-checkout', tests)
      continue
    }
    // The root step that makes pnpm and Yarn available is the image's own (section 3).
    if (/^corepack\s+enable(?:\s+(?:pnpm|yarn|npm))*$/.test(u.script)) continue
    const script = [...u.prelude, u.script].join('\n')
    // An install has the network, so it is that and nothing else.
    if (kind.kind === 'unread' || (kind.kind === 'install' && !installsOnly(script))) {
      lose('unknown-command')
      continue
    }
    const step = { script, cwd, env: s.env.env, pipefail: s.pipefail, at: s.at, order: st.steps.length }
    if (tests) st.steps.push({ ...step, kind: 'test', suite: stepSuite(kind.suite, s.name, s.words) })
    else st.steps.push({ ...step, kind: kind.kind })
  }
}

/** What stops a command, whatever it does, or null. */
function stopper(script: string, env: EnvRead, tests: boolean, whole = false): CiUnreadWhy | null {
  const blocked = blocker(script)
  if (blocked) return blocked
  if (usesRunnerVariable(script)) return 'runner-variable'
  if (env.dropped.size > 0) {
    const used = [...script.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => env.dropped.get(m[1]!)).filter((secret) => secret !== undefined)
    if (used.length > 0) return used.includes(true) ? 'secret' : 'expression'
  }
  if (tests && usesGitHistory(script)) return 'git-history'
  if (tests && ignoresFailure(script, whole)) return 'ignored-failure'
  return null
}

/** Actions that change nothing the tests see. */
const HARMLESS = /^(?:actions\/(?:cache(?:\/(?:restore|save))?|upload-artifact|github-script|labeler)|codecov\/codecov-action|step-security\/harden-runner|dorny\/(?:paths-filter|test-reporter)|styfle\/cancel-workflow-action|docker\/(?:setup-buildx-action|setup-qemu-action)|ilammy\/setup-nasm|jlumbroso\/free-disk-space|mishushakov\/llm-action)$/

const actionName = (uses: string): string => uses.split('@')[0]!.trim().toLowerCase()
const harmless = (uses: string): boolean => HARMLESS.test(actionName(uses))

/** The short list of set-up actions this knows. Any other is unread, and none is ever run. */
function readAction(uses: string, input: Rec, scope: Scope, st: JobState, files: CiFiles): CiUnreadWhy | null {
  if (uses.startsWith('./')) return 'local-action'
  if (harmless(uses)) return null
  const given = (key: string): { value: string | null; unread: CiUnreadWhy | null } => {
    const raw = scalarText(own(input, key))
    if (raw === null) return { value: null, unread: null }
    const r = resolveText(raw, scope)
    return r.ok ? { value: r.text.trim() || null, unread: null } : { value: null, unread: r.why }
  }
  const runtime = (name: CiRuntimeName, versionKey: string, fileKey: string): CiUnreadWhy | null => {
    const v = given(versionKey)
    const f = given(fileKey)
    let version = v.value?.split('\n')[0]!.trim() ?? null
    let file: string | null = null
    if (version === null && f.value !== null) {
      file = insideCheckout('.', f.value)
      const text = file === null ? null : files.read(file)
      version = file !== null && text !== null ? versionFrom(name, file, text) : null
    }
    st.runtimes.push({ name, version, file: version === null ? null : file })
    return v.unread ?? f.unread ?? (version === null && (v.value ?? f.value) !== null ? 'version' : null)
  }
  switch (actionName(uses)) {
    case 'actions/checkout': {
      const repo = given('repository')
      const where = given('path')
      const root = where.value === null ? '.' : insideCheckout('.', where.value)
      // A second checkout beside the first is not the repo; the first one somewhere else moves it.
      if (repo.value !== null || repo.unread) return 'other-checkout'
      return root === '.' && !where.unread ? null : 'other-checkout'
    }
    case 'actions/setup-node':
      return runtime('node', 'node-version', 'node-version-file')
    case 'actions/setup-python':
      return runtime('python', 'python-version', 'python-version-file')
    case 'actions/setup-go':
      return runtime('go', 'go-version', 'go-version-file')
    case 'pnpm/action-setup': {
      const v = given('version')
      st.pm = { name: 'pnpm', version: v.value }
      const install = own(input, 'run_install')
      if (install !== undefined && install !== null && install !== false && install !== 'false') st.steps.push({ kind: 'install', script: 'pnpm install', cwd: '.', env: {}, pipefail: false, at: st.steps.length, order: st.steps.length })
      return v.unread
    }
    case 'astral-sh/setup-uv': {
      const v = given('version')
      const py = given('python-version')
      st.tools.push({ name: 'uv', version: v.value })
      if (py.value !== null) st.runtimes.push({ name: 'python', version: py.value, file: null })
      return py.unread
    }
    case 'snok/install-poetry':
    case 'abatilo/actions-poetry': {
      const v = given(actionName(uses) === 'snok/install-poetry' ? 'version' : 'poetry-version')
      st.tools.push({ name: 'poetry', version: v.value })
      return v.unread
    }
    case 'oven-sh/setup-bun':
    case 'actions/setup-java':
    case 'ruby/setup-ruby':
    case 'shivammathur/setup-php':
    case 'actions/setup-dotnet':
    case 'dtolnay/rust-toolchain':
    case 'actions-rs/toolchain':
    case 'denoland/setup-deno':
      return 'other-runtime'
    default:
      return 'third-party-action'
  }
}

/** The version a version file names, as the set-up actions read it. */
export function versionFrom(name: CiRuntimeName, file: string, text: string): string | null {
  const leaf = file.split('/').pop()!
  if (leaf === 'package.json') {
    if (name !== 'node') return null
    try {
      const pkg = JSON.parse(text) as unknown
      if (!isRec(pkg)) return null
      const volta = own(pkg, 'volta')
      const dev = own(pkg, 'devEngines')
      const runtime = isRec(dev) ? own(dev, 'runtime') : null
      const engines = own(pkg, 'engines')
      return (
        (isRec(volta) ? scalarText(own(volta, 'node')) : null) ??
        (isRec(runtime) && own(runtime, 'name') === 'node' ? scalarText(own(runtime, 'version')) : null) ??
        (isRec(engines) ? scalarText(own(engines, 'node')) : null)
      )
    } catch {
      return null
    }
  }
  if (leaf === 'go.mod' || leaf === 'go.work') return text.match(/^go\s+(\d+\.\d+(?:\.\d+)?)/m)?.[1] ?? null
  if (leaf === 'pyproject.toml') return text.match(/^requires-python\s*=\s*["']([^"']+)["']/m)?.[1] ?? null
  if (leaf === '.tool-versions') {
    const key = { node: 'node(?:js)?', python: 'python', go: 'go(?:lang)?' }[name]
    return text.match(new RegExp(`^${key}[ \\t]+(\\S+)`, 'm'))?.[1] ?? null
  }
  const line = text.split('\n').map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('#'))
  return line && line.length <= 40 ? line : null
}

/** The job's services, each with a literal image, and whether one couldn't be read in full. */
function readServices(raw: unknown, scope: Scope): { list: CiService[]; lost: boolean } {
  const list: CiService[] = []
  let lost = false
  if (raw === undefined || raw === null) return { list, lost }
  if (!isRec(raw)) return { list, lost: true }
  for (const [name, s] of Object.entries(raw).slice(0, 20)) {
    const image = resolveText(scalarText(isRec(s) ? own(s, 'image') : s) ?? '', scope)
    if (!/^[A-Za-z0-9_][\w-]{0,62}$/.test(name) || !image.ok || !isImageReference(image.text)) {
      lost = true
      continue
    }
    const r = isRec(s) ? s : {}
    const env = readEnv(own(r, 'env'), { env: {}, dropped: new Map() }, { matrix: scope.matrix, eventName: scope.eventName })
    // `env` in a service sees the job's own values only through expressions, which stay unread here.
    if (env.dropped.size > 0 || own(r, 'credentials') !== undefined) lost = true
    const ports = own(r, 'ports')
    list.push({
      name,
      image: image.text,
      env: env.env,
      ports: Array.isArray(ports) ? ports.map((p) => resolvedOr(p, scope)).filter((p) => /^(?:[\d.]+:)?\d{1,5}(?::\d{1,5})?(?:\/(?:tcp|udp))?$/.test(p)) : [],
      health: readHealth(resolvedOr(own(r, 'options'), scope)),
    })
  }
  return { list, lost }
}

/** The health check in a service's `options`, which are `docker create` flags. */
function readHealth(options: string): CiService['health'] {
  const flag = (name: string): string | undefined => {
    const m = options.match(new RegExp(`--health-${name}(?:=|\\s+)(?:"((?:\\\\.|[^"\\\\])*)"|'([^']*)'|(\\S+))`))
    return m ? (m[1] ?? m[2] ?? m[3]) : undefined
  }
  const command = flag('cmd')
  if (command === undefined) return null
  const [interval, timeout, retries] = [flag('interval'), flag('timeout'), flag('retries')]
  return { command, ...(interval ? { interval } : {}), ...(timeout ? { timeout } : {}), ...(retries && /^\d+$/.test(retries) ? { retries: Number(retries) } : {}) }
}

/** Unit tests, and tests nobody named a kind for, are one group: a job rarely says which it is. */
export const suiteGroup = (s: CiSuite): number => (s === 'unit' ? 0 : suiteRank(s) - 1)

const MAIN_TESTS = /(?:^|[^a-z])(?:tests?|unit\w*|specs?)(?:[^a-z]|$)/i
/** Words that say a job tests something beside the app, whatever else its names say. */
const BESIDE = /(?:^|[^a-z])(?:docs?|documentation|helm|charts?|migrations?|bench\w*|canary|compat\w*|upgrade|examples?|templates?|nightly|tooling|devtools|sdks?|flaky)(?:[^a-z]|$)/i
/** Words that say it only when nothing beside them says tests ("lint-and-test"). */
const BESIDE_ALONE = /(?:^|[^a-z])(?:lint\w*|types?|scripts?|workflows?|docker|images?|cli|generators?|autofix|storybook|dependenc\w*)(?:[^a-z]|$)/i

function isBeside(file: string, job: string, name: string): boolean {
  const words = `${file.split('/').pop()!.replace(/\.ya?ml$/, '')} ${job} ${name}`
  return BESIDE.test(words) || (BESIDE_ALONE.test(words) && !MAIN_TESTS.test(words))
}

/** A script or a container told to run tests by a tool this doesn't know: `vp run test:ci`, `docker compose run app tests`. */
const RUNS_TESTS = /\b(?:run|exec)\b[^\n]*\s(?:tests?|test:(?:ci|unit|all|coverage))(?:\s|$)/m

/** Whether a job nobody could read is, by its names, the repo's own unit tests. */
function namesMainTests(job: string, raw: unknown): boolean {
  const name = isRec(raw) ? label(own(raw, 'name')) : ''
  const words = `${job} ${name}`
  return MAIN_TESTS.test(words) && !BESIDE.test(words) && !BESIDE_ALONE.test(words) && suiteGroup(suiteOf(words) ?? 'plain') === 0
}

function penaltyOf(plan: CiJobPlan): number {
  let n = 0
  if (plan.beside) n += 8
  if (isPart(plan)) n += 4
  if (plan.services.length > 0) n += 2
  if (plan.suite !== 'unit') n += 1
  if (!MAIN_TESTS.test(`${plan.job} ${plan.file.split('/').pop()}`)) n += 1
  return n
}

/** Whether every test step is limited to one folder or package of the repo. */
export function isPart(plan: CiJobPlan): boolean {
  return plan.steps.filter((s) => s.kind === 'test').every((s) => s.cwd !== '.' || limitedTo(s.script) !== null)
}
