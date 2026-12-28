import { SET_BEFORE_DEPLOY_MAX, SET_BEFORE_DEPLOY_NAME, type GateCoverageNote, type GateRanWith, type GateUnknownReason } from '@neat.is/types'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import { withSandboxedApp } from './app.js'
import { composeFileOf } from './compose-run.js'
import { readPlainFile } from './context.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { emptyDatabase } from './empty-database.js'
import { readAddedSettings, readSettings, type AddedSettings } from './example-settings.js'
import { settingsRun, withSettingsRun, type PrintedLine, type Settings, type SettingsRun } from './settings-run.js'
import type { SandboxRoutesEvidence } from './routes-provider.js'
import type { SandboxTestsEvidence } from './tests-provider.js'

// A check's second way: the repo's example settings and an empty database (sandbox-qa.md section 11,
// ADR-327, neat#2485). Tried once every check has answered, and only where there was no answer because
// base got nowhere, or where head lacks a setting the change itself adds.

export interface SecondWayOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
}

/** The checks that boot an app and have a second way. */
const APP_CHECKS: ReadonlySet<string> = new Set(['routes', 'openapi', 'steps'])
/** The repo's own reasons an app didn't come up. */
const NOT_BOOTED: ReadonlySet<GateUnknownReason> = new Set(['service-exited', 'build-failed', 'repo-timeout'])
/** The ways an app stops on its own, as a check's outcome says it. */
const STOPPED: ReadonlySet<unknown> = new Set(['app-exited', 'build-failed', 'migrations-failed'])
/** Docker refused the container, or something killed it: nothing the run itself did. */
const NOT_THE_RUNS: ReadonlySet<number> = new Set([125, 137])
// The longest coverage note the control plane takes (recon-worker.md rule 6).
const NOTE_CHARS = 200

/** Head's app started and called, and something came up only then: not a head that doesn't start. */
const startedOnce = (r: GateProviderResult): boolean => ((r.evidence as Partial<SandboxRoutesEvidence> | undefined)?.unconfirmed ?? []).length > 0
/** Nothing came up on one side or the other, for a reason of the repo's. */
const nowhere = (r: GateProviderResult): boolean => r.status === 'unknown' && r.reason !== undefined && NOT_BOOTED.has(r.reason) && !startedOnce(r)
/** It was base that didn't start, after head did. The reason alone reads as head's. */
const baseDown = (r: GateProviderResult): boolean => r.status === 'unknown' && outcomeOf(r) === 'base-not-bootable'
const notBooted = (r: GateProviderResult): boolean => nowhere(r) && !baseDown(r)

interface Used {
  settings: Settings
  run: SettingsRun
}

/** What the second way found for a check, before `upheld` holds it to the rules every check has. */
interface Answer {
  result: GateProviderResult
  /** What the runs behind `result` were given. Absent when it is an answer from without settings. */
  used?: Used
  /** Said first in the note, in the characters it gets. */
  lead?: (chars: number) => string
  /** Said in place of "ran with ...". */
  ran?: string
  /** A pass that came only once the settings the change adds were there. */
  added?: { names: AddedSettings; base: Settings | null; before: Answer; without: GateProviderResult }
}

export function exampleSettingsWay(options: SecondWayOptions = {}): (p: GateConditionProvider, ctx: GateContext, first: GateProviderResult) => Promise<GateProviderResult | null> {
  return async (p, ctx, first) => {
    const found = p.name === 'tests' ? await testsAgain(p, ctx, first) : APP_CHECKS.has(p.name) && nowhere(first) ? await appAgain(p, ctx, first, options) : null
    if (!found) return null
    const { added } = found
    const fair = (a: Answer): Answer => withoutUserFail(ctx, first, a)
    return upheld(p, ctx, first, fair(added ? { ...found, added: { ...added, before: fair(added.before) } } : found))
  }
}

/**
 * A fail reached here, taken back when NEAT gave head's image another user than it asks for and left
 * base's alone (sandbox-qa.md section 11): the two then didn't run the same way, and it's NEAT's doing.
 */
