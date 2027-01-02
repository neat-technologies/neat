import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { buildScratchGraph, readSinkBodies, RECON_ENV, type ScratchSide } from '../src/sandbox/recon-scratch.js'
import { reconDivergences, reconErrors, reconObservedBreaks } from '../src/sandbox/recon-oracles.js'
import { productionSet } from '../src/production-edges.js'

// Recon's graph oracles (recon-oracles.md, neat#1982) on real @neat.is/otel-node spans: the
// #1961 shop's captured OTLP (fixtures/otel-node-shop, neat#2008), Postgres up and down, and
// head variants of the shop's source. Each scratch side is built the way a run builds it,
// from the sink's NDJSON file.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')
const DB = 'database:postgresql:localhost'
let dir: string
let shop: string

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-oracles-'))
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

// The sink file a run would read back: the captured bodies, the caller's batch first (the
// order steady traffic settles into, ADR-033), with the checkout's real paths.
async function sinkText(phase: 'healthy' | 'failing', root: string, rewrite: (line: string) => string = (l) => l): Promise<string> {
  const lines = (await fs.readFile(path.join(FIXTURE, `${phase}.otlp.ndjson`), 'utf8')).trim().split('\n').sort()
  return lines.map((l) => rewrite(l.replaceAll('__SHOP__', root))).join('\n') + '\n'
}

let n = 0
async function side(extracted: NeatGraph, text: string, root: string, truncated = false): Promise<ScratchSide> {
  const read = readSinkBodies(text)
  return buildScratchGraph({ extracted, bodies: read.bodies, truncated, scanPath: root, errorsPath: path.join(dir, `scratch-${n++}.ndjson`) })
}

// Production: the extracted shop with its captured healthy traffic, in its own environment.
async function production(extracted: NeatGraph, envs: string[] = ['production']): Promise<NeatGraph> {
  const ctx: IngestContext = { graph: extracted.copy() as NeatGraph, errorsPath: path.join(dir, `prod-${n++}.ndjson`), scanPath: shop }
  for (const env of envs) {
    for (const body of readSinkBodies(await sinkText('healthy', shop)).bodies) {
      for (const span of parseOtlpRequest(body)) await handleSpan(ctx, { ...span, env })
    }
  }
  return ctx.graph
}

describe('the scratch graph (recon-oracles.md section 1)', () => {
  // Runtime evidence carries its environment (ADR-280). The service-to-file CONTAINS a
  // span's call site mints is ownership, written without one, and is never behaviour.
  it('keys every run behaviour edge in the run environment, apart from production', async () => {
    const s = await side(await extract(shop), await sinkText('healthy', shop), shop)
    expect(s.spans).toBeGreaterThan(0)
    const behaviour = s.graph.filterEdges(
      (_k, e) => e.provenance === 'OBSERVED' && !(e.type === 'CONTAINS' && s.graph.getNodeAttributes(e.target).type === 'FileNode'),
    )
    expect(behaviour.length).toBeGreaterThan(0)
    expect(behaviour.every((id) => id.includes(`OBSERVED@${RECON_ENV}:`))).toBe(true)
  })

  it('counts and skips a sink line that is not JSON', () => {
    expect(readSinkBodies('{"resourceSpans":[]}\nnot json\n\n').malformed).toBe(1)
    // A body can't fake a truncation: the old in-band record is just another body now.
    expect(readSinkBodies('{"neatSinkTruncated":true}\n')).toEqual({ bodies: [{ neatSinkTruncated: true }], malformed: 0 })
  })
})

