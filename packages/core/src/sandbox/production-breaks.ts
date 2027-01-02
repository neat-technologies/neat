import {
  NodeType,
  PRODUCTION_ITEMS_MAX,
  PRODUCTION_OLD_DAYS,
  PRODUCTION_USE_DAYS,
  isPageRoute,
  type ComparedWithProduction,
  type ProductionInput,
  type ProductionItem,
  type ProductionRoute,
  type ProductionRoutes,
  type ProductionWhy,
  type RouteNode,
} from '@neat.is/types'
import { emptyPass, type GateConditionProvider, type GateContext, type GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../identity/route.js'
import { templatesOverlap } from '../ingest/route.js'
import { isDestructiveGet } from './destructive-get.js'
import { hasRoutes, type RoutesHeard } from './routes-both-sides.js'

// Whether a change removes or breaks a route production uses (production-comparison.md section 3, ADR-349).
// It calls nothing itself: it reads what `routes` heard, and the list of what production used.

const CHECK = 'recon-observed-breaks'
const DAY_MS = 86_400_000
const READS = new Set(['GET', 'HEAD'])

/** Said on a run with nothing to compare with (section 5). */
export const NOT_COMPARED = "It wasn't compared with production."
export const COULD_NOT_READ = "NEAT couldn't read your production data this time, so it didn't compare this change with production. That's ours to fix."

interface Declared {
  service: string
  method: string
  pathTemplate: string
  page: boolean
}
type Used = ProductionRoute & { at: Declared }

function declaredRoutes(graph: NeatGraph): Declared[] {
  const out: Declared[] = []
  graph.forEachNode((_id, a) => {
    const r = a as RouteNode
    if (r.type !== NodeType.RouteNode || r.framework === 'nginx' || r.prefixUnresolved) return
    out.push({ service: r.service, method: isPageRoute(r) ? 'GET' : r.method.toUpperCase(), pathTemplate: r.pathTemplate, page: isPageRoute(r) })
  })
  return out
}

const same = (a: string, b: string): boolean => normalizePathTemplate(a) === normalizePathTemplate(b)
const keyOf = (r: { service: string; method: string; pathTemplate: string }): string => JSON.stringify([r.service, r.method, normalizePathTemplate(r.pathTemplate)])

/** The used routes base declares, one entry each, and how many it doesn't. */
function matchUsed(routes: readonly ProductionRoute[], graph: NeatGraph): { used: Used[]; notMatched: number } {
  const declared = declaredRoutes(graph)
  const services = new Set(declared.map((d) => d.service))
  const used = new Map<string, Used>()
  let notMatched = 0
  for (const r of routes) {
    const method = r.method === 'HEAD' ? 'GET' : r.method
    const fits = declared.filter((d) => (d.method === method || d.method === 'ALL' || method === 'ALL') && same(d.pathTemplate, r.pathTemplate))
    // A name only the traces use may be this service's, when it alone declares the route. A name some code of the
    // project uses is that service's, in this repository or another, and its `/health` is not this one's.
    const mine = services.has(r.service) || !r.seenOnly ? fits.filter((d) => d.service === r.service) : new Set(fits.map((d) => d.service)).size === 1 ? fits : []
    // The route of that method before a handler for every method, and an API route before a page.
    const at = mine.sort((a, b) => Number(a.method === 'ALL') - Number(b.method === 'ALL') || Number(a.page) - Number(b.page))[0]
    if (!at) {
      notMatched++
      continue
    }
    const key = keyOf({ ...at, method })
    const was = used.get(key)
    used.set(key, { ...r, method, calls: r.calls + (was?.calls ?? 0), lastSeenAt: was && was.lastSeenAt > r.lastSeenAt ? was.lastSeenAt : r.lastSeenAt, at })
  }
  return { used: [...used.values()].sort((a, b) => b.calls - a.calls || a.pathTemplate.localeCompare(b.pathTemplate) || a.method.localeCompare(b.method)), notMatched }
}

/** A template that takes a path of any length: `*`, `[...slug]`, `{rest:path}`, `:path*`. What comes before it has to agree. */
const REST = /^(?:\*.*|\[\[?\.\.\..*|\{[^}]*(?::path|\*|\.\.\.)[^}]*\}|<path:.*>|:[^/]*[*+]|\(\.\*\))$/

/** Whether a route head still declares could answer at a path whose own route is gone. */
function mayStillAnswer(route: { method: string; pathTemplate: string }, head: readonly Declared[]): boolean {
  const segments = (t: string): string[] => t.split('/').filter((s) => s.length > 0)
  const gone = segments(route.pathTemplate)
  return head.some((h) => {
    if (h.page || (h.method !== 'ALL' && route.method !== 'ALL' && h.method !== route.method)) return false
    if (templatesOverlap(h.pathTemplate, route.pathTemplate)) return true
    const has = segments(h.pathTemplate)
    const rest = has.findIndex((s) => REST.test(s))
    return rest !== -1 && gone.length >= rest && (rest === 0 || templatesOverlap(has.slice(0, rest).join('/'), gone.slice(0, rest).join('/')))
  })
}

function judge(r: Used, heard: RoutesHeard, head: readonly Declared[], denyWords: readonly string[]): { result: ProductionItem['result']; why?: ProductionWhy; notCalled?: true } {
  const no = (why: ProductionWhy) => ({ result: 'not-checked' as const, why })
  const gone = heard.removed.find((g) => g.service === r.at.service && g.method === r.at.method && g.page === (r.at.page || undefined) && same(g.pathTemplate, r.at.pathTemplate))
  // NEAT didn't call it, so only the code speaks: gone, unless something head declares could answer there.
  if (gone) return gone.status === undefined && mayStillAnswer(r, head) ? no('not-certain') : { result: 'removed', ...(gone.status === undefined ? { notCalled: true as const } : {}) }
  const answer = heard.answers.find((a) => a.method === r.method && same(a.pathTemplate, r.pathTemplate))
  if (!answer) {
    if (r.at.page) return no('page')
    if (!READS.has(r.method)) return no('changes-data')
    return no(isDestructiveGet(r.pathTemplate, denyWords) ? 'deletes-data' : 'not-certain')
  }
  if (answer.outcome === 'breaks') return { result: 'breaks' }
  if (answer.outcome !== 'answered') return no(answer.outcome)
  if (answer.status === 401 || answer.status === 403) return no('needs-sign-in')
  if (answer.status === 404) return no(answer.standIn ? 'no-record' : 'not-certain')
  return { result: 'works' }
}

/** The comparison of section 4, from the list, what `routes` heard and the two graphs. */
export function compareWithProduction(
  list: Extract<ProductionRoutes, { state: 'routes' }>,
  heard: RoutesHeard,
  graphs: Pick<GateContext, 'baseGraph' | 'headGraph'>,
  denyWords: readonly string[] = [],
): ComparedWithProduction {
  const { used, notMatched } = matchUsed(list.routes, graphs.baseGraph)
  const head = declaredRoutes(graphs.headGraph)
  const judged = used.map((r): ProductionItem => ({ method: r.method, pathTemplate: r.pathTemplate, ...(r.at.page ? { page: true } : {}), used: true, lastSeenAt: r.lastSeenAt, ...judge(r, heard, head, denyWords) }))
  const inUse = new Set(used.map((r) => keyOf(r.at)))
  const unused = new Map<string, ProductionItem>()
  for (const g of heard.removed) {
    if (inUse.has(keyOf(g))) continue
    unused.set(`${g.method} ${g.pathTemplate}`, { method: g.method, pathTemplate: g.pathTemplate, ...(g.page ? { page: true } : {}), used: false, result: 'removed', ...(g.status === undefined ? { notCalled: true as const } : {}) })
  }
  const of = (result: ProductionItem['result']) => judged.filter((i) => i.result === result)
  const [removed, broken, working] = [of('removed'), of('breaks'), of('works')]
  const items = [...removed, ...broken, ...unused.values(), ...of('not-checked'), ...working]
  return {
    state: 'compared',
    environment: list.environment,
    readAt: list.readAt,
    ...(list.watchedSince ? { watchedSince: list.watchedSince } : {}),
    lastSeenAt: list.lastSeenAt,
    ...(Date.parse(list.readAt) - Date.parse(list.lastSeenAt) > PRODUCTION_OLD_DAYS * DAY_MS ? { old: true as const } : {}),
    used: used.length,
    checked: removed.length + broken.length + working.length,
    working: working.length,
    broken: broken.length,
    removed: removed.length,
    removedUnused: unused.size,
    notMatched,
    items: items.slice(0, PRODUCTION_ITEMS_MAX),
    itemsLeftOut: Math.max(0, items.length - PRODUCTION_ITEMS_MAX),
  }
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** `2 hours`, from one time to another. */
function span(fromIso: string, toIso: string, round: (n: number) => number = Math.round): string {
  const minutes = Math.max(1, round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000))
  if (minutes < 60) return plural(minutes, 'minute')
  if (minutes < 48 * 60) return plural(round(minutes / 60), 'hour')
  return plural(round(minutes / 1440), 'day')
}

const WHY: Readonly<Record<ProductionWhy, string>> = {
  'changes-data': 'that would change data',
  'deletes-data': 'that could delete data',
  'needs-sign-in': 'behind a sign-in',
  page: 'opened as pages by the ui check',
  'no-record': 'with no record NEAT could open',
  'fails-already': 'failing without this change too',
  'not-certain': "whose answer didn't settle it",
}

const NOT_CALLED = "NEAT found this in the code and didn't call it."
const LET_THROUGH = 'An owner or admin can let it through.'
const SEE_NEAT = 'See NEAT for details'

/**
 * Section 6's sentences, for a repository that is public or may be. They end up where anyone can read them, so
 * they name no route, count nothing, and never say what production uses or when.
 */
export function publicWords(c: ComparedWithProduction): string {
  const gone = c.items.filter((i) => i.result === 'removed' && i.used)
  const said = [
    ...(c.removed > 0 ? ['This change removes a route your app needs.', ...(gone.length === c.removed && gone.every((i) => i.notCalled) ? [NOT_CALLED] : []), LET_THROUGH] : []),
    ...(c.broken > 0 ? ['This change breaks a route your app needs.'] : []),
  ]
  return [...(said.length > 0 ? said : ['NEAT found nothing here that blocks this change.']), `${SEE_NEAT}.`].join(' ')
}

/** Section 5's sentences, for a private repository and behind sign-in. Exact names, never a call count. */
export function comparisonWords(c: ComparedWithProduction): string {
  const name = (i: ProductionItem): string => (i.page ? `the page ${i.pathTemplate}` : `${i.method === 'ALL' ? 'every method of' : i.method} ${i.pathTemplate}`)
  const some = (list: ProductionItem[], say: (i: ProductionItem) => string, total: number): string[] => [...list.slice(0, 5).map(say), ...(total > 5 ? [`${total - 5} more like it.`] : [])]
  const inCode = (i: ProductionItem): string => (i.notCalled ? ` ${NOT_CALLED}` : '')
  const gone = c.items.filter((i) => i.result === 'removed' && i.used)
  const unused = c.items.filter((i) => i.result === 'removed' && !i.used)
  // The 30 days are said only when NEAT watched for all of them.
  const since = c.watchedSince
  const watched = since === undefined ? '' : Date.parse(c.readAt) - Date.parse(since) < PRODUCTION_USE_DAYS * DAY_MS ? ` in the last ${span(since, c.readAt, Math.floor)}, which is as long as it has watched` : ` in the last ${PRODUCTION_USE_DAYS} days`
  const left = c.items.filter((i) => i.result === 'not-checked')
  const whys = [...new Set(left.map((i) => i.why!))].map((w) => `${left.filter((i) => i.why === w).length} ${WHY[w]}`)
  // Only 50 routes are named, so the rest are counted without their reason.
  const unnamed = c.used - c.checked - left.length
  if (unnamed > 0) whys.push(`${unnamed} more`)
  return [
    ...some(gone, (i) => `This change removes ${name(i)}.${inCode(i)} It was last used in production ${span(i.lastSeenAt!, c.readAt)} ago.`, c.removed),
    ...(c.removed > 0 ? [LET_THROUGH] : []),
    ...some(c.items.filter((i) => i.result === 'breaks'), (i) => `This change breaks ${name(i)}. It was last used in production ${span(i.lastSeenAt!, c.readAt)} ago.`, c.broken),
    ...some(unused, (i) => `This change also removes ${name(i)}.${inCode(i)} NEAT saw no one use it in production${watched}.`, c.removedUnused),
    c.used === 0 ? "NEAT couldn't match the routes used in production to this code, so it couldn't compare them." : `NEAT checked ${c.checked} of the ${plural(c.used, 'route')} used in production.${whys.length > 0 ? ` Not checked: ${whys.join(', ')}.` : ''}`,
    ...(c.old ? [`The newest production data NEAT has is ${span(c.lastSeenAt, c.readAt)} old, so this comparison can miss recent use.`] : []),
  ].join(' ')
}

/**
 * `recon-observed-breaks` for a run that was told what production uses. In the run only when there is a list:
 * with no data, or data NEAT couldn't read, a run note says so and nothing is decided.
 */
export function productionBreaksProvider(options: { production: ProductionInput; heard: () => RoutesHeard | undefined; denyWords?: readonly string[]; privateRepository?: boolean }): GateConditionProvider {
  const { production } = options
  return {
    name: CHECK,
    required: true,
    section: 'sandbox',
    applies: () => production.state === 'routes',
    note: () => (production.state === 'none' ? NOT_COMPARED : production.state === 'unreadable' ? COULD_NOT_READ : null),
    async run(ctx): Promise<GateProviderResult> {
      if (production.state !== 'routes') throw new Error('no production list')
      const heard = options.heard()
      // With no route left in head's code, an app that doesn't start takes nothing from what the code says.
      if (!heard || (!heard.reached && hasRoutes(ctx.headGraph))) {
        return { name: CHECK, status: 'unknown', reason: heard?.reason ?? 'sandbox-unavailable', detail: "the app's routes couldn't be called, so this change wasn't compared with production" }
      }
      const evidence = compareWithProduction(production, heard, ctx, options.denyWords)
      const open = options.privateRepository !== true
      const detail = open ? publicWords(evidence) : comparisonWords(evidence)
      if (evidence.removed + evidence.broken > 0) return { name: CHECK, status: 'fail', detail, evidence }
      // Every pass reads alike there: which one checked something says whether a used route was.
      if (open) return emptyPass(CHECK, detail, { note: SEE_NEAT, empty: 'nothing-to-check' }, { evidence })
      if (evidence.checked === 0) return emptyPass(CHECK, detail, { note: 'no route used in production could be checked', empty: 'nothing-to-check' }, { evidence })
      return { name: CHECK, status: 'pass', judged: true, detail, evidence }
    },
  }
}
