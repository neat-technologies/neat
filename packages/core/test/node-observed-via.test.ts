import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  GraphNodeSchema,
  NodeType,
  fileId,
  serviceId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { ensureObservedFileNode, ensureServiceNode, handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { runConnectorPoll, type ObservedConnector } from '../src/connectors/index.js'
import { preserveRuntimeAttributes } from '../src/extract/candidate-stage.js'
import { ensureObservedRouteNode } from '../src/ingest/route.js'

// #2084: a node minted at runtime names the plane that minted it, `otel` or
// `connector:<provider>`, so a reader can tell a span-seen service from one only
// a connector has reported.

function newGraph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
}

function attrs(g: NeatGraph, id: string): GraphNode {
  return g.getNodeAttributes(id) as GraphNode
}

const TS = '2026-12-14T10:00:00.000Z'

function connector(provider: string, signals: { service: string; file?: string }[]): {
  connector: ObservedConnector
  resolve: Parameters<typeof runConnectorPoll>[3]
} {
  return {
    connector: {
      provider,
      poll: async () =>
        signals.map((s) => ({
          targetKind: 'table',
          targetName: s.service,
          callCount: 1,
          errorCount: 0,
          lastObservedIso: TS,
          ...(s.file ? { callSite: { file: s.file, line: 3 } } : {}),
        })),
    },
    resolve: (signal) => ({ targetNodeId: 'database:pg', serviceName: signal.targetName, edgeType: EdgeType.CONNECTS_TO }),
  }
}

function withDatabase(g: NeatGraph): NeatGraph {
  g.addNode('database:pg', { id: 'database:pg', type: NodeType.DatabaseNode, name: 'pg', engine: 'postgresql', engineVersion: '16', compatibleDrivers: [] } as GraphNode)
  return g
}

