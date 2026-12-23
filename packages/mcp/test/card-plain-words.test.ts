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
