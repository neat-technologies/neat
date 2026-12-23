import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { selectFlows, type SelectionFlow, type SelectionInput } from '../src/recon-selection.js'

// Recon's PR flow selection (recon-selection.md, neat#1985) on the #1961 shop with its real
// captured production traffic (fixtures/otel-node-shop, neat#2008). service-a reaches
// service-b only at runtime: its URL comes from an env var, so no static call joins them.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')
let dir: string
let shop: string
let stat: NeatGraph
let live: NeatGraph

const flows: SelectionFlow[] = [
  { ref: 'step:data', steps: [{ method: 'GET', path: '/data' }] },
  { ref: 'step:query', steps: [{ method: 'GET', path: '/query' }] },
  { ref: 'step:unmapped', steps: [{ method: 'GET', path: '/nowhere/at/all' }] },
]

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-selection-'))
  shop = path.join(dir, 'shop')
  await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
  stat = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(stat, shop)
  live = stat.copy() as NeatGraph
  const ctx: IngestContext = { graph: live, errorsPath: path.join(dir, 'live.ndjson'), scanPath: shop }
  const lines = (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).trim().split('\n').sort()
  for (const line of lines) {
    for (const span of parseOtlpRequest(JSON.parse(line.replaceAll('__SHOP__', shop)) as OtlpTracesRequest)) {
      await handleSpan(ctx, { ...span, env: 'production' })
    }
  }
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const input = (over: Partial<SelectionInput>): SelectionInput => ({
  trigger: 'pr', changedPaths: [], baseGraph: stat, headGraph: stat, baseDir: shop, headDir: shop,
  liveGraph: live, repository: 'shop', flows, ...over,
})
const refs = (xs: Array<{ ref: string }>) => xs.map((x) => x.ref).sort()

describe('selecting a PR\'s flows', () => {
  it('a change to service-b selects service-a\'s /data too, through the runtime call', () => {
    const s = selectFlows(input({ changedPaths: ['service-b/index.js'] }))
    expect(s.mode).toBe('selected')
    expect(refs(s.selected)).toEqual(['step:data', 'step:query', 'step:unmapped'])
    expect(s.selected.find((x) => x.ref === 'step:data')?.reason).toBe('route handler in the change radius')
  })

  it('without the production edges, the same change would skip /data: the runtime call carries it', () => {
    const s = selectFlows(input({ changedPaths: ['service-b/index.js'], liveGraph: undefined }))
    expect(refs(s.skipped)).toEqual(['step:data'])
  })

  it('a change to service-a only skips /query, and says why', () => {
    const s = selectFlows(input({ changedPaths: ['service-a/index.js'] }))
    expect(refs(s.selected)).toEqual(['step:data', 'step:unmapped'])
    expect(s.skipped).toEqual([{ ref: 'step:query', reason: 'no step route in the change radius' }])
  })

  it('a flow with no footprint always runs', () => {
    const s = selectFlows(input({ changedPaths: ['service-a/index.js'] }))
    expect(s.selected).toContainEqual({ ref: 'step:unmapped', reason: 'no footprint in the graph' })
  })

  it('a non-source change, a merge, a publish and a deploy run the full suite', () => {
    for (const s of [
      selectFlows(input({ changedPaths: ['service-b/package.json'] })),
      selectFlows(input({ changedPaths: ['service-a/index.js'], trigger: 'merge' })),
      selectFlows(input({ changedPaths: ['service-a/index.js'], trigger: 'deploy' })),
    ]) {
      expect(s.mode).toBe('full')
      expect(refs(s.selected)).toEqual(['step:data', 'step:query', 'step:unmapped'])
      expect(s.skipped).toEqual([])
    }
  })
})

describe('non-source changes written in a source language', () => {
  it('a *.config.* file or a migration runs the full suite', () => {
    for (const changed of ['service-b/next.config.js', 'service-a/vite.config.ts', 'service-b/migrations/001_items.ts', 'service-b/db/migrate/20261213_add.rb']) {
      expect(selectFlows(input({ changedPaths: [changed] }))).toMatchObject({ mode: 'full', fullBecause: expect.stringContaining('non-source') })
    }
  })
})

