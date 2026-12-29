import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, NodeType, Provenance } from '@neat.is/types'
import { MARKER } from '@neat.is/action/src/graph.mjs'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph, resetGraph, getGraph, type NeatGraph } from '../src/graph.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { buildApi } from '../src/api.js'
import { createServer, type Server } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { cloneHttp } from '../src/connectors/clone-http.js'
import { defaultCloneCommit } from '../src/connectors/hosted-repos.js'
import {
  changedPathsBetween,
  cloneFailureOf,
  createPrVerdictRunner,
  prVerdictTimeoutFromEnv,
  DEFAULT_PR_VERDICT_TIMEOUT_MS,
  parsePrVerdictRequest,
  PrVerdictError,
  type PrVerdictRequest,
} from '../src/pr-verdict.js'

// ADR-235 — the PR verdict computed in the daemon. A pull request's base and
// head are cloned, each extracted into a scratch graph, diffed with the Action's
// own code, and the OBSERVED half read from the project's live graph; the route
// returns the comment the Action would post.

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const request = (over: Partial<PrVerdictRequest> = {}): PrVerdictRequest => ({
  owner: 'acme',
  name: 'shop',
  baseSha: BASE,
  headSha: HEAD,
  cloneUrl: 'https://x-access-token:ghs_secret123@github.com/acme/shop.git',
  ...over,
})

const dirs: string[] = []
afterEach(async () => {
  resetGraph()
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

async function tmp(prefix: string): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
  dirs.push(d)
  return d
}

const pkg = JSON.stringify({ name: 'shop-api', version: '1.0.0', dependencies: { express: '^4', pg: '^8' } })
const BASE_TREE: Record<string, string> = {
  'package.json': pkg,
  'src/index.js':
    "const express=require('express');const db=require('./db');const app=express();" +
    "app.get('/orders',async(q,r)=>r.json(await db.orders()));app.get('/health',(q,r)=>r.send('ok'));app.listen(3000)",
  'src/db.js':
    "const {Pool}=require('pg');const p=new Pool({host:'db.internal',database:'shop'});exports.orders=()=>p.query('select * from orders')",
}
// The PR: drops the /orders route and the db module.
const HEAD_TREE: Record<string, string> = {
  'package.json': pkg,
  'src/index.js':
    "const express=require('express');const app=express();app.get('/health',(q,r)=>r.send('ok'));app.listen(3000)",
}

async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [f, c] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true })
    await fs.writeFile(path.join(dir, f), c)
  }
}

/** A clone that lays down the fixture for whichever commit was asked for, and records what it was given. */
function fixtureClone(log: Array<{ url: string; sha: string }> = []) {
  return async (url: string, sha: string, dest: string): Promise<void> => {
    log.push({ url, sha })
    await write(dest, sha === BASE ? BASE_TREE : HEAD_TREE)
  }
}

/** The project as production sees it: the base extracted, and real traffic into GET /orders. */
async function liveGraph(): Promise<NeatGraph> {
  const g = makeGraph()
  const dir = await tmp('neat-pr-live-')
  await write(dir, BASE_TREE)
  await extractFromDirectory(g, dir)
  g.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web', language: 'javascript' })
  g.addEdgeWithKey('CALLS:observed:web->orders', 'service:web', 'route:shop-api:GET /orders', {
    id: 'CALLS:observed:web->orders',
    source: 'service:web',
    target: 'route:shop-api:GET /orders',
    type: EdgeType.CALLS,
    provenance: Provenance.OBSERVED,
    callCount: 1200,
    lastObserved: new Date().toISOString(),
  })
  return g
}