function withoutUserFail(ctx: GateContext, first: GateProviderResult, a: Answer): Answer {
  const users = usersOf(ctx)
  if (a.result.status !== 'fail' || first.status === 'fail' || !users.get(ctx.headDir) || users.get(ctx.baseDir)) return a
  const why = "NEAT runs this change's image as another user than it asks for, and not base's; that may be why"
  return { ...a, lead: () => why, result: unknown(a.result, 'sandbox-unavailable', why) }
}

/**
 * The one place every second-way answer goes through, whatever the check (sandbox-qa.md section 11). A
 * fail needs base to have passed the same thing the same way. A pass on a setting the change adds needs
 * a second one, and then a real failure without the setting. And an answer says what it ran with.
 */
async function upheld(p: GateConditionProvider, ctx: GateContext, first: GateProviderResult, found: Answer): Promise<GateProviderResult> {
  const { result, used, added } = found
  // A fail the check gave with no settings is today's answer, not one reached here.
  if (result.status === 'fail' && first.status !== 'fail' && used?.run.onBase !== 'passed') {
    const failedToo = used?.run.onBase === 'failed'
    return said({ ...found, result: unknown(result, failedToo ? 'failing-on-base' : 'base-unrun', failedToo ? "it fails on base too with the same settings, so NEAT can't say whether this change broke it" : "base has nothing that passed with the same settings to hold it against, so NEAT can't say whether this change broke it") })
  }
  if (result.status !== 'pass' || !added) return said(found)

  const once = async (forDir: SettingsRun['forDir']): Promise<{ r: GateProviderResult; did: Did }> => {
    const run = newRun(ctx, forDir, { alone: true })
    const r = await checkWith(p, ctx, run)
    return { r, did: didOf(r, run, ctx.headDir) }
  }
  const again = await once(used!.run.forDir)
  if (again.did !== 'works') return said(stillFailing(added.before, added.names, 'it passed once and not a second time'))
  const without = await once((dir) => (dir === ctx.headDir ? added.base : used!.run.forDir(dir)))
  // An app has to stop the way it did before: anything else is another problem.
  if (without.did === 'broken' && (without.r.status === 'fail' || outcomeOf(without.r) === outcomeOf(added.without))) {
    // The pass is only as good as its warning, so one that can't carry it is not given.
    const names = added.names.added
    const odd = names.filter((n) => !SET_BEFORE_DEPLOY_NAME.test(n))
    // The limit is NEAT's, so the reason is too. The note says why: a hosted run doesn't keep the detail.
    const cannot = (why: string, lead: Answer['lead']): GateProviderResult => said({ ...found, lead, result: unknown(result, 'sandbox-unavailable', `it passes only with settings this change adds, and ${why}`) })
    if (odd.length > 0) {
      const one = odd.length === 1
      return cannot(`NEAT can't list ${one ? 'the name' : 'the names'} ${code(odd)}: a name needs capitals, digits and underscores, and at most 64 characters`, (chars) => fitted(odd, (list) => `passes with ${list} set, but NEAT can't list ${one ? 'that name' : 'those names'}`, chars))
    }
    if (names.length > SET_BEFORE_DEPLOY_MAX) return cannot(`NEAT can list only ${SET_BEFORE_DEPLOY_MAX} of them, not ${names.length}`, () => `passes with ${names.length} new settings, but NEAT can list only ${SET_BEFORE_DEPLOY_MAX}`)
    return { ...said(found), setBeforeDeploy: names }
  }
  const passed = `with ${code(added.names.added)}, which this change adds to its example settings, it passed twice`
  const before = added.before.result
  const ends = (how: (list: string) => string, result: GateProviderResult): GateProviderResult => said({ result, used, lead: (chars) => fitted(added.names.added, how, chars) })
  if (without.did === 'works') return ends((list) => `it passed with ${list} and without, so that made no difference`, unknown(before, 'quarantined', `${passed}, and without it once more it passed too, so NEAT can't say what made it pass`))
  const why = without.r.status === 'unknown' ? without.r.reason : undefined
  return ends((list) => `it passed with ${list}, and a run without gave no answer`, unknown(before, why ?? 'sandbox-unavailable', `${passed}, and a last run without it gave no answer, so NEAT can't say whether the setting is what it needed`))
}

