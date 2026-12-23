import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { MultiDirectedGraph } from 'graphology'
import { RunCoverageSchema, type GraphEdge, type GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, resetParentSpanCache, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { RECON_ENV, computeRunCoverage } from '../src/recon-coverage.js'

// Recon coverage on real instrumentation output (recon-coverage.md). The #1961 shop
// (service-a's GET /data calls service-b's GET /query over axios; service-b reads
// Postgres through pg) ran under @neat.is/otel-node, and fixtures/otel-node-shop holds
// what its exporter sent. Production is the healthy capture tagged
// deployment.environment.name=production on the project graph. A run is a scratch graph
// (recon-oracles.md section 1: a copy of the extracted graph) with a capture tagged
// `recon` ingested into it.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')

interface OtlpBody {
  resourceSpans: { resource: { attributes: { key: string; value: { stringValue?: string } }[] } }[]
}

let dir: string
let shop: string
let extracted: NeatGraph

async function ingest(graph: NeatGraph, phase: 'healthy' | 'failing', env: string, only?: string): Promise<void> {
  resetParentSpanCache()
  const ctx: IngestContext = { graph, errorsPath: path.join(dir, `errors-${Math.random().toString(36).slice(2)}.ndjson`), scanPath: shop }
  const lines = (await fs.readFile(path.join(FIXTURE, `${phase}.otlp.ndjson`), 'utf8')).trim().split('\n')
  const bodies = lines.map((l) => JSON.parse(l.replaceAll('__SHOP__', shop)) as OtlpBody)
  const service = (b: OtlpBody) => b.resourceSpans[0]!.resource.attributes.find((a) => a.key === 'service.name')?.value.stringValue ?? ''
  bodies.sort((a, b) => service(a).localeCompare(service(b)))
  for (const b of bodies) {
    if (only && service(b) !== only) continue
    for (const rs of b.resourceSpans) rs.resource.attributes.push({ key: 'deployment.environment.name', value: { stringValue: env } })
    for (const span of parseOtlpRequest(b as never)) await handleSpan(ctx, span)
  }
}

async function runGraph(phase: 'healthy' | 'failing', only?: string): Promise<NeatGraph> {
  const scratch = extracted.copy() as NeatGraph
  await ingest(scratch, phase, RECON_ENV, only)
  return scratch
}

let project: NeatGraph

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-coverage-'))
  shop = path.join(dir, 'shop')
  await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
  extracted = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(extracted, shop)
  project = extracted.copy() as NeatGraph
  await ingest(project, 'healthy', 'production')
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('recon coverage on the shop, real otel-node spans', () => {
  it('a run replaying production\'s traffic covers all of it', async () => {
    const c = computeRunCoverage({ graph: project, runGraph: await runGraph('healthy'), runComplete: true })
    expect(RunCoverageSchema.safeParse(c).success).toBe(true)
    expect(c.total).toBeGreaterThan(0)
    expect(c).toMatchObject({ scope: 'full', env: 'production', value: 100, uncoveredCount: 0 })
  })

  it('counts both served routes, which ingest records as CONTAINS', async () => {
    const c = computeRunCoverage({ graph: project, runGraph: extracted.copy() as NeatGraph, runComplete: true })
    expect(c.unknownBecause).toBe('no-run-spans')
    const served = project.edges().filter((id) => id.startsWith('CONTAINS:OBSERVED@production:service:') && id.includes('->route:'))
    expect(served.sort()).toEqual([
      'CONTAINS:OBSERVED@production:service:service-a->route:service-a:GET /data',
      'CONTAINS:OBSERVED@production:service:service-b->route:service-b:GET /query',
    ])
  })

  it('a run with only service-a instrumented covers its route and nothing it could not resolve, heaviest gap first', async () => {
    // Without service-b's server span, service-a's loopback call has no peer to land on,
    // so the run holds only service-a's served route. Coverage says so instead of guessing.
    const c = computeRunCoverage({ graph: project, runGraph: await runGraph('healthy', 'service-a'), runComplete: true })
    expect(c).toMatchObject({ value: 25, covered: 1, total: 4, uncoveredCount: 3 })
    expect(c.uncovered).toEqual([
      { id: 'CONNECTS_TO:OBSERVED@production:file:service-b:index.js->database:postgresql:localhost', type: 'CONNECTS_TO', callCount: 10, reason: 'not-exercised' },
      // Five requests reached GET /query, so its route counts 5, like the call into it.
      // Equal weights fall back to id order.
      { id: 'CALLS:OBSERVED@production:file:service-a:index.js->service:service-b', type: 'CALLS', callCount: 5, reason: 'not-exercised' },
      { id: 'CONTAINS:OBSERVED@production:service:service-b->route:service-b:GET /query', type: 'CONTAINS', callCount: 5, reason: 'not-exercised' },
    ])
  })

  it('a run whose database was down still exercised the calls it made', async () => {
    const c = computeRunCoverage({ graph: project, runGraph: await runGraph('failing'), runComplete: true })
    expect(c.value).not.toBeNull()
    expect(c.covered).toBeGreaterThan(0)
  })

  it('a pull request touching only service-b measures service-b\'s slice', async () => {
    const c = computeRunCoverage({
      graph: project,
      runGraph: await runGraph('healthy', 'service-b'),
      runComplete: true,
      scope: new Set(['service:service-b', 'route:service-b:GET /query']),
    })
    expect(c.scope).toBe('pr')
    expect(c.total).toBeGreaterThan(0)
    expect(c.uncovered.every((u) => u.id.includes('service-b'))).toBe(true)
  })

  it('gives the same figure twice', async () => {
    const head = await runGraph('healthy', 'service-a')
    expect(computeRunCoverage({ graph: project, runGraph: head, runComplete: true })).toEqual(
      computeRunCoverage({ graph: project, runGraph: head, runComplete: true }),
    )
  })
})
