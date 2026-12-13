import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs, readFileSync } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import {
  NodeType,
  ReconDirectiveSchema,
  serviceId,
  type ErrorEvent,
  type GraphEdge,
  type GraphNode,
  type IncidentCard,
  type ReconRunFacts,
} from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, readErrorEvents, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { buildIncidentCard } from '../src/goodybag.js'
import { mapWorkloadsToSignals } from '../src/connectors/kubernetes/map.js'
import { classifyFailure, failingCallOf } from '../src/recon-split.js'

// incident-card.md section 7 (Recon D9, ADR-312): who acts on a failure. The e2e cases compose
// real cards with buildIncidentCard from the #1961 shop's captured @neat.is/otel-node spans and
// from the k8s connector's fixtures, the inputs ADR-312's evidence used. The step-by-step cases
// build a card by hand where no capture exists yet (steps 0, 3 and 4 are unverified on real data).

const FIX = path.join(__dirname, 'fixtures')
const newGraph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })

async function shopCtx(dir: string): Promise<{ ctx: IngestContext; shop: string }> {
  const shop = path.join(dir, 'shop')
  await fs.cp(path.join(FIX, 'otel-node-shop', 'shop'), shop, { recursive: true })
  const graph = newGraph()
  await extractFromDirectory(graph, shop)
  return { ctx: { graph, errorsPath: path.join(dir, 'errors.ndjson'), scanPath: shop }, shop }
}

// Replays one captured phase; `mutate` may change a body first (the hand-made code fault).
async function replay(ctx: IngestContext, shop: string, phase: string, mutate?: (body: any) => void): Promise<void> {
  const lines = readFileSync(path.join(FIX, 'otel-node-shop', `${phase}.otlp.ndjson`), 'utf8').trim().split('\n')
  const bodies = lines.map((l) => JSON.parse(l.replaceAll('__SHOP__', shop)))
  const svc = (b: any) => b.resourceSpans[0].resource.attributes.find((a: any) => a.key === 'service.name')?.value.stringValue ?? ''
  bodies.sort((a, b) => svc(a).localeCompare(svc(b)))
  for (const b of bodies) {
    mutate?.(b)
    for (const span of parseOtlpRequest(b)) await handleSpan(ctx, span)
  }
}

