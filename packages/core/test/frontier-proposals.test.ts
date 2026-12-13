import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, frontierEdgeId, type ErrorEvent, type GraphEdge, type GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import {
  PROPOSAL_TTL_MS,
  cullProposals,
  handleSpan,
  readErrorEvents,
  refuseCandidate,
  refusesCandidate,
  stageFrontierEdge,
  stageProposal,
  type IngestContext,
} from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { getBlastRadius, getRootCause, getTransitiveDependencies } from '../src/traverse.js'
import { computeDivergences } from '../src/divergences.js'
import { composeNodeCard } from '../src/goodybag.js'
import { reconcileFrontierSurfaces } from '../src/hang-sensor.js'
import { stagedCountForCommit } from '../src/staged.js'

// Sniper and Recon proposals staged as FRONTIER in the project graph (ADR-309,
// provenance.md, neat#1988), on the #1961 shop's real @neat.is/otel-node spans
// (fixtures/otel-node-shop, neat#2008).
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')
const DB = 'database:postgresql:localhost'
let dir: string
let shop: string

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-proposals-'))
  shop = path.join(dir, 'shop')
  await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function extract(root: string): Promise<NeatGraph> {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(g, root)
  return g
}
let n = 0
async function ingest(graph: NeatGraph, phase: 'healthy' | 'failing'): Promise<ErrorEvent[]> {
  const ctx: IngestContext = { graph, errorsPath: path.join(dir, `e-${n++}.ndjson`), scanPath: shop }
  const lines = (await fs.readFile(path.join(FIXTURE, `${phase}.otlp.ndjson`), 'utf8')).trim().split('\n').sort()
  for (const line of lines) {
    for (const span of parseOtlpRequest(JSON.parse(line.replaceAll('__SHOP__', shop)) as OtlpTracesRequest)) await handleSpan(ctx, span)
  }
  return readErrorEvents(ctx.errorsPath!)
}

const origin = (candidateId: string, extra: Partial<{ pr: { repo: string; number: number }; commit: string }> = {}) => ({
  proposer: 'sniper' as const,
  runId: 'run-1',
  candidateId,
  commit: extra.commit ?? 'abc123',
  ...(extra.pr ? { pr: extra.pr } : {}),
})

describe('staging a proposal', () => {
  it('stages edges with proposal context, and never adds a node for one', async () => {
    const g = await extract(shop)
    const now = Date.parse('2026-12-13T12:00:00Z')
    const r = stageProposal(
      g,
      [
        { source: 'file:service-a:index.js', target: 'route:service-b:GET /query', type: EdgeType.CALLS },
        { source: 'file:service-b:index.js', target: 'database:postgresql:new-host', type: EdgeType.CONNECTS_TO },
      ],
      origin('candidate:x', { pr: { repo: 'acme/shop', number: 7 } }),
      now,
    )
    expect(r.staged).toEqual([frontierEdgeId('file:service-a:index.js', 'route:service-b:GET /query', EdgeType.CALLS)])
    expect(r.notStaged).toEqual([{ source: 'file:service-b:index.js', target: 'database:postgresql:new-host', type: EdgeType.CONNECTS_TO, reason: 'unknown-node' }])
    expect(g.hasNode('database:postgresql:new-host')).toBe(false)
    const e = g.getEdgeAttributes(r.staged[0]!)
    expect(e.provenance).toBe(Provenance.FRONTIER)
    expect(e.proposal).toMatchObject({ proposer: 'sniper', candidateId: 'candidate:x', pr: { repo: 'acme/shop', number: 7 }, stagedAt: '2026-12-13T12:00:00.000Z' })
    expect(Date.parse(e.proposal!.expiresAt) - now).toBe(PROPOSAL_TTL_MS)
  })
})

