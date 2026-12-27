// The destructive-GET deny list (recon-flows.md, Recon D3; recon-suite.md section 3, `flows.deny`).
// A GET can write too (`GET /logout`, `GET /cache/purge`), so a step Recon sends without a ruled
// body source is safe only when its route template matches none of these words. Ported from
// Recon v0 (`NEAT-Technologies/recon`, `src/policy.ts`, `DEFAULT_DENY` and `matchesDeny`), the one
// list core keeps: the routes check and the flow emitter read it, and `.neat/recon.yml` can only
// add words to it.

export const DESTRUCTIVE_GET_WORDS: readonly string[] = [
  'logout',
  'delete',
  'remove',
  'destroy',
  'reset',
  'restart',
  'shutdown',
  'purge',
  'revoke',
  'unsubscribe',
]

// A URL parser drops tab, CR and LF anywhere in its input, so the path judged drops them too.
const URL_STRIPPED = /[\t\r\n]/g

// Percent-decoding passes before a path is judged. Double encoding (`%2573` for `s`) decodes in
// two; a path still changing after this many is treated as a bypass attempt.
const MAX_DECODE_PASSES = 3

/**
 * The path with percent-encoding undone until it stops changing, or null when it can't be
 * decoded (a malformed `%` sequence) or is still changing after `MAX_DECODE_PASSES`.
 */
export function decodedPath(path: string): string | null {
  let current = path
  for (let pass = 0; pass <= MAX_DECODE_PASSES; pass++) {
    if (!current.includes('%')) return current
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      return null
    }
    if (next === current) return current
    if (pass === MAX_DECODE_PASSES) return null
    current = next
  }
  return null
}

/**
 * True when the route template holds a destructive word as a whole word, case-insensitively:
 * core's list plus any `extra` words (a suite's `flows.deny`). `/users/:id/delete` and
 * `/LOGOUT` match; `/deleted-items` and `/resetting` do not. The path is percent-decoded first,
 * repeatedly, so `/re%73et` and `/re%2573et` match `reset`; a path that won't decode counts as
 * destructive, since what can't be read fails closed (recon-flows.md section 5). Tab, CR and LF are removed before
 * and after decoding, as a URL parser removes them before a request is sent.
 */
export function isDestructiveGet(template: string, extra: readonly string[] = []): boolean {
  const decoded = decodedPath(template.replace(URL_STRIPPED, ''))
  if (decoded === null) return true
  const t = decoded.replace(URL_STRIPPED, '').toLowerCase()
  return [...DESTRUCTIVE_GET_WORDS, ...extra].some((word) => {
    const esc = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(t)
  })
}
