// App Store Connect connector types (connectors.md §10, neat#2243). A read-only pull of one app's builds, beta
// reviews and App Store versions, with an API key's short-lived token.

/** Hosted: the control plane's minted token. Local: the API key itself, from which a token is minted per poll. */
export type AscCredentials = { accessToken: string } | { privateKey: string; keyId: string; issuerId: string }

export function readAscCredentials(raw: Record<string, unknown>): AscCredentials {
  const str = (k: string): string | undefined => (typeof raw[k] === 'string' && (raw[k] as string).length > 0 ? (raw[k] as string) : undefined)
  const accessToken = str('accessToken')
  if (accessToken) return { accessToken }
  const privateKey = str('privateKey')
  const keyId = str('keyId')
  const issuerId = str('issuerId')
  if (privateKey && keyId && issuerId) return { privateKey, keyId, issuerId }
  throw new Error('app-store-connect connector: credentials need accessToken, or privateKey + keyId + issuerId')
}

export interface AscConnectorConfig {
  // The App Store Connect app id (numeric string).
  appId: string
  // The service the app's incidents land under when no service in the graph carries the app's bundle id.
  serviceName?: string
  apiUrl?: string
  maxLookbackMs?: number
}

/** A JSON:API resource, as App Store Connect returns them. */
export interface AscResource {
  type: string
  id: string
  attributes?: Record<string, unknown>
  relationships?: Record<string, { data?: { type: string; id: string } | null }>
}

/** Build processing states that mean App Store Connect refused the binary. */
export const FAILED_BUILD_STATES = new Set(['FAILED', 'INVALID'])
/** App Store version states that mean review or processing refused the release. */
export const REJECTED_VERSION_STATES = new Set(['REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'])

export const ASC_TARGET_KIND = 'app-store-connect'

export function packAscTarget(service: string): string {
  return JSON.stringify({ service })
}

export function parseAscTarget(name: string): string | null {
  try {
    const t = JSON.parse(name) as { service?: unknown }
    return typeof t.service === 'string' && t.service ? t.service : null
  } catch {
    return null
  }
}
