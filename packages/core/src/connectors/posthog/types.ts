// PostHog connector types (connectors.md §10, neat#2243). A read-only pull of the project's `$exception`
// events through the query API, with a personal API key scoped to `query:read`.

export interface PosthogCredentials {
  apiKey: string
}

export function readPosthogCredentials(raw: Record<string, unknown>): PosthogCredentials {
  const apiKey = raw['apiKey']
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new Error('posthog connector: credentials.apiKey (a personal API key) must be a non-empty string')
  }
  return { apiKey }
}

/** PostHog Cloud's private API hosts, by region. A hosted connection is bound to one of these. */
export const POSTHOG_CLOUD_HOSTS = { eu: 'https://eu.posthog.com', us: 'https://us.posthog.com' } as const
export type PosthogRegion = keyof typeof POSTHOG_CLOUD_HOSTS

export interface PosthogConnectorConfig {
  // The private API host: PostHog Cloud's EU or US host, or a self-hosted instance's own https URL (local only).
  host: string
  projectId: string
  // The service exceptions land under when no stack frame names a file in the graph.
  serviceName?: string
  maxLookbackMs?: number
  // Issues read per poll, newest first. Every event of a read issue is counted.
  maxIssues?: number
  // How far before the last poll each read reaches back, for events a phone sends late.
  overlapMs?: number
}

/**
 * One issue's `$exception` events in the window, aggregated by the query: every event counted, with the newest
 * event's id, time and stack. Nothing about the person is read.
 */
export interface PosthogException {
  // PostHog's issue id, else the fingerprint; empty when the event carries neither.
  issue: string
  count: number
  uuid: string
  timestamp: string
  exceptionList: PosthogExceptionEntry[]
  appVersions: string[]
  os?: string
  screen?: string
  lib?: string
}

export interface PosthogFrame {
  filename?: string
  lineno?: number
  function?: string
  in_app?: boolean
}

export interface PosthogExceptionEntry {
  type?: string
  value?: string
  stacktrace?: { frames?: PosthogFrame[] }
}

export const POSTHOG_TARGET_KIND = 'posthog-exception'

/** Where poll() decided an exception lands (index.ts), carried on the signal so resolve.ts lands it there. */
export interface PosthogTarget {
  service: string
  fileId?: string
}

export function packPosthogTarget(t: PosthogTarget): string {
  return JSON.stringify(t)
}

export function parsePosthogTarget(name: string): PosthogTarget | null {
  try {
    const t = JSON.parse(name) as Partial<PosthogTarget>
    if (typeof t.service !== 'string' || !t.service) return null
    return { service: t.service, ...(typeof t.fileId === 'string' && t.fileId ? { fileId: t.fileId } : {}) }
  } catch {
    return null
  }
}

/** Decode a hosted projectRef, `<region>:<projectId>` (connectors.md §3b). Null for anything else. */
export function decodePosthogProjectRef(ref: string): { host: string; projectId: string } | null {
  const m = /^(eu|us):(\d{1,20})$/.exec(ref)
  if (!m) return null
  return { host: POSTHOG_CLOUD_HOSTS[m[1] as PosthogRegion], projectId: m[2]! }
}