type Did = 'works' | 'broken' | 'no answer'
const CAME: Record<Did, string> = { works: 'it passed', broken: 'it still did not work', 'no answer': 'that run gave no answer' }
const outcomeOf = (r: GateProviderResult): unknown => (r.evidence as { outcome?: unknown } | undefined)?.outcome

/** What one run of a check showed of `dir`. Broken is only a failure of its own: refused, killed and timed out are no answer. */
function didOf(r: GateProviderResult, run: SettingsRun, dir: string): Did {
  if (r.status === 'pass') return 'works'
  const { exitCode } = (r.evidence ?? {}) as { exitCode?: number | null }
  if (r.status === 'fail') return typeof exitCode === 'number' && NOT_THE_RUNS.has(exitCode) ? 'no answer' : 'broken'
  const killed = NOT_THE_RUNS.has(run.exited.get(dir)?.code ?? 0)
  return APP_CHECKS.has(r.name) && STOPPED.has(outcomeOf(r)) && !startedOnce(r) && !killed ? 'broken' : 'no answer'
}

/** `r`, left without an answer, and why. */
function unknown(r: GateProviderResult, reason: GateUnknownReason, why: string): GateProviderResult {
  const { reason: _reason, judged: _judged, testNeeds: _needs, testRunner: _runner, ...rest } = r
  return { ...rest, status: 'unknown', reason, detail: `${r.detail}; ${why}` } as GateProviderResult
}

const newRun = (ctx: GateContext, forDir: (dir: string) => Settings | null, more: Pick<SettingsRun, 'alone' | 'scopeFrom' | 'onBase' | 'base' | 'baseNotFound'> = {}): SettingsRun => settingsRun({ forDir, baseDir: ctx.baseDir, database: emptyDatabase, otherUser: usersOf(ctx), ...more })
// Base and head start in different runs, and whose user NEAT changed is asked across them.
const users = new WeakMap<GateContext, Map<string, boolean>>()
function usersOf(ctx: GateContext): Map<string, boolean> {
  const known = users.get(ctx) ?? new Map<string, boolean>()
  users.set(ctx, known)
  return known
}
const checkWith = (p: GateConditionProvider, ctx: GateContext, run: SettingsRun): Promise<GateProviderResult> => withSettingsRun(run, () => p.run(ctx))

async function testsAgain(p: GateConditionProvider, ctx: GateContext, first: GateProviderResult): Promise<Answer | null> {
  const e = first.evidence as SandboxTestsEvidence | undefined
  // Base's tests pass with no settings: only what the change adds is left to try.
  if (first.status === 'fail' || e?.outcome === 'needs-database') return testsWithAdded(p, ctx, { result: first }, null)
  if (e?.outcome !== 'failing-on-base' && !(e?.outcome === 'base-unrun' && first.status === 'unknown' && first.reason === 'base-unrun')) return null
  const settings = await readSettings(ctx.baseDir)
  if (!settings) return null
  // The scope is head's on both sides: base alone would plan one from its own workspaces.
  const onBase = newRun(ctx, () => settings, { alone: true, scopeFrom: ctx.headDir })
  const base = await checkWith(p, { ...ctx, headDir: ctx.baseDir }, onBase)
  if (base.status !== 'pass') return tried(first, settings, onBase, ctx.baseDir, didOf(base, onBase, ctx.baseDir) === 'broken' ? "base's tests still fail" : "base's tests gave no answer")
  const run = newRun(ctx, () => settings, { base, onBase: 'passed', baseNotFound: onBase.notFound })
  const result = await checkWith(p, ctx, run)
  if (result.status === 'unknown') return tried(first, settings, run, ctx.headDir, "base's tests pass with them, and this change's gave no answer")
  const found = { result, used: { settings, run } }
  return result.status === 'pass' ? found : testsWithAdded(p, ctx, found, settings)
}

/** Head once more with the settings the change adds to its example, when base works and head doesn't. */
async function testsWithAdded(p: GateConditionProvider, ctx: GateContext, before: Answer, base: Settings | null): Promise<Answer> {
  const names = await readAddedSettings(ctx.baseDir, ctx.headDir, base !== null)
  if (!names) return unnamed(before, await newlyRead(ctx))
  const run = newRun(ctx, (dir) => (dir === ctx.headDir ? names.settings : base), { alone: true })
  const result = await checkWith(p, ctx, run)
  if (result.status !== 'pass') return stillFailing(before, names, CAME[didOf(result, run, ctx.headDir)])
  return setFirst({ result, used: { settings: names.settings, run }, added: { names, base, before, without: before.result } })
}

