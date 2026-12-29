import type { AppResponse, AppStatus, BootFailure } from './app.js'
import type { BaseStart } from './routes-not-started.js'
import { isError, silentEvery, type ErroredRoute, type RouteCall, type RoutesPlan } from './routes-plan.js'
import type { HeadRun, RoutesRun } from './routes-run.js'

// The second step of `routes`: head's answers held against base's. It only sorts the routes; what that
// makes of the check is decided in routes-decide.ts.

/** A call and what head answered to it. */
export interface Answered {
  call: RouteCall
  status: number | null
}

/** The routes that error on head, by what base answered. */
export interface ErrorsCompared {
  /** Base answered these. */
  first: ErroredRoute[]
  /** Those of `first` that errored again after head's fresh start. */
  errored: ErroredRoute[]
  /** Those of `first` that didn't. */
  unconfirmed: ErroredRoute[]
  /** Base gave these no answer. */
  notCompared: ErroredRoute[]
  /** How many answered 5xx on base too. */
  alreadyErroring: number
  /** Head's second try, when there was one to make. */
  again: HeadRun['again']
}

/** Every route head was asked, sorted by what its answer can say. */
export interface RoutesCompared {
  kind: 'answered'
  /** Head's answers, in the order of the plan's calls. */
  answers: AppResponse[]
  bootMs: number
  /** Routes whose prefix can't be read, with no error that counts. */
  unsure: Answered[]
  /** Handlers that serve every method and gave no answer on either side. */
  mute: Answered[]
  /** The rest: the routes the check speaks of. */
  asked: Answered[]
  /** Of those, the ones nobody could ask because the app stopped answering. */
  missed: RouteCall[]
  /** Of `asked`: everything but the new handlers that serve every method. */
  declared: Answered[]
  /** Of `asked`: those handlers, when they gave an error. It never counts. */
  uncounted: Answered[]
  /** Of `declared`: the ones that error. */
  onHead: Answered[]
  /** Nothing in `declared` answered anything but 404. */
  allNotFound: boolean
  /** Otherwise the services that did, and how many routes they have. */
  notFound: { routes: number; services: string[] }
  /** What base says of `onHead`. Null when nothing errors. */
  base: { kind: 'not-booted'; failure: BootFailure } | { kind: 'calls-failed' } | ({ kind: 'compared' } & ErrorsCompared) | null
}

export type RoutesComparison =
  | { kind: 'nothing-called' }
  /** `base` is null when base's app wasn't started to compare. */
  | { kind: 'not-booted'; failure: BootFailure; detail: string; base: BaseStart | null }
  | { kind: 'calls-failed'; bootMs: number }
  | RoutesCompared

function compareErrors(onHead: readonly Answered[], onBase: (call: RouteCall) => number | null, secondOf: (call: RouteCall) => number | null, again: HeadRun['again']): ErrorsCompared {
  const second = again !== undefined && 'statuses' in again && again.statuses !== null
  const compared = onHead.map(({ call, status }): ErroredRoute => ({
    method: call.method,
    pathTemplate: call.pathTemplate,
    status,
    baseStatus: onBase(call),
    standIn: call.standIn,
    ...(call.everyMethod ? { everyMethod: true as const } : {}),
    ...(call.prefixUnknown ? { prefixUnknown: true as const, path: call.path } : {}),
  }))
  const first = compared.filter((r) => !isError(r.baseStatus))
  const errored = compared.filter((r, i) => !isError(r.baseStatus) && second && isError(secondOf(onHead[i]!.call)))
  const notCompared = compared.filter((r) => r.baseStatus === null)
  return { first, errored, unconfirmed: first.filter((r) => !errored.includes(r)), notCompared, alreadyErroring: compared.length - first.length - notCompared.length, again }
}

export function compareRoutes(plan: RoutesPlan, ran: RoutesRun | null): RoutesComparison {
  if (ran === null) return { kind: 'nothing-called' }
  if (!ran.ok) return { kind: 'not-booted', failure: ran.failure, detail: ran.detail, base: ran.base }
  const { responses: answers, bootMs, failing = [], lost = new Set<RouteCall>(), base, again } = ran.value
  if (answers === null) return { kind: 'calls-failed', bootMs }
  const { calls, isNew } = plan
  const at = calls.map((call, i): Answered => ({ call, status: answers[i]?.status ?? null }))
  // Where each call sits among those base was asked.
  const nth = new Map(failing.map((call, i) => [call, i]))
  const statuses: AppStatus[] | null = base?.ok ? base.value : null
  const onBase = (call: RouteCall): number | null => statuses?.[nth.get(call)!] ?? null
  // Without its prefix, a route's answer may be another route's or a catch-all's. So only an error that
  // base doesn't have says something, by the same rules as for any other route.
  const says = (r: Answered): boolean => isError(r.status) && !isNew(r.call) && !(statuses !== null && isError(onBase(r.call)))
  const unsure = at.filter((r) => r.call.prefixUnknown && !says(r))
  // Nobody declared a GET for these, and no answer on either side says nothing about the change.
  const mute = at.filter((r) => silentEvery(r.call, r.status) && !lost.has(r.call) && !unsure.includes(r) && !isNew(r.call) && statuses !== null && onBase(r.call) === null)
  const asked = at.filter((r) => !unsure.includes(r) && !mute.includes(r))
  const erring = asked.filter((r) => isError(r.status))
  const onHead = erring.filter((r) => !isNew(r.call))
  // An app answers 404 to a route it doesn't have, so nothing but 404s is no evidence (section 5). A new
  // handler that serves every method is left out of that question, whatever it answered, and so is a route
  // whose prefix can't be read, unless its error counts.
  const declared = asked.filter((r) => !isNew(r.call))
  const notFound = (list: readonly Answered[]): boolean => list.length > 0 && list.every((r) => r.status === 404)
  const owners = ({ call }: Answered): Set<string> => plan.owners.get(`${call.method} ${call.path}`)!
  const by = (service: string): Answered[] => declared.filter((r) => owners(r).has(service))
  const allNotFound = notFound(declared)
  const services = allNotFound ? [] : [...new Set(declared.flatMap((r) => [...owners(r)]))].sort().filter((s) => notFound(by(s)))
  if (onHead.length > 0 && !base) throw new Error('routes: head has errors and base was not asked')
  return {
    kind: 'answered',
    answers,
    bootMs,
    unsure,
    mute,
    asked,
    missed: asked.filter((r) => lost.has(r.call)).map((r) => r.call),
    declared,
    uncounted: erring.filter((r) => isNew(r.call)),
    onHead,
    allNotFound,
    notFound: { routes: new Set(services.flatMap(by)).size, services },
    base: onHead.length === 0 || !base ? null
      : !base.ok ? { kind: 'not-booted', failure: base.failure }
      : statuses === null ? { kind: 'calls-failed' }
      : { kind: 'compared', ...compareErrors(onHead, onBase, (call) => (again && 'statuses' in again ? (again.statuses?.[nth.get(call)!] ?? null) : null), again) },
  }
}