// One card per distinct (affectedNode, message), as a run would report them.
function distinctCards(graph: NeatGraph, incidents: ErrorEvent[]): { ev: ErrorEvent; card: IncidentCard }[] {
  const seen = new Set<string>()
  const out: { ev: ErrorEvent; card: IncidentCard }[] = []
  for (const ev of incidents) {
    const key = `${ev.affectedNode}\u0000${ev.errorMessage}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ev, card: buildIncidentCard(graph, ev, incidents, []) })
  }
  return out
}

describe('classifyFailure on real cards (e2e)', () => {
  let dir: string
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-split-'))
  })
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('the stopped-database shop: every failure is a dependency-unreachable directive on the database (step 6)', async () => {
    const { ctx, shop } = await shopCtx(path.join(dir, 'a'))
    await replay(ctx, shop, 'healthy')
    await replay(ctx, shop, 'failing')
    const cards = distinctCards(ctx.graph, await readErrorEvents(ctx.errorsPath!))
    expect(cards.length).toBe(4)
    for (const { card } of cards) {
      const route = classifyFailure(card, ctx.graph)
      expect(route).toEqual({ kind: 'directive', directive: { code: 'dependency-unreachable', nodes: ['database:postgresql:localhost'], locus: card.locus } })
      expect(ReconDirectiveSchema.safeParse((route as { directive: unknown }).directive).success).toBe(true)
    }
  })

  it("the same shop inside a run whose Postgres container exited: the repo's, under the service's reason (step 0b)", async () => {
    const { ctx, shop } = await shopCtx(path.join(dir, 'b'))
    await replay(ctx, shop, 'healthy')
    await replay(ctx, shop, 'failing')
    const incidents = await readErrorEvents(ctx.errorsPath!)
    const dbCall = incidents.find((e) => e.affectedNode === 'file:service-b:index.js')!
    const call = failingCallOf(dbCall)
    expect(call.host).toBe('localhost')
    // The run's facts are written by hand: the compose boot isn't built yet (neat#2015).
    const run: ReconRunFacts = { stubHosts: [], booted: [{ service: 'postgres', aliases: ['localhost'], down: 'service-exited' }], servedFaults: [], call }
    expect(classifyFailure(buildIncidentCard(ctx.graph, dbCall, incidents, []), ctx.graph, run)).toEqual({ kind: 'unknown', reason: 'service-exited' })
  })

  it("a code fault in service-a is a fix at service-a's file (step 7)", async () => {
    // The shop's real healthy spans with one service-a SERVER span turned into a TypeError by hand.
    const { ctx, shop } = await shopCtx(path.join(dir, 'c'))
    let done = false
    await replay(ctx, shop, 'healthy', (b) => {
      for (const rs of b.resourceSpans) {
        if (rs.resource.attributes.find((a: any) => a.key === 'service.name')?.value.stringValue !== 'service-a') continue
        for (const ss of rs.scopeSpans) for (const s of ss.spans) {
          if (done || s.kind !== 2) continue
          done = true
          s.status = { code: 2 }
          s.attributes.push({ key: 'code.file.path', value: { stringValue: `${shop}/service-a/index.js` } })
          s.events = [...(s.events ?? []), { name: 'exception', timeUnixNano: s.endTimeUnixNano, attributes: [
            { key: 'exception.type', value: { stringValue: 'TypeError' } },
            { key: 'exception.message', value: { stringValue: "Cannot read properties of undefined (reading 'rows')" } },
          ] }]
        }
      }
    })
    const incidents = await readErrorEvents(ctx.errorsPath!)
    expect(incidents).toHaveLength(1)
    const route = classifyFailure(buildIncidentCard(ctx.graph, incidents[0]!, incidents, []), ctx.graph)
    expect(route.kind).toBe('fix')
    if (route.kind !== 'fix') return
    expect(route.finding).toMatchObject({ kind: 'observed-break', affectedNode: 'file:service-a:index.js', locus: { file: 'index.js' }, provenance: 'OBSERVED' })
  })

  it('k8s deploy faults are deploy-fault directives on the workload (step 1)', () => {
    // The connector's fixtures: mock list shapes mirroring the bench's three faults.
    const deployments = JSON.parse(readFileSync(path.join(FIX, 'kubernetes', 'deployments.json'), 'utf8')).items
    const pods = JSON.parse(readFileSync(path.join(FIX, 'kubernetes', 'pods.json'), 'utf8')).items
    const signals = mapWorkloadsToSignals(deployments, pods, { namespace: 'otel-demo' }).filter((s: any) => s.incident)
    const graph = newGraph()
    const incidents: ErrorEvent[] = []
    for (const s of signals as any[]) {
      const id = serviceId(s.incident.service)
      graph.addNode(id, { id, type: NodeType.ServiceNode, name: s.incident.service, language: 'go', observedDeployContext: { ...s.incident.deployContext, incidentId: s.incident.id, observedAt: s.incident.timestamp } } as never)
      incidents.push({ ...s.incident, affectedNode: id })
    }
    expect(incidents).toHaveLength(3)
    for (const ev of incidents) {
      expect(classifyFailure(buildIncidentCard(graph, ev, incidents, []), graph)).toEqual({
        kind: 'directive',
        directive: { code: 'deploy-fault', nodes: [ev.affectedNode], locus: null },
      })
    }
  })
})

// ── step by step, on hand-built cards ───────────────────────────────────────────────

const VENDOR = 'frontier:api.vendor.test'
const FILE = 'file:shop:src/pay.ts'
function graphWith(): NeatGraph {
  const g = newGraph()
  g.addNode('service:shop', { id: 'service:shop', type: NodeType.ServiceNode, name: 'shop', language: 'javascript' } as never)
  g.addNode(FILE, { id: FILE, type: NodeType.FileNode, path: 'src/pay.ts' } as never)
  g.addNode(VENDOR, { id: VENDOR, type: NodeType.FrontierNode, host: 'api.vendor.test' } as never)
  g.addNode('config:shop:.env', { id: 'config:shop:.env', type: NodeType.ConfigNode, name: '.env', path: '.env', fileType: 'env' } as never)
  return g
}
function card(over: Partial<IncidentCard>): IncidentCard {
  return {
    kind: 'incident',
    id: 't:s',
    at: '2026-12-13T00:00:00.000Z',
    incidentKind: '5xx',
    service: 'shop',
    affectedNode: FILE,
    message: 'failed',
    locus: { file: 'src/pay.ts', lineStart: 12, provenance: 'OBSERVED' },
    rootCause: null,
    headline: 'h',
    ...over,
  } as IncidentCard
}
const cause = (node: string) => ({ node, reason: 'r', confidence: 0.5, chain: [] })

describe('classifyFailure, step by step', () => {
  const g = graphWith()
  const vendorRun = (over: Partial<ReconRunFacts> = {}): ReconRunFacts => ({ stubHosts: ['api.vendor.test'], booted: [], servedFaults: [], call: { host: 'api.vendor.test', method: 'POST', path: '/v1/send' }, ...over })
  const served401 = { host: 'api.vendor.test', method: 'POST', pathTemplate: '/v1/send', fault: '401' }

  it('0a: a 401 the stub injected on this host, method and path is a fix, not an auth directive', () => {
    const c = card({ httpStatusCode: 401, rootCause: cause(VENDOR) })
    expect(classifyFailure(c, g).kind).toBe('directive')
    const route = classifyFailure(c, g, vendorRun({ servedFaults: [served401] }))
    expect(route).toMatchObject({ kind: 'fix', finding: { affectedNode: FILE, locus: { file: 'src/pay.ts', line: 12 } } })
  })

  it('0a: a template matches a concrete path segment by segment', () => {
    const c = card({ httpStatusCode: 401, rootCause: cause(VENDOR) })
    const run = vendorRun({ call: { host: 'api.vendor.test', method: 'POST', path: '/v1/accounts/42/send' }, servedFaults: [{ ...served401, pathTemplate: '/v1/accounts/{id}/send' }] })
    expect(classifyFailure(c, g, run).kind).toBe('fix')
  })

  it('0a: a fault served to another path, or another method, of the same host does not excuse this call', () => {
    const c = card({ httpStatusCode: 401, rootCause: cause(VENDOR) })
    const otherPath = vendorRun({ call: { host: 'api.vendor.test', method: 'POST', path: '/v1/refund' }, servedFaults: [served401] })
    expect(classifyFailure(c, g, otherPath)).toMatchObject({ kind: 'directive', directive: { code: 'auth' } })
    const otherMethod = vendorRun({ servedFaults: [{ ...served401, method: 'GET' }] })
    expect(classifyFailure(c, g, otherMethod)).toMatchObject({ kind: 'directive', directive: { code: 'auth' } })
  })

  it('0a: a served-fault row missing its method or template is incomplete and excuses nothing', () => {
    const c = card({ httpStatusCode: 401, rootCause: cause(VENDOR) })
    const noRowMethod = vendorRun({ servedFaults: [{ host: 'api.vendor.test', pathTemplate: '/v1/send', fault: '401' }] })
    expect(classifyFailure(c, g, noRowMethod)).toMatchObject({ kind: 'directive', directive: { code: 'auth' } })
    const noRowPath = vendorRun({ servedFaults: [{ host: 'api.vendor.test', method: 'POST', fault: '401' }] })
    expect(classifyFailure(c, g, noRowPath)).toMatchObject({ kind: 'directive', directive: { code: 'auth' } })
  })

  it("0a: a row's concrete path matches a fault with no path narrowing (neat#2043)", () => {
    const c = card({ httpStatusCode: 401, rootCause: cause(VENDOR) })
    const hostWide = vendorRun({ servedFaults: [{ host: 'api.vendor.test', method: 'POST', path: '/v1/send', fault: '401' }] })
    expect(classifyFailure(c, g, hostWide).kind).toBe('fix')
    const otherCall = vendorRun({ call: { host: 'api.vendor.test', method: 'POST', path: '/v1/refund' }, servedFaults: [{ host: 'api.vendor.test', method: 'POST', path: '/v1/send', fault: '401' }] })
    expect(classifyFailure(c, g, otherCall)).toMatchObject({ kind: 'directive', directive: { code: 'auth' } })
  })

  it('0a: a call whose method or path is unknown is never matched to an injected fault', () => {
    const c = card({ httpStatusCode: 401, rootCause: cause(VENDOR) })
    const noPath = vendorRun({ call: { host: 'api.vendor.test', method: 'POST' }, servedFaults: [served401] })
    expect(classifyFailure(c, g, noPath)).toMatchObject({ kind: 'directive', directive: { code: 'auth' } })
    const noMethod = vendorRun({ call: { host: 'api.vendor.test', path: '/v1/send' }, servedFaults: [served401] })
    expect(classifyFailure(c, g, noMethod)).toMatchObject({ kind: 'directive', directive: { code: 'auth' } })
  })

  it('step 0 compares hosts case-insensitively', () => {
    const c = card({ httpStatusCode: 401, rootCause: cause(VENDOR) })
    expect(classifyFailure(c, g, vendorRun({ call: { host: 'API.Vendor.Test', method: 'post', path: '/v1/send' }, servedFaults: [served401] })).kind).toBe('fix')
    const down: ReconRunFacts = { stubHosts: [], booted: [{ service: 'db', aliases: ['DB'], down: 'service-exited' }], servedFaults: [], call: { host: 'db' } }
    expect(classifyFailure(card({ message: 'connection to db:5432 failed' }), g, down)).toEqual({ kind: 'unknown', reason: 'service-exited' })
  })

  it("a fix carries the card's line only when the card's file is the finding's file", () => {
    // The card's locus is another file than the node the finding lands on: no line borrowed.
    const other = classifyFailure(card({ locus: { file: 'src/other.ts', lineStart: 30, provenance: 'OBSERVED' }, rootCause: cause(FILE) }), g)
    expect(other).toMatchObject({ kind: 'fix', finding: { locus: { file: 'src/pay.ts' } } })
    expect((other as { finding: { locus: { line?: number } } }).finding.locus.line).toBeUndefined()
    // An absolute path that ends with the node's file is the same file only when the card names
    // the node's service; without a service only an exact path counts.
    const abs = classifyFailure(card({ locus: { file: '/srv/shop/src/pay.ts', lineStart: 7, service: 'shop', provenance: 'OBSERVED' } }), g)
    expect(abs).toMatchObject({ kind: 'fix', finding: { locus: { file: 'src/pay.ts', line: 7 } } })
    const absNoService = classifyFailure(card({ locus: { file: '/srv/shop/src/pay.ts', lineStart: 7, provenance: 'OBSERVED' } }), g)
    expect((absNoService as { finding: { locus: { line?: number } } }).finding.locus.line).toBeUndefined()
    // A suffix must end on a path boundary: src/notindex.ts is not src/index.ts.
    const g2 = graphWith()
    g2.addNode('file:shop:index.ts', { id: 'file:shop:index.ts', type: NodeType.FileNode, path: 'index.ts' } as never)
    const boundary = classifyFailure(card({ affectedNode: 'file:shop:index.ts', locus: { file: 'src/notindex.ts', lineStart: 3, service: 'shop', provenance: 'OBSERVED' } }), g2)
    expect(boundary).toMatchObject({ kind: 'fix', finding: { affectedNode: 'file:shop:index.ts' } })
    expect((boundary as { finding: { locus: { line?: number } } }).finding.locus.line).toBeUndefined()
  })

  it("the shop's layout: service-a's line never lands on service-b's index.js", () => {
    // Both services have an index.js. A card whose locus is service-a's file, with its root cause
    // in service-b's file, must not carry service-a's line onto service-b's file.
    const g3 = newGraph()
    for (const svc of ['service-a', 'service-b']) {
      g3.addNode(`service:${svc}`, { id: `service:${svc}`, type: NodeType.ServiceNode, name: svc, language: 'javascript' } as never)
      g3.addNode(`file:${svc}:index.js`, { id: `file:${svc}:index.js`, type: NodeType.FileNode, path: 'index.js', service: svc } as never)
    }
    const c = card({
      affectedNode: 'service:service-a',
      locus: { file: 'service-a/index.js', lineStart: 9, service: 'service-a', provenance: 'OBSERVED' },
      rootCause: cause('file:service-b:index.js'),
    })
    const route = classifyFailure(c, g3)
    expect(route).toMatchObject({ kind: 'fix', finding: { affectedNode: 'file:service-b:index.js', locus: { file: 'index.js' } } })
    expect((route as { finding: { locus: { line?: number } } }).finding.locus.line).toBeUndefined()

    // The same with a service-relative locus, the shape locusOf and locusFromNode write: the path
    // is exactly the node's, and the card's service still decides.
    const rel = classifyFailure({ ...c, locus: { file: 'index.js', lineStart: 9, service: 'service-a', provenance: 'OBSERVED' } }, g3)
    expect((rel as { finding: { locus: { line?: number } } }).finding.locus.line).toBeUndefined()
    // When the card's service is the node's, the exact path keeps its line.
    const own = classifyFailure({ ...c, locus: { file: 'index.js', lineStart: 9, service: 'service-b', provenance: 'OBSERVED' } }, g3)
    expect(own).toMatchObject({ kind: 'fix', finding: { affectedNode: 'file:service-b:index.js', locus: { file: 'index.js', line: 9 } } })
  })

  it('0c: an unresolved host the run neither stubs nor boots is stub-missed-host; outside a run it is dns', () => {
    const c = card({ message: 'ENOTFOUND connecting to payments.internal', rootCause: null })
    const run: ReconRunFacts = { stubHosts: ['api.vendor.test'], booted: [{ service: 'db', aliases: ['db'] }], servedFaults: [], call: { host: 'payments.internal' } }
    expect(classifyFailure(c, g, run)).toEqual({ kind: 'unknown', reason: 'stub-missed-host' })
    expect(classifyFailure(c, g)).toMatchObject({ kind: 'directive', directive: { code: 'dns', nodes: [FILE] } })
  })

  it('0c does not apply to a refused connection to a booted service that is up', () => {
    const c = card({ message: 'connection to db:5432 failed', rootCause: null })
    const run: ReconRunFacts = { stubHosts: [], booted: [{ service: 'db', aliases: ['db'] }], servedFaults: [], call: { host: 'db' } }
    expect(classifyFailure(c, g, run)).toMatchObject({ kind: 'fix' })
  })

  it('1: a deploy fault comes before anything else', () => {
    expect(classifyFailure(card({ deployContext: { fault: 'image-pull' } as never }), g)).toMatchObject({ directive: { code: 'deploy-fault' } })
  })

  it('2: a connector incident', () => {
    expect(classifyFailure(card({ incidentKind: 'connector' }), g)).toMatchObject({ directive: { code: 'connector-failing' } })
  })

  it('4: 401 and 403 are auth, 402 is billing, from a dependency the repo does not own', () => {
    expect(classifyFailure(card({ httpStatusCode: 403, rootCause: cause(VENDOR) }), g)).toMatchObject({ directive: { code: 'auth', nodes: [VENDOR] } })
    expect(classifyFailure(card({ httpStatusCode: 402, rootCause: cause(VENDOR) }), g)).toMatchObject({ directive: { code: 'billing', nodes: [VENDOR] } })
    // A 401 the repo's own code returned is not the user's credentials.
    expect(classifyFailure(card({ httpStatusCode: 401, rootCause: cause(FILE) }), g)).toMatchObject({ kind: 'fix' })
  })

  it('5: a config-mismatch divergence', () => {
    expect(classifyFailure(card({ divergence: [{ type: 'config-mismatch', summary: 's' }] }), g)).toMatchObject({ directive: { code: 'config-mismatch' } })
  })

  it('6: a dependency outside the repo is a directive, unless a divergence implicates the caller', () => {
    expect(classifyFailure(card({ rootCause: cause(VENDOR) }), g)).toMatchObject({ directive: { code: 'dependency-unreachable', nodes: [VENDOR] } })
    expect(classifyFailure(card({ rootCause: cause(VENDOR), divergence: [{ type: 'missing-extracted', summary: 's' }] }), g)).toMatchObject({ directive: { code: 'dependency-unreachable' } })
    expect(classifyFailure(card({ rootCause: cause(VENDOR), divergence: [{ type: 'version-mismatch', summary: 's' }] }), g)).toMatchObject({ kind: 'fix' })
  })

  it('7 and 8: a fix needs a locus the graph holds and a code cause; otherwise no-locus', () => {
    expect(classifyFailure(card({ rootCause: cause(FILE) }), g)).toMatchObject({ kind: 'fix' })
    expect(classifyFailure(card({ locus: null }), g)).toMatchObject({ directive: { code: 'no-locus', nodes: [FILE], locus: null } })
    expect(classifyFailure(card({ affectedNode: 'file:other:gone.ts' }), g)).toMatchObject({ directive: { code: 'no-locus' } })
  })
})

describe('failingCallOf', () => {
  it('reads the peer host and method from the incident span attributes', () => {
    expect(failingCallOf({ attributes: { 'server.address': 'API.vendor.test', 'http.request.method': 'post', 'url.path': '/v1/send' } })).toEqual({ host: 'api.vendor.test', method: 'POST', path: '/v1/send' })
    expect(failingCallOf({ attributes: { 'url.full': 'https://api.vendor.test/v1/send?x=1', 'http.method': 'GET' } })).toEqual({ host: 'api.vendor.test', method: 'GET', path: '/v1/send' })
    expect(failingCallOf({})).toEqual({})
  })
})
