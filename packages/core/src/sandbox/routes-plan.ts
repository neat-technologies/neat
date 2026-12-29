import { NodeType, isPageRoute, type RouteNode } from '@neat.is/types'
import type { GateContext } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../identity/route.js'
import type { AppRequest, AppStatus, BootFailure } from './app.js'
import { isDestructiveGet } from './destructive-get.js'
import { startedServices } from './started-service.js'

// What `routes` calls, and the evidence it leaves. The four steps after it read this file, and none of
// them is read here.

export const SAFE_METHODS = ['GET', 'HEAD'] as const

/** A route the check left uncalled, and why (sandbox-qa.md section 5, recon-flows.md section 4). */
export interface SkippedRoute {
  method: string
  pathTemplate: string
  reason: 'destructive-get'
  everyMethod?: true
}

export interface RouteCall extends AppRequest {
  pathTemplate: string
  // True when the path had parameters and was called with stand-in values.
  standIn: boolean
  // The route serves every method and no GET is declared for it: the GET is NEAT's choice.
  everyMethod?: true
  // NEAT can't read the prefix the route is served under, so the call may reach another route or none.
  prefixUnknown?: true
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
  outcome: 'passed' | 'failed' | 'no-routes' | 'starts-on-neither' | 'none-callable' | 'all-not-found' | 'calls-failed' | 'base-not-bootable' | 'base-calls-failed' | 'quarantined' | 'rerun-calls-failed' | 'no-time-to-rerun' | 'not-compared' | 'none-answered' | BootFailure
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
  // Services that answered 404 to every one of their calls while others answered, so they weren't judged (neat#2546).
  notChecked?: { routes: number; services: string[] }
  uncounted?: UncountedRoute[]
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

/** An error is a 5xx or no answer. A 4xx is an answer. */
export const isError = (status: number | null): boolean => status === null || status >= 500

/**
 * Whether a call goes to a handler that serves every method and that base's graph doesn't have. Nobody
 * declared a GET for it and base has nothing to compare, so an error is no evidence against the change.
 */
export function newEveryMethod(baseGraph: NeatGraph): (call: RouteCall) => boolean {
  const onBase = new Set<string>()
  baseGraph.forEachNode((_id, attrs) => {
    if (attrs.type !== NodeType.RouteNode) return
    const route = attrs as RouteNode
    if (route.framework !== 'nginx' && ['ALL', 'GET'].includes(route.method.toUpperCase())) onBase.add(normalizePathTemplate(route.pathTemplate))
  })
  return (call) => call.everyMethod === true && !onBase.has(normalizePathTemplate(call.pathTemplate))
}

/** Whether a handler that serves every method, for which nobody declared a GET, gave no answer. */
export const silentEvery = (call: RouteCall, status: AppStatus): boolean => call.everyMethod === true && !call.prefixUnknown && status === null

/** What the check has to call, and what it leaves out. */
export interface RoutesPlan extends ReturnType<typeof routePlan> {
  /** Whether a call goes to a handler that serves every method and that base doesn't have. Those are last in `calls`. */
  isNew: (call: RouteCall) => boolean
  /** Routes the check could have read, left out by the methods it may call. */
  leftOut: Array<{ method: string; pathTemplate: string }>
}

export async function planRoutes(ctx: GateContext, options: { methods?: readonly string[]; denyWords?: readonly string[] }): Promise<RoutesPlan> {
  const plan = routePlan(ctx.headGraph, options.methods, options.denyWords, await startedServices(ctx.headDir, ctx.headGraph))
  const isNew = newEveryMethod(ctx.baseGraph)
  return {
    ...plan,
    calls: [...plan.calls.filter((c) => !isNew(c)), ...plan.calls.filter(isNew)],
    isNew,
    leftOut: plan.others.filter((r) => ['ALL', ...SAFE_METHODS].includes(r.method)),
  }
}
