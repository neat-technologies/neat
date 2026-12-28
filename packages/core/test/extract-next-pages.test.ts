import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, NodeType, Provenance, extractedEdgeId, routeId, serviceId, type GraphEdge, type GraphNode, type RouteNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { nextPageFiles } from '../src/extract/next-pages.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { findRouteNodeByRequestPath } from '../src/ingest/route.js'
import { evaluateAllPolicies } from '../src/policy.js'
import { isJudgedRoute, serviceRoutesOf } from '../src/spec-divergences.js'
import { classifyChange } from '../src/watch.js'
import { leanGraph, newTables } from '../src/formal/encode.js'

// Next.js pages as routes (static-extraction.md, "Next.js pages", neat#2452), and the readers of API
// routes that leave them alone.

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

async function checkout(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-next-pages-'))
  dirs.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text)
  }
  return dir
}

async function extracted(files: Record<string, string>, into: NeatGraph = makeGraph()): Promise<NeatGraph> {
  await extractFromDirectory(into, await checkout(files), { source: 'test', announce: false } as never)
  return into
}

const routes = (g: NeatGraph): RouteNode[] => {
  const out: RouteNode[] = []
  g.forEachNode((_id, a) => {
    if (a.type === NodeType.RouteNode) out.push(a as RouteNode)
  })
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

const PAGE = "import x from 'x'\n\nexport default function Page() { return null }\n"
const manifest = (name: string, deps: Record<string, string> = { next: '15.0.0' }) => JSON.stringify({ name, dependencies: deps })
// The shape in the issue: a pnpm workspace whose web app has pages and one route handler.
const WORKSPACE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'mono', private: true, scripts: { start: 'pnpm --filter web start' } }),
  'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
  'apps/web/package.json': manifest('web'),
  'apps/web/app/layout.tsx': 'export default function L({ children }) { return children }\n',
  'apps/web/app/page.tsx': PAGE,
  'apps/web/app/about/page.tsx': PAGE,
  'apps/web/app/orders/[id]/page.tsx': PAGE,
  'apps/web/app/account/page.tsx': PAGE,
  'apps/web/app/(marketing)/pricing/page.tsx': PAGE,
  'apps/web/app/api/ping/route.ts': 'export async function GET() { return Response.json({ ok: true }) }\n',
}

describe('which files are pages, and their URLs', () => {
  const templates = (...files: string[]) => nextPageFiles(files).map((p) => p.pathTemplate).sort()

  it('maps App Router segments', () => {
    expect(templates('app/page.tsx', 'app/about/page.jsx', 'app/(shop)/cart/page.ts', 'app/notes/page.mdx', 'app/old/page.js')).toEqual(['/', '/about', '/cart', '/notes', '/old'])
    expect(templates('app/orders/[id]/page.tsx', 'app/docs/[...slug]/page.tsx', 'app/help/[[...slug]]/page.tsx')).toEqual(['/docs/:slug', '/help/:slug', '/orders/:id'])
    expect(templates('src/app/page.tsx', 'src/app/x/page.tsx')).toEqual(['/', '/x'])
    // A segment named `app` inside the app is part of the URL.
    expect(templates('app/app/page.tsx')).toEqual(['/app'])
  })

  it('leaves out private folders, intercepting routes and files not named page', () => {
    expect(templates('app/_lib/page.tsx', 'app/x/_y/page.tsx', 'app/feed/(.)photo/page.tsx', 'app/feed/(..)(..)photo/page.tsx', 'app/(...)photo/page.tsx', 'app/x/pages.tsx', 'app/x/layout.tsx')).toEqual([])
    expect(templates('app/%5Fshown/page.tsx')).toEqual(['/_shown'])
  })

  it('drops a slot from the URL, and the page outside any slot owns it', () => {
    expect(nextPageFiles(['app/dash/@team/page.tsx', 'app/dash/page.tsx', 'app/dash/@team/members/page.tsx'])).toEqual([
      { pathTemplate: '/dash', file: 'app/dash/page.tsx' },
      { pathTemplate: '/dash/members', file: 'app/dash/@team/members/page.tsx' },
    ])
  })

  it('maps the pages router, without its API and special files', () => {
    expect(templates('pages/index.tsx', 'pages/blog/index.tsx', 'pages/blog/[slug].tsx', 'pages/faq.mdx', 'pages/api/x.ts', 'pages/api.ts', 'pages/_app.tsx', 'pages/_document.tsx', 'pages/_error.tsx', 'pages/404.tsx', 'pages/500.tsx', 'pages/env.d.ts')).toEqual(['/', '/blog', '/blog/:slug', '/faq'])
    expect(templates('src/pages/a.tsx')).toEqual(['/a'])
  })

  it('reads only a Next root, and src/ only when the root has none beside it', () => {
    expect(templates('components/app/page.tsx', 'lib/pages/thing.ts')).toEqual([])
    expect(templates('site/next.config.mjs', 'site/app/page.tsx', 'site/app/a/page.tsx')).toEqual(['/', '/a'])
    expect(templates('app/page.tsx', 'src/app/ignored/page.tsx')).toEqual(['/'])
  })
})