describe('createPrVerdictRunner', () => {
  it('renders the Action’s verdict, with the removed route flagged as an observed break', async () => {
    const live = await liveGraph()
    const before = JSON.stringify(live.export())
    const clones: Array<{ url: string; sha: string }> = []
    const tmpRoot = await tmp('neat-pr-root-')
    const run = createPrVerdictRunner({ cloneCommit: fixtureClone(clones), tmpRoot })

    const v = await run(request({ changedFiles: ['src/index.js', 'src/db.js'] }), { liveGraph: live })

    expect(v.marker).toBe(MARKER)
    // The Action's marker is returned but kept out of the body, so the Action can't mistake a hosted
    // comment for its own on a repo that runs both.
    expect(v.body).not.toContain(MARKER)
    expect(v.body).toMatch(/^\S/)
    expect(v.body).toContain('GET /orders')
    expect(v.body).toContain('🔴')
    expect(v.observedBreaks).toBeGreaterThanOrEqual(1)
    // Changed files are matched against head's FileNodes: db.js is deleted, so only index.js counts.
    expect(v.changedFiles).toBe(1)
    expect(v.base).toMatchObject({ sha: BASE })
    expect(v.head).toMatchObject({ sha: HEAD })
    expect(v.base.nodes).toBeGreaterThan(v.head.nodes)

    // Both commits, by SHA, from the URL given.
    expect(clones.map((c) => c.sha)).toEqual([BASE, HEAD])
    expect(clones.every((c) => c.url === request().cloneUrl)).toBe(true)
    // The live graph was only read.
    expect(JSON.stringify(live.export())).toBe(before)
    // Nothing left on disk.
    expect(await fs.readdir(tmpRoot)).toEqual([])
  })

  it('says nothing is at risk when the PR touches nothing production runs', async () => {
    const live = await liveGraph()
    // Head identical to base apart from a comment: no node added or removed.
    const run = createPrVerdictRunner({
      cloneCommit: async (_u, sha, dest) =>
        write(dest, sha === BASE ? BASE_TREE : { ...BASE_TREE, 'README.md': '# shop' }),
    })
    const v = await run(request(), { liveGraph: live })
    expect(v.observedBreaks).toBe(0)
    expect(v.body).not.toContain('🔴')
  })

  // neat-infra#527: the comment is green only when the evidence line counted production traffic in scope.
  it('says static-only, never all clear, when no production traffic is in the PR’s scope', async () => {
    const run = createPrVerdictRunner({
      cloneCommit: async (_u, sha, dest) =>
        write(dest, sha === BASE ? BASE_TREE : { ...BASE_TREE, 'README.md': '# shop' }),
    })
    // The same project with no runtime layer at all.
    const quiet = makeGraph()
    const dir = await tmp('neat-pr-quiet-')
    await write(dir, BASE_TREE)
    await extractFromDirectory(quiet, dir)
    const v = await run(request(), { liveGraph: quiet })
    expect(v.gate?.evidence).toMatchObject({ productionEdges: 0, staticOnly: true })
    expect(v.body).toContain('NEAT: static-only check')
    expect(v.body).toContain('No production traffic reaches what this PR touches')
    expect(v.body).not.toMatch(/all clear|✅/i)
  })

  it('prints the count the gate carries when production traffic is in scope, and names another environment', async () => {
    const live = await liveGraph()
    const shop = live.findNode((_id, a) => a.type === NodeType.ServiceNode && a.name === 'shop-api')!
    const observed = (id: string, env?: string) =>
      live.addEdgeWithKey(id, 'service:web', shop, {
        id,
        source: 'service:web',
        target: shop,
        type: EdgeType.CALLS,
        provenance: Provenance.OBSERVED,
        callCount: 40,
        lastObserved: new Date().toISOString(),
        ...(env ? { env } : {}),
      })
    observed('CALLS:observed:web->shop:staging', 'staging')
    const run = createPrVerdictRunner({
      cloneCommit: async (_u, sha, dest) =>
        write(dest, sha === BASE ? BASE_TREE : { ...BASE_TREE, 'src/index.js': BASE_TREE['src/index.js'] + '\n// tidy' }),
    })
    const v = await run(request({ changedFiles: ['src/index.js'] }), { liveGraph: live, productionEnv: 'staging' })
    const n = v.gate!.evidence!.productionEdges
    expect(n).toBeGreaterThan(0)
    expect(v.body).toContain('NEAT: all clear')
    expect(v.body).toContain(`Checked against ${n} observed edge${n === 1 ? '' : 's'} in this PR's scope in production.`)

    // The same traffic on a project whose production environment isn't among them: no environment
    // resolves, the gate says why its line is absent, and the comment says that instead of all clear.
    const other = await run(request({ changedFiles: ['src/index.js'] }), { liveGraph: live, productionEnv: 'live' })
    expect(other.gate?.evidence).toBeUndefined()
    expect(other.gate?.evidenceAbsent).toBe('environment-required')
    expect(other.body).toContain('NEAT: production evidence unknown')
    expect(other.body).toContain('several environments and none is named production')
    expect(other.body).not.toMatch(/all clear|✅|Static-only check\./i)
  })

  it('reads staging-only traffic as static-only, with the staging count shown for information', async () => {
    // A project with no production traffic: its only runtime evidence is staging, so the line
    // counts staging (evidence-line.md §3), and the comment must not call that an all clear.
    const staged = makeGraph()
    const dir = await tmp('neat-pr-staged-')
    await write(dir, BASE_TREE)
    await extractFromDirectory(staged, dir)
    const shop = staged.findNode((_id, a) => a.type === NodeType.ServiceNode && a.name === 'shop-api')!
    if (!staged.hasNode('service:web')) staged.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web' } as never)
    staged.addEdgeWithKey('CALLS:observed:web->shop:staging', 'service:web', shop, {
      id: 'CALLS:observed:web->shop:staging',
      source: 'service:web',
      target: shop,
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      callCount: 40,
      lastObserved: new Date().toISOString(),
      env: 'staging',
    })
    const run = createPrVerdictRunner({
      cloneCommit: async (_u, sha, dest) =>
        write(dest, sha === BASE ? BASE_TREE : { ...BASE_TREE, 'src/index.js': BASE_TREE['src/index.js'] + '\n// tidy' }),
    })
    const v = await run(request({ changedFiles: ['src/index.js'] }), { liveGraph: staged })
    expect(v.gate?.evidence).toMatchObject({ env: 'staging', production: false, staticOnly: false })
    const n = v.gate!.evidence!.productionEdges
    expect(n).toBeGreaterThan(0)
    expect(v.body).toContain('NEAT: static-only check')
    expect(v.body).toContain(`NEAT counted ${n} observed edge${n === 1 ? '' : 's'} in this PR's scope in the \`staging\` environment, shown for information only`)
    expect(v.body).not.toMatch(/all clear|✅/i)
  })

  it('falls back to comparing the two trees when no changed-files list is sent', async () => {
    const run = createPrVerdictRunner({ cloneCommit: fixtureClone() })
    const v = await run(request(), { liveGraph: await liveGraph() })
    // index.js changed and is still in head; db.js is gone, so it maps to no head FileNode.
    expect(v.changedFiles).toBe(1)
  })

  it('returns the schema issues on a bad body', () => {
    const err = (() => {
      try {
        parsePrVerdictRequest({ ...request(), baseSha: 'abc' })
      } catch (e) {
        return e as PrVerdictError
      }
    })()!
    expect(err.status).toBe(400)
    expect(JSON.stringify(err.details)).toContain('baseSha')
  })

  it('refuses a second verdict while one is running', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const run = createPrVerdictRunner({
      cloneCommit: async (u, sha, dest) => {
        await gate
        await fixtureClone()(u, sha, dest)
      },
    })
    const live = await liveGraph()
    const first = run(request(), { liveGraph: live })
    const second = await run(request(), { liveGraph: live }).catch((e) => e)
    expect(second).toBeInstanceOf(PrVerdictError)
    expect((second as PrVerdictError).status).toBe(429)
    release()
    await expect(first).resolves.toMatchObject({ marker: MARKER })
    // And it frees up afterwards.
    await expect(run(request(), { liveGraph: live })).resolves.toMatchObject({ marker: MARKER })
  })

  it('answers 504 when a clone stalls, then frees itself and removes the checkouts', async () => {
    // A fetch that never returns — the case that used to hold the runner busy until restart.
    const tmpRoot = await tmp('neat-pr-root-')
    const run = createPrVerdictRunner({
      timeoutMs: 100,
      tmpRoot,
      cloneCommit: () => new Promise<void>(() => {}),
    })
    const live = await liveGraph()
    const err = (await run(request(), { liveGraph: live }).catch((e) => e)) as PrVerdictError
    expect(err.status).toBe(504)
    // The work stopped at the same deadline: no checkout left, and the next request is served, not refused.
    await expect.poll(async () => (await fs.readdir(tmpRoot)).length, { timeout: 5_000 }).toBe(0)
    const next = (await run(request(), { liveGraph: live }).catch((e) => e)) as PrVerdictError
    expect(next.status).toBe(504)
  })

  it('keeps a nameless root package the same service on both sides', async () => {
    // An app whose package.json has no name (#1557) is named after its directory.
    const app = JSON.stringify({ private: true, scripts: { start: 'node index.js' }, dependencies: { express: '^4' } })
    const services: string[][] = []
    const run = createPrVerdictRunner({
      cloneCommit: async (_u, sha, dest) =>
        write(dest, { 'package.json': app, 'index.js': sha === BASE ? "require('express')().listen(3000)\n" : "require('express')().listen(3001)\n" }),
      extract: (async (g: NeatGraph, dir: string, opts?: Record<string, unknown>) => {
        const r = await extractFromDirectory(g, dir, opts)
        services.push(g.nodes().filter((n) => n.startsWith('service:')))
        return r
      }) as never,
    })
    await run(request(), { liveGraph: await liveGraph() })
    expect(services).toEqual([['service:shop'], ['service:shop']])
  })

  it('extracts quietly, under the repo as its source', async () => {
    const calls: Array<Record<string, unknown> | undefined> = []
    const run = createPrVerdictRunner({
      cloneCommit: fixtureClone(),
      extract: (async (g: NeatGraph, dir: string, opts?: Record<string, unknown>) => {
        calls.push(opts)
        return extractFromDirectory(g, dir, opts)
      }) as never,
    })
    await run(request(), { liveGraph: await liveGraph() })
    expect(calls).toEqual([
      { source: 'acme/shop', announce: false },
      { source: 'acme/shop', announce: false },
    ])
  })

  it('names the stage that failed and never echoes the token', async () => {
    const run = createPrVerdictRunner({
      cloneCommit: async (url, sha) => {
        if (sha === HEAD) throw new Error(`could not fetch ${url}`)
      },
    })
    const err = (await run(request(), { liveGraph: makeGraph() }).catch((e) => e)) as PrVerdictError
    expect(err.status).toBe(422)
    expect(err.stage).toBe('clone-head')
    expect(err.message).not.toContain('ghs_secret123')
    expect(err.message).toContain('x-access-token:***@')
  })

  it('says why a clone failed beside the unchanged text, and only for a clone (neat#2486)', async () => {
    const failing = (thrown: unknown) =>
      createPrVerdictRunner({
        cloneCommit: async () => {
          throw thrown
        },
      })
    const err = (await failing(new Error('Request timed out'))(request(), { liveGraph: makeGraph() }).catch((e) => e)) as PrVerdictError
    expect(err).toMatchObject({ status: 422, stage: 'clone-base', cloneFailure: 'timeout', message: 'clone-base failed: Request timed out' })
    const refused = Object.assign(new Error('HTTP Error: 401 Unauthorized'), { code: 'HttpError', data: { statusCode: 401 } })
    expect(((await failing(refused)(request(), { liveGraph: makeGraph() }).catch((e) => e)) as PrVerdictError).cloneFailure).toBe('no-access')
    // An extraction that fails is not a clone, so it carries no reason.
    const extracting = createPrVerdictRunner({ cloneCommit: async () => {}, extract: async () => { throw new Error('boom') } })
    const ex = (await extracting(request(), { liveGraph: makeGraph() }).catch((e) => e)) as PrVerdictError
    expect(ex).toMatchObject({ status: 422, stage: 'extract-base' })
    expect(ex.cloneFailure).toBeUndefined()
  })
})

