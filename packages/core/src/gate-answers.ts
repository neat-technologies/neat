import { NodeType, fileId, type GateCondition, type GraphNode, type RouteNode } from '@neat.is/types'
import { filesUsedBy, readsNames } from './extract/file-uses.js'
import { isTestOrFixturePath, isNonSourcePath } from './extract/shared.js'
import type { AppAnswer, EvaluatedCondition, GateConditionProvider, GateContext } from './gate-providers.js'
import type { NeatGraph } from './graph.js'
import { findRouteNodeByRequestPath } from './ingest/route.js'

// A pass rests on something the running app answered, and for a change to code on something that leads to a
// changed file (sandbox-qa.md section 5, ADR-348). Every check can pass on its own and the run still have seen
// nothing of the app, so this is asked of the run's answers together. It only ever takes a pass away.

/** How a changed path is found in a graph, and which files lead to a file. Given by the verdict, which has both. */
export interface FileReach {
  nodesOf(graph: NeatGraph, changedPath: string): string[]
  dependentsOf(graph: NeatGraph, files: readonly string[]): string[]
}

// Source that SERVICE_FILE_EXTENSIONS leaves out because NEAT doesn't extract it. A change to one is still code.
const UNREAD_SOURCE = new Set(['.jsx', '.mts', '.cts', '.vue', '.svelte', '.astro', '.swift', '.scala', '.ex', '.exs'])

/** Whether a changed path is the app's own code: not a test, a fixture, a type declaration, configuration or a migration. */
function isAppCode(p: string): boolean {
  if (isTestOrFixturePath(p) || /\.d\.[cm]?ts$/.test(p)) return false
  return !isNonSourcePath(p, UNREAD_SOURCE)
}

const routesOf = (graph: NeatGraph): RouteNode[] => {
  const routes: RouteNode[] = []
  graph.forEachNode((_id, a) => {
    if ((a as GraphNode).type === NodeType.RouteNode) routes.push(a as RouteNode)
  })
  return routes
}
const filesOf = (routes: readonly RouteNode[]): Set<string> => new Set(routes.flatMap((r) => (r.path ? [fileId(r.service, r.path)] : [])))

/** The routes an answer came from: the ones declared for it, else the one its path fits. */
function routesBehind(graph: NeatGraph, routes: readonly RouteNode[], { method, path: asked, services: of }: AppAnswer): RouteNode[] {
  if (method === undefined || asked === undefined) return []
  const from = [...new Set(routes.map((r) => r.service))].filter((s) => of === undefined || of.includes(s))
  const at = routes.filter((r) => from.includes(r.service) && r.pathTemplate === asked)
  const exact = at.filter((r) => r.method === method)
  const hits = exact.length > 0 ? exact : at.filter((r) => r.method === 'ALL')
  if (hits.length > 0) return hits
  return from.flatMap((s) => {
    const id = findRouteNodeByRequestPath(graph, s, method, asked)
    return id ? [graph.getNodeAttributes(id) as RouteNode] : []
  })
}

/** The files of the handlers behind the answers that ran the app's code. An answer two files could have given says nothing of either. */
function handlersOf(graph: NeatGraph, answers: readonly AppAnswer[]): Set<string> {
  const routes = routesOf(graph)
  // What a catch-all or an error page may have answered counts for no check, and neither does a page that went to sign-in.
  const stoodIn = new Set(answers.filter((a) => a.anyAddress || a.askBase || a.signIn).flatMap((a) => routesBehind(graph, routes, a)))
  const out = new Set<string>()
  for (const answer of answers) {
    if (!answer.ran) continue
    const files = filesOf(routesBehind(graph, routes, answer).filter((r) => !stoodIn.has(r)))
    if (files.size === 1) for (const f of files) out.add(f)
  }
  return out
}

/** Files that hand on what the files beside them declare, where NEAT can't follow a single name through. */
const HANDS_ON = /(?:^|[/:])(?:__init__\.py|mod\.rs|lib\.rs)$/

/** The changed paths whose code none of the handlers leads to, by file. */
async function unreached(ctx: GateContext, code: readonly string[], handlers: ReadonlySet<string>, reach: FileReach): Promise<string[]> {
  if (handlers.size === 0) return [...code]
  const used = new Map<NeatGraph, Set<string>>()
  const out: string[] = []
  for (const p of code) {
    // A deleted file is only in base's graph. What led to it there, and still answers, is what the deletion reaches.
    const [graph, dir] = reach.nodesOf(ctx.headGraph, p).length > 0 ? [ctx.headGraph, ctx.headDir] : [ctx.baseGraph, ctx.baseDir]
    const nodes = reach.nodesOf(graph, p)
    // A file with routes of its own is where the search stops: what imports it registers those routes, and
    // another route answering there (a health check in the file that starts the app) never ran them.
    const own = filesOf(routesOf(graph))
    if (readsNames(p)) {
      if (!used.has(graph)) used.set(graph, await filesUsedBy(dir, handlers, own))
      if (!nodes.some((id) => handlers.has(id) || used.get(graph)!.has(id))) out.push(p)
      continue
    }
    const seen = new Set<string>()
    for (let next = nodes; next.length > 0; ) {
      const through = next.filter((id) => !own.has(id) && (nodes.includes(id) || !HANDS_ON.test(id)))
      for (const id of next) seen.add(id)
      next = through.length === 0 ? [] : reach.dependentsOf(graph, through).filter((id) => !seen.has(id))
    }
    if (![...seen].some((id) => handlers.has(id))) out.push(p)
  }
  return out
}

