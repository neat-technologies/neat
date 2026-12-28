import type { GateUnknownReason } from '@neat.is/types'
import { NodeType, isPageRoute, type RouteNode } from '@neat.is/types'
import { emptyPass, providerStatus, type GateConditionProvider, type GateProviderResult, type ProviderStatus } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { bootFailureReason, withSandboxedApp, type AppRequest, type AppResponse, type AppStatus, type BootFailure } from './app.js'
import { isDestructiveGet } from './destructive-get.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { servesPage } from './page-answer.js'

// The gate's `routes` condition (#1777): boot the head checkout's app in the sandbox and call
// every route NEAT extracted from it. A route that answers 5xx, or does not answer, is an
// error. A 4xx is an answer: most routes called with no credentials and a made-up id say
// 401 or 404, and that is the app working.
//
// An erroring route only fails the condition when it is a regression. When head has errors,
// the base checkout is booted the same way and asked every call head was, in the same order. A
// route that errors on both was already broken and is counted, not failed. If base cannot be
// booted there is nothing to compare against, and the condition is unknown. A route that errors
// on head alone is asked once more of a fresh start of head's app, with all the others, and
// fails the condition only when it errors again (sandbox-qa.md section 5, Flakes; neat#2510).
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
}

/** A route the check left uncalled, and why (sandbox-qa.md section 5, recon-flows.md section 4). */
export interface SkippedRoute {
  method: string
  pathTemplate: string
  reason: 'destructive-get'
}

export interface RouteCall extends AppRequest {
  pathTemplate: string
  // True when the path had parameters and was called with stand-in values.
  standIn: boolean
}

export interface ErroredRoute {
  method: string
  pathTemplate: string
  status: number | null
  // What the same call answered on base.
  baseStatus: number | null
  standIn: boolean
}

/** A route that answered 401 or 403 on head to a call with no credentials (sandbox-qa.md section 5). */
export interface LockedRoute {
  method: string
  pathTemplate: string
  status: 401 | 403
  standIn: boolean
}

export interface SandboxRoutesEvidence {
  outcome: 'passed' | 'failed' | 'no-routes' | 'calls-failed' | 'base-not-bootable' | 'base-calls-failed' | 'quarantined' | 'stopped-on-both' | 'rerun-calls-failed' | BootFailure
  called: number
  // How many of those calls used stand-in values for path parameters.
  calledWithStandIns: number
  // The routes that error on head, both times, and did not on base, by template. Capped, so one broken
  // app cannot fill a verdict.
  errored: ErroredRoute[]
  // How many routes error on head and on base alike.
  alreadyErroring: number
  // How many routes head's app never got to before it stopped by itself, as base's did too.
  notReached?: number
  // Head's second run, only when a route errored on head alone: how many of those errored again.
  rerun?: { first: number; again: number }
  // Routes never called because their template is on the destructive-GET list. Capped like
  // `errored`; `skippedCount` is the full count.
  skipped: SkippedRoute[]
  skippedCount: number
  bootMs: number | null
  // Why base could not be booted, when that is the outcome.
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
  const filled = template
    .replace(/\[\.\.\.[^\]]+\]|\*+/g, 'x')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*\??|\{[^}]+\}|\[[^\]]+\]|<[^>]+>/g, '1')
  return filled.startsWith('/') ? filled : `/${filled}`
}

const isError = (status: AppStatus): boolean => status === null || status >= 500

/** Where a run's answers end: every call from here on went without one. */
const answersEnd = (statuses: readonly AppStatus[]): number => statuses.reduce<number>((end, s, i) => (s === null ? end : i + 1), 0)

const withLeadingSlash = (template: string): string => (template.startsWith('/') ? template : `/${template}`)

/** Whether a graph has any route the check would call. With none, the check does not apply. */
export function routesApplicable(graph: NeatGraph, methods: readonly string[] = SAFE_METHODS, denyWords: readonly string[] = []): boolean {
  return routeCalls(graph, methods, denyWords).length > 0
}

