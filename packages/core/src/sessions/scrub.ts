import { redactSecretValues, relativizeHomePaths } from '../credential-scrub.js'
import type { ParsedSession } from './model.js'

// The one scrub every stored session string passes (ADR-287, agent-sessions.md
// §5), so a session reaches the graph scrubbed the same way whatever its source.
// The Claude Code parser applies these as it builds a session from a transcript;
// the MCP submit path applies `scrubParsedSession` to a session an agent hands the
// daemon. Deniz's ruling is "always run the credential scrub" (§1): no session
// string is written without it.
//
// The node carries only the session id, the git branch and the title as prose;
// file paths are structural identifiers resolved to FileNodes and then discarded,
// so they are not scrubbed here. The title additionally passes relativizeHomePaths,
// because a title often quotes an absolute path and a bare home path is not a
// credential the value scrub would catch.

export function scrubSessionId(sessionId: string): string {
  return redactSecretValues(sessionId)
}

export function scrubGitBranch(gitBranch: string): string {
  return redactSecretValues(gitBranch)
}

export function scrubTitle(title: string): string {
  return relativizeHomePaths(redactSecretValues(title))
}

/**
 * A copy of `session` with every stored string scrubbed. Idempotent: running it on
 * an already-scrubbed session changes nothing, so the submit path can scrub a
 * session the parser already scrubbed without double-redacting.
 */
export function scrubParsedSession(session: ParsedSession): ParsedSession {
  return {
    ...session,
    sessionId: scrubSessionId(session.sessionId),
    ...(session.gitBranch !== undefined ? { gitBranch: scrubGitBranch(session.gitBranch) } : {}),
    ...(session.title !== undefined ? { title: scrubTitle(session.title) } : {}),
  }
}