describe('cloneFailureOf (neat#2486)', () => {
  const http = (statusCode: number) => Object.assign(new Error(`HTTP Error: ${statusCode}`), { code: 'HttpError', data: { statusCode } })
  const coded = (code: string, message = code) => Object.assign(new Error(message), { code })
  it.each([
    // The shapes isomorphic-git and Node give, as captured against GitHub and local servers.
    ['Request timed out', new Error('Request timed out'), 'timeout'],
    ['the clone ceiling', new Error('clone timed out after 300000ms'), 'timeout'],
    ['ETIMEDOUT', coded('ETIMEDOUT', 'connect ETIMEDOUT 1.2.3.4:443'), 'timeout'],
    ['aborted', new Error('aborted'), 'aborted'],
    ['ECONNRESET', coded('ECONNRESET', 'read ECONNRESET'), 'aborted'],
    ['socket hang up', new Error('socket hang up'), 'aborted'],
    ['ENOTFOUND', coded('ENOTFOUND', 'getaddrinfo ENOTFOUND github.com'), 'aborted'],
    ['EHOSTUNREACH', coded('EHOSTUNREACH', 'connect EHOSTUNREACH 1.2.3.4:443'), 'aborted'],
    ['a 503', http(503), 'aborted'],
    ['a 429', http(429), 'aborted'],
    ['a 401 (GitHub, for a repo that is missing or private)', http(401), 'no-access'],
    ['a 403', http(403), 'no-access'],
    ['a 404', http(404), 'not-found'],
    ['a commit not fetched', coded('CommitNotFetchedError', 'Failed to checkout "bbb" because commit bbb is not available locally.'), 'not-found'],
    ['not our ref', new Error('upload-pack: not our ref bbbb'), 'not-found'],
    ['a malformed ref', coded('InvalidRefNameError'), 'bad-ref'],
    ['a malformed oid', coded('InvalidOidError'), 'bad-ref'],
    ['a 400', http(400), 'other'],
    ['anything else', new Error('something new'), 'other'],
    ['not an error', 'oops', 'other'],
  ])('%s is %s', (_label, err, want) => {
    expect(cloneFailureOf(err)).toBe(want)
  })
})