const setFirst = (a: Answer): Answer => ({ ...a, lead: (chars) => fitted(a.added!.names.added, (list) => `needs ${list} set before you deploy`, chars) })

async function appAgain(p: GateConditionProvider, ctx: GateContext, first: GateProviderResult, options: SecondWayOptions): Promise<Answer | null> {
  // Steps on a compose topology get none of these settings.
  if (p.name === 'steps' && ((await composeFileOf(ctx.headDir)) ?? (await composeFileOf(ctx.baseDir)))) {
    return { result: { ...first, detail: `${first.detail}; NEAT did not try the repo's example settings, since these steps run on the compose file's services and those don't get them` } }
  }
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const boots = async (run: SettingsRun): Promise<boolean> => (await withSettingsRun(run, () => withSandboxedApp(ctx.baseDir, { exec, limits }, async () => true))).ok
  let base: Settings | null = null
  let before: Answer = { result: first }
  // Head's app stopping, as the check said it with what base works with.
  let without = first
  if (await boots(newRun(ctx, () => null))) {
    // Head started and base didn't, and now base does: nothing here is about a setting.
    if (baseDown(first)) return null
  } else {
    base = await readSettings(ctx.baseDir)
    if (!base) return null
    const settings = base
    const onBase = newRun(ctx, () => settings)
    if (!(await boots(onBase))) return tried(first, settings, onBase, ctx.baseDir, "base's app still does not start")
    const run = newRun(ctx, () => settings)
    const used = { settings, run }
    const head = await checkWith(p, ctx, run)
    if (head.status !== 'unknown' || startedOnce(head)) return { result: head, used }
    if (baseDown(head)) {
      const ran = `base's app started once with ${given(settings)}, and not a second time`
      return { result: { ...head, detail: `${head.detail}; ${ran}` }, used, ran }
    }
    without = head
    const step = run.failed.get(ctx.headDir)
    if (step) {
      // Base's app started, so its own ran to the end.
      run.onBase = 'passed'
      before = { result: failed(first, `the repo's own ${step} ${step === 'seed' ? 'fails' : 'fail'} on an empty database with this change, and ${step === 'seed' ? 'works' : 'work'} on base`), used }
    } else if (!notBooted(head)) {
      return tried(first, settings, run, ctx.headDir, "base's app starts with them, and this change's gave no answer")
    } else {
      // Said on whatever answer follows: base started and this change didn't.
      before = { ...tried(first, settings, run, ctx.headDir, "base's app starts with them, and this change's does not"), used, ran: `base's app starts with ${given(settings)}, and this change's does not` }
    }
  }

  // Base's app starts and head's doesn't.
  const names = await readAddedSettings(ctx.baseDir, ctx.headDir, base !== null)
  if (!names) return unnamed(before, await newlyRead(ctx))
  const run = newRun(ctx, (dir) => (dir === ctx.headDir ? names.settings : base))
  const used = { settings: names.settings, run }
  const result = await checkWith(p, ctx, run)
  if (result.status === 'pass') return setFirst({ result, used, added: { names, base, before, without } })
  if (result.status === 'fail') return { result, used, lead: (chars) => fitted(names.added, (list) => `with ${list}, which this change adds to its example settings`, chars) }
  const did = didOf(result, run, ctx.headDir)
  // Migrations that work on base and not here are a fail already, and it names the key.
  if (before.result.status === 'fail' || names.noValue.length === 0 || !notBooted(result)) return stillFailing(before, names, CAME[did])
  const exited = run.exited.get(ctx.headDir)
  if (exited?.whole && stoppedByKeyAlone(exited.lines, names.noValue)) {
    const result = { ...before.result, reason: 'service-exited', detail: `${before.result.detail}; it needs ${code(names.noValue)}, which this change adds, and ${NOT_MADE_UP}` } as GateProviderResult
    return { ...before, result, lead: (chars) => fitted(names.noValue, (list) => `needs ${list} to start: ${NOT_MADE_UP}`, chars) }
  }
  // Judged as any other failure: against base, which has to start again right after head failed twice.
  if (did !== 'broken' || !(await boots(newRun(ctx, () => base)))) return stillFailing(before, names, CAME[did])
  run.onBase = 'passed'
  return {
    result: failed(before.result, `the app starts on base and not with this change; it adds ${code(names.noValue)}, and ${NOT_MADE_UP}, so that may be why`),
    used,
    lead: needsKey(names.noValue),
  }
}

