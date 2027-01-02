import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, NodeType, Provenance, extractedEdgeId, fileId } from '@neat.is/types'
import type { AppAnswer, GateConditionProvider, GateProviderResult } from '../src/gate-providers.js'
import type { NeatGraph } from '../src/graph.js'
import { gateFromCheckouts } from '../src/pr-verdict.js'
import { pageAnswers } from '../src/sandbox/ui-run.js'

// A pass rests on an answer, and for a change to code on one that leads to it (sandbox-qa.md section 5, ADR-348).
let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-answers-'))
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

/**
 * page.ts imports lib.ts, which imports deep.ts. other.ts is another route's. alone.ts is used by nothing. server.ts
 * has a health check and imports both route files. `/twin` is declared in two files. ping.ts takes `ping` from
 * index.ts, which also hands on orders.ts and bills.ts. view.py imports a package that hands on its own model.
 */
const SOURCES: Record<string, string> = {
  'page.ts': "import { lib } from './lib'\nexport const page = () => lib()\n",
  'other.ts': "import { bill as b } from './index'\nexport const other = () => b\n",
  'lib.ts': "import { deep } from './deep'\nexport const lib = () => deep\n",
  'deep.ts': 'export const deep = 1\n',
  'alone.ts': 'export const alone = 1\n',
  'server.ts': "import { page } from './page'\nimport { other } from './other'\nexport const app = [page, other]\n",
  'twin-a.ts': 'export const a = 1\n',
  'twin-b.ts': 'export const b = 1\n',
  'ping.ts': "import { ping } from './index'\nexport const get = () => ping()\n",
  'whole.ts': "import * as db from './index'\nexport const get = () => db.orders()\n",
  'index.ts': "export * from './orders'\nexport { bill } from './bills'\nimport { kept } from './kept'\nexport { kept }\nexport const ping = () => 1\n",
  'orders.ts': 'export const orders = () => 1\n',
  'bills.ts': 'export const bill = 1\n',
  'kept.ts': 'export const kept = 1\n',
  'view.py': 'from models import A\n',
  'models/__init__.py': 'from .a import A\n',
  'models/a.py': 'A = 1\n',
}
const FILES = Object.keys(SOURCES)
// The graph's own edges, which decide for a language NEAT reads no names in.
const IMPORTS = [['view.py', 'models/__init__.py'], ['models/__init__.py', 'models/a.py']] as const
const ROUTES = [['GET', '/page', 'page.ts', 'svc'], ['GET', '/other/:id', 'other.ts', 'svc'], ['GET', '/health', 'server.ts', 'svc'], ['GET', '/ping', 'ping.ts', 'svc'], ['GET', '/whole', 'whole.ts', 'svc'], ['GET', '/py', 'view.py', 'svc'], ['GET', '/twin', 'twin-a.ts', 'svc'], ['ALL', '/twin', 'twin-b.ts', 'svc'], ['GET', '/both', 'twin-a.ts', 'svc'], ['GET', '/both', 'twin-b.ts', 'svc']] as const

function fill(graph: NeatGraph, dir: string, files: readonly string[]): void {
  graph.addNode('service:svc', { id: 'service:svc', type: NodeType.ServiceNode, name: 'svc', repoPath: '', language: 'javascript' } as never)
  for (const f of files) {
    const id = fileId('svc', f)
    graph.addNode(id, { id, type: NodeType.FileNode, name: f, service: 'svc', path: f } as never)
    graph.addEdgeWithKey(`c:${f}`, 'service:svc', id, { id: `c:${f}`, type: EdgeType.CONTAINS, source: 'service:svc', target: id, provenance: Provenance.EXTRACTED } as never)
  }
  for (const [a, b] of IMPORTS) {
    if (!files.includes(a) || !files.includes(b)) continue
    const key = extractedEdgeId(fileId('svc', a), fileId('svc', b), EdgeType.IMPORTS)
    graph.addEdgeWithKey(key, fileId('svc', a), fileId('svc', b), { id: key, type: EdgeType.IMPORTS, source: fileId('svc', a), target: fileId('svc', b), provenance: Provenance.EXTRACTED } as never)
  }
  for (const [method, pathTemplate, file, service] of ROUTES) {
    const id = `route:${service}:${method} ${pathTemplate} ${file}`
    graph.addNode(id, { id, type: NodeType.RouteNode, name: pathTemplate, service, method, pathTemplate, path: file, declaredBy: 'code' } as never)
  }
}