describe('a change checked combined with its base (mergeSha)', () => {
  const MERGE = 'c'.repeat(40)
  const verdictOf = async (over: Partial<PrVerdictRequest>, parents: string[]) => {
    const cloned: string[] = []
    const run = createPrVerdictRunner({
      cloneCommit: async (_u, sha, dest) => { cloned.push(sha); await write(dest, sha === BASE ? BASE_TREE : HEAD_TREE) },
      commitParents: async () => parents,
      tmpRoot: await tmp('neat-prv-'),
    })
    return { cloned, result: await run(request(over), { liveGraph: makeGraph() }).catch((e: unknown) => e) }
  }

  it('reads the merge in place of the head, and the verdict stays about the head', async () => {
    const { cloned, result } = await verdictOf({ mergeSha: MERGE }, [BASE, HEAD])
    expect(cloned).toEqual([BASE, MERGE])
    expect(result).toMatchObject({ head: { sha: HEAD }, merge: { sha: MERGE } })
  })

  it('reads the head by itself without one, and says nothing of a merge', async () => {
    const { cloned, result } = await verdictOf({}, [])
    expect(cloned).toEqual([BASE, HEAD])
    expect(result).not.toHaveProperty('merge')
  })

  const wrong: [string, string[]][] = [
    ['an older head', [BASE, 'd'.repeat(40)]],
    ['another base', ['d'.repeat(40), HEAD]],
    ['the two the wrong way round', [HEAD, BASE]],
    ['a plain commit', [BASE]],
    ['a third parent', [BASE, HEAD, 'd'.repeat(40)]],
  ]
  for (const [what, parents] of wrong) it(`refuses a merge of ${what}`, async () => {
    const { result } = await verdictOf({ mergeSha: MERGE }, parents)
    expect(result).toMatchObject({ status: 422, stage: 'clone-head' })
    expect((result as Error).message).toContain('is not the merge of')
  })

  it('takes a full sha in the body and nothing else', () => {
    expect(parsePrVerdictRequest(request({ mergeSha: MERGE })).mergeSha).toBe(MERGE)
    expect(() => parsePrVerdictRequest(request({ mergeSha: 'refs/pull/1/merge' }))).toThrow('invalid pr-verdict body')
  })
})