/** The calls to make for a graph: one per distinct method and path, for the allowed methods. */
export function routeCalls(graph: NeatGraph, methods: readonly string[] = SAFE_METHODS, denyWords: readonly string[] = []): RouteCall[] {
  return routePlan(graph, methods, denyWords).calls
}

/**
 * The calls to make, and the routes left out because their template is on the
 * destructive-GET list (`isDestructiveGet`, core's words plus `denyWords`). A skipped route
 * is never called, whatever its method. `pages` counts the declared pages, which are never called
 * here: the `ui` check opens and reports them (recon-ui.md section 3, neat#2452).
 */
export function routePlan(
  graph: NeatGraph,
  methods: readonly string[] = SAFE_METHODS,
  denyWords: readonly string[] = [],
): { calls: RouteCall[]; skipped: SkippedRoute[]; pages: number } {
  const allowed = new Set(methods.map((m) => m.toUpperCase()))
  const seen = new Set<string>()
  const calls: RouteCall[] = []
  const skipped: SkippedRoute[] = []
  let pages = 0
  graph.forEachNode((_id, attrs) => {
    if (attrs.type !== NodeType.RouteNode) return
    if (isPageRoute(attrs)) {
      pages++
      return
    }
    const route = attrs as RouteNode
    const method = route.method.toUpperCase()
    if (!allowed.has(method)) return
    const key = `${method} ${route.pathTemplate}`
    if (seen.has(key)) return
    seen.add(key)
    if (isDestructiveGet(route.pathTemplate, denyWords)) {
      skipped.push({ method, pathTemplate: route.pathTemplate, reason: 'destructive-get' })
      return
    }
    const path = fillPathTemplate(route.pathTemplate)
    if (calls.some((c) => c.method === method && c.path === path)) return
    calls.push({ method, path, pathTemplate: route.pathTemplate, standIn: path !== withLeadingSlash(route.pathTemplate) })
  })
  calls.sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)))
  skipped.sort((a, b) => a.pathTemplate.localeCompare(b.pathTemplate) || a.method.localeCompare(b.method))
  return { calls, skipped, pages }
}

