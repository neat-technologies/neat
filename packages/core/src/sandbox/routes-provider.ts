import type { GateUnknownReason } from '@neat.is/types'
import { NodeType, isPageRoute, type RouteNode } from '@neat.is/types'
import { type AppAnswer, emptyPass, providerStatus, type GateConditionProvider, type GateContext, type GateProviderResult, type ProviderStatus } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../identity/route.js'
import { templateMatchesPath } from '../ingest/route.js'
import { bootFailureReason, withSandboxedApp, type AppRequest, type AppResponse, type AppStatus, type AppNotStarted, type AppOptions, type BootedApp, type BootFailure } from './app.js'
import { databaseBeside, type DatabaseBeside } from './database-beside.js'
import { isDestructiveGet } from './destructive-get.js'
import { readSeededDatabase } from './seeded-postgres.js'
import { startedServices } from './started-service.js'
import { DEFAULT_LIMITS, RERUN_RESERVE_MS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { servesPage } from './page-answer.js'
import { aboutTheApp, confirmBreak, readStarts, startAsPackage } from './own-start.js'
import { is2xx, standIns } from './catch-all.js'
import { goneCalls, goneRoutes, hasRoutes, isRemoved, namesOf, notServed, NOWHERE, removedOf, removedText, stoppedServing, type GoneRoute, type RouteCall } from './routes-both-sides.js'
import { declaredRequests } from './qa-config.js'
import { onlyEveryMethod, startBase, startsOnNeither } from './routes-not-started.js'

export type { RouteCall }

// The gate's `routes` condition (#1777): boot the head checkout's app in the sandbox and call
// every route NEAT extracted from it. A route that answers 5xx, or does not answer, is an
// error. A 4xx is an answer: most routes called with no credentials and a made-up id say
// 401 or 404, and that is the app working.
//
// An erroring route only fails the condition when it is a regression. When head has errors,
// the base checkout is booted the same way and asked the same calls. A route that errors on
// both was already broken and is counted, not failed. If base cannot be booted there is
// nothing to compare against, and the condition is unknown. Before a route that answered on
// base fails the condition, a fresh start of head's app is asked the same calls base was. Only
// a route that errors again fails it; otherwise it is unknown, never a pass (sandbox-qa.md
// section 5, Flakes; neat#2510).
//
// Only safe methods are called unless the caller opts in to more, and only ever against the
// app inside the sandbox. There is no URL to configure, so there is no live system to hit.

export const SAFE_METHODS = ['GET', 'HEAD'] as const

export interface SandboxRoutesOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  // Upper-case HTTP methods to call. Defaults to GET and HEAD.
  methods?: readonly string[]
  // Destructive-GET words added to core's list (a suite's `flows.deny`, recon-suite.md).
  denyWords?: readonly string[]
  // When the run's time is up (epoch ms, NEAT_GATE_DEADLINE): head is started again only when it fits.
  deadline?: number
  /** How long an app with no route to call has to stay up. STAYS_UP_MS unless a test sets it. */
  staysUpMs?: number
}

/** An app with no route to call is up when it still runs this long after its start (sandbox-qa.md section 5). */
export const STAYS_UP_MS = 10_000

/** A route the check left uncalled, and why (sandbox-qa.md section 5, recon-flows.md section 4). */
export interface SkippedRoute {
  method: string
  pathTemplate: string
  reason: 'destructive-get'
  everyMethod?: true
}

/** A route called without its unreadable prefix, whose answer says nothing about it (sandbox-qa.md section 5). */
export interface UncertainRoute {
  method: string
  pathTemplate: string
  status: number | null
  everyMethod?: true
}

export interface ErroredRoute {
  method: string
  pathTemplate: string
  status: number | null
  // What the same call answered on base.
  baseStatus: number | null
  standIn: boolean
  everyMethod?: true
  // Set, with the path that was called, when the route's prefix can't be read.
  prefixUnknown?: true
  path?: string
}

/** A handler that serves every method, new on head, that gave an error to NEAT's GET. It never fails the check. */
export interface UncountedRoute {
  pathTemplate: string
  status: number | null
}

/** A route that answered 401 or 403 on head to a call with no credentials (sandbox-qa.md section 5). */
export interface LockedRoute {
  method: string
  pathTemplate: string
  status: 401 | 403
  standIn: boolean
}

export interface SandboxRoutesEvidence {
  outcome: 'passed' | 'failed' | 'stays-up' | 'all-removed' | 'start-broken' | 'start-unchecked' | 'no-routes' | 'starts-on-neither' | 'none-callable' | 'only-refused-writes' | 'all-not-found' | 'calls-failed' | 'base-not-bootable' | 'base-calls-failed' | 'quarantined' | 'rerun-calls-failed' | 'no-time-to-rerun' | 'not-compared' | 'none-answered' | BootFailure
  called: number
  // How many of those calls used stand-in values for path parameters.
  calledWithStandIns: number
  // The routes that error on head, both times, and did not on base, by template. Capped, so one broken
  // app cannot fill a verdict.
  errored: ErroredRoute[]
  // How many routes error on head and answered 5xx on base too.
  alreadyErroring: number
  // Routes that error on head and that base never answered, so nothing says whether they're new.
  // Capped like `errored`; `notComparedCount` is the full count.
  notCompared?: ErroredRoute[]
  notComparedCount?: number
  // Handlers that serve every method and gave no answer on head or on base. They don't count in `called`.
  // Capped like `errored`; `unansweredCount` is the full count.
  unanswered?: Array<{ pathTemplate: string }>
  unansweredCount?: number
  // The routes that errored on head alone and weren't seen to do it twice. Capped like `errored`.
  unconfirmed?: ErroredRoute[]
  // Head's second run, made before a fail: how many routes errored on head alone, and how many of those again.
  rerun?: { first: number; again: number }
  // Routes never called because their template is on the destructive-GET list. Capped like
  // `errored`; `skippedCount` is the full count.
  skipped: SkippedRoute[]
  skippedCount: number
  // How many routes answer only to methods the check doesn't call.
  otherMethodCount?: number
  // Writes no declared case or step sends, and that NEAT didn't call or the app refused with a 4xx. Capped
  // like `errored`; `untestedWriteCount` is the full count.
  untestedWrites?: Array<{ method: string; pathTemplate: string }>
  untestedWriteCount?: number
  // Services that answered 404 to every one of their calls while others answered, so they weren't judged (neat#2546).
  notChecked?: { routes: number; services: string[] }
  uncounted?: UncountedRoute[]
  // Routes and pages base's code declares and head's doesn't, that head doesn't serve either. Capped like
  // `errored`; `removedCount` is the full count.
  removed?: GoneRoute[]
  removedCount?: number
  // Neither side has a route, a page or a start command in its settings: nothing here is an app (ADR-348).
  noApp?: true
  // Routes whose prefix can't be read and that gave no error where they were called. They don't count
  // in `called`. Capped like `errored`; `uncertainCount` is the full count.
  uncertain?: UncertainRoute[]
  uncertainCount?: number
  bootMs: number | null
  // Why base could not be booted, when it was started and wasn't.
  baseFailure?: BootFailure
  // GET templates that answered 2xx with a `text/html` media type on head: the route pages a UI
  // run may visit (recon-ui.md section 3), sorted and capped at 200. `pageTemplateCount` is
  // the full count. Absent when head's calls weren't made.
  pageTemplates?: string[]
  pageTemplateCount?: number
  // Routes that answered 401 or 403 on head, sorted by template then method and capped like
  // `errored`. `lockedCount` is the full count. Absent when head's calls weren't made.
  locked?: LockedRoute[]
  lockedCount?: number
}

