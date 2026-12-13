import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { stepQualname } from '../src/extract/n8n/index.js'
import { literalHost, stepHosts, webhookRoute, N8N_VENDOR_HOSTS } from '../src/extract/n8n/hosts.js'
import { EdgeType, NodeType, extractedEdgeId, frontierId, routeId, serviceId, symbolId, type N8nStep, type SymbolNode } from '@neat.is/types'

// Outbound hosts and webhook routes of n8n steps (static-extraction.md, "n8n workflow extraction").

const step = (type: string, parameters: Record<string, string> = {}): N8nStep => ({ name: 'S', type, typeVersion: 1, parameters })

describe('literalHost', () => {
  it('reads a host only when the scheme and the whole host are literal', () => {
    expect(literalHost('https://api.example.com/v1/orders')).toBe('api.example.com')
    expect(literalHost('=https://API.Example.com/v1/{{ $json.id }}')).toBe('api.example.com')
    expect(literalHost('http://orders:8080/x')).toBe('orders')
    expect(literalHost('https://api.example.com?key=abc')).toBe('api.example.com')
    for (const u of ['={{ $json.url }}', '=https://api.{{ $env.REGION }}.example.com', '=https://{{ $vars.host }}/x', 'api.example.com/x', 'ftp://x.com', 'https://bad_host!/x']) {
      expect(literalHost(u)).toBe('expression')
    }
  })
})

describe('stepHosts and webhookRoute', () => {
  it('gives the vendor table hosts for a listed node type, and nothing is derived from a type name', () => {
    expect(stepHosts(step('n8n-nodes-base.slack'))).toEqual({ hosts: ['slack.com'] })
    expect(stepHosts(step('n8n-nodes-base.gmail'))).toEqual({ hosts: ['www.googleapis.com', 'oauth2.googleapis.com'] })
    expect(stepHosts(step('n8n-nodes-base.someVendor'))).toBeNull()
    expect(stepHosts(step('n8n-nodes-base.code'))).toBeNull()
    expect(Object.keys(N8N_VENDOR_HOSTS).every((t) => t.startsWith('n8n-nodes-base.'))).toBe(true)
  })

  it('gives an HTTP Request its literal host, or unknown with the reason and no value', () => {
    expect(stepHosts(step('n8n-nodes-base.httpRequest', { url: 'https://hooks.example.org/in' }))).toEqual({ hosts: ['hooks.example.org'] })
    expect(stepHosts(step('n8n-nodes-base.httpRequest', { url: '={{ $json.target }}' }))).toEqual({ unknown: 'expression' })
    expect(stepHosts(step('n8n-nodes-base.httpRequest'))).toEqual({ unknown: 'no-url' })
  })

  it('makes a webhook with a literal path a route, GET by default, and an expression path none', () => {
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'orders/new', httpMethod: 'POST' }))).toEqual({ method: 'POST', template: '/webhook/orders/new' })
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: '/ping' }))).toEqual({ method: 'GET', template: '/webhook/ping' })
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: '={{ $json.p }}' }))).toBeNull()
    expect(webhookRoute(step('n8n-nodes-base.httpRequest', { path: 'x' }))).toBeNull()
  })

  it("never puts n8n's default UUID path, or another id-shaped segment, in a template", () => {
    const uuid = 'f2a1c3d4-5b6e-4f70-8a91-b2c3d4e5f607'
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: uuid, httpMethod: 'POST' }))).toEqual({ method: 'POST', template: '/webhook/:token' })
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: `${uuid}/orders` }))!.template).toBe('/webhook/:token/orders')
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'a3f9c2e81b7d4f60' }))!.template).toBe('/webhook/:token')
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'Xk9pQ2rT7vL4mN8bZ1yW' }))!.template).toBe('/webhook/:token')
    // Words stay words.
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'customer-onboarding-intake' }))!.template).toBe('/webhook/customer-onboarding-intake')
  })
})

describe('n8n hosts and webhooks in the graph', () => {
  let dir: string
  let svc: string
  const wf = {
    id: 'wfHosts00001',
    name: 'Hosts',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: { path: 'orders/new', httpMethod: 'POST' } },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, parameters: { url: 'https://api.example.com/v1/orders?token=SECRET-TOKEN-123' } },
      { name: 'Dynamic', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, parameters: { url: '={{ $json.callback }}' } },
      { name: 'Notify', type: 'n8n-nodes-base.slack', typeVersion: 2.2, parameters: {} },
      { name: 'Off', type: 'n8n-nodes-base.stripe', typeVersion: 1, disabled: true, parameters: {} },
    ],
    connections: { Hook: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  }
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-hosts-'))
    svc = path.basename(dir)
    await fs.mkdir(path.join(dir, 'workflows'))
    await fs.writeFile(path.join(dir, 'workflows', 'hosts.json'), JSON.stringify(wf, null, 2))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })
  const sid = (name: string) => symbolId(svc, 'workflows/hosts.json', stepQualname(name))

  it('draws each step to the hosts it calls, marks unknown ones, and keeps a disabled step marked', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    for (const [name, host] of [['Fetch', 'api.example.com'], ['Notify', 'slack.com'], ['Off', 'api.stripe.com']] as const) {
      const fid = frontierId(host)
      expect(graph.getNodeAttributes(fid)).toMatchObject({ type: NodeType.FrontierNode, host })
      const e = graph.getEdgeAttributes(extractedEdgeId(sid(name), fid, EdgeType.CALLS))
      expect(e.evidence?.file).toBe('workflows/hosts.json')
      if (name === 'Off') expect(e.disabled).toBe(true)
    }
    expect((graph.getNodeAttributes(sid('Dynamic')) as SymbolNode).outbound).toEqual({ target: 'unknown', reason: 'expression' })
    expect((graph.getNodeAttributes(sid('Fetch')) as SymbolNode).outbound).toBeUndefined()
  })

  it('makes the webhook a route of the owning service that calls the trigger step', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rid = routeId(svc, 'POST', '/webhook/orders/new')
    expect(graph.getNodeAttributes(rid)).toMatchObject({ type: NodeType.RouteNode, method: 'POST', pathTemplate: '/webhook/orders/new', framework: 'n8n' })
    expect(graph.hasEdge(extractedEdgeId(serviceId(svc), rid, EdgeType.CONTAINS))).toBe(true)
    expect(graph.hasEdge(extractedEdgeId(rid, sid('Hook'), EdgeType.CALLS))).toBe(true)
  })

  it("keeps a UUID webhook path out of the graph, with the route still calling the trigger", async () => {
    const uuid = 'f2a1c3d4-5b6e-4f70-8a91-b2c3d4e5f607'
    await fs.writeFile(path.join(dir, 'workflows', 'uuid.json'), JSON.stringify({ id: 'wfUuid000001', nodes: [{ name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: { path: uuid, httpMethod: 'POST' } }], connections: {} }))
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rid = routeId(svc, 'POST', '/webhook/:token')
    expect(graph.hasEdge(extractedEdgeId(rid, symbolId(svc, 'workflows/uuid.json', stepQualname('Hook')), EdgeType.CALLS))).toBe(true)
    expect(JSON.stringify(graph.export())).not.toContain(uuid)
  })

  it('keeps only the host, never the URL, its query or the expression', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const dump = JSON.stringify(graph.export())
    for (const v of ['SECRET-TOKEN-123', '/v1/orders', '$json.callback']) expect(dump).not.toContain(v)
  })

  it('is idempotent', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const once = JSON.stringify(graph.export())
    await extractFromDirectory(graph, dir)
    expect(JSON.stringify(graph.export())).toBe(once)
  })
})