/** What head's app answered, and what came of holding it against base's. Calls are by their place in the list. */
interface HeadRun {
  responses: AppResponse[] | null
  bootMs: number
  base?: { ok: true; statuses: AppStatus[] | null } | { ok: false; failure: BootFailure }
  /** Erroring on head and not on base. */
  fresh?: number[]
  /** Of those, the ones head's app got to, or that base's app was still up to answer. */
  reached?: number[]
  again?: { refused: { failure: BootFailure; detail: string } } | { both: null } | { both: number[]; missed: number }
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
      const out = await (async (): Promise<GateProviderResult> => {
        const plan = routePlan(ctx.headGraph, options.methods, options.denyWords)
        const calls = plan.calls
        if (plan.pages > 0) notes.add(`${plan.pages} ${plan.pages === 1 ? 'page' : 'pages'} left to the ui check`)
        const skips = { skipped: plan.skipped.slice(0, ERRORED_CAP), skippedCount: plan.skipped.length }
        const none = { called: 0, calledWithStandIns: 0, errored: [], alreadyErroring: 0, bootMs: null, ...skips }
        if (calls.length === 0) {
          // Nothing to call is not a failure: a library has no server. The contract has no
          // "not applicable" status yet, so this is a pass that says so in its detail.
          const why = plan.skipped.length > 0 ? `${plan.skipped.length} skipped as destructive GETs, none left to call` : 'none extracted, not applicable'
          return emptyPass('routes', why, { note: why, empty: 'nothing-to-check' }, { evidence: { ...none, outcome: 'no-routes' } })
        }
        const appOptions = { exec, limits, installScripts: options.installScripts }
        const wire = (list: RouteCall[]): AppRequest[] => list.map(({ method, path }) => ({ method, path }))

        const erring = (statuses: readonly AppStatus[]): number[] => calls.flatMap((_c, i) => (isError(statuses[i] ?? null) ? [i] : []))

        const ran = await withSandboxedApp(ctx.headDir, appOptions, async (app): Promise<HeadRun> => {
          const responses = await app.send(wire(calls))
          const first = { responses, bootMs: app.bootMs }
          if (responses === null) return first
          const statuses = responses.map((r) => r.status)
          const onHead = erring(statuses)
          if (onHead.length === 0) return first
          // Something errors on head. Ask base every call to see which of them are new. Head's app
          // makes room for base's, and its image is kept for a second run.
          const headStopped = await app.stopped()
          await app.stop()
          const base = await withSandboxedApp(ctx.baseDir, appOptions, async (b) => ({ statuses: await b.call(wire(calls)), stopped: await b.stopped() }))
          for (const n of base.notes) notes.add(n)
          if (!base.ok) return { ...first, base }
          const { statuses: onBase, stopped: baseStopped } = base.value
          if (onBase === null) return { ...first, base: { ok: true, statuses: null } }
          const fresh = onHead.filter((i) => !isError(onBase[i] ?? null))
          // An app that stops by itself on both sides leaves its last routes uncalled on both.
          const uncalled = (own: readonly AppStatus[], stopped: boolean): number => (stopped && baseStopped ? answersEnd(own) : calls.length)
          const reached = fresh.filter((i) => i < uncalled(statuses, headStopped))
          const compared = { ...first, base: { ok: true as const, statuses: onBase }, fresh, reached }
          if (reached.length === 0) return compared
          const refused = await app.restart()
          if (refused) return { ...compared, again: { refused } }
          const second = await app.call(wire(calls))
          if (second === null) return { ...compared, again: { both: null } }
          const end = uncalled(second, await app.stopped())
          return { ...compared, again: { both: reached.filter((i) => isError(second[i] ?? null) && i < end), missed: reached.filter((i) => i >= end).length } }
        })
        for (const n of ran.notes) notes.add(n)
        if (!ran.ok) {
          return result('unknown', `the app could not be booted in the sandbox: ${ran.detail}`, { ...none, outcome: ran.failure }, bootFailureReason(ran.failure))
        }
        const { responses, bootMs, base, fresh = [], reached = [], again } = ran.value
        if (responses === null) {
          // The driver is NEAT's: calls that couldn't be made are its side (neat#2238).
          return result('unknown', 'the app booted, but the route calls could not be made', {
            ...none,
            bootMs,
            outcome: 'calls-failed',
          }, 'sandbox-unavailable')
        }
        const statuses = responses.map((r) => r.status)
        const pages = [
          ...new Set(
            calls
              .map((call, i) => ({ call, response: responses[i] }))
              .filter(({ call, response }) => call.method === 'GET' && response !== undefined && servesPage({ template: call.pathTemplate, status: response.status, contentType: response.contentType ?? undefined }))
              .map(({ call }) => call.pathTemplate),
          ),
        ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        const locked = calls
          .map((call, i): LockedRoute | null => {
            const status = statuses[i]
            return status === 401 || status === 403
              ? { method: call.method, pathTemplate: call.pathTemplate, status, standIn: call.standIn }
              : null
          })
          .filter((r): r is LockedRoute => r !== null)
          .sort((a, b) => (a.pathTemplate < b.pathTemplate ? -1 : a.pathTemplate > b.pathTemplate ? 1 : a.method.localeCompare(b.method)))
        const counts = {
          called: calls.length,
          calledWithStandIns: calls.filter((c) => c.standIn).length,
          bootMs,
          ...skips,
          pageTemplates: pages.slice(0, PAGE_TEMPLATE_CAP),
          pageTemplateCount: pages.length,
          locked: locked.slice(0, ERRORED_CAP),
          lockedCount: locked.length,
        }
        const noun = calls.length === 1 ? 'route' : 'routes'
        const onHead = calls.map((call, i) => ({ call, status: statuses[i] ?? null })).filter((r) => isError(r.status))
        if (onHead.length === 0) {
          return result('judged', `called ${calls.length} ${noun} in the sandbox, none errored`, {
            ...counts,
            errored: [],
            alreadyErroring: 0,
            outcome: 'passed',
          })
        }

        if (!base) throw new Error('routes: head has errors and base was not asked')
        if (!base.ok) {
          return result('unknown', `${onHead.length} of ${calls.length} routes error on head, and base could not be booted to compare`, {
            ...counts,
            errored: [],
            alreadyErroring: 0,
            outcome: 'base-not-bootable',
            baseFailure: base.failure,
          }, bootFailureReason(base.failure))
        }
        const baseStatuses = base.statuses
        if (baseStatuses === null) {
          return result('unknown', `${onHead.length} of ${calls.length} routes error on head, and the calls to base could not be made`, {
            ...counts,
            errored: [],
            alreadyErroring: 0,
            outcome: 'base-calls-failed',
          }, 'sandbox-unavailable')
        }
        const describe = (i: number): ErroredRoute => ({
          method: calls[i]!.method,
          pathTemplate: calls[i]!.pathTemplate,
          status: statuses[i] ?? null,
          baseStatus: baseStatuses[i] ?? null,
          standIn: calls[i]!.standIn,
        })
        const alreadyErroring = onHead.length - fresh.length
        const both = again && 'both' in again ? again.both : null
        const missed = fresh.length - reached.length + (again && 'missed' in again ? again.missed : 0)
        const evidence = {
          ...counts,
          errored: (both ?? []).map(describe).slice(0, ERRORED_CAP),
          alreadyErroring,
          ...(missed > 0 ? { notReached: missed } : {}),
          ...(both ? { rerun: { first: reached.length, again: both.length } } : {}),
        }
        if (fresh.length === 0) {
          return result('judged', `called ${calls.length} ${noun} in the sandbox, ${alreadyErroring} error on base and head alike, none newly`, {
            ...evidence,
            outcome: 'passed',
          })
        }
        const newly = `${reached.length} of ${calls.length} routes error on head and did not on base (5xx or no answer)`
        const stops = `the app stopped by itself while its routes were called, on base and on head, before it got to ${missed} of ${calls.length} on head, so they can't be put on this change`
        if (reached.length === 0) return result('unknown', stops, { ...evidence, outcome: 'stopped-on-both' }, 'service-exited')
        if (again && 'refused' in again) {
          return result('unknown', `${newly}, and head's app could not be started a second time to check: ${again.refused.detail}`, { ...evidence, outcome: again.refused.failure }, bootFailureReason(again.refused.failure))
        }
        if (both === null) {
          return result('unknown', `${newly}, and the calls could not be made a second time to check`, { ...evidence, outcome: 'rerun-calls-failed' }, 'sandbox-unavailable')
        }
        if (both.length > 0) {
          const once = reached.length - both.length
          return result('fail', `${both.length} of ${calls.length} routes error on head and did not on base (5xx or no answer), and error again on a second run${once > 0 ? `; ${once} more errored the first time only` : ''}`, {
            ...evidence,
            outcome: 'failed',
          })
        }
        if (missed > 0) return result('unknown', `${newly}, and none again on a second run; ${stops}`, { ...evidence, outcome: 'stopped-on-both' }, 'service-exited')
        return result('unknown', `${newly}. Started and called a second time, none did, so it can't be put on this change`, { ...evidence, outcome: 'quarantined' }, 'quarantined')
      })()
      // Whatever the outcome, the report says what it didn't do (pages, which ui opens) or
      // couldn't (a Dockerfile built without stage labels).
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
}
