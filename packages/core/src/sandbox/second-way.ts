import type { GateCoverageNote, GateUnknownReason } from '@neat.is/types'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import { withSandboxedApp } from './app.js'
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
// The longest coverage note the control plane takes (recon-worker.md rule 6).
const NOTE_CHARS = 200

/** Head's app started and called, and something came up only then: not a head that doesn't start. */
const startedOnce = (r: GateProviderResult): boolean => ((r.evidence as Partial<SandboxRoutesEvidence> | undefined)?.unconfirmed ?? []).length > 0

export function exampleSettingsWay(options: SecondWayOptions = {}): (p: GateConditionProvider, ctx: GateContext, first: GateProviderResult) => Promise<GateProviderResult | null> {
  return async (p, ctx, first) => {
    if (p.name === 'tests') return testsAgain(p, ctx, first)
    if (APP_CHECKS.has(p.name) && first.status === 'unknown' && first.reason !== undefined && NOT_BOOTED.has(first.reason) && !startedOnce(first)) return appAgain(p, ctx, first, options)
    return null
  }
}

const newRun = (ctx: GateContext, forDir: (dir: string) => Settings | null, more: Pick<SettingsRun, 'alone' | 'base' | 'baseNotFound'> = {}): SettingsRun => settingsRun({ forDir, baseDir: ctx.baseDir, database: emptyDatabase, ...more })
const checkWith = (p: GateConditionProvider, ctx: GateContext, run: SettingsRun): Promise<GateProviderResult> => withSettingsRun(run, () => p.run(ctx))

async function testsAgain(p: GateConditionProvider, ctx: GateContext, first: GateProviderResult): Promise<GateProviderResult | null> {
  const e = first.evidence as SandboxTestsEvidence | undefined
  // Base's tests pass with no settings: only what the change adds is left to try.
  if (first.status === 'fail' || e?.outcome === 'needs-database') return testsWithAdded(p, ctx, first, null)
  if (e?.outcome !== 'failing-on-base' && !(e?.outcome === 'base-unrun' && first.status === 'unknown' && first.reason === 'base-unrun')) return null
  const settings = await readSettings(ctx.baseDir)
  if (!settings) return null
  const onBase = newRun(ctx, () => settings, { alone: true })
  const base = await checkWith(p, { ...ctx, headDir: ctx.baseDir }, onBase)
  if (base.status !== 'pass') return tried(first, settings, onBase, ctx.baseDir)
  const run = newRun(ctx, () => settings, { base, baseNotFound: onBase.notFound })
  const result = await checkWith(p, ctx, run)
  if (result.status === 'pass') return noted(result, { settings, run })
  if (result.status === 'unknown') return tried(first, settings, run, ctx.headDir, "base's tests pass with them, and this change's gave no answer")
  return testsWithAdded(p, ctx, noted(result, { settings, run }), settings)
}

/** Head once more with the settings the change adds to its example, when base works and head doesn't. */
async function testsWithAdded(p: GateConditionProvider, ctx: GateContext, first: GateProviderResult, base: Settings | null): Promise<GateProviderResult | null> {
  const kept = base === null ? null : first
  const added = await readAddedSettings(ctx.baseDir, ctx.headDir, base !== null)
  if (!added) return unnamed(first, await newlyRead(ctx), kept)
  const run = newRun(ctx, (dir) => (dir === ctx.headDir ? added.settings : base), { alone: true })
  const result = await checkWith(p, ctx, run)
  // Head failed before these were added, so a pass could be a flaky break's: it passes twice in a row
  // with them, and still not without them, or the failure stands.
  const alone = async (forDir: (dir: string) => Settings | null): Promise<boolean> => (await checkWith(p, ctx, newRun(ctx, forDir, { alone: true }))).status === 'pass'
  if (result.status === 'pass' && (await alone(run.forDir)) && !(await alone(() => base))) {
    return noted(result, { settings: added.settings, run, set: added.added })
  }
  return stillFailing(first, added)
}