// A line that says something went wrong, in the words runtimes and validators use.
const TROUBLE = /error|exception|fail|cannot|can't|could ?n[o']t|unable|missing|required|invalid|not (?:found|set|defined|provided)|undefined|refused|denied|panic|fatal|reject|unhandled|warn|not exist|no such|unexpected|unknown|unsupported|illegal|abort|crash|timed? ?out|broken/i
// `ECONNREFUSED` and the like.
const ERRNO = /\bE[A-Z]{4,}\b/
// What a runtime or a package manager prints around an error, and never the error itself.
const AROUND = /^\s*(?:at .+|File ".+", line \d+.*|\^+|Node\.js v[\d.]+|Traceback \(most recent call last\):|throw .*|raise .*)\s*$/
const FRAME = /^\s+at .+(?::\d+:\d+\)?|\((?:<anonymous>|native)\))$/
// What may follow the line that names the key, besides its own stack frames and closing brackets:
// Node's version, and the fixed lines npm, pnpm and Yarn print when a script fails.
const FIXED = [
  /^Node\.js v\d+\.\d+\.\d+$/,
  /^npm (?:ERR!|error)(?: (?:code (?:1|ELIFECYCLE)|errno 1|path \/\S*|location \/\S*|workspace \S+|command failed|command sh -c .+|Lifecycle script `[\w:.-]+` failed with error:|\S+@\S+ [\w:.-]+: `.+`|Exit status 1|Failed at the \S+@\S+ [\w:.-]+ script\.|This is probably not a problem with npm\. There is likely additional logging output above\.|A complete log of this run can be found in:(?: \/\S+)?|\s*\/\S+\.log))?$/,
  /^\s?ELIFECYCLE\s+Command failed(?: with exit code 1)?\.$/,
  /^error Command failed with exit code 1\.$/,
  /^info Visit https:\/\/yarnpkg\.com\/en\/docs\/cli\/run for documentation about this command\.$/,
]
const fixed = (line: string): boolean => FIXED.some((re) => re.test(line.trimEnd()))
// `Invalid environment variables:`, with the settings on the lines below.
const HEADING = /^\W*(?:(?:\w*Error|error)\W+)?(?:invalid|missing|required)(?: or \w+)?(?: required)? (?:environment|env|config(?:uration)?)(?: variables?| vars?)?\W*$/i
// Every word a line that names the key may hold besides it: enough to say a setting is missing, and
// nothing else. A word off this list could be a second problem, so the line then isn't the key's alone.
const PLAIN_WORDS = new Set(
  `a an and are as at be but by check config configuration could defined did does empty env environment error expected file for found from got
  has have in input invalid is it key missing must no non not null of or please provide provided received required requirederror secret set
  setting settings should start string the this to undefined unset valid validation validationerror value values var variable variables vars was
  were with you your zoderror keyerror environmenterror configerror configurationerror assertionerror`.split(/\s+/),
)
/**
 * Whether an app's own startup output names one of `keys` as what stopped it, and says nothing else
 * went wrong. Strict on purpose: anything it can't read that way is a fail, never an `unknown`.
 */
