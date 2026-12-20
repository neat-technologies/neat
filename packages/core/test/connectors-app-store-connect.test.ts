import { describe, it, expect, beforeEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtempSync, readFileSync } from 'node:fs'
import { generateKeyPairSync, verify } from 'node:crypto'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, serviceId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { resetLedgerIncidentIds, runConnectorPoll } from '../src/connectors/index.js'
import { readErrorEvents } from '../src/ingest.js'
import { incidentMatchesNode } from '../src/traverse.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { createHostedCredentialSource } from '../src/connectors/hosted.js'
import { createAscConnector, mintAscToken } from '../src/connectors/app-store-connect/index.js'

// The App Store Connect connector (connectors.md §10, neat#2243). Responses follow the API's JSON:API documents
// for apps, builds (with betaAppReviewSubmission included) and appStoreVersions, trimmed to the fields read.

const { privateKey: KEY_OBJ, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const P8 = KEY_OBJ.export({ type: 'pkcs8', format: 'pem' }).toString()
const CREDS = { privateKey: P8, keyId: 'ABC123DEFG', issuerId: '57246542-96fe-1a63-e053-0824d011072a' }

const BUILDS = {
  data: [
    { type: 'builds', id: 'b-failed', attributes: { version: '42', uploadedDate: '2026-12-20T09:30:00-08:00', processingState: 'INVALID' }, relationships: { betaAppReviewSubmission: { data: null } } },
    { type: 'builds', id: 'b-ok', attributes: { version: '43', uploadedDate: '2026-12-20T10:00:00-08:00', processingState: 'VALID' }, relationships: { betaAppReviewSubmission: { data: { type: 'betaAppReviewSubmissions', id: 'r1' } } } },
    { type: 'builds', id: 'b-old', attributes: { version: '30', uploadedDate: '2026-11-01T10:00:00-08:00', processingState: 'FAILED' } },
  ],
  included: [{ type: 'betaAppReviewSubmissions', id: 'r1', attributes: { betaReviewState: 'REJECTED', submittedDate: '2026-12-20T10:10:00-08:00' } }],
}
const VERSIONS = { data: [
  { type: 'appStoreVersions', id: 'v1', attributes: { versionString: '1.4.0', platform: 'IOS', appStoreState: 'REJECTED', createdDate: '2026-12-19T10:00:00-08:00' } },
  { type: 'appStoreVersions', id: 'v0', attributes: { versionString: '1.3.0', platform: 'IOS', appStoreState: 'READY_FOR_SALE', createdDate: '2026-12-01T10:00:00-08:00' } },
] }

function fakeAsc(seen: URL[] = [], bundleId = 'com.acme.shop', docs: { builds: object; versions: object } = { builds: BUILDS, versions: VERSIONS }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input))
    seen.push(u)
    expect(init?.method ?? 'GET').toBe('GET')
    expect((init?.headers as Record<string, string>).Authorization).toMatch(/^Bearer ey/)
    if (u.pathname === '/v1/apps/123') return Response.json({ data: { type: 'apps', id: '123', attributes: { bundleId } } })
    if (u.pathname === '/v1/builds') return Response.json(docs.builds)
    if (u.pathname === '/v1/apps/123/appStoreVersions') return Response.json(docs.versions)
    return new Response('', { status: 404 })
  }) as unknown as typeof fetch
}

function graph(bundle = 'com.acme.shop'): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode(serviceId('mobile'), { id: serviceId('mobile'), type: NodeType.ServiceNode, name: 'mobile', language: 'typescript', iosBundleId: bundle } as unknown as GraphNode)
  g.addNode(serviceId('api'), { id: serviceId('api'), type: NodeType.ServiceNode, name: 'api', language: 'typescript' } as GraphNode)
  return g
}

describe('App Store Connect token', () => {
  it('is an ES256 JWT for appstoreconnect-v1, valid under 20 minutes, verifiable with the key', () => {
    const jwt = mintAscToken(CREDS, 1_766_000_000)
    const [h, p, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'ABC123DEFG', typ: 'JWT' })
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString())
    expect(payload).toEqual({ iss: CREDS.issuerId, iat: 1_766_000_000, exp: 1_766_000_000 + 1140, aud: 'appstoreconnect-v1' })
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'))).toBe(true)
  })
})