describe("a real clone's failure reason, through defaultCloneCommit (neat#2486)", () => {
  const servers: Server[] = []
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()))
  })
  async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
    const server = createServer(handler)
    servers.push(server)
    server.on('connection', (socket) => server.once('close', () => socket.destroy()))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/acme/repo.git`
  }
  const runWith = (url: string) =>
    createPrVerdictRunner({ cloneCommit: (_u, sha, dest) => defaultCloneCommit(url, sha, dest) })(request(), { liveGraph: makeGraph() }).catch((e) => e) as Promise<PrVerdictError>

  it('a server that sends nothing is a timeout, with the text hosted runs log today', async () => {
    const url = await serve(() => {})
    const err = await runWith(url)
    expect(err).toMatchObject({ status: 422, stage: 'clone-base', cloneFailure: 'timeout', message: 'clone-base failed: Request timed out' })
  }, 20_000)

  it('a server that drops the connection mid-answer is aborted', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' })
      res.write('001e# service=git-upload-pack\n')
      setTimeout(() => res.socket?.destroy(), 50)
    })
    const err = await runWith(url)
    expect(err).toMatchObject({ status: 422, stage: 'clone-base', cloneFailure: 'aborted' })
  }, 20_000)
})

describe("the clone's transport (neat#2486)", () => {
  const servers: Server[] = []
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()))
  })
  async function serve(handler: Parameters<typeof createServer>[1]): Promise<number> {
    const server = createServer(handler)
    servers.push(server)
    server.on('connection', (socket) => server.once('close', () => socket.destroy()))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return (server.address() as AddressInfo).port
  }
  const headers = { Authorization: 'Basic dG9rZW4=', accept: 'x/y' }

  it('a redirect to another origin never gets the credential, on that hop or a later one', async () => {
    const seen: (string | undefined)[] = []
    const other = await serve((req, res) => {
      seen.push(req.headers.authorization)
      if (req.url === '/x') res.writeHead(302, { location: '/y' }).end()
      else res.end(req.headers.accept)
    })
    const first = await serve((_req, res) => void res.writeHead(302, { location: `http://127.0.0.1:${other}/x` }).end())
    const res = await cloneHttp().request({ url: `http://127.0.0.1:${first}/`, headers })
    expect(await text(res.body)).toBe('x/y')
    expect(seen).toEqual([undefined, undefined])
  })

  it('a redirect on the same origin keeps it, for a renamed repo', async () => {
    const port = await serve((req, res) => {
      if (req.url === '/old') res.writeHead(301, { location: '/new' }).end()
      else res.end(req.headers.authorization)
    })
    const res = await cloneHttp().request({ url: `http://127.0.0.1:${port}/old`, headers })
    expect(await text(res.body)).toBe(headers.Authorization)
  })

  it('an answer that stalls part way is a timeout', async () => {
    const port = await serve((_req, res) => void res.writeHead(200).write('part'))
    const http = cloneHttp(100)
    const res = await http.request({ url: `http://127.0.0.1:${port}/` })
    await expect(text(res.body)).rejects.toThrow('Request timed out')
    expect(cloneFailureOf(http.failure())).toBe('timeout')
  })

  it('the idle limit covers connecting', async () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      Object.assign(this, { connecting: true })
      return this
    })
    try {
      await expect(cloneHttp(100).request({ url: 'http://127.0.0.1:9/' })).rejects.toThrow('Request timed out')
    } finally {
      connect.mockRestore()
    }
  }, 3_000)
})

