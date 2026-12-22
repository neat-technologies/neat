// The route a SERVER span names must be the route of the request it served
// (#2271, otel-ingest.md). NEAT's ingest believes a span's `http.route` over its
// path, so a wrong one mints a route nobody declared. The Express
// instrumentation writes two kinds of wrong route:
//   - before 0.48.1, a route in a router mounted after a sibling router loses
//     the mount prefix: `/users/login` for a request to `/api/users/login`;
//   - in every version, a request no route matched keeps the path of the last
//     middleware it passed (`/`, or the mount path `/api`).
// This checks the route against the span's own concrete path, repairs a lost
// prefix from the mount templates the same trace's spans named, and otherwise
// drops the route so ingest joins the span by its path.

type Attrs = Record<string, unknown>

// A whole-segment parameter in any of the syntaxes ingest reads: `:id`, `{id}`,
// `<id>` / `<int:id>`, `[id]`.
const PARAM = /^(?::[A-Za-z0-9_$]+|\{[A-Za-z0-9_]+\}|<(?:[A-Za-z0-9_]+:)?[A-Za-z0-9_]+>|\[[A-Za-z0-9_]+\])$/
// A literal segment holds no route operator (wildcard, optional, regex group,
// parameter marker).
const LITERAL = /^[^*?+()|\\[\]{}:<>]+$/

function segments(template: string): string[] {
  return template.split('/').filter((s) => s.length > 0)
}

// Whether every segment is a literal or a whole-segment parameter, the shapes
// this compares segment by segment. Anything else is left alone.
export function isPlainTemplate(template: string): boolean {
  if (!template.startsWith('/')) return false
  return segments(template).every((s) => PARAM.test(s) || LITERAL.test(s))
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

// Whether a plain template describes a concrete path: the same number of
// segments, a parameter matching any one segment, a literal matching itself
// without case (Express routes are case-insensitive by default).
export function templateDescribesPath(template: string, path: string): boolean {
  const t = segments(template)
  const p = segments(path)
  if (t.length !== p.length) return false
  return t.every((seg, i) => PARAM.test(seg) || seg.toLowerCase() === p[i]!.toLowerCase() || decode(seg).toLowerCase() === decode(p[i]!).toLowerCase())
}

// The concrete request path of a server span, query and fragment dropped:
// `url.path`, else `http.target`, else the path of `url.full` / `http.url`.
function concretePath(attrs: Attrs): string | undefined {
  let raw: unknown = attrs['url.path'] ?? attrs['http.target']
  if (typeof raw !== 'string') {
    const url = attrs['url.full'] ?? attrs['http.url']
    if (typeof url !== 'string') return undefined
    const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i.exec(url)
    raw = m ? (m[1] ?? '/') : undefined
  }
  if (typeof raw !== 'string') return undefined
  const path = raw.split('?')[0]!.split('#')[0]!
  return path.startsWith('/') ? path : undefined
}

function join(prefix: string, route: string): string {
  const p = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  return p + route
}

// Check a SERVER span's `http.route` against its concrete path. `mounts` are
// the `http.route` values the same trace's other spans carried when they
// started (Express's router spans carry the mount's registered template).
// Returns whether the attributes changed.
export function honestServerRoute(attrs: Attrs | undefined, mounts: Iterable<string> = []): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  const route = attrs['http.route']
  if (typeof route !== 'string' || !isPlainTemplate(route)) return false
  const path = concretePath(attrs)
  if (path === undefined || templateDescribesPath(route, path)) return false
  // A root route is what a middleware leaves on a request no route matched, so
  // it is never joined to a mount.
  if (segments(route).length > 0) {
    const joined = new Set<string>()
    for (const m of mounts) {
      if (!isPlainTemplate(m) || segments(m).length === 0) continue
      const candidate = join(m, route)
      if (templateDescribesPath(candidate, path)) joined.add(candidate)
    }
    if (joined.size === 1) {
      attrs['http.route'] = [...joined][0]!
      return true
    }
  }
  delete attrs['http.route']
  return true
}

// The mount templates seen per trace, recorded as spans start and read when the
// trace's server span ends. Bounded: the oldest trace is dropped past the cap,
// so a trace whose server span never ends here can't grow it.
export class MountTemplates {
  private readonly byTrace = new Map<string, Set<string>>()
  constructor(private readonly cap = 1024) {}
  record(traceId: string | undefined, route: unknown): void {
    if (!traceId || typeof route !== 'string' || !isPlainTemplate(route) || segments(route).length === 0) return
    let set = this.byTrace.get(traceId)
    if (!set) {
      if (this.byTrace.size >= this.cap) {
        const oldest = this.byTrace.keys().next().value
        if (oldest !== undefined) this.byTrace.delete(oldest)
      }
      set = new Set()
      this.byTrace.set(traceId, set)
    }
    set.add(route)
  }
  take(traceId: string | undefined): Set<string> {
    if (!traceId) return new Set()
    const set = this.byTrace.get(traceId) ?? new Set<string>()
    this.byTrace.delete(traceId)
    return set
  }
  get size(): number {
    return this.byTrace.size
  }
}
