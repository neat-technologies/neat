import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, type ErrorEvent, type GraphEdge, type GraphNode } from '@neat.is/types'
import { DbErrorMessages } from '@neat.is/types/redact'
import type { OtlpTracesRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { deepestApplicationFrame } from '../src/stacktrace.js'

// #2384, rule: redaction must not move the graph. Every recorded OTLP capture in
// the repo is replayed twice, with ingest redaction off and on, each into a fresh
// copy of core's modules (so no ingest cache carries over between the two), and
// the results compared: graph nodes and edges, incidents, root cause for every
// service, database and route node, and divergences. The only differences allowed
// are text fields whose redacted value carries the redaction marker. The code
// locus each incident's stack names (ADR-216) must be the same frame.

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url))

interface Capture {
  name: string
  files: string[]
  // A directory to extract first, so OBSERVED edges fuse onto static nodes.
  extract?: string
}

const CAPTURES: Capture[] = [
  { name: 'otel-node-shop', files: ['otel-node-shop/failing.otlp.ndjson', 'otel-node-shop/healthy.otlp.ndjson'], extract: 'otel-node-shop/shop' },
  { name: 'db-span-pairs', files: ['db-span-pairs/knex-pg.otlp.json', 'db-span-pairs/sqlalchemy-psycopg.otlp.json'] },
  { name: 'express4-root-middleware', files: ['express4-root-middleware/spans.otlp.json'], extract: 'express4-root-middleware' },
  { name: 'db-error-canary', files: ['db-error-canary/node.otlp.ndjson', 'db-error-canary/python.otlp.ndjson', 'db-error-canary/go.otlp.ndjson', 'db-error-canary/python-grpc.otlp.ndjson', 'db-error-canary/python-mysql.otlp.ndjson'] },
]

let tmp: string

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-redaction-edges-'))
})
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

async function readBodies(file: string, shop: string): Promise<OtlpTracesRequest[]> {
  const text = (await fs.readFile(path.join(FIXTURES, file), 'utf8')).replaceAll('__SHOP__', shop)
  return file.endsWith('.ndjson')
    ? text.trim().split('\n').map((l) => JSON.parse(l) as OtlpTracesRequest)
    : [JSON.parse(text) as OtlpTracesRequest]
}

interface Outcome {
  graph: unknown
  incidents: ErrorEvent[]
  rootCause: Record<string, unknown>
  divergences: unknown
}

// Both replays read the same clock, so age and computed-at fields compare equal.
const NOW = Date.parse('2026-12-24T00:00:00Z')

async function replay(capture: Capture, redact: boolean, workDir: string): Promise<Outcome> {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  try {
    return await replayAt(capture, redact, workDir)
  } finally {
    vi.useRealTimers()
  }
}

async function replayAt(capture: Capture, redact: boolean, workDir: string): Promise<Outcome> {
  vi.resetModules()
  const { parseOtlpRequest } = await import('../src/otel.js')
  const { handleSpan, readErrorEvents } = await import('../src/ingest.js')
  const { extractFromDirectory } = await import('../src/extract.js')
  const { getRootCause } = await import('../src/traverse.js')
  const { computeDivergences } = await import('../src/divergences.js')

  const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  if (capture.extract) await extractFromDirectory(graph, workDir)
  const errorsPath = path.join(tmp, `${capture.name}-${redact ? 'on' : 'off'}.ndjson`)
  const ctx = { graph, errorsPath, scanPath: workDir }
  const memory = new DbErrorMessages()
  for (const file of capture.files) {
    for (const body of await readBodies(file, workDir)) {
      for (const span of parseOtlpRequest(body, { redact, memory })) await handleSpan(ctx, span)
    }
  }
  const incidents = await readErrorEvents(errorsPath)
  const rootCause: Record<string, unknown> = {}
  const nodes = graph.filterNodes((_, a) => a.type === NodeType.ServiceNode || a.type === NodeType.DatabaseNode || a.type === NodeType.RouteNode)
  for (const n of nodes.sort()) rootCause[n] = getRootCause(graph, n, undefined, incidents)
  return { graph: graph.export(), incidents, rootCause, divergences: computeDivergences(graph, { incidents }) }
}

// Every leaf where the two differ. A difference is allowed only where the
// redacted side's value is a string carrying the redaction marker.
function differences(off: unknown, on: unknown, at = '$', out: string[] = []): string[] {
  if (Object.is(off, on)) return out
  if (typeof off === 'object' && off !== null && typeof on === 'object' && on !== null && Array.isArray(off) === Array.isArray(on)) {
    const keys = new Set([...Object.keys(off), ...Object.keys(on)])
    for (const k of keys) differences((off as Record<string, unknown>)[k], (on as Record<string, unknown>)[k], `${at}.${k}`, out)
    return out
  }
  if (typeof on === 'string' && on.includes(' redacted')) return out
  out.push(`${at}: ${JSON.stringify(off)?.slice(0, 120)} -> ${JSON.stringify(on)?.slice(0, 120)}`)
  return out
}

function countRedacted(v: unknown): number {
  return (JSON.stringify(v).match(/ redacted/g) ?? []).length
}

describe('ingest redaction leaves the graph, incidents and root cause as they were (#2384)', () => {
  for (const capture of CAPTURES) {
    it(capture.name, async () => {
      const workDir = path.join(tmp, capture.name)
      if (capture.extract) await fs.cp(path.join(FIXTURES, capture.extract), workDir, { recursive: true })
      else await fs.mkdir(workDir, { recursive: true })
      const off = await replay(capture, false, workDir)
      const on = await replay(capture, true, workDir)

      const graphOff = off.graph as { nodes: unknown[]; edges: unknown[] }
      expect(graphOff.edges.length).toBeGreaterThan(0)
      expect(differences(off.graph, on.graph), 'graph').toEqual([])
      expect(on.incidents.map((e) => e.id)).toEqual(off.incidents.map((e) => e.id))
      expect(differences(off.incidents, on.incidents), 'incidents').toEqual([])
      expect(differences(off.rootCause, on.rootCause), 'root cause').toEqual([])
      expect(differences(off.divergences, on.divergences), 'divergences').toEqual([])

      // The code locus each incident's stack names is the same frame.
      for (let i = 0; i < off.incidents.length; i++) {
        expect(deepestApplicationFrame(on.incidents[i]!.exceptionStacktrace), `locus of ${off.incidents[i]!.id}`).toEqual(
          deepestApplicationFrame(off.incidents[i]!.exceptionStacktrace),
        )
      }
      if (capture.name === 'db-error-canary') {
        // The comparison is not vacuous: these captures carry error text, and
        // the locus parse finds application frames in them.
        expect(countRedacted(on.incidents)).toBeGreaterThan(0)
        expect(countRedacted(on.graph)).toBeGreaterThan(0)
        expect(off.incidents.filter((e) => deepestApplicationFrame(e.exceptionStacktrace)).length).toBeGreaterThan(0)
        expect(JSON.stringify(on)).not.toContain('canary-7f3a')
      }
    })
  }
})
