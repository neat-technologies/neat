import { describe, it, expect, beforeEach } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { routeId } from '@neat.is/types'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { computeDivergences } from '../src/divergences.js'
import { evaluateAllPolicies, loadPolicySources } from '../src/policy.js'
import { specCoverage } from '../src/spec-divergences.js'
import { startPolicyTriggers } from '../src/policy-triggers.js'
import { currentPolicyViolations, readPolicySources } from '../src/policy-status.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.resolve(__dirname, 'fixtures', 'openapi-express')

// The real extractor over a small Express service with an OpenAPI spec its
// policy.json names (ADR-297). The spec's server path `/api` prefixes every
// operation, `{id}` meets Express's `:id`, and refs resolve.
describe('an Express service held to its OpenAPI spec', () => {
  beforeEach(() => resetGraph())

  it('reports the unimplemented operation and the undeclared route, and turns them into violations', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURE)
    expect(graph.hasNode(routeId('users-api', 'GET', '/api/users/:id'))).toBe(true)

    const sources = await loadPolicySources(path.join(FIXTURE, 'policy.json'))
    expect(sources.errors).toEqual([])
    expect(sources.skipped).toEqual([])

    const result = computeDivergences(graph, { specs: specCoverage(sources.policies, sources.specs) })
    const spec = result.divergences.filter((d) => d.type.startsWith('spec-'))
    expect(spec).toEqual([
      expect.objectContaining({
        type: 'spec-unimplemented',
        source: 'service:users-api',
        target: 'service:users-api',
        confidence: 0.8,
        operation: { method: 'DELETE', template: '/api/users/{id}', operationId: 'deleteUser' },
        specFile: 'users-api/openapi.yaml',
        specLine: 18,
      }),
      expect.objectContaining({
        type: 'spec-undeclared',
        source: 'service:users-api',
        target: routeId('users-api', 'GET', '/internal/metrics'),
        confidence: 0.7,
        routeProvenance: 'EXTRACTED',
        specFile: 'users-api/openapi.yaml',
        specLine: 7,
      }),
    ])

    const violations = evaluateAllPolicies(graph, sources.policies, { now: () => 0, specs: sources.specs })
    expect(violations.map((v) => v.id).sort()).toEqual([
      'users-api-spec:undeclared:users-api:GET /internal/metrics',
      'users-api-spec:unimplemented:users-api:DELETE /api/users/:param',
    ])
  })

  const EXPECTED = [
    'users-api-spec:undeclared:users-api:GET /internal/metrics',
    'users-api-spec:unimplemented:users-api:DELETE /api/users/:param',
  ]

  it('the policy loop reads the named specs and appends their violations', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURE)
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-openapi-loop-'))
    try {
      const violationsPath = path.join(dir, 'policy-violations.ndjson')
      const errors: string[] = []
      const loop = await startPolicyTriggers({
        project: 'openapi',
        graph,
        policyPath: path.join(FIXTURE, 'policy.json'),
        violationsPath,
        pollMs: 0,
        onError: (e) => errors.push(e.message),
      })
      loop.stop()
      expect(errors).toEqual([])
      const lines = (await fs.readFile(violationsPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { id: string })
      expect(lines.map((v) => v.id).sort()).toEqual(EXPECTED)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('the current-violations read evaluates the named specs, and a missing spec is an error', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURE)
    const sources = await readPolicySources(path.join(FIXTURE, 'policy.json'))
    if (!sources.ok) throw new Error(sources.details)
    expect(currentPolicyViolations(graph, sources).violations.map((v) => v.id).sort()).toEqual(EXPECTED)

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-openapi-missing-'))
    try {
      await fs.copyFile(path.join(FIXTURE, 'policy.json'), path.join(dir, 'policy.json'))
      const missing = await readPolicySources(path.join(dir, 'policy.json'))
      expect(missing).toMatchObject({ ok: false, error: 'an OpenAPI spec a policy names failed to load' })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
