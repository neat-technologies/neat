import { describe, it, expect, beforeEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtempSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, serviceId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { runConnectorPoll } from '../src/connectors/index.js'
import { readErrorEvents } from '../src/ingest.js'
import { incidentMatchesNode } from '../src/traverse.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { createHostedCredentialSource } from '../src/connectors/hosted.js'
import { validateConnectorEntry } from '../src/connectors/registry.js'
import { createPlayConnector, fetchTracks } from '../src/connectors/google-play/index.js'
import { getConnectorStatus, recordConnectorPoll } from '../src/connectors/status.js'

// The Google Play connector (connectors.md §10, neat#2243). Responses follow the Android Publisher v3 edits and
// tracks resources and the Play Developer Reporting API's errorIssues:search, trimmed to the fields read.

const TOKEN = 'ya29.play-token'
const PKG = 'com.acme.shop'
const PUB = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PKG}`

const TRACKS = { tracks: [
  { track: 'production', releases: [{ name: '1.4.0 (42)', versionCodes: ['42'], status: 'halted', userFraction: 0.1 }, { name: '1.3.0 (40)', versionCodes: ['40'], status: 'completed' }] },
  { track: 'internal', releases: [{ name: '1.5.0 (43)', versionCodes: ['43'], status: 'completed' }] },
] }
const ISSUES = { errorIssues: [
  { name: `apps/${PKG}/errorIssues/abc`, type: 'CRASH', cause: 'java.lang.NullPointerException', location: 'com.acme.shop.CheckoutActivity.onCreate', errorReportCount: '120', distinctUsers: '80', lastErrorReportTime: '2026-12-20T08:00:00Z', lastAppVersion: { versionCode: '42' }, issueUri: 'https://play.google.com/console/x' },
  { name: `apps/${PKG}/errorIssues/old`, type: 'ANR', cause: 'Input dispatching timed out', lastErrorReportTime: '2026-11-01T08:00:00Z' },
] }

type Call = { method: string; url: string }
function fakePlay(calls: Call[], opts: { tracksStatus?: number } = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ method, url })
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
    if (method === 'POST' && url === `${PUB}/edits`) return Response.json({ id: 'edit-1', expiryTimeSeconds: '1766000000' })
    if (method === 'GET' && url === `${PUB}/edits/edit-1/tracks`) return opts.tracksStatus ? new Response('{}', { status: opts.tracksStatus }) : Response.json(TRACKS)
    if (method === 'DELETE' && url === `${PUB}/edits/edit-1`) return new Response(null, { status: 204 })
    if (method === 'GET' && url.startsWith(`https://playdeveloperreporting.googleapis.com/v1beta1/apps/${PKG}/errorIssues:search`)) return Response.json(ISSUES)
    return new Response('', { status: 404 })
  }) as unknown as typeof fetch
}

function graph(pkg = PKG): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode(serviceId('mobile'), { id: serviceId('mobile'), type: NodeType.ServiceNode, name: 'mobile', language: 'typescript', androidPackage: pkg } as unknown as GraphNode)
  g.addNode(serviceId('api'), { id: serviceId('api'), type: NodeType.ServiceNode, name: 'api', language: 'typescript' } as GraphNode)
  return g
}

async function poll(g: NeatGraph, made: ReturnType<typeof createPlayConnector>, until = '2026-12-20T20:00:00Z') {
  const errorsPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-play-')), 'errors.ndjson')
  await runConnectorPoll(made.connector, { projectDir: os.tmpdir(), credentials: { accessToken: TOKEN }, errorsPath, until }, g, made.resolveTarget)
  return readErrorEvents(errorsPath)
}

describe('Google Play releases read inside an edit', () => {
  beforeEach(() => resetJunctionRateLimiters())

  it('opens an edit, reads tracks, deletes the edit, and never commits', async () => {
    const calls: Call[] = []
    await fetchTracks(TOKEN, 'https://androidpublisher.googleapis.com', PKG, fakePlay(calls))
    expect(calls.map((c) => `${c.method} ${c.url.replace(PUB, '')}`)).toEqual(['POST /edits', 'GET /edits/edit-1/tracks', 'DELETE /edits/edit-1'])
    expect(calls.some((c) => c.url.includes(':commit'))).toBe(false)
  })

  it('still deletes the edit when the tracks read fails, and reports the read\'s own error', async () => {
    const calls: Call[] = []
    await expect(fetchTracks(TOKEN, 'https://androidpublisher.googleapis.com', PKG, fakePlay(calls, { tracksStatus: 403 }))).rejects.toThrow('reading tracks answered 403')
    expect(calls.at(-1)).toEqual({ method: 'DELETE', url: `${PUB}/edits/edit-1` })
  })
})

