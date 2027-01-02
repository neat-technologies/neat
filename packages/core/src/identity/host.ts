// A database's host, read safely out of a connection string or a span.
//
// A password holding an unencoded `@` (`postgres://user:p@ss@db.internal/app`)
// once left part of itself in the host (`ss@db.internal`), and from there in the
// DatabaseNode id. Two rules keep that from happening again:
//
// - `authorityHost` reads every way the string could split into credentials and
//   host, and keeps a host only when exactly one reading gives one. A string
//   that could be read two ways keeps no host.
// - `plainHost` is the last check before a host names a node: a DNS name, an
//   IPv4 address or an IPv6 address, nothing else. Anything holding `@`, `:`
//   outside IPv6, `/`, `%`, `=`, a space or a quote is no host.

const LABEL = '[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?'
const DNS_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*\\.?$`)
const IPV6 = /^[0-9A-Fa-f:.]+$/

// The host as a plain name or address, or undefined. Brackets around an IPv6
// address are removed, so `[::1]` and `::1` name the same host.
export function plainHost(host: string | undefined | null): string | undefined {
  if (typeof host !== 'string') return undefined
  let h = host.trim()
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  if (h.length === 0 || h.length > 253) return undefined
  if (h.includes(':')) return IPV6.test(h) && (h.match(/:/g) ?? []).length >= 2 ? h : undefined
  return DNS_NAME.test(h) ? h : undefined
}

export interface AuthorityHost {
  host: string
  port?: number
  // What follows the host and port: the path, query and fragment, as written.
  rest: string
}

// The host a `scheme://[userinfo@]host[:port][/path][?query]` string connects
// to, or null. `afterScheme` is everything after `://`.
//
// Each `@` is a place the credentials could end, and so is the very start (no
// credentials). A reading counts when a plain host follows it, then an optional
// port, then the end or one of `/ ? # ,` (`,` separates MongoDB's hosts). The
// host is kept only when every reading that counts gives the same host, and no
// `@` is left after it. So `user:p@ss@db.internal/app` gives `db.internal`, and
// `user:p@evil/x@db.internal/app` gives nothing, since it could name either.
export function authorityHost(afterScheme: string): AuthorityHost | null {
  const starts = [0]
  for (let i = 0; i < afterScheme.length; i++) if (afterScheme[i] === '@') starts.push(i + 1)
  const readings: AuthorityHost[] = []
  for (const start of starts) {
    const m = /^(\[[0-9A-Fa-f:.]+\]|[^:/?#,@[\]\s]+)(?::(\d+))?(?=[/?#,]|$)/.exec(afterScheme.slice(start))
    if (!m) continue
    const host = plainHost(m[1])
    if (!host) continue
    readings.push({ host, ...(m[2] ? { port: Number(m[2]) } : {}), rest: afterScheme.slice(start + m[0].length) })
  }
  if (readings.length === 0) return null
  const first = readings[0]!
  if (readings.some((r) => r.host !== first.host || r.port !== first.port)) return null
  const chosen = readings[readings.length - 1]!
  if (chosen.rest.includes('@')) return null
  return chosen
}
