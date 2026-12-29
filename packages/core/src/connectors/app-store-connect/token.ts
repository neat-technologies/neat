// The App Store Connect API token: an ES256 JWT signed with the API key's .p8, valid at most 20 minutes
// (Apple's limit). The hosted control plane mints the same token, so a hosted daemon never holds the key.

import { createPrivateKey, sign } from 'node:crypto'

const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64url')

export const ASC_TOKEN_TTL_S = 20 * 60

export function mintAscToken(key: { privateKey: string; keyId: string; issuerId: string }, nowS = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: key.keyId, typ: 'JWT' }))
  // A minute short of the limit, so a clock a little ahead of Apple's is still accepted.
  const payload = b64url(JSON.stringify({ iss: key.issuerId, iat: nowS, exp: nowS + ASC_TOKEN_TTL_S - 60, aud: 'appstoreconnect-v1' }))
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: createPrivateKey(key.privateKey), dsaEncoding: 'ieee-p1363' })
  return `${header}.${payload}.${b64url(signature)}`
}
