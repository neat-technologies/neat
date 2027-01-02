import { templateMatchesPath } from '../ingest/route.js'
import type { AppRequest, AppResponse, BootedApp } from './app.js'
import { NOWHERE, type RouteCall } from './routes-both-sides.js'

// Whether a 2xx is the route's own (sandbox-qa.md section 5, ADR-348). An app with a catch-all, or one page for
// every address, answers 2xx where a change broke a route's registration, so a route is compared with paths beside
// it that nobody declared.

const OTHER_NOWHERE = `${NOWHERE}-either`
/** A template that takes paths of any length: what a made-up path would reach is this route itself. */
const TAKES_ANY = /\*|\.\.\./

/** A made-up path under the deepest of the route's own folders that the route itself can't match. */
export function pathBeside(call: Pick<RouteCall, 'path' | 'pathTemplate'>, name: string): string | null {
  if (TAKES_ANY.test(call.pathTemplate)) return null
  const folders = call.path.split(/[?#]/)[0]!.split('/').filter((s) => s !== '').slice(0, -1)
  for (let i = folders.length; i >= 0; i--) {
    const at = `/${[...folders.slice(0, i), name.slice(1)].join('/')}`
    if (!templateMatchesPath(call.pathTemplate, at)) return at
  }
  return `${name}${name}`
}

export const is2xx = (r: AppResponse | undefined): boolean => r?.status != null && r.status >= 200 && r.status < 300

/**
 * Of the calls that answered 2xx on head: `never` answered as any address does, or can't be told from it; `perhaps`
 * differ from it, and count once base gives the same media type. The rest have nothing standing in for them.
 */
export async function standIns(
  app: Pick<BootedApp, 'send'>,
  calls: readonly RouteCall[],
  responses: readonly AppResponse[],
  timeoutMs?: number,
): Promise<{ never: RouteCall[]; perhaps: RouteCall[] }> {
  const beside = new Map<RouteCall, string>()
  calls.forEach((c, i) => {
    const at = is2xx(responses[i]) ? pathBeside(c, NOWHERE) : null
    if (at !== null) beside.set(c, at)
  })
  const paths = [...new Set(beside.values())]
  if (paths.length === 0) return { never: [], perhaps: [] }
  const got = await app.send(paths.map((path) => ({ method: 'GET', path })), timeoutMs)
  const suspects = [...beside].filter(([c, at]) => {
    if (got === null) return true
    const there = got[paths.indexOf(at)]
    const type = responses[calls.indexOf(c)]!.contentType
    return is2xx(there) && (!type || !there!.contentType || type === there!.contentType)
  })
  if (suspects.length === 0) return { never: [], perhaps: [] }
  const prints: AppRequest[] = suspects.flatMap(([c, at]) => [c.path, at, pathBeside(c, OTHER_NOWHERE)!].map((path, i) => ({ method: i === 0 ? c.method : 'GET', path, print: true })))
  const again = await app.send(prints, timeoutMs)
  const never: RouteCall[] = []
  const perhaps: RouteCall[] = []
  suspects.forEach(([c], i) => {
    const [own, one, other] = [0, 1, 2].map((k) => again?.[i * 3 + k]?.print)
    ;(own && one && one === other && own !== one ? perhaps : never).push(c)
  })
  return { never, perhaps }
}