async function text(body: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = []
  for await (const part of body) parts.push(part)
  return Buffer.concat(parts).toString()
}

describe('parsePrVerdictRequest', () => {
  const body = (over: Record<string, unknown> = {}) => ({ ...request(), ...over })
  const status = (b: unknown): number | 'ok' => {
    try {
      parsePrVerdictRequest(b)
      return 'ok'
    } catch (e) {
      return (e as PrVerdictError).status
    }
  }

  it('accepts a well-formed request', () => {
    expect(parsePrVerdictRequest(body({ changedFiles: ['a.ts'], tone: 'professional' }))).toMatchObject({
      owner: 'acme',
      name: 'shop',
      changedFiles: ['a.ts'],
      tone: 'professional',
    })
  })

  it('holds the clone URL to https github.com and the repo named', () => {
    expect(status(body({ cloneUrl: 'http://github.com/acme/shop.git' }))).toBe(400)
    expect(status(body({ cloneUrl: 'https://evil.example/acme/shop.git' }))).toBe(400)
    expect(status(body({ cloneUrl: 'https://github.com:8443/acme/shop.git' }))).toBe(400)
    expect(status(body({ cloneUrl: 'https://github.com/acme/other.git' }))).toBe(400)
    expect(status(body({ cloneUrl: 'file:///etc/passwd' }))).toBe(400)
    expect(status(body({ cloneUrl: 'https://github.com/acme/shop' }))).toBe('ok')
  })

  it('wants full SHAs and plain names', () => {
    expect(status(body({ baseSha: 'abc123' }))).toBe(400)
    expect(status(body({ headSha: 'B'.repeat(40) }))).toBe(400)
    expect(status(body({ owner: '../etc' }))).toBe(400)
    expect(status(body({ name: '' }))).toBe(400)
    expect(status(body({ tone: 'shouty' }))).toBe(400)
    expect(status(body({ changedFiles: 'src/a.ts' }))).toBe(400)
    expect(status(null)).toBe(400)
    expect(status([])).toBe(400)
  })
})