async function appAgain(p: GateConditionProvider, ctx: GateContext, first: GateProviderResult, options: SecondWayOptions): Promise<GateProviderResult | null> {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const boots = async (run: SettingsRun): Promise<boolean> => (await withSettingsRun(run, () => withSandboxedApp(ctx.baseDir, { exec, limits }, async () => true))).ok
  let base: Settings | null = null
  let head: GateProviderResult = first
  if (!(await boots(newRun(ctx, () => null)))) {
    base = await readSettings(ctx.baseDir)
    if (!base) return null
    const settings = base
    const onBase = newRun(ctx, () => settings)
    if (!(await boots(onBase))) return tried(first, settings, onBase, ctx.baseDir)
    const run = newRun(ctx, () => settings)
    head = await checkWith(p, ctx, run)
    if (head.status !== 'unknown' || startedOnce(head)) return noted(head, { settings, run })
    const step = run.failed.get(ctx.headDir)
    if (step) return failed(first, `the repo's own ${step} ${step === 'seed' ? 'fails' : 'fail'} on an empty database with this change, and ${step === 'seed' ? 'works' : 'work'} on base`, { settings, run })
    if (head.reason === undefined || !NOT_BOOTED.has(head.reason)) return tried(first, settings, run, ctx.headDir, "base's app starts with them, and this change's gave no answer")
    // Said on whatever answer follows: base started and this change didn't.
    const ranWith = `${settings.exampleFile ?? "the repo's committed settings"}${settings.database ? ' and an empty Postgres' : ''}`
    first = withNote(tried(first, settings, run, ctx.headDir, "base's app starts with them, and this change's does not"), `base's app starts with ${ranWith}, and this change's does not`)
  }

  // Base's app starts and head's doesn't.
  const added = await readAddedSettings(ctx.baseDir, ctx.headDir, base !== null)
  if (!added) return unnamed(first, await newlyRead(ctx), base === null ? null : first)
  const run = newRun(ctx, (dir) => (dir === ctx.headDir ? added.settings : base))
  const result = await checkWith(p, ctx, run)
  if (result.status === 'pass') return noted(result, { settings: added.settings, run, set: added.added })
  if (result.status === 'fail') return { ...result, detail: `${result.detail}; ran with ${code(added.added)}, which this change adds to its example settings` }
  if (added.noValue.length === 0 || startedOnce(result) || result.reason === undefined || !NOT_BOOTED.has(result.reason)) return stillFailing(first, added)
  const exited = run.exited.get(ctx.headDir)
  if (exited?.whole && stoppedByKeyAlone(exited.lines, added.noValue)) {
    return withNote({ ...first, reason: 'service-exited', detail: `${first.detail}; it needs ${code(added.noValue)}, which this change adds, and ${NOT_MADE_UP}` } as GateProviderResult, fitted(added.noValue, (list) => `needs ${list} to start: ${NOT_MADE_UP}`))
  }
  // Judged as any other failure: against base, which has to start again right after head failed twice.
  if (!(await boots(newRun(ctx, () => base)))) return stillFailing(first, added)
  return failed(first, `the app starts on base and not with this change; it adds ${code(added.noValue)}, and ${NOT_MADE_UP}, so that may be why`, null, needsKey(added.noValue))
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

/** A note about `names` that fits, naming as many as it can and counting the rest. */
function fitted(names: readonly string[], write: (list: string) => string): string {
  for (let most = SAID; most > 0; most--) {
    const note = write(code(names, most))
    if (note.length <= NOTE_CHARS) return note
  }
  return write(`${names.length} settings`)
}
const NOT_MADE_UP = "NEAT doesn't make up keys for outside services"
const needsKey = (names: readonly string[]): string => fitted(names, (list) => `needs ${list}, which NEAT doesn't make up, and that may be why`)

const left = (s: Settings): string[] => (s.dropped.length > 0 ? [`left out ${code(s.dropped)}, which ${s.dropped.length === 1 ? 'leads' : 'lead'} to a database outside the run`] : [])

/** What a run with settings says of itself: what must be set before deploying, then what it ran with. Names and paths only. */
function said(o: { settings: Settings; run: SettingsRun; set?: readonly string[] }): string[] {
  const { settings, run } = o
  return [
    ...(o.set ? [fitted(o.set, (list) => `needs ${list} set before you deploy`)] : []),
    `ran with ${settings.exampleFile ?? "the repo's committed settings"}${settings.database ? ' and an empty Postgres' : ''}`,
    ...(run.ran.size > 0 ? [`after the repo's own ${[...run.ran].join(' and ')}`] : []),
    ...left(settings),
    ...(settings.madeUp.length > 0 ? [`NEAT made up ${code(settings.madeUp)}`] : []),
  ]
}

function noted<R extends GateProviderResult>(result: R, o: { settings: Settings; run: SettingsRun; set?: readonly string[] }): GateProviderResult {
  const parts = said(o)
  const whole = parts.join('; ')
  const detail = `${result.detail}; ${whole}${o.run.schemaLeftOut ? "; the build script's schema commands were left out, since a build has no database" : ''}`
  let note = parts[0]!
  for (const part of parts.slice(1)) if (note.length + part.length + 2 <= NOTE_CHARS) note += `; ${part}`
  return withNote({ ...result, detail }, note)
}

/** A result with `note` first in its coverage note, which is all a hosted run keeps. */
function withNote(result: GateProviderResult, note: string): GateProviderResult {
  const { note: before, ...measure }: GateCoverageNote = result.coverage ?? { note: '' }
  const both = before === '' ? note : `${note}; ${before}`
  return { ...result, coverage: { ...measure, note: both.length <= NOTE_CHARS ? both : note } } as GateProviderResult
}

/** The first answer, with what the second way tried and what may still be missing. */
function tried(first: GateProviderResult, settings: Settings, run: SettingsRun, dir: string, came = 'it still did not work'): GateProviderResult {
  const step = run.failed.get(dir)
  const missing = [
    ...(settings.otherDatabases.length > 0 ? [`the repo needs ${settings.otherDatabases.join(' and ')}, which NEAT doesn't provide`] : []),
    ...left(settings),
    ...(settings.left.length > 0 ? [`its example has no value for ${code(settings.left)}`] : []),
  ]
  const what = `NEAT also tried ${settings.exampleFile ?? "the repo's committed settings"}${settings.database ? ' and an empty Postgres' : ''}, and ${step ? `the repo's own ${step} failed` : came}`
  return { ...first, detail: [`${first.detail}; ${what}`, ...missing].join('; ') }
}

/** Head's own answer stands: the settings the change adds were tried and didn't settle it. */
function stillFailing(first: GateProviderResult, added: AddedSettings): GateProviderResult {
  const detail = `${first.detail}; NEAT also tried it with ${code(added.added)}, which this change adds to its example settings, and it still did not work`
  if (added.noValue.length === 0) return { ...first, detail }
  const note = needsKey(added.noValue)
  return withNote({ ...first, detail: `${detail}; ${note}` }, note)
}

function failed(first: GateProviderResult, why: string, o: { settings: Settings; run: SettingsRun } | null, note?: string): GateProviderResult {
  const { reason: _reason, coverage: _coverage, judged: _judged, ...rest } = first
  const out = { ...rest, status: 'fail', detail: `${why}; before that: ${first.detail}` } as GateProviderResult
  return o ? noted(out, o) : note ? withNote(out, note) : out
}

/** With no setting added to the example: head's answer, naming what its code newly reads. */
function unnamed(first: GateProviderResult, names: string[], kept: GateProviderResult | null): GateProviderResult | null {
  return names.length === 0 ? kept : { ...first, detail: `${first.detail}; this change's code reads ${code(names)} from the environment, which its example settings don't name` }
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
