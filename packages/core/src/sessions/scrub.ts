import { redactEmails, redactSecretValues, relativizeHomePaths } from '../credential-scrub.js'
import type { ParsedSession } from './model.js'

// The one scrub every stored session string passes (ADR-287, agent-sessions.md
// §5), so a session reaches the graph scrubbed the same way whatever its source.
// Deniz's ruling is "always run the credential scrub" (§1): no session string is
// written without it.
//
// Every string the node stores (the session id, the git branch and the title)
// gets the full scrub: the credential value redaction, then emails, then absolute
// home paths, including a home path inside a URL. A branch or an id is as able
// to carry a username or an address as a title is, so none of them is treated as
// safe. File paths are structural identifiers resolved to FileNodes and then
// discarded, so they are not stored and not scrubbed here.
//
// The ingest runs scrubParsedSession on every session right before it writes the
// node (ingest.ts), so a source that forgets to scrub still stores nothing raw.

export function scrubSessionString(value: string): string {
  return relativizeHomePaths(redactEmails(redactSecretValues(value)))
}

export function scrubSessionId(sessionId: string): string {
  return scrubSessionString(sessionId)
}

export function scrubGitBranch(gitBranch: string): string {
  return scrubSessionString(gitBranch)
}

export function scrubTitle(title: string): string {
  return scrubSessionString(title)
}

/**
 * A session timestamp as the node stores it: a canonical UTC ISO string, so the
 * retention cutoff compares like with like, and never later than `now`, so a
 * session can't push its own expiry into the future. Undefined when the input
 * doesn't parse as a date, which drops the field rather than storing a value the
 * retention check would misread.
 */
export function normalizeSessionTimestamp(value: string | undefined, now: Date): string | undefined {
  if (value === undefined) return undefined
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return undefined
  return new Date(Math.min(ms, now.getTime())).toISOString()
}

/**
 * A copy of `session` with every stored string scrubbed and its timestamps
 * normalized and clamped to `now`. A session that carries no usable timestamp at
 * all is stamped as ending at `now`, the moment NEAT recorded it, so the
 * retention window still applies to it. Idempotent: running it on an already
 * scrubbed session changes nothing, so the ingest can scrub a session the parser
 * already scrubbed without double-redacting.
 */
export function scrubParsedSession(session: ParsedSession, now: Date = new Date()): ParsedSession {
  const { gitBranch, title, startedAt: rawStart, endedAt: rawEnd, ...rest } = session
  const startedAt = normalizeSessionTimestamp(rawStart, now)
  let endedAt = normalizeSessionTimestamp(rawEnd, now)
  if (startedAt === undefined && endedAt === undefined) endedAt = now.toISOString()
  return {
    ...rest,
    sessionId: scrubSessionId(session.sessionId),
    ...(gitBranch !== undefined ? { gitBranch: scrubGitBranch(gitBranch) } : {}),
    ...(title !== undefined ? { title: scrubTitle(title) } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
  }
}