describe('App Store Connect connector', () => {
  beforeEach(() => resetJunctionRateLimiters())

  async function poll(g: NeatGraph, connector = createAscConnector(g, { appId: '123' }, fakeAsc()), errorsPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-asc-')), 'errors.ndjson')) {
    await runConnectorPoll(connector.connector, { projectDir: os.tmpdir(), credentials: CREDS, errorsPath, since: '2026-12-19T00:00:00Z', until: '2026-12-20T20:00:00Z' }, g, connector.resolveTarget)
    return readErrorEvents(errorsPath)
  }

  it('reads with GETs and lands refused builds, rejected reviews and rejected versions on the service with that bundle id', async () => {
    const seen: URL[] = []
    const g = graph()
    const incidents = await poll(g, createAscConnector(g, { appId: '123' }, fakeAsc(seen)))
    const builds = seen.find((u) => u.pathname === '/v1/builds')!
    expect(builds.searchParams.get('filter[app]')).toBe('123')
    expect(builds.searchParams.get('include')).toBe('betaAppReviewSubmission')
    // A version's state carries the time its run began (occurrence.ts); a build or a review is one occurrence.
    expect(incidents.map((i) => i.id).sort()).toEqual(['asc:beta-review:r1', 'asc:build:b-failed:INVALID', 'asc:version:v1:REJECTED@2026-12-20T20:00:00.000Z'])
    for (const i of incidents) {
      expect(i.service).toBe('mobile')
      expect(i.affectedNode).toBe(serviceId('mobile'))
      expect(incidentMatchesNode(i, serviceId('mobile'))).toBe(true)
    }
    expect(incidents.find((i) => i.id.startsWith('asc:version'))?.errorMessage).toBe('App Store version 1.4.0 is rejected')
  })

  it('catches a build that turns INVALID after the poll that first saw it PROCESSING', async () => {
    const g = graph()
    const docs = { builds: { data: [{ type: 'builds', id: 'b1', attributes: { version: '50', uploadedDate: '2026-12-20T09:00:00Z', processingState: 'PROCESSING' } }] }, versions: { data: [] } }
    const c = createAscConnector(g, { appId: '123' }, fakeAsc([], 'com.acme.shop', docs))
    expect(await poll(g, c)).toEqual([])
    docs.builds.data[0]!.attributes.processingState = 'INVALID'
    expect((await poll(g, c)).map((i) => i.id)).toEqual(['asc:build:b1:INVALID'])
  })

  it('catches a TestFlight review rejected after it was waiting', async () => {
    const g = graph()
    const review = { type: 'betaAppReviewSubmissions', id: 'r9', attributes: { betaReviewState: 'WAITING_FOR_REVIEW' } }
    const docs = {
      builds: { data: [{ type: 'builds', id: 'b2', attributes: { version: '51', uploadedDate: '2026-12-19T09:00:00Z', processingState: 'VALID' }, relationships: { betaAppReviewSubmission: { data: { type: 'betaAppReviewSubmissions', id: 'r9' } } } }], included: [review] },
      versions: { data: [] },
    }
    const c = createAscConnector(g, { appId: '123' }, fakeAsc([], 'com.acme.shop', docs))
    expect(await poll(g, c)).toEqual([])
    review.attributes.betaReviewState = 'REJECTED'
    const [ev] = await poll(g, c)
    expect(ev?.id).toBe('asc:beta-review:r9')
    expect(ev?.timestamp).toBe('2026-12-20T20:00:00.000Z')
  })

  it('counts only the newest version per platform', async () => {
    const g = graph()
    const versions = { data: [
      { type: 'appStoreVersions', id: 'old', attributes: { versionString: '1.0', platform: 'IOS', appStoreState: 'REJECTED', createdDate: '2026-11-01T00:00:00Z' } },
      { type: 'appStoreVersions', id: 'new', attributes: { versionString: '1.1', platform: 'IOS', appStoreState: 'READY_FOR_SALE', createdDate: '2026-12-01T00:00:00Z' } },
    ] }
    expect(await poll(g, createAscConnector(g, { appId: '123' }, fakeAsc([], 'com.acme.shop', { builds: { data: [] }, versions })))).toEqual([])
  })

  it("doesn't write a build's or a review's failure again after a restart; a version's standing state is written again", async () => {
    const g = graph()
    const ledger = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-asc-')), 'errors.ndjson')
    await poll(g, createAscConnector(g, { appId: '123' }, fakeAsc()), ledger)
    const lines = () => readFileSync(ledger, 'utf8').split('\n').filter((l) => l.trim().length > 0).length
    const first = lines()
    expect(first).toBeGreaterThan(0)
    // A new process: a fresh connector and nothing read from the ledger yet. The build and the review are one
    // occurrence each and stay written once; the version's state can't be told from a second rejection, so it is
    // written again rather than risk losing one.
    resetLedgerIncidentIds()
    await poll(g, createAscConnector(g, { appId: '123' }, fakeAsc()), ledger)
    expect(lines()).toBe(first + 1)
    const ids = readFileSync(ledger, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l).id as string)
    expect(ids.filter((id) => id.startsWith('asc:version:v1:REJECTED@'))).toHaveLength(2)
    expect(ids.filter((id) => id === 'asc:build:b-failed:INVALID')).toHaveLength(1)
  })

  it('writes a standing rejection once, not on every poll', async () => {
    const g = graph()
    const c = createAscConnector(g, { appId: '123' }, fakeAsc())
    expect(await poll(g, c)).toHaveLength(3)
    expect(await poll(g, c)).toHaveLength(0)
  })

  it('falls back to the configured service only when no service carries the bundle id, and drops with neither', async () => {
    const g = graph('com.other.app')
    expect(await poll(g)).toEqual([])
    const withFallback = await poll(g, createAscConnector(g, { appId: '123', serviceName: 'api' }, fakeAsc()))
    expect(withFallback.every((i) => i.service === 'api')).toBe(true)
    expect(await poll(g, createAscConnector(g, { appId: '123', serviceName: 'ghost' }, fakeAsc()))).toEqual([])
  })

  it('takes a hosted token as accessToken and never mints one itself', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ provider: 'app-store-connect', accessToken: 'eyJminted', expiresAt: new Date(Date.now() + 600_000).toISOString() })) as unknown as typeof fetch
    expect(await createHostedCredentialSource('app-store-connect', { cpUrl: 'https://cp.example', projectId: 'prj_1', daemonToken: 'daemon-auth-token', fetchImpl })()).toEqual({ accessToken: 'eyJminted' })
  })
})