export function stoppedByKeyAlone(printed: readonly PrintedLine[], keys: readonly string[]): boolean {
  const lines = printed.map((l) => l.text)
  const names = (line: string): boolean => keys.some((k) => new RegExp(`(?<![A-Za-z0-9_])${k}(?![A-Za-z0-9_])`).test(line))
  // Two streams' lines this close may have come in either order: the one beside the key's counts as after it.
  const keyed = printed.filter((l) => names(l.text))
  const beside = (l: PrintedLine): boolean => keyed.some((k) => k.stream !== l.stream && Math.abs(k.at - l.at) <= TOO_CLOSE_US)
  if (printed.some((l) => l.text.trim() !== '' && !names(l.text) && beside(l) && !fixed(l.text))) return false

  let named = false
  // Brackets the error opened and hasn't closed, and whether the line above is still its own print.
  let open = 0
  let own = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim() === '') continue
    if (!names(line)) {
      if (named) {
        // An app that warns about the key and carries on looks like one the key stopped.
        const closes = /^[\s}\]),;]+$/.test(line) ? (line.match(/[}\])]/g) ?? []).length : 0
        if (own && closes > 0 && closes <= open) open -= closes
        else if (own && FRAME.test(line)) continue
        else if (fixed(line)) own = false
        else return false
        continue
      }
      if (HEADING.test(line)) open = 0
      open += depth(line)
      if (AROUND.test(line) || fixed(line)) continue
      // Node quotes the line that threw, with a caret below it.
      if (/^\s*\^+\s*$/.test(lines[i + 1] ?? '')) continue
      if ((TROUBLE.test(line) || ERRNO.test(line)) && !HEADING.test(line)) return false
      continue
    }
    if (!named && /^\s*\^+\s*$/.test(lines[i + 1] ?? '')) continue
    if (named && !own) return false
    const words = keys.reduce((l, k) => l.replaceAll(k, ' '), line).match(/[A-Za-z0-9_']+/g) ?? []
    if (words.map((w) => w.toLowerCase().replaceAll("'", '')).some((w) => w !== '' && !PLAIN_WORDS.has(w))) return false
    // Naming the key is not enough: the line, or the heading above it, has to say it's wrong.
    const under = lines.slice(Math.max(0, i - 10), i).some((l) => HEADING.test(l))
    if (!named && !under) open = 0
    open = Math.max(0, open + depth(line))
    if (TROUBLE.test(line) || under) named = own = true
  }
  return named
}

const TOO_CLOSE_US = 10_000
const depth = (line: string): number => (line.match(/[{[(]/g) ?? []).length - (line.match(/[}\])]/g) ?? []).length

const SAID = 3
/** Setting names, each in a code span. They are plain identifiers, so nothing in one can end it. */
function code(names: readonly string[], most = SAID): string {
  const said = names.slice(0, most).map((n) => `\`${n.slice(0, 64)}\``)
  const more = names.length - said.length
  if (more > 0) return `${said.join(', ')} and ${more} more`
  return said.length < 2 ? said.join('') : `${said.slice(0, -1).join(', ')} and ${said[said.length - 1]}`
}

/** A note about `names` that fits in `chars`, naming as many as it can and counting the rest. */
function fitted(names: readonly string[], write: (list: string) => string, chars: number): string {
  for (let most = SAID; most > 0; most--) {
    const note = write(code(names, most))
    if (note.length <= chars) return note
  }
  return write(names.length === 1 ? 'a new setting' : `${names.length} settings`)
}
const NOT_MADE_UP = "NEAT doesn't make up keys for outside services"
const needsKey = (names: readonly string[]) => (chars: number): string => fitted(names, (list) => `needs ${list}, which NEAT doesn't make up, and that may be why`, chars)

const FILE_CHARS = 60
/** Which example file and which database, short enough that a note always has room for it. */
function given(s: Settings): string {
  const file = s.exampleFile === null ? "the repo's committed settings" : s.exampleFile.length <= FILE_CHARS ? s.exampleFile : 'its example file'
  return `${file}${s.database ? ' and an empty Postgres' : ''}`
}

const left = (s: Settings): string[] => (s.dropped.length > 0 ? [`left out ${code(s.dropped)}, which ${s.dropped.length === 1 ? 'leads' : 'lead'} to a database outside the run`] : [])

