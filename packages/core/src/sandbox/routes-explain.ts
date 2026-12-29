import { emptyPass, providerStatus, type GateProviderResult } from '../gate-providers.js'
import { servesPage } from './page-answer.js'
import type { ErrorsCompared, RoutesCompared, RoutesComparison } from './routes-compare.js'
import type { RoutesDecision } from './routes-decide.js'
import type { LockedRoute, RoutesPlan, SandboxRoutesEvidence } from './routes-plan.js'

// The last step of `routes`: the detail, the coverage note and the evidence of what was decided. It
// never changes the status or its reason.

const ERRORED_CAP = 50
// Enough for every page a UI run plans (25 per platform and engine) with room to count past it.
const PAGE_TEMPLATE_CAP = 200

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

/** What one part of the answer doesn't cover, for the detail and the coverage note. `short` leaves the names out. */
interface Tail {
  full: string
  short: string
}

/** The routes the check never called, on every answer. */
function skipsOf(plan: RoutesPlan): Pick<SandboxRoutesEvidence, 'skipped' | 'skippedCount' | 'otherMethodCount'> {
  return { skipped: plan.skipped.slice(0, ERRORED_CAP), skippedCount: plan.skipped.length, ...(plan.others.length > 0 ? { otherMethodCount: plan.others.length } : {}) }
}

