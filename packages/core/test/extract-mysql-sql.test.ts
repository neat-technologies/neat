import { beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { computeDivergences } from '../src/divergences.js'
import { extractFromDirectory } from '../src/extract.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'

// fixtures/otel-node-mysql-table is one real request under @neat.is/otel-node 0.14.4 on MySQL 8.0:
// `query` and `execute` on a mysql2 pool, then `query` on a mysql one (#2716). The mysql2 spans carry
// no call site, so their edges start at the service.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-mysql-table')
const SHOP = path.join(FIXTURE, 'shop')
const table = (name: string): string => `infra:sql-table:${name}`

describe('tables named in MySQL statements, on real traffic', () => {
  let graph: NeatGraph
  beforeEach(async () => {
    graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, SHOP)
  })
  async function traffic(edit = (x: string) => x): Promise<void> {
    const text = edit((await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).replaceAll('__SHOP__', SHOP))
    for (const line of text.trim().split('\n')) {
      for (const span of parseOtlpRequest(JSON.parse(line) as never)) await handleSpan({ graph, errorsPath: path.join(os.tmpdir(), 'neat-mysql-errors.ndjson'), scanPath: SHOP }, span)
    }
  }
  const about = (name: string): string[] =>
    computeDivergences(graph).divergences.filter((d) => d.target === table(name)).map((d) => `${d.type} ${d.source}`)
  const calls = (name: string, provenance: string): string[] =>
    graph.mapEdges((_id, e) => e).filter((e) => e.target === table(name) && e.provenance === provenance).map((e) => e.source).sort()

  it('are not reported before production has run them, and declare no columns', () => {
    for (const name of ['orders', 'refunds']) {
      expect(calls(name, 'EXTRACTED')).toEqual(['file:shop:lib/db.js'])
      expect(about(name)).toEqual([])
      expect((graph.getNodeAttributes(table(name)) as { columns?: unknown }).columns).toBeUndefined()
    }
  })

  it('settle the calls production makes, columns included', async () => {
    await traffic()
    expect(calls('orders', 'OBSERVED')).toEqual(['service:shop'])
    expect(calls('refunds', 'OBSERVED').length).toBeGreaterThan(0)
    expect(about('orders')).toEqual([])
    expect(about('refunds')).toEqual([])
  })

  it('leave a table they never name reported', async () => {
    await traffic((x) => x.replaceAll('FROM orders', 'FROM payments'))
    expect(about('payments')).toEqual(['missing-extracted service:shop'])
  })

  it('are reported once production ran them and stopped', async () => {
    await traffic()
    graph.forEachEdge((id, e) => { if (e.provenance === 'OBSERVED') graph.setEdgeAttribute(id, 'provenance', 'STALE') })
    expect(about('orders')).toEqual(['missing-observed file:shop:lib/db.js'])
    expect(about('refunds')).toEqual(['missing-observed file:shop:lib/db.js'])
  })
})
