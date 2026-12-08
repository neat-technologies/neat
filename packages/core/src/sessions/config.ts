// Opt-in and retention for recording agent sessions as a graph source (ADR-287,
// docs/contracts/agent-sessions.md). Recording is OFF until the user turns it on.
// The enable check is read before any session file is opened, so a machine with
// recording off is never read from (the ingest's read-time gate).

import { readAuthEnv } from '../auth.js'

export const DEFAULT_SESSION_RETENTION_DAYS = 30

// True only when the user has explicitly enabled session recording. Fail-closed:
// an unset flag, or any value other than the three accepted truthy spellings, is
// off. This is the single gate the ingest reads before it touches ~/.claude or
// ~/.codex.
//
// A public-read daemon (NEAT_PUBLIC_READ) never records, whatever the flag says:
// it serves every GET to anonymous callers, so a session layer there would be
// public. With recording off the layer is never built, so no read can serve it
// (agent-sessions.md §6).
export function sessionRecordingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (readAuthEnv(env).publicRead) return false
  const v = (env.NEAT_RECORD_SESSIONS ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'on'
}

// The retention window, in days. A session whose last activity is older than this
// is not ingested, and an existing session node past it is expired on the next
// run. Defaults to 30; NEAT_SESSION_RETENTION_DAYS overrides with a positive
// integer. The default is flagged in ADR-287 as a default, not a ruling.
export function sessionRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.NEAT_SESSION_RETENTION_DAYS ?? '').trim()
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_SESSION_RETENTION_DAYS
}