const check = (name: string, over: Partial<GateProviderResult>): GateConditionProvider => ({
  name, required: true, section: 'sandbox',
  run: async () => ({ name, status: 'pass', judged: true, detail: `${name} said so`, ...over }) as GateProviderResult,
})
const visit = (engine: 'chromium' | 'webkit', landed?: 'sign-in') => ({ platform: 'web' as const, engine, pages: [{ page: { kind: 'route' as const, template: '/page' }, outcome: 'loaded' as const, statusClass: '2xx' as const, consoleErrors: 0, captured: true, ...(landed ? { landed } : {}) }] })
const ok = (p: string, over: Partial<AppAnswer> = {}): AppAnswer => ({ ran: true, method: 'GET', path: p, ...over })

/** A run over a change to `changed`. `gone`: files head no longer has. */
async function run(providers: GateConditionProvider[], changed: readonly string[], gone: readonly string[] = []) {
  for (const side of ['base', 'head']) {
    for (const f of new Set([...FILES, ...changed])) {
      if (side === 'head' && gone.includes(f)) continue
      await fs.mkdir(path.dirname(path.join(root, side, f)), { recursive: true })
      await fs.writeFile(path.join(root, side, f), (SOURCES[f] ?? '') + (side === 'head' && changed.includes(f) ? (f.endsWith('.py') ? '# new\n' : '// new\n') : ''))
    }
    await fs.writeFile(path.join(root, side, 'package.json'), '{"name":"svc"}')
  }
  const verdict = await gateFromCheckouts({
    baseDir: path.join(root, 'base'), headDir: path.join(root, 'head'), gate: { tests: 'none' }, providers,
    deps: {
      extract: async (graph: NeatGraph, dir: string) => {
        fill(graph, dir, path.basename(dir) === 'head' ? FILES.filter((f) => !gone.includes(f)) : FILES)
        return { nodesAdded: 0, edgesAdded: 0, errors: [] } as never
      },
      scanDiff: async () => null,
    },
  })
  return verdict.conditions.find((c) => c.name === 'routes')!
}

describe('a pass rests on an answer', () => {
  it.each<[string, GateConditionProvider[]]>([
    ['no check got an answer', [check('routes', {})]],
    ['only the traces passed', [check('routes', {}), check('recon-errors', {})]],
    ['routes had nothing to check', [check('routes', { judged: undefined, coverage: { note: 'n', empty: 'nothing-to-check' } } as never)]],
  ])('is unknown when %s, whatever changed', async (_name, providers) => {
    for (const changed of [['README.md'], ['page.ts']]) {
      const r = await run(providers, changed)
      expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
      expect(r.detail).toContain('NEAT got no answer from the running app')
      expect(r.coverage?.empty).toBeUndefined()
    }
  })

  it('passes on any answer when the change touches no code', async () => {
    for (const changed of ['README.md', 'page.test.ts', 'tests/seed.ts', 'types.d.ts', 'next.config.js']) {
      expect((await run([check('routes', { answers: [ok('/page', { ran: false })] })], [changed])).status, changed).toBe('pass')
    }
  })

  it('leaves a check that blocks as it is', async () => {
    const r = await run([check('routes', {}), check('steps', { status: 'unknown', reason: 'build-failed', judged: undefined } as never)], ['page.ts'])
    expect(r).toMatchObject({ status: 'pass', detail: 'routes said so' })
  })
})