describe('a shared FRONTIER id and a retry', () => {
  it('reports an id another owner holds as already-staged, and returns a retry of the same candidate as staged', async () => {
    const g = await extract(shop)
    const hop = { source: 'service:service-a', target: 'service:service-b', type: EdgeType.CALLS }
    stageFrontierEdge(g, hop.source, hop.target, hop.type)
    const byHang = stageProposal(g, [hop], origin('candidate:h'))
    expect(byHang).toEqual({ staged: [], notStaged: [{ ...hop, reason: 'already-staged' }] })
    expect(g.getEdgeAttributes(frontierEdgeId(hop.source, hop.target, hop.type)).proposal).toBeUndefined()

    const edge = { source: 'file:service-a:index.js', target: 'route:service-b:GET /query', type: EdgeType.CALLS }
    const first = stageProposal(g, [edge], origin('candidate:one'))
    expect(stageProposal(g, [edge], origin('candidate:one'))).toEqual(first)
    expect(stageProposal(g, [edge], origin('candidate:two')).notStaged).toEqual([{ ...edge, reason: 'already-staged' }])
    expect(g.getEdgeAttributes(first.staged[0]!).proposal?.candidateId).toBe('candidate:one')
  })
})

describe('what refuses a candidate', () => {
  it('a fail, a block or a repo-side unknown refuses; a NEAT-side unknown or one with no reason does not', () => {
    expect(refusesCandidate({ status: 'fail' })).toBe(true)
    expect(refusesCandidate({ status: 'pass', blocked: true })).toBe(true)
    expect(refusesCandidate({ status: 'unknown', reason: 'build-failed' })).toBe(true)
    expect(refusesCandidate({ status: 'unknown', reason: 'quarantined' })).toBe(true)
    expect(refusesCandidate({ status: 'unknown', reason: 'allowance' })).toBe(false)
    expect(refusesCandidate({ status: 'unknown', reason: 'superseded' })).toBe(false)
    expect(refusesCandidate({ status: 'unknown' })).toBe(false)
    expect(refusesCandidate({ status: 'pass' })).toBe(false)
  })
})

describe('settled answers stay settled, with the staged list beside them', () => {
  it('root cause, dependencies and divergences answer the same; blast radius, divergences and the card list the proposal', async () => {
    const g = await extract(shop)
    const incidents = await ingest(g, 'failing')
    const strip = (v: unknown) => JSON.stringify(v, (k, x) => (k === 'lastObservedAgeMs' || k === 'computedAt' || k === 'staged' ? undefined : x))
    const before = strip([getRootCause(g, 'service:service-a', undefined, incidents), getBlastRadius(g, DB), getTransitiveDependencies(g, 'service:service-a'), computeDivergences(g, { incidents })])
    // A proposal touching a node all three reads name: service-a's file, which the
    // divergences, the database's blast radius and its card all reach.
    stageProposal(g, [{ source: 'file:service-a:index.js', target: 'route:service-b:GET /query', type: EdgeType.CALLS }], origin('candidate:y'))
    const after = [getRootCause(g, 'service:service-a', undefined, incidents), getBlastRadius(g, DB), getTransitiveDependencies(g, 'service:service-a'), computeDivergences(g, { incidents })] as const
    expect(strip(after)).toBe(before)

    const item = { candidateId: 'candidate:y', proposer: 'sniper', source: 'file:service-a:index.js', target: 'route:service-b:GET /query' }
    expect(after[1].staged).toEqual([expect.objectContaining(item)])
    expect(after[3].staged).toEqual([expect.objectContaining(item)])
    expect(composeNodeCard(g, 'file:service-a:index.js', incidents, []).staged).toEqual([expect.objectContaining(item)])
  })
})

