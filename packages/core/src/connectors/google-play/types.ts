// Google Play connector types (connectors.md §10, neat#2243). A pull of one app's releases and Android vitals error
// issues that only reads, with a service account's access token.

export interface PlayCredentials {
  accessToken: string
}

export function readPlayCredentials(raw: Record<string, unknown>): PlayCredentials {
  const accessToken = raw['accessToken']
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new Error('google-play connector: credentials.accessToken must be a non-empty string')
  }
  return { accessToken }
}

/**
 * The two OAuth scopes the token carries: releases (edits) and vitals (the Reporting API). `androidpublisher` is not a
 * read-only scope; it is the whole Publisher API, commit and publish included. What a token can do is what the
 * service account's Play Console permissions allow, so read-only comes from granting it only read permissions there
 * (connectors.md §10). The connector itself only reads, and never commits an edit.
 */
export const PLAY_SCOPES = ['https://www.googleapis.com/auth/androidpublisher', 'https://www.googleapis.com/auth/playdeveloperreporting'] as const

export interface PlayConnectorConfig {
  // The app's package name.
  packageName: string
  // The service incidents land under when no service in the graph carries this package.
  serviceName?: string
  publisherUrl?: string
  reportingUrl?: string
  maxLookbackMs?: number
}

export interface PlayRelease {
  name?: string
  versionCodes?: string[]
  status?: string
  userFraction?: number
}

export interface PlayTrack {
  track?: string
  releases?: PlayRelease[]
}

export interface PlayErrorIssue {
  name?: string
  type?: string
  cause?: string
  location?: string
  errorReportCount?: string
  distinctUsers?: string
  lastErrorReportTime?: string
  firstAppVersion?: { versionCode?: string }
  lastAppVersion?: { versionCode?: string }
  issueUri?: string
}

export const PLAY_TARGET_KIND = 'google-play'

export function packPlayTarget(service: string): string {
  return JSON.stringify({ service })
}

export function parsePlayTarget(name: string): string | null {
  try {
    const t = JSON.parse(name) as { service?: unknown }
    return typeof t.service === 'string' && t.service ? t.service : null
  } catch {
    return null
  }
}

/** A Java-style package name, as Play accepts it. */
export const PACKAGE_SHAPE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/
