import { NodeType, UI_PAGE_CAP, isPageRoute, type GateCoverageNote, type RouteNode, type ServiceNode, type UiPlatform } from '@neat.is/types'
import { emptyPass, type GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { templateMatchesPath } from '../ingest/route.js'
import type { AppRequest, AppResponse } from './app.js'
import { DESTRUCTIVE_GET_WORDS, isDestructiveGet } from './destructive-get.js'
import { servesPage } from './page-answer.js'

// The pages an app declares, in a UI run (recon-ui.md section 3, "Declared pages", neat#2452). They
// are opened and reported, and never judged: nothing here can change a condition's status. Which
// pages to open and what the result says are pure; `openPages` asks the booted app and the browser
// through two functions, so it is tested with fakes.

/** One declared page of the head graph, by its URL template. */
export interface DeclaredPage {
  template: string
  /** The path to open, or null when the URL needs a value. */
  path: string | null
  /** The parameters with no value, as `:id`. Empty when `path` is set. */
  needs: string[]
  /** Whether the change touches the page's own file. */
  changed: boolean
}

export type PageOutcome =
  | 'opened'
  | 'broke'
  | 'needs-value'
  | 'sign-in'
  | 'redirect'
  | 'client-error'
  | 'not-html'
  | 'denied'
  | 'past-cap'
  | 'no-time'
  | 'unavailable'

/** The HTTP calls and the browser each get at most this long on one side. */
export const PAGE_BUDGET_MS = 120_000
/** Left alone for the rest of the run: pages are the first thing a short run gives up. */
const RUN_RESERVE_MS = 10 * 60_000
/** Requests per call to the app, so the time is looked at between a few pages and not many. */
const REQUEST_BATCH = 5

/** What one phase of page opening may take, from the run's deadline (NEAT_GATE_DEADLINE) when it has one. 0 is none. */
export function pageBudgetMs(deadline: number | undefined, now = Date.now()): number {
  if (deadline === undefined) return PAGE_BUDGET_MS
  const share = Math.floor((deadline - now - RUN_RESERVE_MS) / 4)
  return share < 10_000 ? 0 : Math.min(PAGE_BUDGET_MS, share)
}

const PARAM = /^:/

/** An optional catch-all (`[[...slug]]`) also serves the path without it. The template can't say so; the page's file does. */
function endsInOptionalCatchAll(file: string | undefined): boolean {
  const segs = (file ?? '').split('/')
  const last = segs[segs.length - 1] ?? ''
  return (/^page\.[a-z]+$/.test(last) ? (segs[segs.length - 2] ?? '') : last).startsWith('[[...')
}

/**
 * The head graph's declared pages, one per template: the ones the change touches first, then by
 * template. The same graph and paths give the same list, so base opens what head opened.
 */
export function declaredPages(graph: NeatGraph, changedPaths: readonly string[]): DeclaredPage[] {
  const roots = new Map<string, string>()
  graph.forEachNode((_id, a) => {
    const svc = a as ServiceNode
    if (svc.type === NodeType.ServiceNode && typeof svc.repoPath === 'string') roots.set(svc.name, svc.repoPath === '.' ? '' : svc.repoPath)
  })
  const changedSet = new Set(changedPaths)
  const byTemplate = new Map<string, DeclaredPage>()
  graph.forEachNode((_id, a) => {
    if (!isPageRoute(a)) return
    const route = a as RouteNode
    const segs = route.pathTemplate.split('/').filter(Boolean)
    const open = segs.length > 0 && PARAM.test(segs[segs.length - 1]!) && endsInOptionalCatchAll(route.path) ? segs.slice(0, -1) : segs
    const needs = open.filter((s) => PARAM.test(s))
    const root = roots.get(route.service)
    const changed =
      route.path !== undefined &&
      (root === undefined ? changedPaths.some((c) => c === route.path || c.endsWith(`/${route.path}`)) : changedSet.has(root ? `${root}/${route.path}` : route.path))
    const seen = byTemplate.get(route.pathTemplate)
    byTemplate.set(route.pathTemplate, {
      template: route.pathTemplate,
      path: needs.length > 0 ? null : `/${open.join('/')}`,
      needs,
      changed: changed || (seen?.changed ?? false),
    })
  })
  return [...byTemplate.values()].sort((a, b) => Number(b.changed) - Number(a.changed) || (a.template < b.template ? -1 : a.template > b.template ? 1 : 0))
}

/** The pages left once the ones a walked flow step already reaches are taken out: a flow's visit is judged and counted there. */
export function pagesNotWalked(pages: readonly DeclaredPage[], flowPaths: readonly string[]): DeclaredPage[] {
  const paths = flowPaths.map((p) => p.split(/[?#]/)[0]!)
  return pages.filter((p) => p.path !== null || !paths.some((f) => templateMatchesPath(p.template, f)))
}

// A path, or a host, that asks a person to sign in. Whole words, so `/authors` and `/blog-in` are not.
const SIGN_IN = /(^|[^a-z0-9])(log-?in|sign-?in|log_in|sign_in|auth|authorize|oauth2?|sso|saml)([^a-z0-9]|$)/i

/** Where a redirect goes: `same` is the page's own path with or without a trailing slash. */
export function redirectKind(origin: string, from: string, location: string): 'sign-in' | 'redirect' | 'same' {
  let to: URL
  try {
    to = new URL(location, origin + from)
  } catch {
    return 'redirect'
  }
  const bare = (p: string): string => p.replace(/\/+$/, '') || '/'
  const home = to.origin === new URL(origin).origin
  if (home && bare(to.pathname) === bare(from)) return 'same'
  return SIGN_IN.test(home ? to.pathname : to.hostname + to.pathname) ? 'sign-in' : 'redirect'
}

/** What the browser is asked for: pages to open, with the bounds and the words it must never navigate to. */
export interface PageBrowserPlan {
  pages: Array<{ template: string; path: string }>
  budgetMs: number
  deny: string[]
}

export interface PageOpener {
  origin: string
  send(requests: AppRequest[]): Promise<AppResponse[] | null>
  /** Each page's outcome by template; a page left out was out of time. Null when the browser gave no answer. */
  browse(plan: PageBrowserPlan): Promise<Map<string, 'opened' | 'broke' | 'sign-in' | 'redirect' | 'client-error'> | null>
}

/**
 * Ask for each page over HTTP, then open the ones that answer with a page in the browser. At most
 * `cap` pages are opened or found broken; the rest are `past-cap`. Never throws: a page is reported
 * and never judged, so a failure here is an outcome.
 */
export async function openPages(
  opener: PageOpener,
  pages: readonly DeclaredPage[],
  opts: { cap: number; budgetMs: () => number; denyWords?: readonly string[]; now?: () => number },
): Promise<Map<string, PageOutcome>> {
  const now = opts.now ?? Date.now
  const deny = opts.denyWords ?? []
  const out = new Map<string, PageOutcome>()
  const queue: Array<{ template: string; path: string }> = []
  for (const p of pages) {
    if (p.path === null) out.set(p.template, 'needs-value')
    else if (isDestructiveGet(p.path, deny)) out.set(p.template, 'denied')
    else queue.push({ template: p.template, path: p.path })
  }
  const ready: Array<{ template: string; path: string }> = []
  let taken = 0
  const ask = async (list: Array<{ template: string; path: string }>, again: boolean): Promise<void> => {
    const answers = await opener.send(list.map((p) => ({ method: 'GET', path: p.path }))).catch(() => null)
    const slash: typeof list = []
    list.forEach((p, i) => {
      if (answers === null) return void out.set(p.template, 'unavailable')
      const a = answers[i]
      const status = a?.status ?? null
      if (status === null || status >= 500) {
        taken++
        return void out.set(p.template, 'broke')
      }
      if (status >= 300 && status < 400) {
        const kind = a?.location ? redirectKind(opener.origin, p.path, a.location) : 'redirect'
        // `trailingSlash: true` sends every page to itself with a slash: ask once more, never further.
        if (kind === 'same' && again) return void slash.push({ template: p.template, path: p.path.endsWith('/') ? p.path.replace(/\/+$/, '') || '/' : `${p.path}/` })
        return void out.set(p.template, kind === 'sign-in' ? 'sign-in' : 'redirect')
      }
      if (status >= 400) return void out.set(p.template, 'client-error')
      if (!servesPage({ template: p.template, status, contentType: a?.contentType ?? undefined })) return void out.set(p.template, 'not-html')
      taken++
      ready.push(p)
    })
    if (slash.length > 0) await ask(slash, false)
  }
  const until = now() + opts.budgetMs()
  while (queue.length > 0) {
    if (taken >= opts.cap) {
      for (const p of queue) out.set(p.template, 'past-cap')
      break
    }
    if (now() >= until) {
      for (const p of queue) out.set(p.template, 'no-time')
      break
    }
    await ask(queue.splice(0, Math.min(REQUEST_BATCH, opts.cap - taken)), true)
  }
  if (ready.length > 0) {
    const budgetMs = opts.budgetMs()
    const seen = budgetMs <= 0 ? new Map() : await opener.browse({ pages: ready, budgetMs, deny: [...DESTRUCTIVE_GET_WORDS, ...deny] }).catch(() => null)
    for (const p of ready) out.set(p.template, seen === null ? 'unavailable' : (seen.get(p.template) ?? 'no-time'))
  }
  return out
}

/** The outcomes that turn NEAT away: the page may be fine, and NEAT never saw it. */
const REFUSED: readonly PageOutcome[] = ['sign-in', 'redirect', 'client-error']
const refused = (o: PageOutcome | undefined): boolean => o !== undefined && REFUSED.includes(o)
/** The outcomes of a page NEAT never asks for, or that isn't one: nothing to compare on either side. */
const NEVER_A_PAGE: readonly PageOutcome[] = ['needs-value', 'denied', 'not-html']

/** What base is asked for: the pages head opened, broke on, in head's order, then the ones it was refused, so they never take an opened page's place. */
export function pagesForBase(pages: readonly DeclaredPage[], head: ReadonlyMap<string, PageOutcome>): DeclaredPage[] {
  return [...pages.filter((p) => head.get(p.template) === 'opened' || head.get(p.template) === 'broke'), ...pages.filter((p) => refused(head.get(p.template)))]
}

/** How many declared pages may be opened beside the judged ones. */
export const pageCapLeft = (judged: number): number => Math.max(0, UI_PAGE_CAP - judged)

/** The platform declared pages are opened on: the first of web and mobile-web. Null opens none. */
export function pagePlatform(platforms: readonly UiPlatform[]): 'web' | 'mobile-web' | null {
  return platforms.includes('web') ? 'web' : platforms.includes('mobile-web') ? 'mobile-web' : null
}

/** The control plane takes a coverage note of one line of at most this many characters (recon-worker.md rule 6). */
const NOTE_MAX = 200
const NAMES_SHOWN = 5

const count = (n: number, one: string, many = one): string => `${n} ${n === 1 ? one : many}`

function sentence(pages: readonly DeclaredPage[], head: ReadonlyMap<string, PageOutcome>, base: ReadonlyMap<string, PageOutcome> | null, max: number): { text: string; opened: number } {
  const turnedAway = pages.filter((p) => refused(head.get(p.template)))
  const bothRefuse = turnedAway.filter((p) => refused(base?.get(p.template)))
  const nowRefused = turnedAway.filter((p) => base?.get(p.template) === 'opened')
  const of = (o: PageOutcome): DeclaredPage[] => pages.filter((p) => (head.get(p.template) ?? 'unavailable') === o && !bothRefuse.includes(p) && !nowRefused.includes(p))
  const broke = of('broke')
  const regressed = broke.filter((p) => base?.get(p.template) === 'opened')
  const both = broke.filter((p) => base?.get(p.template) === 'broke')
  const alone = broke.filter((p) => !regressed.includes(p) && !both.includes(p))
  const opened = of('opened').length
  const lead = `${count(pages.length, 'page', 'pages')} found: ${opened} opened`
  const named = (list: DeclaredPage[], what: string, names: number): string[] => {
    if (list.length === 0) return []
    const shown = list.slice(0, names).map((p) => p.template)
    return [`${list.length} ${what}${shown.length > 0 ? `: ${shown.join(', ')}${list.length > shown.length ? ', ...' : ''}` : ''}`]
  }
  const params = [...new Set(of('needs-value').flatMap((p) => p.needs))].sort()
  const valueWords = of('needs-value').length === 1 ? `needs a value for ${params.join(' and ')}` : `need a value (${params.slice(0, 3).join(', ')}${params.length > 3 ? ', ...' : ''})`
  const reasons: Array<[PageOutcome, string, string]> = [
    ['needs-value', valueWords, valueWords],
    ['sign-in', 'redirects to sign-in', 'redirect to sign-in'],
    ['redirect', 'redirects to another page', 'redirect to another page'],
    ['client-error', 'answered 4xx', 'answered 4xx'],
    ['not-html', "isn't HTML", "aren't HTML"],
    ['denied', 'left out as a destructive GET', 'left out as destructive GETs'],
    ['past-cap', `past the limit of ${UI_PAGE_CAP}`, `past the limit of ${UI_PAGE_CAP}`],
    ['no-time', 'out of time', 'out of time'],
    ['unavailable', "couldn't be tried", "couldn't be tried"],
  ]
  const kinds = reasons.map(([o, one, many]) => ({ n: bothRefuse.filter((p) => head.get(p.template) === o).length, one, many })).filter((k) => k.n > 0)
  const unchecked =
    bothRefuse.length === 0 ? [] : [{ n: bothRefuse.length, text: `${bothRefuse.length} could not be checked: both versions refuse ${bothRefuse.length === 1 ? 'this page' : 'these pages'} (${kinds.map((k) => (kinds.length === 1 ? (k.n === 1 ? k.one : k.many) : count(k.n, k.one, k.many))).join(', ')})` }]
  const why = [...unchecked, ...reasons.map(([o, one, many]) => ({ n: of(o).length, text: count(of(o).length, one, many) })).filter((r) => r.n > 0)]
  // Fit the note: fewer names first, then the last reasons folded into one count. What broke always stays.
  for (let names = NAMES_SHOWN; names >= 0; names--) {
    const broken = [
      ...named(regressed, 'broke on head, opened on base (reported, not blocking)', names),
      ...named(alone, 'broke on head, not opened on base (reported, not blocking)', names),
      ...named(nowRefused, 'refused on head, opened on base (reported, not blocking)', names),
      ...named(both, 'broke on base and head', Math.min(names, 1)),
    ]
    const kept = names === 0 ? why.length : 0
    for (let drop = 0; drop <= kept; drop++) {
      const rest = why.slice(why.length - drop).reduce((n, r) => n + r.n, 0)
      const text = [lead, ...broken, ...why.slice(0, why.length - drop).map((r) => r.text), ...(rest > 0 ? [`${rest} not opened for other reasons`] : [])].join(', ')
      if (text.length <= max) return { text, opened }
    }
  }
  return { text: lead, opened }
}

/**
 * `ui`'s result with the declared pages said in it (recon-ui.md section 6). The status, the reason
 * and whether it is required are the judged pages' own, whatever the declared ones did. With no
 * declared page the result comes back as it was.
 */
export function withDeclaredPages(
  ui: GateProviderResult,
  pages: readonly DeclaredPage[],
  head: ReadonlyMap<string, PageOutcome> | null,
  base: ReadonlyMap<string, PageOutcome> | null,
): GateProviderResult {
  if (pages.length === 0 || head === null) return ui
  const judged = ui.coverage?.total ?? 0
  const judgedNote = judged > 0 || /not built yet/.test(ui.coverage?.note ?? '') ? ui.coverage!.note : ''
  const prefix = judgedNote === '' ? '' : `${judgedNote}; `
  const note = sentence(pages, head, base, NOTE_MAX - prefix.length)
  const full = sentence(pages, head, base, Number.POSITIVE_INFINITY).text
  const coverage: GateCoverageNote & { empty?: never } = {
    note: prefix + note.text,
    covered: (ui.coverage?.covered ?? 0) + note.opened,
    total: judged + pages.length,
  }
  const detail = judged === 0 && ui.status === 'pass' ? full : `${ui.detail}; ${full}`
  // Every page either turned NEAT away on both sides or is one it never asks for: nothing was checked, so no tick.
  const bothRefused = pages.filter((p) => refused(head.get(p.template)) && refused(base?.get(p.template)))
  const nothingSeen = bothRefused.length > 0 && pages.every((p) => bothRefused.includes(p) || NEVER_A_PAGE.includes(head.get(p.template) ?? 'unavailable'))
  if (judged === 0 && ui.status === 'pass' && nothingSeen) {
    return emptyPass(ui.name, detail, { ...coverage, empty: 'nothing-to-check' }, { ...(ui.required === undefined ? {} : { required: ui.required }), ...(ui.evidence === undefined ? {} : { evidence: ui.evidence }) })
  }
  // Any other pass on an app with pages is never `empty`: they were asked for (no-regression-gate.md section 5).
  return ui.status === 'pass' ? { ...ui, detail, coverage, judged: true } : { ...ui, detail, coverage }
}