describe('changedPathsBetween', () => {
  it('lists added, removed and changed files, and ignores .git and node_modules', async () => {
    const a = await tmp('neat-pr-a-')
    const b = await tmp('neat-pr-b-')
    await write(a, { 'same.js': '1', 'changed.js': '1', 'gone.js': '1', '.git/HEAD': 'x', 'node_modules/m/i.js': '1' })
    await write(b, { 'same.js': '1', 'changed.js': '2', 'new.js': '1', '.git/HEAD': 'y', 'node_modules/m/i.js': '2' })
    expect(await changedPathsBetween(a, b)).toEqual(['changed.js', 'gone.js', 'new.js'])
  })
})

describe('POST /pr-verdict', () => {
  async function app(opts: Partial<Parameters<typeof buildApi>[0]> = {}) {
    const dir = await tmp('neat-pr-api-')
    const registry = new Projects()
    registry.set('shop', { paths: pathsForProject('shop', dir) })
    getGraph('shop').mergeNode('service:shop-api', {
      id: 'service:shop-api',
      type: NodeType.ServiceNode,
      name: 'shop-api',
      language: 'javascript',
    })
    return buildApi({ projects: registry, ...opts })
  }

  it('returns the verdict for the project', async () => {
    let seen: { project?: string; graph?: NeatGraph } = {}
    const a = await app({
      prVerdict: async (_req, ctx) => {
        seen = { graph: ctx.liveGraph }
        return {
          marker: MARKER,
          body: 'verdict',
          base: { sha: BASE, nodes: 5, edges: 5 },
          head: { sha: HEAD, nodes: 3, edges: 2 },
          changedFiles: 2,
          observedBreaks: 1,
          divergences: 0,
          durationMs: 10,
        }
      },
    })
    const res = await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', payload: request() })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ project: 'shop', marker: MARKER, body: 'verdict', observedBreaks: 1 })
    expect(seen.graph).toBe(getGraph('shop'))
    await a.close()
  })

  it('maps the runner’s refusals to their status, with Retry-After on 429', async () => {
    const refuse = (status: 422 | 429 | 504) =>
      app({
        prVerdict: async () => {
          throw new PrVerdictError('no', status, status === 422 ? 'extract-head' : undefined)
        },
      })
    for (const s of [422, 429, 504] as const) {
      const a = await refuse(s)
      const res = await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', payload: request() })
      expect(res.statusCode).toBe(s)
      if (s === 422) expect(res.json()).toMatchObject({ stage: 'extract-head', project: 'shop' })
      if (s === 422) expect(res.json()).not.toHaveProperty('cloneFailure')
      if (s === 429) expect(res.headers['retry-after']).toBe('30')
      await a.close()
    }
  })

  it("sends a failed clone's reason beside the unchanged text (neat#2486)", async () => {
    const a = await app({
      prVerdict: async () => {
        throw new PrVerdictError('clone-base failed: Request timed out', 422, 'clone-base', undefined, 'timeout')
      },
    })
    const res = await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', payload: request() })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ error: 'clone-base failed: Request timed out', project: 'shop', stage: 'clone-base', cloneFailure: 'timeout' })
    await a.close()
  })

  it('is 400 for a bad body, 404 for a project it doesn’t host, 401 without the token', async () => {
    let calls = 0
    const counting = async () => {
      calls++
      throw new Error('should not run')
    }
    const a = await app({ prVerdict: counting, authToken: 'daemon-token', publicRead: true })
    const auth = { authorization: 'Bearer daemon-token' }
    expect((await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', payload: request() })).statusCode).toBe(401)
    expect(
      (await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', headers: auth, payload: { owner: 'acme' } }))
        .statusCode,
    ).toBe(400)
    expect(
      (await a.inject({ method: 'POST', url: '/projects/ghost/pr-verdict', headers: auth, payload: request() }))
        .statusCode,
    ).toBe(404)
    expect(calls).toBe(0)
    await a.close()
  })
})

describe('prVerdictTimeoutFromEnv (#1995)', () => {
  it('reads a positive whole number of milliseconds', () => {
    expect(prVerdictTimeoutFromEnv({ NEAT_PR_VERDICT_TIMEOUT_MS: '840000' })).toBe(840_000)
    expect(prVerdictTimeoutFromEnv({ NEAT_PR_VERDICT_TIMEOUT_MS: ' 600000 ' })).toBe(600_000)
  })

  it('falls back to the default for anything else', () => {
    for (const v of [undefined, '', '0', '-5', '1.5', 'ten minutes', '6e5']) {
      expect(prVerdictTimeoutFromEnv({ NEAT_PR_VERDICT_TIMEOUT_MS: v })).toBe(DEFAULT_PR_VERDICT_TIMEOUT_MS)
    }
  })

  it('is the budget a runner uses when it is given none', async () => {
    const before = process.env.NEAT_PR_VERDICT_TIMEOUT_MS
    process.env.NEAT_PR_VERDICT_TIMEOUT_MS = '50'
    const graph = await liveGraph()
    // A fake clock, so the budget is measured on time we move by hand and never on how busy the
    // runner is. Which of the runner's two timers fires first (the overall one or the clone stage's)
    // is not what this pins; the budget is: nothing settles at 49ms, and a 504 is out at 50ms.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let cloneStarted!: () => void
      const started = new Promise<void>((resolve) => (cloneStarted = resolve))
      // A clone that never finishes: only the budget ends this verdict.
      const run = createPrVerdictRunner({
        cloneCommit: () => {
          cloneStarted()
          return new Promise<void>(() => {})
        },
      })
      let err: PrVerdictError | undefined
      const settled = run(request(), { liveGraph: graph }).then(
        () => undefined,
        (e: PrVerdictError) => {
          err = e
        },
      )
      await started
      await vi.advanceTimersByTimeAsync(49)
      expect(err).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      await settled
      expect(err).toBeInstanceOf(PrVerdictError)
      expect(err!.status).toBe(504)
    } finally {
      vi.useRealTimers()
      if (before === undefined) delete process.env.NEAT_PR_VERDICT_TIMEOUT_MS
      else process.env.NEAT_PR_VERDICT_TIMEOUT_MS = before
    }
  })
})

// ADR-325 (Deniz, 2026-12-24): the control plane sends the project's own ceilings in the body, only when
// set. Absent, over the default warns; a pre-0.14.2 control plane that sends nothing gets the warning.
describe('POST /pr-verdict: the project\'s own blast-radius ceiling (ADR-325)', () => {
  const many: Record<string, string> = {}
  for (let i = 0; i < 60; i++) many[`src/m${i}.js`] = `exports.v${i}=${i}`
  const headMany: Record<string, string> = {}
  for (let i = 0; i < 60; i++) headMany[`src/m${i}.js`] = `exports.v${i}=${i + 1}`

  async function app() {
    const dir = await tmp('neat-pr-ceiling-')
    const registry = new Projects()
    registry.set('shop', { paths: pathsForProject('shop', dir) })
    // The real runner over fixture clones: base and head differ in 60 files and nothing else.
    const prVerdict = createPrVerdictRunner({
      cloneCommit: async (_u, sha, dest) => write(dest, sha === BASE ? { ...BASE_TREE, ...many } : { ...BASE_TREE, ...headMany }),
    })
    return buildApi({ projects: registry, prVerdict })
  }
  const blastOf = (body: { gate: { conditions: Array<{ name: string; status: string }> } }) => body.gate.conditions.find((c) => c.name === 'blast-radius')!

  it('with no ceiling sent, over the default is advisory and does not fail the gate', async () => {
    const a = await app()
    const res = await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', payload: request() })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(blastOf(body).status).toBe('fail')
    expect(body.gate.advisory).toContain('blast-radius')
    // tests is unknown on the hosted path (Recon decides it); blast radius is not what holds the gate.
    expect(body.gate.conditions.filter((c: { name: string; status: string }) => c.status !== 'pass').map((c: { name: string }) => c.name)).toEqual(['blast-radius', 'tests'])
    await a.close()
  })

  it('with the project\'s ceiling sent, over it blocks', async () => {
    const a = await app()
    const res = await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', payload: { ...request(), gate: { blastRadius: { maxFiles: 50 } } } })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(blastOf(body).status).toBe('fail')
    expect(body.gate.advisory ?? []).not.toContain('blast-radius')
    expect(body.gate.passed).toBe(false)
    await a.close()
  })

  it('refuses a ceiling that is not a positive whole number, or an empty one', async () => {
    const a = await app()
    for (const blastRadius of [{ maxFiles: 0 }, { maxServices: 1.5 }, {}]) {
      const res = await a.inject({ method: 'POST', url: '/projects/shop/pr-verdict', payload: { ...request(), gate: { blastRadius } } })
      expect(res.statusCode).toBe(400)
    }
    await a.close()
  })
})