describe('the oracles on the real shop (recon-oracles.md section 3)', () => {
  let stat: NeatGraph
  let prod: NeatGraph
  let base: ScratchSide
  beforeAll(async () => {
    stat = await extract(shop)
    prod = await production(stat)
    base = await side(stat, await sinkText('healthy', shop), shop)
  })

  it('Postgres stopped on head: errors and production breaks fail, no counted divergence', async () => {
    const head = await side(stat, await sinkText('failing', shop), shop)
    const errors = reconErrors(base, head)
    expect(errors.status).toBe('fail')
    expect((errors.evidence as { newErrors: unknown[] }).newErrors).toHaveLength(4)
    expect(reconDivergences(base, head).status).toBe('pass')
    const breaks = reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head })
    expect(breaks.status).toBe('fail')
    const list = (breaks.evidence as { breaks: { type: string; service: string; target: string }[] }).breaks
    expect(list).toContainEqual(expect.objectContaining({ type: 'CONNECTS_TO', service: 'service:service-b', target: DB }))
    // Each break is listed by its production edge key (section 3).
    expect(list.every((b) => prod.hasEdge((b as { edge: string }).edge))).toBe(true)
    expect(list).toHaveLength(4)
  })

  it('a healthy head passes all three', async () => {
    const head = await side(stat, await sinkText('healthy', shop), shop)
    expect(reconErrors(base, head).status).toBe('pass')
    expect(reconDivergences(base, head).status).toBe('pass')
    expect(reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head }).status).toBe('pass')
  })

  it('says what each side saw when it passes, never a bare "nothing new" (neat#2397)', async () => {
    const head = await side(stat, await sinkText('healthy', shop), shop)
    const errors = reconErrors(base, head)
    expect(errors.detail).toMatch(/^no error the base run did not raise \(head saw \d+ server spans? \(\d+ with a route\), \d+ outbound, \d+ database, \d+ messaging/)
    expect(head.observed.database).toBeGreaterThan(0)
    expect((errors.evidence as { observed: { head: unknown } }).observed.head).toEqual(head.observed)
    const divergences = reconDivergences(base, head)
    expect(divergences.detail).toMatch(/head saw .* base saw /)
    expect((divergences.evidence as { observed?: unknown }).observed).toEqual({ base: base.observed, head: head.observed })
  })

  it('names what a side could not see: no database calls, no routed server spans', async () => {
    const blind = { ...base, observed: { server: 3, routed: 0, outbound: 0, database: 0, messaging: 0 } }
    const detail = reconErrors(blind, blind).detail
    expect(detail).toContain('head saw 3 server spans (0 with a route), 0 outbound, 0 database, 0 messaging; no database calls and no routed server spans seen')
  })

  it('gives the same outcomes on the same inputs', async () => {
    const a = await side(stat, await sinkText('failing', shop), shop)
    const b = await side(stat, await sinkText('failing', shop), shop)
    const run = (h: ScratchSide) => JSON.stringify([reconErrors(base, h), reconDivergences(base, h), reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head: h })])
    expect(run(a)).toBe(run(b))
  })

  it('a renamed caller file still covers the edge; one that drops the query breaks it', async () => {
    const renamed = path.join(dir, 'shop-renamed')
    await fs.cp(shop, renamed, { recursive: true })
    await fs.rename(path.join(renamed, 'service-b', 'index.js'), path.join(renamed, 'service-b', 'db.js'))
    const pkg = path.join(renamed, 'service-b', 'package.json')
    await fs.writeFile(pkg, (await fs.readFile(pkg, 'utf8')).replace('"index.js"', '"db.js"'))
    const headStat = await extract(renamed)
    const toDb = (l: string) => l.replaceAll(`${renamed}/service-b/index.js`, `${renamed}/service-b/db.js`)
    const still = await side(headStat, await sinkText('healthy', renamed, toDb), renamed)
    expect(reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: headStat, base, head: still }).status).toBe('pass')

    // The same rename, but the query is silently dropped: its pg and raw-connect spans are gone.
    const dropDb = (l: string) => {
      const body = JSON.parse(toDb(l)) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }
      for (const rs of body.resourceSpans) for (const ss of rs.scopeSpans) ss.spans = ss.spans.filter((sp) => !/^pg|tcp\.connect/.test(sp.name))
      return JSON.stringify(body)
    }
    const dropped = await side(headStat, await sinkText('healthy', renamed, dropDb), renamed)
    const breaks = reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: headStat, base, head: dropped })
    expect(breaks.status).toBe('fail')
    expect((breaks.evidence as { breaks: unknown[] }).breaks).toEqual([expect.objectContaining({ type: 'CONNECTS_TO', service: 'service:service-b', target: DB })])
  })

  it('a stubbed peer reads only the unexercised half', async () => {
    const head = await side(stat, await sinkText('failing', shop), shop)
    const stubbed = new Set([DB])
    const breaks = reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head, stubbedPeers: stubbed })
    const list = (breaks.evidence as { breaks: { target: string }[] }).breaks
    // Its errors are the stub's answers: no break on the stubbed target, the others stay.
    expect(list.map((b) => b.target)).not.toContain(DB)
    expect(list).toHaveLength(3)
    // A head that stops calling the stubbed peer at all still breaks it.
    const dropDb = (l: string) => {
      const body = JSON.parse(l) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }
      for (const rs of body.resourceSpans) for (const ss of rs.scopeSpans) ss.spans = ss.spans.filter((sp) => !/^pg|tcp\.connect/.test(sp.name))
      return JSON.stringify(body)
    }
    const silent = await side(stat, await sinkText('healthy', shop, dropDb), shop)
    const dropped = reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head: silent, stubbedPeers: stubbed })
    expect((dropped.evidence as { breaks: { target: string }[] }).breaks.map((b) => b.target)).toEqual([DB])
  })

  it('a declared call the run sees failing is a counted divergence', async () => {
    const literal = path.join(dir, 'shop-literal')
    await fs.cp(shop, literal, { recursive: true })
    const a = path.join(literal, 'service-a', 'index.js')
    await fs.writeFile(a, (await fs.readFile(a, 'utf8')).replace('axios.get(`${B}/query`)', "axios.get('http://service-b:3102/query')"))
    const headStat = await extract(literal)
    const litBase = await side(headStat, await sinkText('healthy', literal), literal)
    const litHead = await side(headStat, await sinkText('failing', literal), literal)
    const d = reconDivergences(litBase, litHead)
    expect(d.status).toBe('fail')
    expect((d.evidence as { counted: { type: string }[] }).counted.map((c) => c.type)).toEqual(['observed-failing', 'observed-failing'])
  })

  it('a sink that hit its cap is unknown with sink-truncated, before any judgement', async () => {
    // The flag comes from the sink's own file, out of band (readSink), never from a span line.
    const cut = await side(stat, await sinkText('healthy', shop), shop, true)
    expect(cut.truncated).toBe(true)
    expect(cut.spans).toBeGreaterThan(0)
    for (const c of [reconErrors(base, cut), reconDivergences(base, cut), reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head: cut })]) {
      expect(c).toMatchObject({ status: 'unknown', reason: 'sink-truncated' })
    }
  })

  it('a head erroring on an edge the base run never exercised is not an error-half break', async () => {
    const dropDb = (l: string) => {
      const body = JSON.parse(l) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }
      for (const rs of body.resourceSpans) for (const ss of rs.scopeSpans) ss.spans = ss.spans.filter((sp) => !/^pg|tcp\.connect/.test(sp.name))
      return JSON.stringify(body)
    }
    const quietBase = await side(stat, await sinkText('healthy', shop, dropDb), shop)
    const head = await side(stat, await sinkText('failing', shop), shop)
    const breaks = reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base: quietBase, head })
    expect((breaks.evidence as { breaks: { target: string }[] } | undefined)?.breaks.map((b) => b.target) ?? []).not.toContain(DB)
  })

  it('with production edges neither run exercised the break oracle passes, flagged nothing-to-check (neat-infra#757)', async () => {
    // A copy of one real production edge, moved onto two nodes neither run can reach.
    const ghost = stat.copy() as NeatGraph
    const real = productionSet(prod, 'production')[0]!
    const src = `${real.source}-ghost`
    const tgt = `${real.target}-ghost`
    ghost.addNode(src, { ...prod.getNodeAttributes(real.source), id: src })
    ghost.addNode(tgt, { ...prod.getNodeAttributes(real.target), id: tgt })
    ghost.addEdgeWithKey(`${real.id}-ghost`, src, tgt, { ...real, id: `${real.id}-ghost`, source: src, target: tgt })
    const head = await side(stat, await sinkText('healthy', shop), shop)
    const r = reconObservedBreaks({ production: ghost, baseExtracted: stat, headExtracted: stat, base, head })
    expect(r).toMatchObject({ status: 'pass', detail: 'neither run exercised a production edge', coverage: { note: 'production edges exercised', covered: 0, total: 1, empty: 'nothing-to-check' } })
  })

  it('no spans from a side is unknown with no-run-spans', async () => {
    const empty = await side(stat, '', shop)
    for (const c of [reconErrors(base, empty), reconDivergences(empty, base), reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head: empty })]) {
      expect(c).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
    }
  })

  // neat#2448: an app's own otel-node below 0.13.12, loaded beside the sandbox's, sends server spans with
  // no route and no call site, so every error lands on the service. c7's case: an old 5xx in handler A on
  // base, a new 5xx in handler B on head, read as the same error.
  describe('a side whose requests carry no route or call site (neat#2448)', () => {
    let failing: ScratchSide
    let svc: string
    beforeAll(async () => {
      failing = await side(stat, await sinkText('failing', shop), shop)
      svc = base.routedServices[0]!
    })
    const fiveXx = (affectedNode: string) => ({ ...failing.incidents[0]!, affectedNode, dependencyNode: undefined })
    // A side whose routed service `svc` sent server spans with neither a route nor a call site.
    const blind = (s: ScratchSide, over: Partial<ScratchSide> = {}): ScratchSide => ({ ...s, ownOtelNode: true, serverByService: { [svc]: { server: 3, located: 0 } }, ...over })

    it('reads routes and call sites per service from the real shop', () => {
      expect(base.routedServices.length).toBeGreaterThan(0)
      expect(base.knownServices).toContain(svc)
      expect(Object.values(base.serverByService).some((c) => c.located > 0)).toBe(true)
    })

    it('with its own copy declared: the two handlers collapse, so recon-errors is unknown, not a pass', () => {
      const r = reconErrors(blind(base, { incidents: [fiveXx(`service:${svc}`)] }), blind(base, { incidents: [fiveXx(`service:${svc}`)] }))
      expect(r).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
      expect(r.detail).toBe("the base and head run's server spans name no route or call site: this app's own @neat.is/otel-node is loaded beside Recon's and its requests can't be told apart; update it to 0.14 or later")
    })

    it('with a current copy the handlers are told apart, and the new 5xx fails', () => {
      const b = { ...base, ownOtelNode: true, incidents: [fiveXx('file:src/a.js')] }
      const h = { ...base, ownOtelNode: true, incidents: [fiveXx('file:src/b.js')] }
      expect(reconErrors(b, h).status).toBe('fail')
    })

    it('counts per service: a routed service beside a blind one does not hide it (compose)', () => {
      const other = base.knownServices.find((n) => n !== svc) ?? 'service-b'
      const mixed = (s: ScratchSide) =>
        blind(s, { serverByService: { [svc]: { server: 3, located: 0 }, [other]: { server: 5, located: 5 } }, routedServices: [...new Set([...s.routedServices, other])] })
      expect(reconErrors(mixed(base), mixed(base))).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
    })

    it('a failure it does find still fails', () => {
      expect(reconErrors(blind(base, { incidents: [] }), blind(base, { incidents: [fiveXx(`service:${svc}`)] })).status).toBe('fail')
    })

    it('makes all three unknown on one blind side, where they would pass', () => {
      const h = blind(base)
      expect(reconErrors(base, h)).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
      expect(reconDivergences(base, h)).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
      expect(reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head: h })).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
      expect(reconObservedBreaks({ baseExtracted: stat, headExtracted: stat, base, head: h })).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
    })

    it('an app that never had routes (plain node:http) still passes, own copy declared or not', () => {
      const plain = (s: ScratchSide, own: boolean): ScratchSide => ({ ...s, ownOtelNode: own, serverByService: { web: { server: 3, located: 0 } }, routedServices: [], knownServices: ['web'] })
      for (const own of [true, false]) {
        expect(reconErrors(plain(base, own), plain(base, own)).status).toBe('pass')
        expect(reconDivergences(plain(base, own), plain(base, own)).status).toBe('pass')
      }
      // Declared nothing: judged as before, routes or not.
      expect(reconErrors(blind(base, { ownOtelNode: false }), blind(base, { ownOtelNode: false })).status).toBe('pass')
    })

    it("a span service the graph can't match decides on whether the checkout has routes at all", () => {
      const ghost = (s: ScratchSide, routed: string[]): ScratchSide => blind(s, { serverByService: { ghost: { server: 2, located: 0 } }, routedServices: routed })
      expect(reconErrors(ghost(base, [svc]), ghost(base, [svc])).status).toBe('unknown')
      expect(reconErrors(ghost(base, []), ghost(base, [])).status).toBe('pass')
    })
  })

  it('with no production graph the break oracle passes with a coverage note', async () => {
    const head = await side(stat, await sinkText('failing', shop), shop)
    expect(reconObservedBreaks({ baseExtracted: stat, headExtracted: stat, base, head })).toMatchObject({
      status: 'pass',
      coverage: { note: 'no production graph: production edges not checked', empty: 'no-production-graph' },
    })
  })

  it('with several environments and none production the break oracle passes, flagged no-production-graph', async () => {
    const head = await side(stat, await sinkText('failing', shop), shop)
    const several = await production(stat, ['staging', 'preview'])
    expect(reconObservedBreaks({ production: several, baseExtracted: stat, headExtracted: stat, base, head })).toMatchObject({
      status: 'pass',
      coverage: { note: 'several environments and none is production: production edges not checked', empty: 'no-production-graph' },
    })
  })

  it('with a production graph that has no runtime edge the break oracle passes, flagged no-production-graph', async () => {
    const head = await side(stat, await sinkText('failing', shop), shop)
    expect(reconObservedBreaks({ production: stat, baseExtracted: stat, headExtracted: stat, base, head })).toMatchObject({
      status: 'pass',
      coverage: { note: 'no production edges in the production graph: production edges not checked', empty: 'no-production-graph' },
    })
  })

  it('names nodes and kinds in its detail, never a message', async () => {
    const head = await side(stat, await sinkText('failing', shop), shop)
    const all = JSON.stringify([reconErrors(base, head), reconDivergences(base, head), reconObservedBreaks({ production: prod, baseExtracted: stat, headExtracted: stat, base, head })])
    expect(all).not.toMatch(/postgresql call failed|connection to localhost|500 on GET|500 from/)
  })
})