const ERRORED_CAP = 50
// Enough for every page a UI run plans (25 per platform and engine) with room to count past it.
const PAGE_TEMPLATE_CAP = 200

// Stand-in values for path parameters, across the template styles the extractors emit:
// `:id`, `{id}`, `[id]`, `<int:id>` and `*`.
export function fillPathTemplate(template: string): string {
  const rest = fillClosed(template, /\[\.\.\.|\*+/g, 'x')
  const filled = fillClosed(rest, /:[A-Za-z_][A-Za-z0-9_]*\??|[{[<]/g, '1')
  return filled.startsWith('/') ? filled : `/${filled}`
}

const CLOSES: Readonly<Record<string, string>> = { '{': '}', '[': ']', '<': '>' }

// Each match of `opens` becomes `value`. One that starts with a bracket runs to the
// closing bracket, with something in between, or isn't a match.
function fillClosed(text: string, opens: RegExp, value: string): string {
  const unclosed = new Set<string>()
  let out = ''
  let done = 0
  for (let m = opens.exec(text); m; m = opens.exec(text)) {
    let end = opens.lastIndex
    const close = CLOSES[m[0][0]!]
    if (close) {
      const at = unclosed.has(close) ? -1 : text.indexOf(close, end)
      if (at === -1) unclosed.add(close)
      if (at <= end) {
        opens.lastIndex = m.index + 1
        continue
      }
      end = at + 1
    }
    out += text.slice(done, m.index) + value
    done = opens.lastIndex = end
  }
  return out + text.slice(done)
}

const withLeadingSlash = (template: string): string => (template.startsWith('/') ? template : `/${template}`)

/** The calls to make for a graph: one per distinct method and path, for the allowed methods. */
export function routeCalls(graph: NeatGraph, methods: readonly string[] = SAFE_METHODS, denyWords: readonly string[] = []): RouteCall[] {
  return routePlan(graph, methods, denyWords).calls
}

/**
 * The calls to make, and the routes left out because their template is on the
 * destructive-GET list (`isDestructiveGet`, core's words plus `denyWords`). A skipped route
 * is never called, whatever its method. A route whose mount prefix can't be read is called at the path
 * its own file gives, marked `prefixUnknown`, and only when no route with a known path has that call.
 * `pages` counts the declared pages, which are never called here: the `ui` check opens and
 * reports them (recon-ui.md section 3, neat#2452). A handler that
 * serves every method (`ALL`) is called with GET. `others` are the routes whose method isn't allowed.
 * `owners` says which services declare a call, by its method and path. Those of `first` are called first.
 */
export function routePlan(
  graph: NeatGraph,
  methods: readonly string[] = SAFE_METHODS,
  denyWords: readonly string[] = [],
  first: ReadonlySet<string> = new Set(),
): { calls: RouteCall[]; skipped: SkippedRoute[]; pages: number; others: Array<{ method: string; pathTemplate: string }>; owners: Map<string, Set<string>> } {
  const owners = new Map<string, Set<string>>()
  const known = new Set<string>()
  const allowed = new Set(methods.map((m) => m.toUpperCase()))
  const seen = new Set<string>()
  const calls: RouteCall[] = []
  const skipped: SkippedRoute[] = []
  const others: Array<{ method: string; pathTemplate: string }> = []
  const declaredGets = new Set<string>()
  graph.forEachNode((_id, attrs) => {
    if (attrs.type === NodeType.RouteNode && !isPageRoute(attrs) && (attrs as RouteNode).method.toUpperCase() === 'GET') declaredGets.add(normalizePathTemplate((attrs as RouteNode).pathTemplate))
  })
  let pages = 0
  const routes: RouteNode[] = []
  graph.forEachNode((_id, attrs) => {
    if (attrs.type !== NodeType.RouteNode) return
    if (isPageRoute(attrs)) pages++
    else routes.push(attrs as RouteNode)
  })
  for (const route of [...routes.filter((r) => !r.prefixUnresolved), ...routes.filter((r) => r.prefixUnresolved)]) {
    // A location in a proxy's config, not a handler of the app the sandbox boots (extract/infra/nginx.ts).
    if (route.framework === 'nginx') continue
    const declared = route.method.toUpperCase()
    const method = declared === 'ALL' ? 'GET' : declared
    const at = `${method} ${fillPathTemplate(route.pathTemplate)}`
    // A route whose prefix can't be read isn't what answers at a path that another one is known to have.
    if (!route.prefixUnresolved) known.add(at)
    if (!route.prefixUnresolved || !known.has(at)) owners.set(at, (owners.get(at) ?? new Set()).add(route.service))
    const every = declared === 'ALL' && !declaredGets.has(normalizePathTemplate(route.pathTemplate)) ? { everyMethod: true as const } : {}
    const key = `${method} ${route.pathTemplate}`
    if (seen.has(key)) continue
    seen.add(key)
    if (!allowed.has(method)) {
      others.push({ method: declared, pathTemplate: route.pathTemplate })
      continue
    }
    if (isDestructiveGet(route.pathTemplate, denyWords)) {
      skipped.push({ method, pathTemplate: route.pathTemplate, reason: 'destructive-get', ...every })
      continue
    }
    const path = fillPathTemplate(route.pathTemplate)
    if (calls.some((c) => c.method === method && c.path === path)) continue
    calls.push({ method, path, pathTemplate: route.pathTemplate, standIn: path !== withLeadingSlash(route.pathTemplate), ...every, ...(route.prefixUnresolved ? { prefixUnknown: true as const } : {}) })
  }
  // Handlers that serve every method go last: one that takes the app down on NEAT's GET must not cost a declared route its answer.
  const last = (c: RouteCall): number => (c.everyMethod ? 1 : 0)
  const later = (c: RouteCall): number => ([...owners.get(`${c.method} ${c.path}`)!].some((s) => first.has(s)) ? 0 : 1)
  calls.sort((a, b) => last(a) - last(b) || later(a) - later(b) || (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)))
  skipped.sort((a, b) => a.pathTemplate.localeCompare(b.pathTemplate) || a.method.localeCompare(b.method))
  others.sort((a, b) => a.pathTemplate.localeCompare(b.pathTemplate) || a.method.localeCompare(b.method))
  return { calls, skipped, pages, others, owners }
}

/** How many routes a detail names. The evidence keeps the rest. */
const NAMED_IN_DETAIL = 5

/** `GET /a, /b (serves every method; NEAT called it with GET) and 3 more`. */
function named(routes: ReadonlyArray<{ method: string; pathTemplate: string; everyMethod?: true; prefixUnknown?: true; path?: string }>, called = true): string {
  const more = routes.length - NAMED_IN_DETAIL
  const name = (r: (typeof routes)[number]): string => {
    if (called && r.prefixUnknown) return `${r.pathTemplate} (called at ${r.path}, because NEAT can't read the prefix it is served under)`
    return r.everyMethod || r.method === 'ALL' ? `${r.pathTemplate} (serves every method${called ? '; NEAT called it with GET' : ''})` : `${r.method} ${r.pathTemplate}`
  }
  return `${routes.slice(0, NAMED_IN_DETAIL).map(name).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** What a coverage note may hold: a hosted run drops a longer one whole (`coverageOf`). */
const NOTE_MAX = 200

const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE']

/** Why an app whose routes answer neither GET nor HEAD has nothing for the check to call. */
function uncalledWhy(others: ReadonlyArray<{ method: string }>): string {
  const n = others.length
  if (!others.every((r) => WRITE_METHODS.includes(r.method))) return `${n} ${n === 1 ? 'route answers' : 'routes answer'} neither GET nor HEAD, so NEAT didn't call ${n === 1 ? 'it' : 'them'}`
  return `${n} ${n === 1 ? 'route only writes' : 'routes only write'}, so NEAT didn't call ${n === 1 ? 'it' : 'them'}`
}

/** The path a redirect leads to when it stays on the app and only adds or takes off the trailing slash, else null. */
function slashRedirect(origin: string, path: string, response: AppResponse): string | null {
  if (response.status === null || response.status < 300 || response.status >= 400 || !response.location) return null
  const other = path.endsWith('/') ? path.slice(0, -1) : `${path}/`
  if (other === '' || other.startsWith('//')) return null
  try {
    const to = new URL(response.location, origin + path)
    return to.origin === new URL(origin).origin && to.pathname === other && to.search === '' ? other : null
  } catch {
    return null
  }
}

/**
 * Whether a call goes to a handler that serves every method and that base's graph doesn't have. Nobody
 * declared a GET for it and base has nothing to compare, so an error is no evidence against the change.
 */
function newEveryMethod(baseGraph: NeatGraph): (call: RouteCall) => boolean {
  const onBase = new Set<string>()
  baseGraph.forEachNode((_id, attrs) => {
    if (attrs.type !== NodeType.RouteNode) return
    const route = attrs as RouteNode
    if (route.framework !== 'nginx' && ['ALL', 'GET'].includes(route.method.toUpperCase())) onBase.add(normalizePathTemplate(route.pathTemplate))
  })
  return (call) => call.everyMethod === true && !onBase.has(normalizePathTemplate(call.pathTemplate))
}

/** Whether a handler that serves every method, for which nobody declared a GET, gave no answer. */
const silentEvery = (call: RouteCall, status: AppStatus): boolean => call.everyMethod === true && !call.prefixUnknown && status === null

/**
 * A side's answers to these calls. One redirected only over its trailing slash is asked again there, once.
 * Each side starts from the route's own path: the change can be about the slash itself.
 */
async function sendPastSlash(app: BootedApp, calls: readonly RouteCall[], stopAt = Infinity): Promise<AppResponse[] | null> {
  const send = (paths: Array<{ method: string; path: string }>) => app.send(paths.map(({ method, path }) => ({ method, path }) as AppRequest), stopAt === Infinity ? undefined : Math.max(1, stopAt - Date.now()))
  const responses = await send([...calls])
  if (responses === null) return null
  const moved = responses.flatMap((r, i) => {
    const to = slashRedirect(app.url, calls[i]!.path, r)
    return to === null ? [] : [{ i, to }]
  })
  if (moved.length === 0) return responses
  const again = await send(moved.map(({ i, to }) => ({ method: calls[i]!.method, path: to })))
  if (again === null) return null
  const out = [...responses]
  moved.forEach(({ i }, k) => (out[i] = again[k]!))
  return out
}

/** What head's app answered, what base answered to the calls that errored, and head's second try at those. */
interface HeadRun {
  responses: AppResponse[] | null
  // The calls base was asked, in the order of its answers and of head's second ones.
  failing?: RouteCall[]
  // Handlers that serve every method and that nobody could ask, because the app stopped answering.
  lost?: ReadonlySet<RouteCall>
  bootMs: number
  // What head answered at a path no app declares, asked only when a removed page still answers.
  nowhere: number | null
  // The calls a catch-all may have answered (catch-all.ts).
  stood: { never: RouteCall[]; perhaps: RouteCall[] }
  base?: { ok: true; value: AppStatus[] | null } | { ok: false; failure: BootFailure }
  baseDatabase?: DatabaseBeside | null
  again?: { late: 'not-started' | 'cut-short' } | { refused: { failure: BootFailure; detail: string } } | { statuses: AppStatus[] | null }
}

/** Outcomes after which head's app is known to come up in the way the settings name. */
const CAME_UP: ReadonlySet<SandboxRoutesEvidence['outcome']> = new Set(['passed', 'stays-up', 'all-not-found', 'quarantined', 'none-answered', 'not-compared'])

/** One side's app, and the database beside it when base's suite asks for one. */
interface Side {
  beside: DatabaseBeside | null
  options: AppOptions
}

/** `main`, after the start `package.json` names was tried too when this change edits it and the settings name another. */
async function withPackageStart(ctx: GateContext, main: GateProviderResult, optionsOf: (dir: string) => AppOptions, stopAt: number, notes: Set<string>): Promise<GateProviderResult> {
  const evidence = main.evidence as SandboxRoutesEvidence
  if (!CAME_UP.has(evidence.outcome) || !(await readStarts(ctx)).scriptsChanged) return main
  const own = await startAsPackage(ctx, (dir) => ({ ...optionsOf(dir), ...(evidence.outcome === 'stays-up' ? { staysUpMs: STAYS_UP_MS } : {}) }), stopAt)
  if (own.said === 'both') notes.add('this change edits how the app starts in package.json, and it starts that way too')
  if (own.said === 'neither') notes.add("this change edits how the app starts in package.json. It doesn't start that way in the sandbox, with the change or without it")
  if (own.said === 'break') return { name: 'routes', status: 'fail', detail: own.detail, evidence: { ...evidence, outcome: 'start-broken' } }
  // A pass can't stand on a start nobody could try. An unknown keeps its own reason.
  if (own.said === 'unknown' && main.status === 'pass') return { name: 'routes', status: 'unknown', reason: own.once ? 'quarantined' : own.failure ? bootFailureReason(own.failure) : 'budget', detail: own.why, evidence: { ...evidence, outcome: 'start-unchecked' } }
  return main
}

export function sandboxRoutesProvider(options: SandboxRoutesOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const result = (
    status: ProviderStatus,
    detail: string,
    evidence: SandboxRoutesEvidence,
    reason?: GateUnknownReason,
  ): GateProviderResult => ({ name: 'routes', ...providerStatus(status), detail, evidence, ...(status === 'unknown' && reason ? { reason } : {}) })

  return {
    name: 'routes',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const notes = new Set<string>()
      // What the answer doesn't cover, for the detail and the coverage note. `short` leaves the names out.
      let uncovered: { full: string; short: string } | undefined
      let silentHandlers: { full: string; short: string } | undefined
      let appStopped: { full: string; short: string } | undefined
      let untested: { full: string; short: string; line: string } | undefined
      // What the app answered on head, for a pass (gate-answers.ts).
      let appAnswers: AppAnswer[] = []
      let sameOnBase: GateProviderResult['sameOnBase']
      // Each side's app gets its own database, when base's suite asks for one (section 10).
      const appOptions: AppOptions = { exec, limits, installScripts: options.installScripts, configDir: ctx.baseDir }
      const wanted = await readSeededDatabase(ctx.baseDir)
      const side = (dir: string, own: AppOptions = appOptions): Side => {
        const beside = databaseBeside(wanted, dir)
        return { beside, options: beside ? { ...own, beforeStart: beside.beforeStart } : own }
      }
      const main = await (async (): Promise<GateProviderResult> => {
        const plan = routePlan(ctx.headGraph, options.methods, options.denyWords, await startedServices(ctx.headDir, ctx.headGraph))
        const isNew = newEveryMethod(ctx.baseGraph)
        // Base's routes that head's code no longer has are called on head too, after its own (ADR-348).
        const basePlan = routePlan(ctx.baseGraph, options.methods, options.denyWords)
        const gone = goneRoutes(ctx.baseGraph, ctx.headGraph)
        const gonePages = gone
          .filter((r) => r.page && !isDestructiveGet(r.pathTemplate, options.denyWords))
          .map((r): RouteCall => ({ method: 'GET', path: fillPathTemplate(r.pathTemplate), pathTemplate: r.pathTemplate, standIn: fillPathTemplate(r.pathTemplate) !== withLeadingSlash(r.pathTemplate), page: true }))
        const fromBase = goneCalls(gone, basePlan.calls, gonePages, plan.calls)
        for (const c of fromBase) plan.owners.set(`${c.method} ${c.path}`, basePlan.owners.get(`${c.method} ${c.path}`) ?? new Set())
        const calls = [...plan.calls.filter((c) => !isNew(c)), ...fromBase, ...plan.calls.filter(isNew)]
        const starts = await readStarts(ctx)
        // What head's code dropped and its app doesn't serve: all of it until an answer says otherwise.
        const tellRemoved = (list: readonly GoneRoute[]): Partial<SandboxRoutesEvidence> => {
          if (list.length === 0) return {}
          notes.add(removedText(list))
          return { removed: list.slice(0, ERRORED_CAP), removedCount: list.length }
        }
        const isWrite = (r: { method: string }): boolean => WRITE_METHODS.includes(r.method)
        // A write is tested only by a request the repository declares: NEAT makes up no body (section 5).
        const tellUntested = async (list: ReadonlyArray<{ method: string; pathTemplate: string }>): Promise<Partial<SandboxRoutesEvidence>> => {
          const requests = list.length > 0 ? [...(await declaredRequests(ctx.baseDir)), ...(await declaredRequests(ctx.headDir))] : []
          const writes = list.filter((r) => !requests.some((q) => q.method === r.method && templateMatchesPath(r.pathTemplate, q.path)))
          if (writes.length === 0) return {}
          const short = `${writes.length} ${writes.length === 1 ? "write wasn't" : "writes weren't"} tested`
          const full = `${short}: ${named(writes)}`
          untested = { full: `${full}. To test ${writes.length === 1 ? 'it' : 'them'}, declare a case`, short, line: full.length <= NOTE_MAX ? full : short }
          return { untestedWrites: writes.slice(0, ERRORED_CAP), untestedWriteCount: writes.length }
        }
        const nothingLeft = (list: readonly GoneRoute[], evidence: SandboxRoutesEvidence): GateProviderResult =>
          result('unknown', `this change removes every route and page NEAT knew of (${namesOf(list).length}), so there is nothing left to check`, { ...evidence, outcome: 'all-removed' }, 'nothing-judged')
        if (plan.pages > 0) notes.add(`${plan.pages} ${plan.pages === 1 ? 'page' : 'pages'} left to the ui check`)
        const skips = { skipped: plan.skipped.slice(0, ERRORED_CAP), skippedCount: plan.skipped.length, ...(plan.others.length > 0 ? { otherMethodCount: plan.others.length } : {}) }
        const denied = plan.skipped.filter((r) => r.reason === 'destructive-get')
        const none = { called: 0, calledWithStandIns: 0, errored: [], alreadyErroring: 0, bootMs: null, ...skips }
        // A change to `app.start` is started in its own way, and base in base's.
        const head = side(ctx.headDir, starts.settingChanged ? { ...appOptions, configDir: ctx.headDir } : appOptions)
        const failureReason = (beside: DatabaseBeside | null, failure: BootFailure): GateUnknownReason => (beside?.failed() ? 'test-data-unavailable' : bootFailureReason(failure))
        if (starts.settingChanged) notes.add("this change edits app.start, and NEAT started it that way")
        const stopAt = (options.deadline ?? Infinity) - RERUN_RESERVE_MS
        // Head's app didn't start. Base's start says whether this change is why (own-start.ts).
        const notStarted = async (ran: AppNotStarted, tookMs: number, up: Partial<AppOptions> = {}): Promise<GateProviderResult> => {
          const every = calls.length > 0 && !calls.some((c) => c.page) && onlyEveryMethod([plan, basePlan])
          const base = every || aboutTheApp(ran) ? await startBase(ctx, ran, { ...side(ctx.baseDir).options, ...up }, stopAt, tookMs, every) : null
          for (const n of base?.notes ?? []) notes.add(n)
          if (base?.alike && every) return startsOnNeither(calls.length, ran.detail, failureReason(head.beside, ran.failure), { ...none, outcome: 'starts-on-neither', baseFailure: ran.failure } satisfies SandboxRoutesEvidence)
          const said = `the app could not be booted in the sandbox: ${ran.detail}`
          const failed = { ...none, outcome: ran.failure, ...(base && !base.alike && base.baseFailure ? { baseFailure: base.baseFailure } : {}) }
          if (base && !base.alike && base.started) {
            const sure = await confirmBreak(ctx.headDir, ran, { ...head.options, ...up }, stopAt, tookMs)
            for (const n of sure.notes) notes.add(n)
            if (sure.is === 'break') return result('fail', sure.detail, { ...failed, outcome: 'start-broken' })
            if (sure.is === 'once') return result('unknown', sure.detail, { ...failed, outcome: 'quarantined' }, 'quarantined')
            return result('unknown', `${said}; ${base.why}; ${sure.why}`, failed, failureReason(head.beside, ran.failure))
          }
          const why = base ? `; ${base.alike ? "base's app doesn't start either, and stops in the same way" : base.why}` : ''
          return result('unknown', `${said}${why}`, failed, failureReason(head.beside, ran.failure))
        }
        // `silent`: NEAT knows nothing the app would answer, so up means still running. Otherwise it has to answer.
        const staysUp = async (silent: boolean): Promise<GateProviderResult> => {
          const up = silent ? { staysUpMs: options.staysUpMs ?? STAYS_UP_MS } : {}
          const at = Date.now()
          const ran = await withSandboxedApp(ctx.headDir, { ...head.options, ...up }, async (app) => app.bootMs)
          for (const n of ran.notes) notes.add(n)
          if (!ran.ok) return notStarted(ran, Date.now() - at, up)
          appAnswers = [{ ran: false, stayedUp: true }]
          return result('judged', silent ? 'the app started and stayed up. NEAT found no route to call' : 'the app started and answered. NEAT called no route of it', { ...none, bootMs: ran.value, outcome: 'stays-up' })
        }
        if (calls.length === 0) {
          if (gone.length > 0 && !hasRoutes(ctx.headGraph)) return nothingLeft(gone, { ...none, outcome: 'all-removed', ...tellRemoved(gone) })
          Object.assign(none, tellRemoved(gone))
          const leftOut = plan.others.filter((r) => ['ALL', ...SAFE_METHODS].includes(r.method))
          const known = plan.skipped.length + leftOut.length
          if (known > 0) {
            // Routes it could have read and never called are no evidence, so never a pass.
            const why = [
              ...(denied.length > 0 ? [`${denied.length} skipped as destructive GETs (${named(denied, false)})`] : []),
              ...(leftOut.length > 0 ? [`${leftOut.length} left out by routes.methods in .neat/qa.json (${named(leftOut, false)})`] : []),
            ].join('; ')
            return result('unknown', `NEAT knows of ${known} ${known === 1 ? 'route' : 'routes'} it could read and called none: ${why}`, { ...none, outcome: 'none-callable' }, 'nothing-judged')
          }
          // No route to call and still an app: a worker, a bot, or one with only pages or only writes. It has to start.
          const inSettings = starts.base !== undefined || starts.head !== undefined
          if (inSettings || hasRoutes(ctx.headGraph)) {
            if (plan.others.length > 0) notes.add(uncalledWhy(plan.others))
            Object.assign(none, await tellUntested(plan.others.filter(isWrite)))
            return staysUp(!hasRoutes(ctx.headGraph))
          }
          // No app is not a failure: it blocks nothing, and the run says App Not Runnable (pr-verdict.ts).
          const why = 'NEAT found no app to run'
          return emptyPass('routes', why, { note: why, empty: 'nothing-to-check' }, { evidence: { ...none, noApp: true, outcome: 'no-routes' } })
        }
        // A second start gets a new database too, so its answers don't depend on what the first one left.
        const startAgain = async (app: BootedApp, beside: DatabaseBeside | null, until: number): Promise<{ failure: BootFailure; detail: string } | null> => {
          if (beside) {
            await app.stop()
            if (!(await beside.renew())) return { failure: 'sandbox-failed', detail: beside.failed() ?? "the run's database could not be started" }
          }
          return app.restart(Math.max(1, until - Date.now()))
        }
        // Declared routes, then handlers that serve every method, then the new ones among those. Each group is
        // asked in full, its slash redirects included, before the next can take the app down.
        // `up` is told whether the app had stopped answering once the handlers that serve every method were
        // asked, when one of those gave no answer.
        const ask = async (app: BootedApp, list: readonly RouteCall[], stopAt?: number, up?: { stopped: boolean }): Promise<AppResponse[] | null> => {
          const answers = new Map<RouteCall, AppResponse>()
          for (const group of [list.filter((c) => !c.everyMethod), list.filter((c) => c.everyMethod && !isNew(c)), list.filter(isNew)]) {
            if (group.length === 0) continue
            const got = await sendPastSlash(app, group, stopAt)
            if (got === null) return null
            group.forEach((c, i) => answers.set(c, got[i]!))
            if (up && group.some((c, i) => silentEvery(c, got[i]!.status) && !isNew(c))) up.stopped = !(await app.alive(stopAt === undefined ? undefined : Math.max(1, stopAt - Date.now())))
          }
          return list.map((c) => answers.get(c)!)
        }
        const isError = (status: number | null): boolean => status === null || status >= 500
        // A fresh start for calls an app that stopped never got to. Null when they can't be made.
        const askAgain = async (app: BootedApp, beside: DatabaseBeside | null, list: readonly RouteCall[], tookMs: number): Promise<{ answers: AppResponse[]; stopped: boolean } | null> => {
          if (stopAt - Date.now() < tookMs * 1.1 || (await startAgain(app, beside, stopAt))) return null
          const up = { stopped: false }
          const answers = await ask(app, list, stopAt, up)
          return answers && { answers, stopped: up.stopped }
        }

        // Calls that say a declared route isn't there: base is asked whether it was (routes-both-sides.ts).
        const onBasePlan = new Set(basePlan.calls.map((c) => `${c.method} ${c.path}`))
        const mayHaveStopped = (c: RouteCall, status: AppStatus): boolean => notServed(status) && !c.standIn && !c.gone && !c.everyMethod && !c.prefixUnknown && onBasePlan.has(`${c.method} ${c.path}`)
        const worse = (c: RouteCall, head: AppStatus, base: AppStatus): boolean => (isError(head) ? !isError(base) : mayHaveStopped(c, head) && stoppedServing(head, base))
        const headAt = Date.now()
        const ran = await withSandboxedApp(ctx.headDir, head.options, async (app) => {
          const sentAt = Date.now()
          const up = { stopped: false }
          const responses = await ask(app, calls, undefined, up)
          const tookMs = (head.beside?.tookMs() ?? 0) + app.bootMs + (Date.now() - sentAt)
          // A removed page that still answers may be one page the app gives for every address.
          const pageLeft = responses !== null && calls.some((c, i) => c.page && !isError(responses[i]!.status) && !notServed(responses[i]!.status))
          const nowhere = pageLeft ? ((await sendPastSlash(app, [{ method: 'GET', path: NOWHERE, pathTemplate: NOWHERE, standIn: false }]))?.[0]?.status ?? null) : null
          const stood = responses === null ? { never: [], perhaps: [] } : await standIns(app, calls.filter((c) => !c.page), responses.filter((_r, i) => !calls[i]!.page))
          const first = { responses, bootMs: app.bootMs, nowhere, stood }
          const failing = calls.filter((call, i) => responses !== null && !isNew(call) && (isError(responses[i]?.status ?? null) || mayHaveStopped(call, responses[i]?.status ?? null)))
          if (responses === null || failing.length === 0) return first
          // Something errors on head. Ask base the same calls to see which of them are new. Head's
          // app makes room for base's; its image is kept for the second start.
          await app.stop()
          const headStatus = (c: RouteCall): AppStatus => responses[calls.indexOf(c)]?.status ?? null
          // The handlers that serve every method and gave no answer on either side, and those nobody could ask.
          let silent: RouteCall[] = []
          const lost = new Set<RouteCall>()
          const baseUp = { stopped: false }
          const onBaseSide = side(ctx.baseDir)
          const base = await withSandboxedApp(ctx.baseDir, onBaseSide.options, async (b) => {
            const askedAt = Date.now()
            const statuses = (await ask(b, failing, undefined, baseUp))?.map((r) => r.status) ?? null
            if (statuses === null) return null
            silent = failing.filter((c, i) => silentEvery(c, statuses[i]!) && silentEvery(c, headStatus(c)))
            if (!baseUp.stopped || silent.length === 0) return statuses
            const more = await askAgain(b, onBaseSide.beside, silent, (onBaseSide.beside?.tookMs() ?? 0) + b.bootMs + (Date.now() - askedAt))
            silent.forEach((c, i) => {
              const status = more?.answers[i]?.status ?? null
              statuses[failing.indexOf(c)] = status
              if (status === null && (more === null || more.stopped)) lost.add(c)
            })
            return statuses
          })
          for (const n of base.notes) notes.add(n)
          if (base.ok && base.value !== null && up.stopped && silent.length > 0) {
            const onBase = base.value
            // When only head's app stopped, the change may be why, so its silence isn't explained away.
            const list = baseUp.stopped ? silent.filter((c) => !lost.has(c)) : []
            const more = list.length > 0 ? await askAgain(app, head.beside, list, tookMs) : null
            list.forEach((c, i) => {
              const response = more?.answers[i]
              if (response && response.status !== null) responses[calls.indexOf(c)] = response
            })
            if (more === null || more.stopped) for (const c of silent) if (headStatus(c) === null && onBase[failing.indexOf(c)] === null) lost.add(c)
          }
          const seen = { ...first, failing, lost, base, baseDatabase: onBaseSide.beside }
          const statusesOnBase = base.ok ? base.value : null
          if (statusesOnBase === null || !failing.some((c, i) => worse(c, headStatus(c), statusesOnBase[i]!))) return seen
          // Some are. Head gets what base got, a fresh start and only those calls, before any is a fail.
          if (stopAt - Date.now() < tookMs * 1.1) return { ...seen, again: { late: 'not-started' as const } }
          const refused = await startAgain(app, head.beside, stopAt)
          const statuses = refused ? null : ((await ask(app, failing, stopAt))?.map((r) => r.status) ?? null)
          if (statuses === null && Date.now() >= stopAt) return { ...seen, again: { late: 'cut-short' as const } }
          return { ...seen, again: refused ? { refused } : { statuses } }
        })
        for (const n of ran.notes) notes.add(n)
        if (!ran.ok) return notStarted(ran, Date.now() - headAt)
        const { responses: answers, bootMs, nowhere, stood, failing = [], lost = new Set<RouteCall>(), base, baseDatabase = null, again }: HeadRun = ran.value
        if (answers === null) {
          // The driver is NEAT's: calls that couldn't be made are its side (neat#2238).
          return result('unknown', 'the app booted, but the route calls could not be made', {
            ...none,
            bootMs,
            outcome: 'calls-failed',
          }, 'sandbox-unavailable')
        }
        const pages = [
          ...new Set(
            calls
              .map((call, i) => ({ call, response: answers[i] }))
              .filter(({ call, response }) => call.method === 'GET' && !call.page && response !== undefined && servesPage({ template: call.pathTemplate, status: response.status, contentType: response.contentType ?? undefined }))
              .map(({ call }) => call.pathTemplate),
          ),
        ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        const at = calls.map((call, i) => ({ call, status: answers[i]?.status ?? null }))
        // Where each call sits among those base was asked.
        const nth = new Map(failing.map((call, i) => [call, i]))
        const onBase = (call: RouteCall): number | null => (base?.ok ? (base.value?.[nth.get(call)!] ?? null) : null)
        // Without its prefix, a route's answer may be another route's or a catch-all's. So only an error that
        // base doesn't have says something, by the same rules as for any other route.
        const says = (r: (typeof at)[number]): boolean => isError(r.status) && !isNew(r.call) && !(base?.ok && base.value !== null && isError(onBase(r.call)))
        const unsure = at.filter((r) => r.call.prefixUnknown && !says(r))
        // Nobody declared a GET for these, and no answer on either side says nothing about the change.
        const mute = at.filter((r) => silentEvery(r.call, r.status) && !lost.has(r.call) && !unsure.includes(r) && !isNew(r.call) && base?.ok && base.value !== null && onBase(r.call) === null)
        // Head's code dropped these and its app doesn't serve them: removed, which alone is no break.
        const droppedCalls = at.filter((r) => isRemoved(r.call, r.status, nowhere))
        const removed = removedOf(gone, at.map((r) => ({ ...r, removed: droppedCalls.includes(r) })))
        const asked = at.filter((r) => !unsure.includes(r) && !mute.includes(r) && !droppedCalls.includes(r))
        const total = asked.length
        const headMs = Date.now() - headAt
        const from = new Map<AppAnswer, RouteCall>()
        // A route that gave another media type on base may now be a second catch-all's answer, or its own error page.
        // The pass rule asks this, and only when the pass rests on it (gate-answers.ts).
        sameOnBase = async (list) => {
          if (stopAt - Date.now() < headMs * 1.1) return new Set()
          const open = list.filter((a) => from.has(a))
          const there = await withSandboxedApp(ctx.baseDir, { ...side(ctx.baseDir).options, stopAt }, (b) => ask(b, open.map((a) => from.get(a)!), stopAt))
          const got = there.ok ? there.value : null
          return new Set(open.filter((a, i) => is2xx(got?.[i]) && got![i]!.contentType === answers[calls.indexOf(from.get(a)!)]!.contentType))
        }
        const uncompared: RouteCall[] = []
        // An error says nothing of the app, on base too or not, and neither does a 404.
        appAnswers = asked.filter((r) => !isError(r.status) && r.status !== 404).map(({ call, status }) => {
          const services = plan.owners.get(`${call.method} ${call.path}`)
          const never = stood.never.includes(call)
          // HTML may be an error page. A route that is new in this change has no answer on base to hold it against, and the result says so.
          const html = servesPage({ template: call.pathTemplate, status, contentType: answers[calls.indexOf(call)]!.contentType ?? undefined })
          const isOnBase = onBasePlan.has(`${call.method} ${call.path}`)
          const askBase = !never && ((html && isOnBase) || stood.perhaps.includes(call))
          if (html && !isOnBase && !never && !askBase) uncompared.push(call)
          const answer: AppAnswer = { ran: status! < 300 && !never, method: call.method, path: call.pathTemplate, ...(never ? { anyAddress: true } : {}), ...(askBase ? { askBase: true } : {}), ...(services && services.size > 0 ? { services: [...services] } : {}) }
          from.set(answer, call)
          return answer
        })
        if (uncompared.length > 0) notes.add(`${named(uncompared)}: new ${uncompared.length === 1 ? 'route' : 'routes'}, nothing to compare ${uncompared.length === 1 ? 'its page' : 'their pages'} with`)
        const notCertain = `${unsure.length} not checked for certain, because NEAT can't read the prefix ${unsure.length === 1 ? 'it is' : 'they are'} served under (${named(unsure.map((r) => r.call), false)})`
        const locked = asked
          .map(({ call, status }): LockedRoute | null => {
            return status === 401 || status === 403
              ? { method: call.method, pathTemplate: call.pathTemplate, status, standIn: call.standIn }
              : null
          })
          .filter((r): r is LockedRoute => r !== null)
          .sort((a, b) => (a.pathTemplate < b.pathTemplate ? -1 : a.pathTemplate > b.pathTemplate ? 1 : a.method.localeCompare(b.method)))
        const counts: Omit<SandboxRoutesEvidence, 'outcome' | 'errored' | 'alreadyErroring'> = {
          called: total,
          calledWithStandIns: asked.filter((r) => r.call.standIn).length,
          bootMs,
          ...skips,
          pageTemplates: pages.slice(0, PAGE_TEMPLATE_CAP),
          pageTemplateCount: pages.length,
          locked: locked.slice(0, ERRORED_CAP),
          lockedCount: locked.length,
          ...(unsure.length > 0
            ? {
                uncertain: unsure.slice(0, ERRORED_CAP).map(({ call, status }) => ({ method: call.method, pathTemplate: call.pathTemplate, status, ...(call.everyMethod ? { everyMethod: true as const } : {}) })),
                uncertainCount: unsure.length,
              }
            : {}),
          ...tellRemoved(removed),
          ...(mute.length > 0 ? { unanswered: mute.slice(0, ERRORED_CAP).map((r) => ({ pathTemplate: r.call.pathTemplate })), unansweredCount: mute.length } : {}),
        }
        if (asked.length === 0 && droppedCalls.length > 0 && !hasRoutes(ctx.headGraph)) return nothingLeft(removed, { ...counts, errored: [], alreadyErroring: 0, outcome: 'all-removed' })
        const refusedWrite = (r: (typeof at)[number]): boolean => isWrite(r.call) && r.status !== null && r.status >= 400 && r.status < 500
        const writes = [...plan.others.filter(isWrite), ...asked.filter(refusedWrite).map(({ call }) => ({ method: call.method, pathTemplate: call.pathTemplate }))]
        Object.assign(counts, await tellUntested(writes))
        if (asked.length > 0 && asked.every((r) => refusedWrite(r) && !(base?.ok && base.value !== null && nth.has(r.call) && worse(r.call, r.status, onBase(r.call))))) {
          return result('unknown', `called ${asked.length} ${asked.length === 1 ? 'write' : 'writes'} with no body and the app refused ${asked.length === 1 ? 'it' : 'each'}, so NEAT tested nothing`, { ...counts, errored: [], alreadyErroring: 0, outcome: 'only-refused-writes' }, 'nothing-judged')
        }
        const missed = asked.filter((r) => lost.has(r.call)).map((r) => r.call)
        if (missed.length > 0) {
          const say = (who: string): string => `the app stopped answering before ${who} gave an answer, so NEAT didn't check ${missed.length === 1 ? 'it' : 'them'}`
          appStopped = { full: say(named(missed)), short: say(`${missed.length} ${missed.length === 1 ? 'route' : 'routes'}`) }
        }
        if (mute.length > 0) {
          const say = (who: string): string => `${who} gave no answer on head or on base, which doesn't count: nobody declared a GET for ${mute.length === 1 ? 'it' : 'them'}`
          silentHandlers = { full: say(named(mute.map((r) => r.call))), short: say(`${mute.length} ${mute.length === 1 ? 'handler' : 'handlers'} that ${mute.length === 1 ? 'serves' : 'serve'} every method`) }
          // Leaving them out must not make a pass in which no route was checked. An error left over is judged below.
          if (!asked.some((r) => !isNew(r.call) && r.status !== 404)) {
            if (unsure.length > 0) notes.add(notCertain)
            return result('unknown', 'NEAT checked no route: none that somebody declared answered anything but a 404', { ...counts, errored: [], alreadyErroring: 0, outcome: 'none-answered' }, 'nothing-judged')
          }
        }
        if (total === 0) {
          if (unsure.length === 0) {
            appAnswers = [{ ran: false, stayedUp: true }]
            return result('judged', 'the app started and answered. Every route NEAT could call is gone with this change', { ...counts, errored: [], alreadyErroring: 0, outcome: 'stays-up' })
          }
          const why = `called no route it can judge: ${notCertain}`
          return emptyPass('routes', why, { note: why, empty: 'nothing-to-check' }, { evidence: { ...counts, errored: [], alreadyErroring: 0, outcome: 'passed' } })
        }
        if (unsure.length > 0) notes.add(notCertain)
        const noun = total === 1 ? 'route' : 'routes'
        const erring = asked.filter((r) => isError(r.status))
        // Declared, answered on base, and not found on head: a break like an error is.
        const stopped = asked.filter((r) => mayHaveStopped(r.call, r.status) && base?.ok && base.value !== null && stoppedServing(r.status, onBase(r.call)))
        if (base && !(base.ok && base.value !== null) && asked.some((r) => mayHaveStopped(r.call, r.status)) && !erring.some((r) => !isNew(r.call))) notes.add("some routes answered 404, and base's app couldn't be asked whether that is new")
        const onHead = [...erring.filter((r) => !isNew(r.call)), ...stopped]
        const uncounted = erring.filter((r) => isNew(r.call))
        if (uncounted.length > 0) {
          counts.uncounted = uncounted.slice(0, ERRORED_CAP).map((r) => ({ pathTemplate: r.call.pathTemplate, status: r.status }))
          notes.add(`${named(uncounted.map((r) => r.call))} gave an error, which doesn't count: ${uncounted.length === 1 ? 'the route is' : 'the routes are'} new, and nobody declared a GET for ${uncounted.length === 1 ? 'it' : 'them'}`)
        }
        // An app answers 404 to a route it doesn't have, so nothing but 404s is no evidence (section 5). A new
        // handler that serves every method is left out of that question, whatever it answered, and so is a route
        // whose prefix can't be read, unless its error counts.
        const declared = asked.filter((r) => !isNew(r.call))
        const notFound = (list: typeof declared): boolean => list.length > 0 && list.every((r) => r.status === 404)
        const each = (n: number): string => (n === 1 ? 'it' : 'each')
        if (stopped.length === 0 && notFound(declared)) {
          const n = declared.length
          if (declared.some((r) => !r.call.standIn)) {
            return result('unknown', `called ${n} ${n === 1 ? 'route' : 'routes'} in the sandbox and ${each(n)} answered 404, so NEAT can't say that the app it started serves ${n === 1 ? 'it' : 'them'}`, { ...counts, errored: [], alreadyErroring: 0, outcome: 'all-not-found' }, 'nothing-judged')
          }
          const only = `${n === 1 ? 'the one declared route' : `all ${n} declared routes`} answered 404: NEAT had no record to open`
          uncovered = { full: only, short: only }
        } else {
          const owners = ({ call }: (typeof declared)[number]): Set<string> => plan.owners.get(`${call.method} ${call.path}`)!
          const by = (service: string): typeof declared => declared.filter((r) => owners(r).has(service))
          const silent = [...new Set(declared.flatMap((r) => [...owners(r)]))].sort().filter((s) => notFound(by(s)) && !by(s).some((r) => stopped.includes(r)))
          if (silent.length > 0) {
            const [n, more] = [new Set(silent.flatMap(by)).size, silent.length - 3]
            counts.notChecked = { routes: n, services: silent.slice(0, ERRORED_CAP) }
            const say = (whose: string): string => `${n} ${n === 1 ? 'route' : 'routes'} of ${whose} not checked: ${each(n)} answered 404`
            uncovered = { full: say(`${silent.slice(0, 3).join(', ')}${more > 0 ? ` and ${more} more` : ''}`), short: say(silent.length === 1 ? 'another service' : `${silent.length} services`) }
          }
        }
        if (uncounted.length === total) {
          const why = `called ${total} new ${noun} in the sandbox, with no answer to judge`
          return emptyPass('routes', why, { note: why, empty: 'nothing-to-check' }, { evidence: { ...counts, errored: [], alreadyErroring: 0, outcome: 'passed' } })
        }
        if (onHead.length === 0) {
          return result('judged', `called ${total} ${noun} in the sandbox, ${uncounted.length === 0 ? 'none errored' : total - uncounted.length === 1 ? 'the other answered' : `the other ${total - uncounted.length} answered`}`, {
            ...counts,
            errored: [],
            alreadyErroring: 0,
            outcome: 'passed',
          })
        }

        if (!base) throw new Error('routes: head has errors and base was not asked')
        if (!base.ok) {
          return result('unknown', `${onHead.length} of ${total} routes error on head, and base could not be booted to compare`, {
            ...counts,
            errored: [],
            alreadyErroring: 0,
            outcome: 'base-not-bootable',
            baseFailure: base.failure,
          }, failureReason(baseDatabase, base.failure))
        }
        const baseStatuses = base.value
        if (baseStatuses === null) {
          return result('unknown', `${onHead.length} of ${total} routes error on head, and the calls to base could not be made`, {
            ...counts,
            errored: [],
            alreadyErroring: 0,
            outcome: 'base-calls-failed',
          }, 'sandbox-unavailable')
        }
        const second = again && 'statuses' in again ? again.statuses : null
        const compared = onHead.map(({ call, status }) => ({
          method: call.method,
          pathTemplate: call.pathTemplate,
          status,
          baseStatus: onBase(call),
          standIn: call.standIn,
          ...(call.everyMethod ? { everyMethod: true as const } : {}),
          ...(call.prefixUnknown ? { prefixUnknown: true as const, path: call.path } : {}),
        }))
        const first = compared.filter((r) => !isError(r.baseStatus))
        const errored = compared.filter((r, i) => !isError(r.baseStatus) && second !== null && worse(onHead[i]!.call, second[nth.get(onHead[i]!.call)!] ?? null, r.baseStatus))
        const notCompared = compared.filter((r) => r.baseStatus === null)
        const alreadyErroring = compared.length - first.length - notCompared.length
        const unconfirmed = first.filter((r) => !errored.includes(r))
        const evidence = {
          ...counts,
          errored: errored.slice(0, ERRORED_CAP),
          alreadyErroring,
          ...(notCompared.length > 0 ? { notCompared: notCompared.slice(0, ERRORED_CAP), notComparedCount: notCompared.length } : {}),
          ...(unconfirmed.length > 0 ? { unconfirmed: unconfirmed.slice(0, ERRORED_CAP) } : {}),
          ...(second ? { rerun: { first: first.length, again: errored.length } } : {}),
        }
        const unanswered = `${notCompared.length} of ${total} ${noun} ${notCompared.length === 1 ? 'errors' : 'error'} on head and got no answer at all on base, so NEAT can't say whether this change broke ${notCompared.length === 1 ? 'it' : 'them'}: ${named(notCompared)}`
        if (first.length === 0 && notCompared.length > 0) {
          const alike = alreadyErroring > 0 ? `. ${alreadyErroring} ${alreadyErroring === 1 ? 'other errors' : 'others error'} on base and head alike` : ''
          return result('unknown', `${unanswered}${alike}`, { ...evidence, outcome: 'not-compared' }, 'nothing-judged')
        }
        if (notCompared.length > 0) notes.add(unanswered)
        if (first.length === 0) {
          return result('judged', `called ${total} ${noun} in the sandbox, ${alreadyErroring} error on base and head alike, none newly`, {
            ...evidence,
            outcome: 'passed',
          })
        }
        const kinds = stopped.length > 0 ? '5xx, no answer, or a 404 where base answered' : '5xx or no answer'
        const newly = `${first.length} of ${total} routes error on head and did not on base (${kinds}): ${named(first)}`
        if (again && 'late' in again) {
          const why = again.late === 'not-started' ? "the run had no time left to ask them again, so it can't say whether they fail every time" : "asking them again was stopped when the run's time ran out, so it can't say whether they fail every time"
          return result('unknown', `${newly}; ${why}`, { ...evidence, outcome: 'no-time-to-rerun' }, 'budget')
        }
        if (again && 'refused' in again) {
          return result('unknown', `${newly}; head's app could not be started a second time to check: ${again.refused.detail}`, { ...evidence, outcome: again.refused.failure }, failureReason(head.beside, again.refused.failure))
        }
        if (second === null) {
          return result('unknown', `${newly}; the calls could not be made a second time to check`, { ...evidence, outcome: 'rerun-calls-failed' }, 'sandbox-unavailable')
        }
        if (errored.length === 0) {
          return result('unknown', `${named(first)} gave an error${first.length === 1 ? '' : ' each'}, and answered when asked again after a fresh start, so NEAT can't say whether this change broke ${first.length === 1 ? 'it' : 'them'}. An app that goes down after answering an earlier call looks like this too`, { ...evidence, outcome: 'quarantined' }, 'quarantined')
        }
        // The failing routes by name. The others are only counted here, so nobody looks there first.
        const others = unconfirmed.length === 0 ? '' : `. ${unconfirmed.length} ${unconfirmed.length === 1 ? 'other' : 'others'} gave an error once and answered when asked again, so ${unconfirmed.length === 1 ? "it doesn't count as a failure" : "they don't count as failures"}`
        return result('fail', `${errored.length} of ${total} routes ${errored.length === 1 ? 'errors' : 'error'} on head and not on base (${kinds}), and errored again on a second start: ${named(errored)}${others}`, {
          ...evidence,
          outcome: 'failed',
        })
      })()
      const held = await withPackageStart(ctx, main, (dir) => side(dir).options, (options.deadline ?? Infinity) - RERUN_RESERVE_MS, notes)
      const out: GateProviderResult = held.status === 'pass' ? { ...held, answers: appAnswers, ...(sameOnBase ? { sameOnBase } : {}) } : held
      // Whatever the outcome, the report says what it didn't do (pages, which ui opens) or
      // couldn't (a Dockerfile built without stage labels).
      // A pass opens with the writes nobody tested, so it never looks complete. Anything else opens with its own reason.
      const leads = out.status === 'pass' ? untested : undefined
      const tails = [uncovered, appStopped, silentHandlers, leads ? undefined : untested].filter((t) => t !== undefined)
      const said = [...tails.map((t) => t.full), ...notes]
      const rest = [out.detail, ...said].join('; ')
      const detail = leads ? `${leads.full}. ${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : rest
      if (!leads && tails.length === 0) return { ...out, detail }
      const note = (size: 'full' | 'short'): string => [...(leads ? [leads[size]] : []), ...(out.coverage ? [out.coverage.note] : []), ...tails.map((t) => t[size])].join('; ')
      const full = note('full')
      return { ...out, detail, coverage: { ...out.coverage, note: full.length <= NOTE_MAX ? full : note('short'), ...(leads ? { untested: leads.line } : {}) } } as GateProviderResult
    },
  }
}