describe('a change to code needs an answer that leads to it', () => {
  it.each<[string, string, AppAnswer]>([
    ["the route's own file", 'page.ts', ok('/page')],
    ['a file it imports through another', 'deep.ts', ok('/page')],
    ['a request that fills a parameter', 'other.ts', ok('/other/7')],
    ['one that takes the name from a file handing it on', 'bills.ts', ok('/other/7')],
    ['one that takes it from a whole module', 'orders.ts', ok('/whole')],
    ['one using a name the handing file declares', 'index.ts', ok('/ping')],
    ['a Python file that imports it', 'models/__init__.py', ok('/py')],
    ['a service the check named', 'lib.ts', ok('/page', { services: ['svc'] })],
  ])('passes when an answer came from %s', async (_name, changed, answer) => {
    expect((await run([check('routes', { answers: [answer] })], [changed])).status).toBe('pass')
  })

  it.each<[string, string, AppAnswer]>([
    ['the route that answered is another one', 'other.ts', ok('/page')],
    ['only the health check of the file that starts the app answered', 'page.ts', ok('/health')],
    ['the same, for a file the route uses', 'deep.ts', ok('/health')],
    ["it is behind an `export *` the route's file takes another name from", 'orders.ts', ok('/ping')],
    ['it is behind a named re-export of another name', 'bills.ts', ok('/ping')],
    ['it is imported only to be handed on', 'kept.ts', ok('/ping')],
    ['it is behind another member of a whole module', 'bills.ts', ok('/whole')],
    ['it is behind a Python package that hands it on', 'models/a.py', ok('/py')],
    ['the app answers that route as it answers any address', 'page.ts', ok('/page', { ran: false, anyAddress: true })],
    ['two files declare what answered', 'twin-a.ts', ok('/both')],
    ['a handler of every method stood behind another', 'twin-b.ts', ok('/twin')],
    ['the changed file is used by nothing', 'alone.ts', ok('/page')],
    ['the graph has no such file', 'web/view.jsx', ok('/page')],
    ['the app refused, or sent the call elsewhere', 'page.ts', ok('/page', { ran: false })],
    ['it was asked with another method', 'page.ts', ok('/page', { method: 'POST' })],
    ['the answer came from another service', 'page.ts', ok('/page', { services: ['web'] })],
    ['no route stands behind the answer', 'page.ts', { ran: true }],
  ])('is unknown when %s, and names the changed file', async (_name, changed, answer) => {
    const r = await run([check('routes', { answers: [answer] })], [changed])
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(r.detail).toContain(`nothing that answered leads to the changed code, by file (${changed})`)
  })

  it('takes an answer from any check: a page, a step or a case', async () => {
    expect((await run([check('routes', {}), check('cases', { answers: [ok('/page')] })], ['deep.ts'])).status).toBe('pass')
  })

  it("doesn't take a step's answer from a route a catch-all may have answered", async () => {
    const step = check('steps', { answers: [ok('/page')] })
    expect((await run([check('routes', {}), step], ['page.ts'])).status).toBe('pass')
    const r = await run([check('routes', { answers: [ok('/page', { ran: false, anyAddress: true })] }), step], ['page.ts'])
    expect(r.status).toBe('unknown')
    expect(r.detail).toContain('The app answers GET /page as it answers any address')
  })

  // `sameOnBase` starts base's app, so it's asked only when the answer hangs on it.
  it.each<[string, AppAnswer[], boolean, string, number]>([
    ['passes when base gave the same kind of content', [ok('/page', { askBase: true })], true, 'pass', 1],
    ["is unknown when base didn't", [ok('/page', { askBase: true })], false, 'unknown', 1],
    ['asks nothing when another answer reaches the change', [ok('/page', { askBase: true }), ok('/ping')], false, 'pass', 0],
    ["asks nothing when it wouldn't reach the change either", [ok('/other/1', { askBase: true })], true, 'unknown', 0],
  ])('an answer that may be an error page %s', async (_name, answers, same, status, times) => {
    let asked = 0
    const sameOnBase = async (list: readonly AppAnswer[]) => (asked++, new Set(same ? list : []))
    const changed = status === 'pass' && times === 0 ? 'index.ts' : 'page.ts'
    // No other check's answer from that route settles it.
    const r = await run([check('routes', { answers, sameOnBase }), check('ui', { answers: answers.filter((a) => a.askBase).map((a) => ok(a.path!)) })], [changed])
    expect([r.status, asked]).toEqual([status, times])
    expect(r.detail.includes('may be an error page')).toBe(status === 'unknown' && times === 1)
  })

  it('is unknown when base could not be asked at all', async () => {
    const broken = async (): Promise<never> => Promise.reject(new Error('no base'))
    for (const sameOnBase of [broken, undefined]) expect((await run([check('routes', { answers: [ok('/page', { askBase: true })], sameOnBase })], ['page.ts'])).status).toBe('unknown')
  })

  // The page's own 200 is what `routes` saw before its script sent the visitor away.
  it.each<[string, Parameters<typeof pageAnswers>[0]]>([
    ['a judged page', { side: { runs: [visit('chromium', 'sign-in')] } }],
    ['a judged page in one browser of two', { side: { runs: [visit('chromium'), visit('webkit', 'sign-in')] } }],
    ['a reported page', { side: { runs: [] }, declared: { pages: [], outcomes: new Map([['/page', 'sign-in']]) } }],
  ])('never passes on %s that bounces off sign-in, whatever else answered there', async (_name, head) => {
    const providers = [check('routes', { answers: [ok('/page')] }), check('steps', { answers: [ok('/page')] }), check('ui', { answers: pageAnswers(head) })]
    const r = await run(providers, ['page.ts'])
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(r.detail).toContain('/page goes to sign-in')
    expect((await run([...providers.slice(0, 2), check('ui', { answers: pageAnswers({ side: { runs: [visit('chromium')] } }) })], ['page.ts'])).status).toBe('pass')
  })

  it("keeps another page's answer when the start page goes to sign-in", async () => {
    const [start] = [visit('chromium', 'sign-in')]
    const ui = check('ui', { answers: pageAnswers({ side: { runs: [{ ...start, pages: [{ ...start.pages[0]!, page: { kind: 'route', template: '/health' } }] }] } }) })
    expect((await run([check('routes', { answers: [ok('/health'), ok('/page')] }), ui], ['page.ts'])).status).toBe('pass')
  })

  it('reads what a deleted file led to from base', async () => {
    expect((await run([check('routes', { answers: [ok('/page')] })], [], ['deep.ts'])).status).toBe('pass')
    expect((await run([check('routes', { answers: [ok('/other/1')] })], [], ['deep.ts'])).status).toBe('unknown')
  })

  it('says what it saw of a worker: it stayed up, and nothing reaches the change', async () => {
    const up = check('routes', { answers: [{ ran: false, stayedUp: true }] })
    const r = await run([up], ['alone.ts'])
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(r.detail).toContain('the app started and stayed up, and nothing NEAT can call reaches this change (alone.ts)')
    expect((await run([up], ['README.md'])).status).toBe('pass')
  })

  it('passes and names the changed files nothing reached', async () => {
    const writes = "1 write wasn't tested"
    const r = await run([check('routes', { answers: [ok('/page')], coverage: { note: writes, untested: writes } } as never)], ['deep.ts', 'alone.ts'])
    expect(r.status).toBe('pass')
    expect(r.coverage?.untested).toBe(`${writes}; 1 changed file wasn't reached (by file): alone.ts`)
    expect(r.coverage!.note.startsWith(r.coverage!.untested!)).toBe(true)
    const long = Array.from({ length: 9 }, (_, i) => `a-rather-long-directory-name/file-number-${i}.ts`)
    const many = await run([check('routes', { answers: [ok('/page')] })], ['deep.ts', ...long])
    expect(many.coverage?.untested).toBe("9 changed files weren't reached (by file)")
  })
})