/** GET templates that answered with a page. */
function pagesOf(plan: RoutesPlan, c: RoutesCompared): string[] {
  const pages = plan.calls
    .map((call, i) => ({ call, response: c.answers[i] }))
    .filter(({ call, response }) => call.method === 'GET' && response !== undefined && servesPage({ template: call.pathTemplate, status: response.status, contentType: response.contentType ?? undefined }))
    .map(({ call }) => call.pathTemplate)
  return [...new Set(pages)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function lockedOf(c: RoutesCompared): LockedRoute[] {
  return c.asked
    .flatMap(({ call, status }): LockedRoute[] => (status === 401 || status === 403 ? [{ method: call.method, pathTemplate: call.pathTemplate, status, standIn: call.standIn }] : []))
    .sort((a, b) => (a.pathTemplate < b.pathTemplate ? -1 : a.pathTemplate > b.pathTemplate ? 1 : a.method.localeCompare(b.method)))
}

/** What the evidence says of head's answers, whatever base said. */
function countsOf(plan: RoutesPlan, c: RoutesCompared, d: RoutesDecision): Omit<SandboxRoutesEvidence, 'outcome' | 'errored' | 'alreadyErroring'> {
  const { unsure, mute, uncounted, notFound } = c
  const pages = pagesOf(plan, c)
  const locked = lockedOf(c)
  return {
    called: c.asked.length,
    calledWithStandIns: c.asked.filter((r) => r.call.standIn).length,
    bootMs: c.bootMs,
    ...skipsOf(plan),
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
    ...(mute.length > 0 ? { unanswered: mute.slice(0, ERRORED_CAP).map((r) => ({ pathTemplate: r.call.pathTemplate })), unansweredCount: mute.length } : {}),
    ...(uncounted.length > 0 && d.why !== 'none-answered' ? { uncounted: uncounted.slice(0, ERRORED_CAP).map((r) => ({ pathTemplate: r.call.pathTemplate, status: r.status })) } : {}),
    ...(notFound.services.length > 0 ? { notChecked: { routes: notFound.routes, services: notFound.services.slice(0, ERRORED_CAP) } } : {}),
  }
}

/** The evidence, by how far the check got. */
function evidenceOf(plan: RoutesPlan, c: RoutesComparison, d: RoutesDecision): SandboxRoutesEvidence {
  if (c.kind !== 'answered') {
    const baseFailure = c.kind !== 'not-booted' || c.base === null ? undefined : c.base.alike ? c.failure : c.base.baseFailure
    return { called: 0, calledWithStandIns: 0, errored: [], alreadyErroring: 0, bootMs: c.kind === 'calls-failed' ? c.bootMs : null, ...skipsOf(plan), outcome: d.outcome, ...(baseFailure ? { baseFailure } : {}) }
  }
  const counts = countsOf(plan, c, d)
  if (c.base?.kind !== 'compared') return { ...counts, errored: [], alreadyErroring: 0, outcome: d.outcome, ...(c.base?.kind === 'not-booted' ? { baseFailure: c.base.failure } : {}) }
  const { first, errored, notCompared, unconfirmed, alreadyErroring, again } = c.base
  return {
    ...counts,
    errored: errored.slice(0, ERRORED_CAP),
    alreadyErroring,
    ...(notCompared.length > 0 ? { notCompared: notCompared.slice(0, ERRORED_CAP), notComparedCount: notCompared.length } : {}),
    ...(unconfirmed.length > 0 ? { unconfirmed: unconfirmed.slice(0, ERRORED_CAP) } : {}),
    ...(again && 'statuses' in again && again.statuses ? { rerun: { first: first.length, again: errored.length } } : {}),
    outcome: d.outcome,
  }
}

const each = (n: number): string => (n === 1 ? 'it' : 'each')

const notCertain = ({ unsure }: RoutesCompared): string =>
  `${unsure.length} not checked for certain, because NEAT can't read the prefix ${unsure.length === 1 ? 'it is' : 'they are'} served under (${named(unsure.map((r) => r.call), false)})`

/** The routes that got no answer at all on base. */
function unanswered({ notCompared }: ErrorsCompared, total: number): string {
  const one = notCompared.length === 1
  return `${notCompared.length} of ${total} ${total === 1 ? 'route' : 'routes'} ${one ? 'errors' : 'error'} on head and got no answer at all on base, so NEAT can't say whether this change broke ${one ? 'it' : 'them'}: ${named(notCompared)}`
}

/** Why the check called nothing. */
function uncalledDetail(plan: RoutesPlan, d: RoutesDecision): string {
  if (d.why === 'no-routes') return plan.others.length > 0 ? uncalledWhy(plan.others) : 'none extracted, not applicable'
  const { leftOut, skipped } = plan
  const known = skipped.length + leftOut.length
  const denied = skipped.filter((r) => r.reason === 'destructive-get')
  const why = [
    ...(denied.length > 0 ? [`${denied.length} skipped as destructive GETs (${named(denied, false)})`] : []),
    ...(leftOut.length > 0 ? [`${leftOut.length} left out by routes.methods in .neat/qa.json (${named(leftOut, false)})`] : []),
  ].join('; ')
  return `NEAT knows of ${known} ${known === 1 ? 'route' : 'routes'} it could read and called none: ${why}`
}

/** What became of the routes that error on head, once base was asked. */
function errorsDetail(e: ErrorsCompared, d: RoutesDecision, total: number): string {
  const { first, errored, unconfirmed, alreadyErroring, again } = e
  const newly = `${first.length} of ${total} routes error on head and did not on base (5xx or no answer): ${named(first)}`
  switch (d.why) {
    case 'not-compared':
      return `${unanswered(e, total)}${alreadyErroring > 0 ? `. ${alreadyErroring} ${alreadyErroring === 1 ? 'other errors' : 'others error'} on base and head alike` : ''}`
    case 'alike':
      return `called ${total} ${total === 1 ? 'route' : 'routes'} in the sandbox, ${alreadyErroring} error on base and head alike, none newly`
    case 'no-time':
      return `${newly}; ${again && 'late' in again && again.late === 'not-started' ? "the run had no time left to ask them again, so it can't say whether they fail every time" : "asking them again was stopped when the run's time ran out, so it can't say whether they fail every time"}`
    case 'restart-failed':
      return `${newly}; head's app could not be started a second time to check: ${again && 'refused' in again ? again.refused.detail : ''}`
    case 'second-calls-failed':
      return `${newly}; the calls could not be made a second time to check`
    case 'quarantined':
      return `${named(first)} gave an error${first.length === 1 ? '' : ' each'}, and answered when asked again after a fresh start, so NEAT can't say whether this change broke ${first.length === 1 ? 'it' : 'them'}. An app that goes down after answering an earlier call looks like this too`
    default: {
      // The failing routes by name. The others are only counted here, so nobody looks there first.
      const others = unconfirmed.length === 0 ? '' : `. ${unconfirmed.length} ${unconfirmed.length === 1 ? 'other' : 'others'} gave an error once and answered when asked again, so ${unconfirmed.length === 1 ? "it doesn't count as a failure" : "they don't count as failures"}`
      return `${errored.length} of ${total} routes ${errored.length === 1 ? 'errors' : 'error'} on head and not on base (5xx or no answer), and errored again on a second start: ${named(errored)}${others}`
    }
  }
}

/** The coverage note, and the start of the detail, when the app starts on neither side. */
const NEITHER = "NEAT called nothing: the app can't be started in the sandbox, with this change or without it"

function detailOf(plan: RoutesPlan, c: RoutesComparison, d: RoutesDecision): string {
  if (c.kind === 'nothing-called') return uncalledDetail(plan, d)
  if (c.kind === 'not-booted') {
    if (!c.base?.alike) return `the app could not be booted in the sandbox: ${c.detail}${c.base ? `; ${c.base.why}` : ''}`
    const n = plan.calls.length
    return `${NEITHER}, and stops in the same way (${c.detail}). ${n === 1 ? 'The one route it would call serves' : `All ${n} routes it would call serve`} every method, and nobody declared a GET`
  }
  if (c.kind === 'calls-failed') return 'the app booted, but the route calls could not be made'
  if (c.base?.kind === 'compared') return errorsDetail(c.base, d, c.asked.length)
  const { declared, onHead, uncounted } = c
  const total = c.asked.length
  const noun = total === 1 ? 'route' : 'routes'
  switch (d.why) {
    case 'none-answered':
      return 'NEAT checked no route: none that somebody declared answered anything but a 404'
    case 'none-judgeable':
      return `called no route it can judge: ${notCertain(c)}`
    case 'all-not-found': {
      const n = declared.length
      return `called ${n} ${n === 1 ? 'route' : 'routes'} in the sandbox and ${each(n)} answered 404, so NEAT can't say that the app it started serves ${n === 1 ? 'it' : 'them'}`
    }
    case 'only-new':
      return `called ${total} new ${noun} in the sandbox, with no answer to judge`
    case 'base-not-booted':
      return `${onHead.length} of ${total} routes error on head, and base could not be booted to compare`
    case 'base-calls-failed':
      return `${onHead.length} of ${total} routes error on head, and the calls to base could not be made`
    default:
      return `called ${total} ${noun} in the sandbox, ${uncounted.length === 0 ? 'none errored' : total - uncounted.length === 1 ? 'the other answered' : `the other ${total - uncounted.length} answered`}`
  }
}

/** What the answer doesn't cover, in the order it is said. */
function tailsOf(c: RoutesCompared, d: RoutesDecision): Tail[] {
  const tails: Tail[] = []
  const { declared, missed, mute, notFound } = c
  if (c.allNotFound && d.why !== 'none-answered' && d.why !== 'all-not-found') {
    const only = `${declared.length === 1 ? 'the one declared route' : `all ${declared.length} declared routes`} answered 404: NEAT had no record to open`
    tails.push({ full: only, short: only })
  } else if (notFound.services.length > 0) {
    const { routes: n, services } = notFound
    const more = services.length - 3
    const say = (whose: string): string => `${n} ${n === 1 ? 'route' : 'routes'} of ${whose} not checked: ${each(n)} answered 404`
    tails.push({ full: say(`${services.slice(0, 3).join(', ')}${more > 0 ? ` and ${more} more` : ''}`), short: say(services.length === 1 ? 'another service' : `${services.length} services`) })
  }
  if (missed.length > 0) {
    const say = (who: string): string => `the app stopped answering before ${who} gave an answer, so NEAT didn't check ${missed.length === 1 ? 'it' : 'them'}`
    tails.push({ full: say(named(missed)), short: say(`${missed.length} ${missed.length === 1 ? 'route' : 'routes'}`) })
  }
  if (mute.length > 0) {
    const one = mute.length === 1
    const say = (who: string): string => `${who} gave no answer on head or on base, which doesn't count: nobody declared a GET for ${one ? 'it' : 'them'}`
    tails.push({ full: say(named(mute.map((r) => r.call))), short: say(`${mute.length} ${one ? 'handler' : 'handlers'} that ${one ? 'serves' : 'serve'} every method`) })
  }
  return tails
}

/** What the detail says after that: pages, the boots' own notes, and the routes that didn't count. */
function notesOf(plan: RoutesPlan, c: RoutesComparison, d: RoutesDecision, bootNotes: readonly string[]): Set<string> {
  const notes = new Set<string>()
  if (plan.pages > 0) notes.add(`${plan.pages} ${plan.pages === 1 ? 'page' : 'pages'} left to the ui check`)
  for (const n of bootNotes) notes.add(n)
  if (c.kind !== 'answered') return notes
  const { uncounted } = c
  if (c.unsure.length > 0 && d.why !== 'none-judgeable') notes.add(notCertain(c))
  if (uncounted.length > 0 && d.why !== 'none-answered') {
    const one = uncounted.length === 1
    notes.add(`${named(uncounted.map((r) => r.call))} gave an error, which doesn't count: ${one ? 'the route is' : 'the routes are'} new, and nobody declared a GET for ${one ? 'it' : 'them'}`)
  }
  if (c.base?.kind === 'compared' && c.base.notCompared.length > 0 && d.why !== 'not-compared') notes.add(unanswered(c.base, c.asked.length))
  return notes
}

export function explainRoutes(plan: RoutesPlan, c: RoutesComparison, d: RoutesDecision, bootNotes: readonly string[]): GateProviderResult {
  const why = detailOf(plan, c, d)
  const evidence = evidenceOf(plan, c, d)
  const out: GateProviderResult =
    d.status === 'empty'
      ? emptyPass('routes', why, { note: d.why === 'starts-on-neither' ? NEITHER : why, empty: 'nothing-to-check' }, { evidence })
      : { name: 'routes', ...providerStatus(d.status), detail: why, evidence, ...(d.reason ? { reason: d.reason } : {}) }
  // Whatever the outcome, the report says what it didn't do (pages, which ui opens) or
  // couldn't (a Dockerfile built without stage labels).
  const tails = c.kind === 'answered' ? tailsOf(c, d) : []
  const detail = [out.detail, ...tails.map((t) => t.full), ...notesOf(plan, c, d, bootNotes)].join('; ')
  if (tails.length === 0) return { ...out, detail }
  const note = (size: keyof Tail): string => [...(out.coverage ? [out.coverage.note] : []), ...tails.map((t) => t[size])].join('; ')
  const full = note('full')
  return { ...out, detail, coverage: { ...out.coverage, note: full.length <= NOTE_MAX ? full : note('short') } } as GateProviderResult
}