describe('Google Play connector', () => {
  beforeEach(() => resetJunctionRateLimiters())

  it('lands a halted rollout and a recent vitals issue on the service with that package, once', async () => {
    const g = graph()
    const made = createPlayConnector(g, { packageName: PKG }, fakePlay([]))
    const incidents = await poll(g, made)
    expect(incidents.map((i) => i.id).sort()).toEqual(['play:issue:abc:v42', 'play:release:production:1.4.0 (42):halted@2026-12-20T20:00:00.000Z'])
    for (const i of incidents) {
      expect(i.service).toBe('mobile')
      expect(incidentMatchesNode(i, serviceId('mobile'))).toBe(true)
    }
    expect(incidents.find((i) => i.id.startsWith('play:issue'))).toMatchObject({
      errorMessage: 'Android crash: java.lang.NullPointerException at com.acme.shop.CheckoutActivity.onCreate',
      attributes: { 'play.lastVersionCode': '42', 'play.errorReportCount': '120' },
    })
    expect(await poll(g, made)).toEqual([])
  })

  it('lands vitals when Play refuses the releases read, and says so as a warning', async () => {
    const g = graph()
    const made = createPlayConnector(g, { packageName: PKG }, fakePlay([], { tracksStatus: 403 }))
    const incidents = await poll(g, made)
    expect(incidents.map((i) => i.id)).toEqual(['play:issue:abc:v42'])
    expect(made.connector.pollWarning?.()).toContain('releases not read')
    recordConnectorPoll('play-test', { outcome: 'ok', at: '2026-12-20T20:00:00Z', signalsLastPoll: 1, warning: made.connector.pollWarning?.() ?? null })
    expect(getConnectorStatus('play-test')).toMatchObject({ lastOutcome: 'ok', lastError: null, lastWarning: expect.stringContaining('reading tracks answered 403') })
  })

  it('writes a release halted again after it was resumed', async () => {
    const g = graph()
    const made = createPlayConnector(g, { packageName: PKG }, fakePlay([]))
    const halted = (await poll(g, made, '2026-12-20T20:00:00Z')).filter((i) => i.id.startsWith('play:release'))
    expect(halted).toHaveLength(1)
    // Still halted on the next poll: the same occurrence, nothing new.
    expect((await poll(g, made, '2026-12-20T20:05:00Z')).filter((i) => i.id.startsWith('play:release'))).toEqual([])
    const release = TRACKS.tracks[0]!.releases[0]!
    release.status = 'inProgress'
    expect((await poll(g, made, '2026-12-20T20:10:00Z')).filter((i) => i.id.startsWith('play:release'))).toEqual([])
    release.status = 'halted'
    const again = (await poll(g, made, '2026-12-20T20:15:00Z')).filter((i) => i.id.startsWith('play:release'))
    // A second occurrence, with its own id and time, so reads show it rather than only the first.
    expect(again.map((i) => [i.id, i.timestamp])).toEqual([['play:release:production:1.4.0 (42):halted@2026-12-20T20:15:00.000Z', '2026-12-20T20:15:00.000Z']])
    expect(again[0]!.id).not.toBe(halted[0]!.id)
  })

  it('adds an issue again only when it reaches a newer build', async () => {
    const g = graph()
    const made = createPlayConnector(g, { packageName: PKG }, fakePlay([]))
    expect(await poll(g, made)).toHaveLength(2)
    ISSUES.errorIssues[0]!.lastErrorReportTime = '2026-12-20T09:00:00Z'
    expect(await poll(g, made)).toEqual([])
    ISSUES.errorIssues[0]!.lastAppVersion = { versionCode: '43' }
    expect((await poll(g, made)).map((i) => i.id)).toEqual(['play:issue:abc:v43'])
  })

  it('falls back to the configured service only when no service has the package, and drops with neither', async () => {
    const g = graph('com.other.app')
    expect(await poll(g, createPlayConnector(g, { packageName: PKG }, fakePlay([])))).toEqual([])
    const fallback = await poll(g, createPlayConnector(g, { packageName: PKG, serviceName: 'api' }, fakePlay([])))
    expect(fallback.every((i) => i.service === 'api')).toBe(true)
    expect(await poll(g, createPlayConnector(g, { packageName: PKG, serviceName: 'ghost' }, fakePlay([])))).toEqual([])
  })
})

describe('Google Play credentials', () => {
  it('mints a local service account key for the two Play read scopes, then probes vitals with a GET', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
    const sa = JSON.stringify({ client_email: 'neat@acme.iam.gserviceaccount.com', private_key: privateKey, project_id: 'acme' })
    const seen: { url: string; scope?: string; auth?: string }[] = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('oauth2.googleapis.com/token')) {
        const assertion = new URLSearchParams(String(init?.body)).get('assertion')!
        seen.push({ url, scope: JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString()).scope })
        return Response.json({ access_token: TOKEN, expires_in: 3600 })
      }
      seen.push({ url, auth: (init?.headers as Record<string, string>).Authorization })
      return Response.json({ errorIssues: [] })
    }) as unknown as typeof fetch
    const out = await validateConnectorEntry({ id: 'play', provider: 'google-play', credential: { serviceAccountKey: sa }, options: { packageName: PKG } }, {}, fetchImpl)
    expect(out.status).toBe('ok')
    expect(seen[0]!.scope).toBe('https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/playdeveloperreporting')
    expect(seen[1]).toEqual({ url: `https://playdeveloperreporting.googleapis.com/v1beta1/apps/${PKG}/errorIssues:search?pageSize=1`, auth: `Bearer ${TOKEN}` })
  })

  it('takes a hosted token as accessToken', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ provider: 'google-play', accessToken: 'ya29.minted', expiresAt: new Date(Date.now() + 600_000).toISOString() })) as unknown as typeof fetch
    expect(await createHostedCredentialSource('google-play', { cpUrl: 'https://cp.example', projectId: 'prj_1', daemonToken: 'daemon-auth-token', fetchImpl })()).toEqual({ accessToken: 'ya29.minted' })
  })
})
