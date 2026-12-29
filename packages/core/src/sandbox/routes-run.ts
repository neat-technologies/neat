import type { GateContext } from '../gate-providers.js'
import { withSandboxedApp, type AppOptions, type AppRequest, type AppResponse, type AppStatus, type BootedApp, type BootFailure } from './app.js'
import type { Exec, SandboxLimits } from './docker.js'
import { onlyEveryMethod, startBase, type BaseStart } from './routes-not-started.js'
import { isError, routePlan, silentEvery, type RouteCall, type RoutesPlan } from './routes-plan.js'
import { RERUN_RESERVE_MS } from './tests-rerun.js'

// The first step of `routes`: head's app gets every call, base's gets those that errored, and head's gets
// them again after a fresh start when base answered some.

/** What head's app answered, what base answered to the calls that errored, and head's second try at those. */
export interface HeadRun {
  responses: AppResponse[] | null
  // The calls base was asked, in the order of its answers and of head's second ones.
  failing?: RouteCall[]
  // Handlers that serve every method and that nobody could ask, because the app stopped answering.
  lost?: ReadonlySet<RouteCall>
  bootMs: number
  base?: { ok: true; value: AppStatus[] | null } | { ok: false; failure: BootFailure }
  again?: { late: 'not-started' | 'cut-short' } | { refused: { failure: BootFailure; detail: string } } | { statuses: AppStatus[] | null }
}

/** Both sides' answers, or why head's app never ran and what base's did when it was started for that, with what the boots had to say. */
export type RoutesRun = { notes: string[] } & ({ ok: true; value: HeadRun } | { ok: false; failure: BootFailure; detail: string; base: BaseStart | null })

export interface RoutesRunOptions {
  exec: Exec
  limits: SandboxLimits
  installScripts?: boolean
  // As the plan was made with, to know base's routes the same way.
  methods?: readonly string[]
  denyWords?: readonly string[]
  deadline?: number
}

/** Told whether the app had stopped answering once the handlers that serve every method were asked, when one of those gave no answer. */
interface Up {
  stopped: boolean
}
type Ask = (app: BootedApp, list: readonly RouteCall[], stopAt?: number, up?: Up) => Promise<AppResponse[] | null>
/** A fresh start for calls an app that stopped never got to. Null when they can't be made. */
type AskAgain = (app: BootedApp, list: readonly RouteCall[], tookMs: number) => Promise<{ answers: AppResponse[]; stopped: boolean } | null>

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

/**
 * Declared routes, then handlers that serve every method, then the new ones among those. Each group is
 * asked in full, its slash redirects included, before the next can take the app down.
 */
function asker(isNew: RoutesPlan['isNew']): Ask {
  return async (app, list, stopAt, up) => {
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
}

/** The calls that errored on head, asked of base. `silent` are the handlers that serve every method and gave no answer on either side. */
async function runBase(dir: string, appOptions: AppOptions, failing: readonly RouteCall[], headStatus: (c: RouteCall) => AppStatus, ask: Ask, askAgain: AskAgain) {
  let silent: RouteCall[] = []
  const lost = new Set<RouteCall>()
  const up = { stopped: false }
  const base = await withSandboxedApp(dir, appOptions, async (app) => {
    const askedAt = Date.now()
    const statuses = (await ask(app, failing, undefined, up))?.map((r) => r.status) ?? null
    if (statuses === null) return null
    silent = failing.filter((c, i) => silentEvery(c, statuses[i]!) && silentEvery(c, headStatus(c)))
    if (!up.stopped || silent.length === 0) return statuses
    const more = await askAgain(app, silent, app.bootMs + (Date.now() - askedAt))
    silent.forEach((c, i) => {
      const status = more?.answers[i]?.status ?? null
      statuses[failing.indexOf(c)] = status
      if (status === null && (more === null || more.stopped)) lost.add(c)
    })
    return statuses
  })
  return { base, silent, lost, stopped: up.stopped }
}

export async function runRoutes(ctx: GateContext, plan: RoutesPlan, options: RoutesRunOptions): Promise<RoutesRun> {
  const { calls, isNew } = plan
  const { exec, limits, installScripts } = options
  const appOptions = { exec, limits, installScripts, configDir: ctx.baseDir }
  const notes: string[] = []
  const stopAt = (options.deadline ?? Infinity) - RERUN_RESERVE_MS
  const ask = asker(isNew)
  const askAgain: AskAgain = async (app, list, tookMs) => {
    if (stopAt - Date.now() < tookMs * 1.1 || (await app.restart(stopAt - Date.now()))) return null
    const up = { stopped: false }
    const answers = await ask(app, list, stopAt, up)
    return answers && { answers, stopped: up.stopped }
  }

  const headAt = Date.now()
  const ran = await withSandboxedApp(ctx.headDir, appOptions, async (app): Promise<HeadRun> => {
    const sentAt = Date.now()
    const up = { stopped: false }
    const responses = await ask(app, calls, undefined, up)
    const tookMs = app.bootMs + (Date.now() - sentAt)
    const first = { responses, bootMs: app.bootMs }
    const failing = calls.filter((call, i) => responses !== null && isError(responses[i]?.status ?? null) && !isNew(call))
    if (responses === null || failing.length === 0) return first
    // Something errors on head. Ask base the same calls to see which of them are new. Head's
    // app makes room for base's; its image is kept for the second start.
    await app.stop()
    const headStatus = (c: RouteCall): AppStatus => responses[calls.indexOf(c)]?.status ?? null
    const { base, silent, lost, stopped } = await runBase(ctx.baseDir, appOptions, failing, headStatus, ask, askAgain)
    notes.push(...base.notes)
    const onBase = base.ok ? base.value : null
    if (onBase !== null && up.stopped && silent.length > 0) {
      // When only head's app stopped, the change may be why, so its silence isn't explained away.
      const list = stopped ? silent.filter((c) => !lost.has(c)) : []
      const more = list.length > 0 ? await askAgain(app, list, tookMs) : null
      list.forEach((c, i) => {
        const response = more?.answers[i]
        if (response && response.status !== null) responses[calls.indexOf(c)] = response
      })
      if (more === null || more.stopped) for (const c of silent) if (headStatus(c) === null && onBase[failing.indexOf(c)] === null) lost.add(c)
    }
    const seen = { ...first, failing, lost, base }
    if (onBase === null || !failing.some((c, i) => isError(headStatus(c)) && !isError(onBase[i]!))) return seen
    // Some are. Head gets what base got, a fresh start and only those calls, before any is a fail.
    if (stopAt - Date.now() < tookMs * 1.1) return { ...seen, again: { late: 'not-started' } }
    const refused = await app.restart(stopAt - Date.now())
    const statuses = refused ? null : ((await ask(app, failing, stopAt))?.map((r) => r.status) ?? null)
    if (statuses === null && Date.now() >= stopAt) return { ...seen, again: { late: 'cut-short' } }
    return { ...seen, again: refused ? { refused } : { statuses } }
  })
  notes.push(...ran.notes)
  if (ran.ok) return { ok: true, value: ran.value, notes }
  const base = onlyEveryMethod([plan, routePlan(ctx.baseGraph, options.methods, options.denyWords)]) ? await startBase(ctx, ran, appOptions, stopAt, Date.now() - headAt) : null
  notes.push(...(base?.notes ?? []))
  return { ok: false, failure: ran.failure, detail: ran.detail, base, notes }
}