describe('the exits', () => {
  it('graduates to EXTRACTED only when a default-branch extraction writes the twin (the merged code)', async () => {
    const g = await extract(shop)
    const edge = { source: 'file:service-a:index.js', target: 'service:service-b', type: EdgeType.CALLS }
    stageProposal(g, [edge], origin('candidate:merge'))
    expect(g.hasEdge(frontierEdgeId(edge.source, edge.target, edge.type))).toBe(true)
    // The merged head names service-b's URL literally, so extraction declares the call.
    const merged = path.join(dir, 'shop-merged')
    await fs.cp(shop, merged, { recursive: true })
    const a = path.join(merged, 'service-a', 'index.js')
    await fs.writeFile(a, (await fs.readFile(a, 'utf8')).replace('axios.get(`${B}/query`)', "axios.get('http://service-b:3102/query')"))
    // A PR branch, a ref view or a local working tree: the twin is written, the proposal stays.
    await extractFromDirectory(g, merged)
    expect(g.hasEdge(`CALLS:${edge.source}->${edge.target}`)).toBe(true)
    expect(g.hasEdge(frontierEdgeId(edge.source, edge.target, edge.type))).toBe(true)
    // The default branch (the hosted sync's pass): it graduates.
    await extractFromDirectory(g, merged, { defaultBranch: true })
    expect(g.hasEdge(frontierEdgeId(edge.source, edge.target, edge.type))).toBe(false)
  })

  it('graduates to OBSERVED when production traffic confirms a run-observed edge (the deploy)', async () => {
    const g = await extract(shop)
    g.addNode(DB, { id: DB, type: NodeType.DatabaseNode, name: 'localhost', engine: 'postgresql', host: 'localhost' } as GraphNode)
    const id = frontierEdgeId('file:service-b:index.js', DB, EdgeType.CONNECTS_TO)
    stageProposal(g, [{ source: 'file:service-b:index.js', target: DB, type: EdgeType.CONNECTS_TO }], { ...origin('candidate:run'), proposer: 'recon' })
    expect(g.hasEdge(id)).toBe(true)
    await ingest(g, 'healthy')
    await reconcileFrontierSurfaces(g, path.join(dir, 'none.ndjson'))
    expect(g.hasEdge(id)).toBe(false)
    expect(g.filterEdges((_k, e) => e.provenance === Provenance.OBSERVED && e.target === DB).length).toBeGreaterThan(0)
  })

  it('refusal drops only the refused candidate', async () => {
    const g = await extract(shop)
    stageProposal(g, [{ source: 'file:service-a:index.js', target: 'service:service-b', type: EdgeType.CALLS }], origin('candidate:a'))
    stageProposal(g, [{ source: 'file:service-a:index.js', target: 'route:service-b:GET /query', type: EdgeType.CALLS }], origin('candidate:b'))
    expect(refuseCandidate(g, 'candidate:a')).toBe(1)
    expect(g.filterEdges((_k, e) => e.proposal?.candidateId === 'candidate:b')).toHaveLength(1)
    expect(g.filterEdges((_k, e) => e.proposal?.candidateId === 'candidate:a')).toHaveLength(0)
  })

  it('culls on expiry and on a closed PR, and never touches a hang-sensor FRONTIER edge', async () => {
    const g = await extract(shop)
    const t0 = Date.parse('2026-12-01T00:00:00Z')
    stageProposal(g, [{ source: 'file:service-a:index.js', target: 'service:service-b', type: EdgeType.CALLS }], origin('candidate:old'), t0)
    stageProposal(g, [{ source: 'file:service-a:index.js', target: 'route:service-b:GET /query', type: EdgeType.CALLS }], origin('candidate:pr', { pr: { repo: 'acme/shop', number: 9 } }), t0 + PROPOSAL_TTL_MS)
    stageFrontierEdge(g, 'service:service-a', 'service:service-b', EdgeType.CALLS)
    expect(cullProposals(g, { now: t0 + PROPOSAL_TTL_MS })).toBe(1)
    expect(cullProposals(g, { pr: { repo: 'acme/shop', number: 9 } })).toBe(1)
    expect(cullProposals(g, { now: Number.MAX_SAFE_INTEGER })).toBe(0)
    expect(g.hasEdge(frontierEdgeId('service:service-a', 'service:service-b', EdgeType.CALLS))).toBe(true)
  })
})

describe('the gate verdict count', () => {
  it('counts the edges staged from a commit', async () => {
    const g = await extract(shop)
    stageProposal(g, [{ source: 'file:service-a:index.js', target: 'service:service-b', type: EdgeType.CALLS }], origin('candidate:c', { commit: 'head1' }))
    expect(stagedCountForCommit(g, 'head1')).toBe(1)
    expect(stagedCountForCommit(g, 'other')).toBe(0)
  })
})