/** An answer with what its runs were given, in the detail and in the note: what to do first, then what it ran with. Names and paths only. */
function said({ result, used, lead, ran }: Answer): GateProviderResult {
  const main = ran ?? (used ? `ran with ${given(used.settings)}` : undefined)
  const first = lead?.(NOTE_CHARS - (main === undefined ? 0 : main.length + 2))
  if (first === undefined && main === undefined) return result
  const rest = used
    ? [
        ...(used.run.ran.size > 0 ? [`after the repo's own ${[...used.run.ran].join(' and ')}`] : []),
        ...left(used.settings),
        ...(used.settings.madeUp.length > 0 ? [`NEAT made up ${code(used.settings.madeUp)}`] : []),
      ]
    : []
  const schema = used?.run.schemaLeftOut ? ["the build script's schema commands were left out, since a build has no database"] : []
  const parts = [first, main].filter((s): s is string => s !== undefined)
  // `ran` is in the result's own detail already.
  const detail = [result.detail, ...(ran === undefined ? parts : parts.slice(0, -1)), ...rest, ...schema].join('; ')
  let note = parts.join('; ')
  for (const part of rest) if (note.length + part.length + 2 <= NOTE_CHARS) note += `; ${part}`
  // The check's own note last: this is what a hosted run keeps.
  const { note: before, ...measure }: GateCoverageNote = result.coverage ?? { note: '' }
  const both = before === '' ? note : `${note}; ${before}`
  const ranWith: GateRanWith[] = used ? [...(used.settings.exampleFile !== null || Object.keys(used.settings.env).length > 0 ? (['example-settings'] as const) : []), ...(used.settings.database ? (['empty-database'] as const) : [])] : []
  return { ...result, detail, coverage: { ...measure, note: both.length <= NOTE_CHARS ? both : note }, ...(ranWith.length > 0 ? { ranWith } : {}) } as GateProviderResult
}

/** The first answer, with what the second way tried and what may still be missing. */
function tried(first: GateProviderResult, settings: Settings, run: SettingsRun, dir: string, came: string): Answer {
  const step = run.failed.get(dir)
  const missing = [
    ...(settings.otherDatabases.length > 0 ? [`the repo needs ${settings.otherDatabases.join(' and ')}, which NEAT doesn't provide`] : []),
    ...left(settings),
    ...(settings.left.length > 0 ? [`its example has no value for ${code(settings.left)}`] : []),
  ]
  const what = `NEAT also tried ${given(settings)}, and ${step ? `the repo's own ${step} failed` : came}`
  return { result: { ...first, detail: [`${first.detail}; ${what}`, ...missing].join('; ') } }
}

/** Head's own answer stands: the settings the change adds were tried and didn't settle it. */
function stillFailing(before: Answer, names: AddedSettings, came: string): Answer {
  const detail = `${before.result.detail}; NEAT also tried it with ${code(names.added)}, which this change adds to its example settings, and ${came}`
  return { ...before, result: { ...before.result, detail }, ...(names.noValue.length > 0 ? { lead: needsKey(names.noValue) } : {}) }
}

function failed(first: GateProviderResult, why: string): GateProviderResult {
  const { reason: _reason, coverage: _coverage, judged: _judged, ...rest } = first
  return { ...rest, status: 'fail', detail: `${why}; before that: ${first.detail}` } as GateProviderResult
}

/** With no setting added to the example: head's answer, naming what its code newly reads. */
function unnamed(before: Answer, names: string[]): Answer {
  return names.length === 0 ? before : { ...before, result: { ...before.result, detail: `${before.result.detail}; this change's code reads ${code(names)} from the environment, which its example settings don't name` } }
}

const READS = /process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[['"]([A-Z][A-Z0-9_]*)['"]\]|os\.environ(?:\.get\(|\[)['"]([A-Z][A-Z0-9_]*)['"]|os\.getenv\(['"]([A-Z][A-Z0-9_]*)['"]/g
const FILES_READ = 200
const FILE_BYTES = 1_000_000

/** The names head's changed files read from the environment and base's versions of them don't. */
async function newlyRead(ctx: GateContext): Promise<string[]> {
  const names = async (dir: string): Promise<Set<string>> => {
    const out = new Set<string>()
    for (const rel of ctx.changedPaths.slice(0, FILES_READ)) {
      if (!/\.(?:[cm]?[jt]sx?|py)$/.test(rel)) continue
      const st = await fs.lstat(path.join(dir, rel)).catch(() => null)
      if (!st?.isFile() || st.size > FILE_BYTES) continue
      for (const m of ((await readPlainFile(dir, rel)) ?? '').matchAll(READS)) out.add((m[1] ?? m[2] ?? m[3] ?? m[4])!)
    }
    return out
  }
  const base = await names(ctx.baseDir)
  return [...(await names(ctx.headDir))].filter((n) => !base.has(n) && n !== 'NODE_ENV')
}