/** The run's answers once base was asked about those that may not be the route's own. */
async function askedOfBase(evaluated: readonly EvaluatedCondition[]): Promise<AppAnswer[]> {
  const out: AppAnswer[] = []
  for (const { answers = [], sameOnBase } of evaluated) {
    const open = answers.filter((a) => a.askBase)
    // Without an answer from base they don't count.
    const same = open.length > 0 && sameOnBase ? await sameOnBase(open).catch(() => new Set<AppAnswer>()) : new Set<AppAnswer>()
    out.push(...answers.map((a) => (same.has(a) ? { ...a, askBase: undefined } : a)))
  }
  return out
}

const LINE_MAX = 200

const unreachedCount = (files: readonly string[]): string => `${files.length} changed ${files.length === 1 ? "file wasn't" : "files weren't"} reached (by file)`

/** `2 changed files weren't reached (by file): lib/a.ts, lib/b.ts`, or only the count when the names don't fit. */
function unreachedLine(files: readonly string[]): string {
  const named = `${unreachedCount(files)}: ${files.join(', ')}`
  return named.length <= LINE_MAX ? named : unreachedCount(files)
}

const some = (files: readonly string[]): string => `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`

/**
 * The run's conditions, with `routes` taken back when every required sandboxed check passed and the app answered
 * nothing, or nothing that leads to the changed code. Without a `routes` pass there is nothing to take back.
 */
export async function holdToAnswers(evaluated: readonly EvaluatedCondition[], providers: readonly GateConditionProvider[], ctx: GateContext, reach: FileReach): Promise<EvaluatedCondition[]> {
  const sandboxed = new Set(providers.filter((p) => p.section === 'sandbox').map((p) => p.name))
  const routes = evaluated.find((e) => e.condition.name === 'routes' && sandboxed.has('routes'))
  if (!routes || routes.condition.status !== 'pass') return [...evaluated]
  if (evaluated.some((e) => e.required && e.condition.status !== 'pass' && (sandboxed.has(e.condition.name) || e.condition.name === 'ui'))) return [...evaluated]
  const ran = evaluated.filter((e) => sandboxed.has(e.condition.name))
  // No app on either side, and nothing else to run: App Not Runnable says it (pr-verdict.ts).
  if ((routes.evidence as { noApp?: true } | undefined)?.noApp === true && ran.every((e) => e.condition.coverage?.empty !== undefined)) return [...evaluated]

  const answers = evaluated.flatMap((e) => e.answers ?? [])
  const put = (condition: GateCondition): EvaluatedCondition[] => evaluated.map((e) => (e === routes ? { ...routes, condition } : e))
  const { coverage, ...was } = routes.condition
  const takenBack = (why: string): EvaluatedCondition[] => {
    const { empty: _empty, untested: _untested, ...note } = coverage ?? { note: '' }
    return put({ ...was, status: 'unknown', reason: 'nothing-judged', detail: `${why}. ${was.detail}`, ...(note.note ? { coverage: note } : {}) })
  }
  if (answers.length === 0) return takenBack("NEAT got no answer from the running app that it could judge, so it can't say whether this change is safe")

  const code = ctx.changedPaths.filter(isAppCode)
  if (code.length === 0) return [...evaluated]
  const missedBy = (list: readonly AppAnswer[]): Promise<string[]> => unreached(ctx, code, handlersOf(ctx.headGraph, list), reach)
  let missed = await missedBy(answers)
  let maybeError = ''
  // Base's app is started only when one of these would change the answer.
  if (missed.length > 0 && answers.some((a) => a.askBase) && (await missedBy(answers.map((a) => ({ ...a, askBase: undefined })))).length < missed.length) {
    missed = await missedBy(await askedOfBase(evaluated))
    maybeError = ". An answer that would reach it may be an error page: NEAT couldn't confirm that the same address gave that kind of content before this change"
  }
  if (missed.length === code.length) {
    if (answers.every((a) => a.stayedUp)) return takenBack(`the app started and stayed up, and nothing NEAT can call reaches this change (${some(missed)})`)
    const stood = answers.filter((a) => a.anyAddress).map((a) => `${a.method} ${a.path}`)
    const alike = stood.length > 0 ? `. The app answers ${some(stood)} as it answers any address` : ''
    const away = [...new Set(answers.filter((a) => a.signIn).map((a) => a.path!))]
    const signIn = away.length > 0 ? `. ${some(away)} ${away.length === 1 ? 'goes' : 'go'} to sign-in` : ''
    return takenBack(`nothing that answered leads to the changed code, by file (${some(missed)})${alike}${signIn}${maybeError}${maybeError ? '. So' : ', so'} NEAT can't say whether this change is safe. To test it, declare a case that reaches it`)
  }
  if (missed.length === 0) return [...evaluated]
  // Beside what's already untested when both fit, by count alone when the names don't.
  const own = unreachedLine(missed)
  const line = coverage?.untested === undefined ? own : ([`${coverage.untested}; ${own}`, `${coverage.untested}; ${unreachedCount(missed)}`].find((l) => l.length <= LINE_MAX) ?? own)
  const rest = coverage?.note ?? ''
  const note = `${line}; ${rest}`
  return put({ ...was, detail: `${own}. ${was.detail}`, coverage: { ...coverage, note: rest !== '' && note.length <= LINE_MAX ? note : line, untested: line } })
}