describe('observedVia on runtime-minted nodes', () => {
  it('is otel for a service and file a span mints', () => {
    const g = newGraph()
    const svc = ensureServiceNode(g, 'checkout', 'prod')
    const file = ensureObservedFileNode(g, 'checkout', svc, { relPath: 'src/pay.ts' })
    expect(attrs(g, svc)).toMatchObject({ discoveredVia: 'otel', observedVia: ['otel'] })
    expect(attrs(g, file)).toMatchObject({ discoveredVia: 'otel', observedVia: ['otel'] })
    expect(GraphNodeSchema.parse(attrs(g, svc))).toMatchObject({ observedVia: ['otel'] })
  })

  it('names the connector for a service and file only a connector poll has reported', async () => {
    const g = withDatabase(newGraph())
    const { connector: c, resolve } = connector('neon', [{ service: 'billing', file: 'src/db.ts' }])
    const result = await runConnectorPoll(c, { projectDir: '/repo', credentials: {} }, g, resolve)
    expect(result.edgesCreated).toBe(1)
    expect(attrs(g, serviceId('billing'))).toMatchObject({ discoveredVia: 'otel', observedVia: ['connector:neon'] })
    expect(attrs(g, fileId('billing', 'src/db.ts'))).toMatchObject({ discoveredVia: 'otel', observedVia: ['connector:neon'] })
    expect(GraphNodeSchema.safeParse(attrs(g, serviceId('billing'))).success).toBe(true)
  })

  it('lists both planes once a span sees a connector-minted service, sorted and without repeats', async () => {
    const g = withDatabase(newGraph())
    const { connector: c, resolve } = connector('neon', [{ service: 'billing' }, { service: 'billing' }])
    await runConnectorPoll(c, { projectDir: '/repo', credentials: {} }, g, resolve)
    ensureServiceNode(g, 'billing', 'unknown')
    ensureServiceNode(g, 'billing', 'unknown', 'connector:kubernetes')
    ensureServiceNode(g, 'billing', 'unknown')
    expect(attrs(g, serviceId('billing'))).toMatchObject({
      discoveredVia: 'otel',
      observedVia: ['connector:kubernetes', 'connector:neon', 'otel'],
    })
  })

  it('leaves a static node without one, whichever plane later sees it', async () => {
    const g = withDatabase(newGraph())
    g.addNode(serviceId('billing'), { id: serviceId('billing'), type: NodeType.ServiceNode, name: 'billing', language: 'typescript', discoveredVia: 'static' } as GraphNode)
    const file = fileId('billing', 'src/db.ts')
    g.addNode(file, { id: file, type: NodeType.FileNode, service: 'billing', path: 'src/db.ts' } as GraphNode)
    const { connector: c, resolve } = connector('neon', [{ service: 'billing', file: 'src/db.ts' }])
    await runConnectorPoll(c, { projectDir: '/repo', credentials: {} }, g, resolve)
    ensureServiceNode(g, 'billing', 'unknown')
    expect(attrs(g, serviceId('billing'))).not.toHaveProperty('observedVia')
    expect(attrs(g, file)).not.toHaveProperty('observedVia')
  })

  it('starts a legacy runtime node, written before the field, from the plane that sees it next', () => {
    const g = newGraph()
    g.addNode(serviceId('legacy'), { id: serviceId('legacy'), type: NodeType.ServiceNode, name: 'legacy', language: 'unknown', discoveredVia: 'otel' } as GraphNode)
    ensureServiceNode(g, 'legacy', 'unknown', 'connector:supabase')
    expect(attrs(g, serviceId('legacy'))).toMatchObject({ observedVia: ['connector:supabase'] })
  })

  it('is otel on a route a span mints', () => {
    const g = newGraph()
    const id = ensureObservedRouteNode(g, 'checkout', 'GET', '/orders/:id', undefined)
    expect(attrs(g, id)).toMatchObject({ discoveredVia: 'otel', observedVia: ['otel'] })
    expect(GraphNodeSchema.safeParse(attrs(g, id)).success).toBe(true)
  })

  it('is otel on the database a span mints', async () => {
    const g = newGraph()
    const now = BigInt(Date.parse(TS)) * 1_000_000n
    const body: OtlpTracesRequest = {
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'aaaabbbbccccdddd0000000000000001',
                  spanId: '0000000000000001',
                  name: 'SELECT orders',
                  kind: 3,
                  startTimeUnixNano: now.toString(),
                  endTimeUnixNano: (now + 1_000_000n).toString(),
                  attributes: [
                    { key: 'db.system', value: { stringValue: 'postgresql' } },
                    { key: 'server.address', value: { stringValue: 'db.internal' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }
    const ctx = { graph: g } as IngestContext
    for (const span of parseOtlpRequest(body)) await handleSpan(ctx, span)
    const dbs = g.filterNodes((_id, a) => (a as GraphNode).type === NodeType.DatabaseNode)
    expect(dbs).toHaveLength(1)
    expect(attrs(g, dbs[0]!)).toMatchObject({ discoveredVia: 'otel', observedVia: ['otel'] })
    expect(GraphNodeSchema.safeParse(attrs(g, dbs[0]!)).success).toBe(true)
  })
})

describe('preserveRuntimeAttributes', () => {
  it('keeps the planes a service was seen on when a candidate redeclares it', () => {
    const before = { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'typescript', discoveredVia: 'otel', observedVia: ['connector:neon', 'otel'] } as GraphNode
    const fresh = { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'typescript' } as GraphNode
    expect(preserveRuntimeAttributes(before, fresh)).toMatchObject({ discoveredVia: 'merged', observedVia: ['connector:neon', 'otel'] })
  })
})

describe('the node schema', () => {
  it('admits a plane list on the runtime-minted types and refuses a misspelt plane', () => {
    const svc = { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'typescript', discoveredVia: 'otel' }
    expect(GraphNodeSchema.safeParse({ ...svc, observedVia: ['otel', 'connector:k8s'] }).success).toBe(true)
    expect(GraphNodeSchema.safeParse({ ...svc, observedVia: ['OTel'] }).success).toBe(false)
    expect(GraphNodeSchema.safeParse({ ...svc, observedVia: Array.from({ length: 17 }, (_, i) => `connector:c${i}`) }).success).toBe(false)
  })
})