// fixtures/otel-node-signin: one real request that calls a sign-in provider through its SDK, then a database.
// The capture's provider answered 401; each side below sets the status it needs.
describe("a provider's 5xx (recon-oracles.md section 3, neat#2670)", () => {
  const SIGNIN = path.join(__dirname, 'fixtures', 'otel-node-signin')
  let app: string
  let appStat: NeatGraph
  beforeAll(async () => {
    app = path.join(dir, 'signin')
    await fs.cp(path.join(SIGNIN, 'shop'), app, { recursive: true })
    appStat = await extract(app)
  })
  interface Wire { kind: number; attributes: { key: string; value: { stringValue?: string; intValue?: number } }[]; status: { code: number } }
  async function run(provider: number | 'not called', route = 200): Promise<ScratchSide> {
    const lines = (await fs.readFile(path.join(SIGNIN, 'healthy.otlp.ndjson'), 'utf8')).trim().split('\n')
    const text = lines.map((l) => {
      const body = JSON.parse(l.replaceAll('__SHOP__', app)) as { resourceSpans: { scopeSpans: { spans: Wire[] }[] }[] }
      for (const rs of body.resourceSpans) for (const ss of rs.scopeSpans) {
        const isProvider = (s: Wire) => s.attributes.some((a) => a.key === 'server.address' && a.value.stringValue === 'api.clerk.com')
        if (provider === 'not called') ss.spans = ss.spans.filter((s) => !isProvider(s))
        for (const s of ss.spans) {
          const code = isProvider(s) ? (provider as number) : s.kind === 2 ? route : undefined
          const status = s.attributes.find((a) => a.key === 'http.response.status_code')
          if (code === undefined || !status) continue
          status.value = { intValue: code }
          s.status = { code: code >= (s.kind === 2 ? 500 : 400) ? 2 : 0 }
        }
      }
      return JSON.stringify(body)
    }).join('\n') + '\n'
    return side(appStat, text, app)
  }

  it('fails both checks when the same call worked on base', async () => {
    const [base, head] = [await run(200), await run(503)]
    expect(head.incidents.some((e) => e.attributes?.['server.address'] === 'api.clerk.com' && e.httpStatusCode === 503)).toBe(true)
    expect(reconErrors(base, head).status).toBe('fail')
    expect(reconDivergences(base, head).status).toBe('fail')
  })

  it('is listed and never fails when base never made the call, or its own call failed', async () => {
    const head = await run(503)
    for (const base of [await run('not called'), await run(401)]) {
      const errors = reconErrors(base, head)
      expect(errors.status).toBe('pass')
      expect(errors.evidence).toMatchObject({ providerErrors: [expect.objectContaining({ affectedNode: 'file:shop:server.js', dependencyNode: 'frontier:api.clerk.com' })] })
      expect(errors.coverage?.note).toContain('1 provider 5xx on head, not seen working on base')
      const divergences = reconDivergences(base, head)
      expect(divergences.status).toBe('pass')
      expect((divergences.evidence as { listed: { type: string }[] }).listed.map((d) => d.type)).toContain('observed-failing')
    }
  })

  it('judges a refusal from the provider as before', async () => {
    const errors = reconErrors(await run('not called'), await run(401))
    expect(errors.status).toBe('fail')
    expect(errors.evidence).not.toHaveProperty('providerErrors')
  })

  it("still fails on the app's own 5xx that follows", async () => {
    const errors = reconErrors(await run('not called'), await run(503, 500))
    expect(errors.status).toBe('fail')
    const { newErrors, providerErrors } = errors.evidence as { newErrors: { affectedNode: string; dependencyNode?: string }[]; providerErrors: unknown[] }
    expect(newErrors.length > 0 && newErrors.every((e) => e.dependencyNode === undefined)).toBe(true)
    expect(providerErrors).toHaveLength(1)
  })
})