describe('extraction', () => {
  it("adds every page of a workspace's Next app as a GET route marked page", async () => {
    const g = await extracted(WORKSPACE)
    expect(routes(g).map((r) => [r.id, r.page ?? false])).toEqual([
      ['route:web:GET /', true],
      ['route:web:GET /about', true],
      ['route:web:GET /account', true],
      ['route:web:GET /api/ping', false],
      ['route:web:GET /orders/:id', true],
      ['route:web:GET /pricing', true],
    ])
    const about = g.getNodeAttributes('route:web:GET /about') as RouteNode
    expect(about).toMatchObject({ path: 'app/about/page.tsx', line: 3, framework: 'next', discoveredVia: 'static' })
    const edge = g.getEdgeAttributes(extractedEdgeId(serviceId('web'), about.id, EdgeType.CONTAINS)) as GraphEdge
    expect(edge).toMatchObject({ provenance: Provenance.EXTRACTED, evidence: { file: 'app/about/page.tsx', line: 3 } })
  })

  it('reads no page without the next dependency, nor under a test path', async () => {
    const g = await extracted({ 'package.json': manifest('site', { express: '4' }), 'app/page.tsx': PAGE })
    expect(routes(g)).toEqual([])
    const t = await extracted({ 'package.json': manifest('site'), 'app/page.tsx': PAGE, 'app/__tests__/page.tsx': PAGE })
    expect(routes(t).map((r) => r.pathTemplate)).toEqual(['/'])
  })

  it('lets a route handler keep a path a page also claims, whichever was there first', async () => {
    const both = { 'package.json': manifest('site'), 'app/x/page.tsx': PAGE, 'app/x/route.ts': 'export function GET() {}\n', 'app/y/page.tsx': PAGE, 'app/y/route.ts': 'export function POST() {}\n' }
    const g = await extracted(both)
    expect(routes(g).map((r) => [r.id, r.page ?? false, r.path])).toEqual([
      ['route:site:GET /x', false, 'app/x/route.ts'],
      ['route:site:GET /y', true, 'app/y/page.tsx'],
      ['route:site:POST /y', false, 'app/y/route.ts'],
    ])
    // A stored graph where /x was a page, read again after it became a handler.
    const stored = await extracted({ 'package.json': manifest('site'), 'app/x/page.tsx': PAGE })
    expect((stored.getNodeAttributes('route:site:GET /x') as RouteNode).page).toBe(true)
    await extracted(both, stored)
    const x = stored.getNodeAttributes('route:site:GET /x') as RouteNode
    expect([x.page, x.path]).toEqual([undefined, 'app/x/route.ts'])
  })

  it('lands on the node a production span already minted, and marks it', async () => {
    const g = makeGraph()
    const id = routeId('web', 'GET', '/about')
    g.addNode(id, { id, type: NodeType.RouteNode, name: 'GET /about', service: 'web', method: 'GET', pathTemplate: '/about', discoveredVia: 'otel' } as GraphNode)
    await extracted(WORKSPACE, g)
    expect(g.getNodeAttributes(id)).toMatchObject({ discoveredVia: 'merged', page: true, path: 'app/about/page.tsx' })
  })

  it('adds nothing the second time', async () => {
    const g = await extracted(WORKSPACE)
    const before = [g.order, g.size]
    await extracted(WORKSPACE, g)
    expect([g.order, g.size]).toEqual(before)
  })

  it('re-reads routes when an .mdx page is edited', () => {
    expect([...classifyChange('app/notes/page.mdx')]).toEqual(['routes'])
  })
})

describe('readers of API routes leave pages alone', () => {
  it('never lets a page make a request path ambiguous, and never sends a call from another service to one', async () => {
    const g = await extracted({
      'package.json': manifest('web'),
      'app/[slug]/page.tsx': PAGE,
      'app/about/page.tsx': PAGE,
      'app/ping/route.ts': 'export function GET() {}\n',
    })
    expect(findRouteNodeByRequestPath(g, 'web', 'GET', '/ping')).toBe('route:web:GET /ping')
    expect(findRouteNodeByRequestPath(g, 'web', 'GET', '/other')).toBe('route:web:GET /:slug')
    expect(findRouteNodeByRequestPath(g, 'web', 'GET', '/other', { pages: false })).toBeUndefined()
    // Two pages match: nothing is guessed, as for routes.
    expect(findRouteNodeByRequestPath(g, 'web', 'GET', '/about')).toBeUndefined()
  })

  it('gives no client call an edge to a page', async () => {
    const g = await extracted({
      ...WORKSPACE,
      'apps/caller/package.json': manifest('caller', {}),
      'apps/caller/index.js': "fetch('http://web/about')\nfetch('http://web/api/ping')\n",
    })
    const targets = new Set<string>()
    g.forEachEdge((_e, a) => {
      const e = a as GraphEdge
      if (e.type === EdgeType.CALLS && e.target.startsWith('route:')) targets.add(e.target)
    })
    expect([...targets]).toEqual(['route:web:GET /api/ping'])
  })

  it('holds a policy about routes to the same nodes as before, in the evaluator and the proof', async () => {
    const g = await extracted(WORKSPACE)
    const policy = { id: 'owned', name: 'routes have owners', severity: 'error', rule: { type: 'ownership', nodeType: 'RouteNode', field: 'owner' } }
    const violations = evaluateAllPolicies(g, [policy] as never, { now: () => 0 } as never)
    expect(violations.map((v) => v.subject.nodeId)).toEqual(['route:web:GET /api/ping'])
    const t = newTables()
    leanGraph(t, g)
    expect(t.types.names).toContain('RouteNode')
    expect(t.types.names).toContain('RouteNode:page')
  })

  it('never judges a page against an OpenAPI spec, observed or not', async () => {
    const g = await extracted(WORKSPACE)
    const judged = serviceRoutesOf(g, 'web').map((r) => ({ ...r, observed: [{} as GraphEdge] })).filter(isJudgedRoute)
    expect(judged.map((r) => r.id)).toEqual(['route:web:GET /api/ping'])
  })
})
