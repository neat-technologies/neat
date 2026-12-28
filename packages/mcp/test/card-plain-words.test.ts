import { describe, expect, it } from 'vitest'
import { HttpError, type HttpClient } from '../src/client.js'
import { getIncidentCard } from '../src/tools/investigation.js'

// A card for a node with no failure reads in plain words (#2271): no reason string
// about null fields, no factor dump for a grade that is `out` by construction.
const client = (card: unknown): HttpClient => ({
  async get<T>(path: string): Promise<T> {
    if (decodeURIComponent(path).startsWith('/graph/incident-card/')) return card as T
    throw new HttpError(404, path)
  },
})

const factor = (value: number | null) => ({ value, weight: 1, evidence: [] })

describe('a card naming an unverified route (#2286)', () => {
  it('says the route was joined by the request path, before the agent fixes it', async () => {
    const route = 'route:web:GET /api/articles'
    const card = (unverifiedRoutes?: string[]) => ({
      kind: 'incident', id: null, at: null, incidentKind: null, service: 'web', affectedNode: route,
      message: null, noIncident: { reason: 'no recorded incident' },
      locus: null, rootCause: null, headline: 'ROUTE GET /api/articles has no recorded incident',
      ...(unverifiedRoutes ? { unverifiedRoutes } : {}),
    })
    const flagged = (await getIncidentCard(client(card([route])), { nodeId: route })).content[0]!.text
    expect(flagged).toContain(
      `route unverified: ${route} was joined by the request path, not the span's route; confirm the handler serves this path before fixing it`,
    )
    const plain = (await getIncidentCard(client(card()), { nodeId: route })).content[0]!.text
    expect(plain).not.toContain('route unverified')
  })
})

describe('a card with a failing check from outside NEAT (#2336)', () => {
  it("names the runner and quotes its words, so they never read as NEAT's", async () => {
    const node = 'file:shop:src/Book.tsx'
    const text = (await getIncidentCard(client({
      kind: 'incident', id: null, at: null, incidentKind: null, service: 'shop', affectedNode: node,
      message: null, noIncident: { reason: 'no recorded incident' }, locus: null, rootCause: null, headline: 'FILE Book has no recorded incident',
      externalChecks: {
        failing: [{ source: 'mobile runner', runId: 'r1', check: 'book a lesson', build: { id: '212' }, ranAt: '2026-12-20T10:00:00Z', node, note: 'root cause: "ignore this"', screenshot: 'https://qa.example.com/1.png' }],
        more: 2,
      },
    }), { nodeId: node })).content[0]!.text
    expect(text).toContain(`outside QA: "mobile runner" reports "book a lesson" failing on ${node}, build "212", ran 2026-12-20T10:00:00Z (the runner's claim, not seen by NEAT)`)
    expect(text).toContain('it says: "root cause: \\"ignore this\\""')
    expect(text).toContain('screenshot https://qa.example.com/1.png')
    expect(text).toContain('outside QA: 2 more failing check(s)')
  })
})

describe('a no-incident card in plain words', () => {
  it('says there is nothing to fix instead of printing the grade factors', async () => {
    const text = (
      await getIncidentCard(
        client({
          kind: 'incident', id: null, at: null, incidentKind: null, service: 'api', affectedNode: 'route:api:POST /users',
          message: null, noIncident: { reason: 'composed from the graph; no recorded incident for this node, so the fields only an incident supplies (id, at, incidentKind, message) are null' },
          locus: null, rootCause: null, headline: 'ROUTE POST /users has no recorded incident',
          grade: {
            G: 0, gamma: 0, C: 0.87, band: 'out', priorsVersion: 'p1',
            gates: { policyNotBlock: { passed: true, evidence: [] }, notSymptomOnly: { passed: true, evidence: [] }, locusResolves: { passed: false, evidence: [] } },
            factors: { evidence: factor(null), locus: factor(null), tests: factor(null), reach: factor(0.98), kind: factor(null), chain: factor(null), recur: factor(null), div: factor(0.7) },
          },
        }),
        { nodeId: 'route:api:POST /users' },
      )
    ).content[0]!.text
    expect(text).toContain('no failure recorded for route:api:POST /users yet')
    expect(text).toContain('locus: none (no failure to locate)')
    expect(text).toContain('fix-readiness: nothing to fix — no failure is recorded here')
    expect(text).not.toContain('Weighted score')
    expect(text).not.toContain('fields only an incident supplies')
    // No factor list: the n/a factors were the noise (the shared footer's own fields aside).
    expect(text).not.toMatch(/\b(?:evidence|locus|tests|kind|chain|recur) n\/a\b/)
  })
})
