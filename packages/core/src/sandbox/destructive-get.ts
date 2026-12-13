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

/**
 * True when the route template holds a destructive word as a whole word, case-insensitively:
 * core's list plus any `extra` words (a suite's `flows.deny`). `/users/:id/delete` and
 * `/LOGOUT` match; `/deleted-items` and `/resetting` do not.
 */
export function isDestructiveGet(template: string, extra: readonly string[] = []): boolean {
  const t = template.toLowerCase()
  return [...DESTRUCTIVE_GET_WORDS, ...extra].some((word) => {
    const esc = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(t)
  })
}