describe('the environment of the runtime edges', () => {
  it('unlabelled telemetry is the only environment, so it is production', async () => {
    const unlabelled = stat.copy() as NeatGraph
    const ctx: IngestContext = { graph: unlabelled, errorsPath: path.join(dir, 'unlabelled.ndjson'), scanPath: shop }
    for (const line of (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).trim().split('\n').sort()) {
      for (const span of parseOtlpRequest(JSON.parse(line.replaceAll('__SHOP__', shop)) as OtlpTracesRequest)) await handleSpan(ctx, span)
    }
    const s = selectFlows(input({ changedPaths: ['service-b/index.js'], liveGraph: unlabelled }))
    expect(s.extractedOnly).toBeUndefined()
    expect(refs(s.selected)).toContain('step:data')
  })

  it('several environments and none production: the extracted graph alone, and it says so', async () => {
    const mixed = stat.copy() as NeatGraph
    const ctx: IngestContext = { graph: mixed, errorsPath: path.join(dir, 'mixed.ndjson'), scanPath: shop }
    let i = 0
    for (const line of (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).trim().split('\n').sort()) {
      for (const span of parseOtlpRequest(JSON.parse(line.replaceAll('__SHOP__', shop)) as OtlpTracesRequest)) {
        await handleSpan(ctx, { ...span, env: i++ % 2 === 0 ? 'staging' : 'preview' })
      }
    }
    const s = selectFlows(input({ changedPaths: ['service-b/index.js'], liveGraph: mixed }))
    expect(s.extractedOnly).toBe(true)
    expect(refs(s.skipped)).toEqual(['step:data'])
  })
})

describe('edges of the rule', () => {
  it('a changed file nothing points at selects its service\'s flows', async () => {
    const orphanShop = path.join(dir, 'shop-orphan')
    await fs.cp(shop, orphanShop, { recursive: true })
    await fs.writeFile(path.join(orphanShop, 'service-b', 'plugin.js'), "module.exports = { name: 'audit' }\n")
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(g, orphanShop)
    expect(g.hasNode('file:service-b:plugin.js')).toBe(true)
    const s = selectFlows(input({ changedPaths: ['service-b/plugin.js'], baseGraph: g, headGraph: g, baseDir: orphanShop, headDir: orphanShop, liveGraph: undefined }))
    expect(s.selected).toContainEqual({ ref: 'step:query', reason: 'changed file has no inbound edge in the graph' })
    expect(refs(s.skipped)).toEqual(['step:data'])
  })

  it('a deleted file reaches its dependents through base, since head has no node for it', async () => {
    const before = path.join(dir, 'shop-before')
    const after = path.join(dir, 'shop-after')
    for (const d of [before, after]) {
      await fs.cp(shop, d, { recursive: true })
      const index = path.join(d, 'service-a', 'index.js')
      await fs.writeFile(index, `require('./helper')\n${await fs.readFile(index, 'utf8')}`)
    }
    await fs.writeFile(path.join(before, 'service-a', 'helper.js'), 'module.exports = {}\n')
    const [b, h] = [new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }), new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })] as [NeatGraph, NeatGraph]
    await extractFromDirectory(b, before)
    await extractFromDirectory(h, after)
    const s = selectFlows(input({ changedPaths: ['service-a/helper.js'], baseGraph: b, headGraph: h, baseDir: before, headDir: after, liveGraph: undefined }))
    expect(s.selected).toContainEqual({ ref: 'step:data', reason: 'route handler in the change radius' })
    expect(refs(s.skipped)).toEqual(['step:query'])
  })

  it('reaches a dependent past depth 10', () => {
    const g = stat.copy() as NeatGraph
    // A chain of 12 imports ending at service-a's handler: lib0 <- lib1 <- ... <- index.js.
    const file = (i: number) => `file:service-a:lib${i}.js`
    for (let i = 0; i < 12; i++) g.addNode(file(i), { id: file(i), type: NodeType.FileNode, service: 'service-a', path: `lib${i}.js` } as GraphNode)
    const link = (from: string, to: string) => {
      const id = `IMPORTS:${from}->${to}`
      g.addEdgeWithKey(id, from, to, { id, source: from, target: to, type: EdgeType.IMPORTS, provenance: Provenance.EXTRACTED } as GraphEdge)
    }
    for (let i = 1; i < 12; i++) link(file(i), file(i - 1))
    link('file:service-a:index.js', file(11))
    const s = selectFlows(input({ changedPaths: ['service-a/lib0.js'], baseGraph: g, headGraph: g, liveGraph: undefined }))
    expect(s.selected).toContainEqual({ ref: 'step:data', reason: 'route handler in the change radius' })
  })
})
