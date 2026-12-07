import { urlMatchesHost } from '../shared.js'
import { snippet } from './shared.js'

// One recognised HTTP client call site, and the step that turns a reconstructed URL into one.
// Shared by the per-language client recognizers that feed route matching (ADR-119, ADR-219).

export interface ClientCallSite {
  // The known host the URL named (basename or pkg name), or null when the base
  // URL was an interpolation we couldn't resolve: an approximate call site with
  // no resolvable target (ADR-219).
  host: string | null
  method?: string // upper-cased; undefined when not statically determinable
  pathTemplate: string // the URL path, with `:param` for unresolved interpolations; '' when the host is unresolved
  line: number
  snippet: string
  // Reconstruction fidelity (ADR-219). True when a load-bearing interpolation in
  // the URL couldn't be resolved statically, so any match rests on shape rather
  // than literal evidence.
  approximate: boolean
  reason?: string // why the reconstruction was approximated (diagnostic)
}

// Parse the path out of a reconstructed URL string. Returns null when the string
// isn't URL-shaped (no scheme + host). `:param` in the path survives parsing.
function pathOf(urlStr: string): string | null {
  try {
    const candidate = urlStr.startsWith('//') ? `http:${urlStr}` : urlStr
    const parsed = new URL(candidate)
    return parsed.pathname || '/'
  } catch {
    return null
  }
}

// Resolve which known host a reconstructed URL names (ADR-065 #5: scheme +
// exact hostname). Returns the host token or null.
function matchHost(urlStr: string, knownHosts: Set<string>): string | null {
  for (const host of knownHosts) {
    if (urlMatchesHost(urlStr, host)) return host
  }
  return null
}

// Whether the authority (host[:port]) slot of a reconstructed URL is an
// unresolved interpolation rather than a literal host. Distinguishes a base URL
// that couldn't be resolved (`:param/charges`, `${base}` unresolved), which we
// surface as an approximate diagnostic, from a literal external host that
// simply isn't one of our services (`https://stripe.com/${id}`), which stays a
// silent skip (ADR-219).
function hostSlotUnresolved(url: string): boolean {
  const schemeRel = url.indexOf('//')
  let authority: string
  if (schemeRel >= 0) {
    const rest = url.slice(schemeRel + 2)
    const slash = rest.indexOf('/')
    authority = slash >= 0 ? rest.slice(0, slash) : rest
  } else {
    const slash = url.indexOf('/')
    authority = slash >= 0 ? url.slice(0, slash) : url
  }
  return authority.length === 0 || authority.includes(':param')
}

/**
 * The call site a reconstructed URL makes, or null when it names nothing to record: a literal
 * host that is not one of our services, or a string that is not a URL. An unresolved base URL
 * is kept as an approximate site with no host, never dropped silently (ADR-219).
 */
export function clientCallSite(
  rec: { url: string; approximate: boolean },
  method: string | undefined,
  line: number,
  source: string,
  knownHosts: Set<string>,
): ClientCallSite | null {
  const host = matchHost(rec.url, knownHosts)
  if (host === null) {
    if (rec.approximate && hostSlotUnresolved(rec.url)) {
      return {
        host: null,
        method,
        pathTemplate: '',
        line,
        snippet: snippet(source, line),
        approximate: true,
        reason: 'base URL interpolation could not be resolved statically',
      }
    }
    return null
  }
  const p = pathOf(rec.url)
  if (p === null) return null
  return {
    host,
    method,
    pathTemplate: p,
    line,
    snippet: snippet(source, line),
    approximate: rec.approximate,
    reason: rec.approximate ? 'path segment interpolation could not be resolved statically' : undefined,
  }
}
