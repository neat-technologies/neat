import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ReconFinding } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import type { GateContext } from '../src/gate-providers.js'
import { ReconExploreSessions } from '../src/recon-explore.js'
import { reconReproProvider, type ReconReproEvidence } from '../src/sandbox/recon-repro.js'
import { DRIVER_IMAGE } from '../src/sandbox/app.js'

// An explore session end to end (recon-explore.md section 7, neat-infra#502), in real Docker: a tiny
// app with a planted bug on head is booted in a session with the stub beside it, requests go to it
// from the one action container, the agent's finding is kept, and recon-repro replays it on base and
// head with no model and fails it as regressed. Opt in with NEAT_DOCKER_E2E=1; it skips without
// Docker. On a machine whose builds can't reach apt, NEAT_DOCKER_E2E_STUB_BASE names a local image
// that is DRIVER_IMAGE with openssl installed, and the stub builds from it.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')

const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const stubBase = process.env.NEAT_DOCKER_E2E_STUB_BASE

// The app: /orders/7 answers 200 on base and 500 on head; /quote calls a vendor host the stub serves
// from a fixture; /outside calls a real host, which a run with no route out can't reach.
const server = (bug: boolean) => `
const http = require('node:http')
http.createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'x-app': 'shop' }); res.end(JSON.stringify(body)) }
  if (req.url === '/') return send(200, { ok: true })
  if (req.url === '/orders/7') return ${bug ? "send(500, { error: 'order total is NaN' })" : 'send(200, { id: 7, total: 42 })'}
  if (req.url === '/orders' && req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    return send(201, { created: JSON.parse(body || '{}') })
  }
  if (req.url === '/quote') {
    try { const r = await fetch('https://api.vendor.test/v1/price'); return send(200, { vendor: await r.json() }) }
    catch (e) { return send(502, { error: 'vendor unreachable' }) }
  }
  if (req.url === '/outside') {
    try { await fetch('https://example.com/', { signal: AbortSignal.timeout(3000) }); return send(200, { reached: true }) }
    catch { return send(502, { reached: false }) }
  }
  send(404, { error: 'not found' })
}).listen(Number(process.env.PORT))
`

async function side(bug: boolean): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `neat-explore-${bug ? 'head' : 'base'}-`))
  await fs.writeFile(path.join(dir, 'server.js'), server(bug))
  await fs.writeFile(path.join(dir, 'Dockerfile'), [`FROM ${DRIVER_IMAGE}`, 'WORKDIR /app', 'COPY server.js .', 'EXPOSE 3000', 'USER 1000', 'CMD ["node", "server.js"]', ''].join('\n'))
  await fs.mkdir(path.join(dir, '.neat'))
  await fs.writeFile(path.join(dir, '.neat', 'stubs.json'), JSON.stringify({ fixtures: [{ host: 'api.vendor.test', method: 'GET', path: '/v1/price', status: 200, body: { price: 9 } }] }))
  return dir
}

const docker = (args: string[]): string => spawnSync('docker', args, { encoding: 'utf8' }).stdout.trim()
const objects = () => ({
  containers: docker(['ps', '-a', '--filter', 'label=neat-sandbox', '--format', '{{.Names}}']),
  networks: docker(['network', 'ls', '--filter', 'name=neat-sandbox-net', '--format', '{{.Name}}']),
  images: docker(['images', '--filter', 'label=neat-sandbox', '--format', '{{.Repository}}']),
})

describe.skipIf(!run)('an explore session, then recon-repro on its finding (real Docker)', () => {
  let base: string
  let head: string
  let data: string
  let before: ReturnType<typeof objects>

  beforeAll(async () => {
    base = await side(false)
    head = await side(true)
    data = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-explore-data-'))
    before = objects()
  })
  afterAll(async () => {
    for (const d of [base, head, data]) await fs.rm(d, { recursive: true, force: true })
  })

  it('boots head, acts through the action container, keeps a finding, and the replay fails it as regressed', async () => {
    const sessions = new ReconExploreSessions({ options: { ...(stubBase ? { stubBase } : {}) } })
    const { session } = await sessions.start('shop', head, makeGraph(), 10)
    const deadline = Date.now() + 8 * 60_000
    while (sessions.get('shop', session.sessionId)?.status === 'booting' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000))
    const ready = sessions.get('shop', session.sessionId)!
    expect(ready, JSON.stringify(ready)).toMatchObject({ status: 'ready' })

    // While the session is up: the app, its stub and the one action container, nothing published.
    const up = docker(['ps', '--filter', 'label=neat-sandbox', '--format', '{{.Names}} {{.Ports}}']).split('\n')
    expect(up.filter((l) => l.startsWith('neat-explore-act-'))).toHaveLength(1)
    expect(up.every((l) => !l.includes('->'))).toBe(true)

    const act = async (request: { method?: string; path: string; body?: unknown }) => {
      const out = await sessions.act('shop', session.sessionId, { kind: 'http', request })
      if (!out.ok) throw new Error(out.error)
      return out.result
    }
    const bug = await act({ path: '/orders/7' })
    expect(bug.status).toBe(500)
    expect(JSON.parse(bug.body)).toEqual({ error: 'order total is NaN' })
    expect(bug.headers).toContainEqual(['x-app', 'shop'])

    const created = await act({ method: 'POST', path: '/orders', body: { item: 'tea' } })
    expect(created.status).toBe(201)
    expect(JSON.parse(created.body)).toEqual({ created: { item: 'tea' } })

    // The vendor host is answered by the stub from the fixture, over HTTPS with the run's CA.
    const quote = await act({ path: '/quote' })
    expect(JSON.parse(quote.body)).toEqual({ vendor: { price: 9 } })
    // A real host is out of reach.
    const outside = await act({ path: '/outside' })
    expect(JSON.parse(outside.body)).toEqual({ reached: false })

    expect(await sessions.act('shop', session.sessionId, { kind: 'http', request: { path: '/logout' } })).toMatchObject({ ok: false, error: 'destructive-get' })
    expect(await sessions.act('shop', session.sessionId, { kind: 'navigate', path: '/' })).toMatchObject({ ok: false, error: 'not-built' })

    const finding: ReconFinding = {
      code: 'server-error',
      nodes: [],
      steps: [{ name: 'order 7 loads', request: { method: 'GET', path: '/orders/7' }, expect: { status: 200 } }],
    }
    const ended = await sessions.end('shop', session.sessionId, { findings: [finding] }, path.join(data, 'gate-runs.ndjson'))
    expect(ended).toMatchObject({ session: { status: 'ended', endedBecause: 'ended', actions: { used: 4 } }, kept: [{ code: 'server-error' }], refused: [], total: 1 })

    // Everything the session made is gone.
    expect(objects()).toEqual(before)

    // The kept file is what `neat gate --sandbox --findings` reads, and the replay judges it with no model.
    const pass = JSON.parse(await fs.readFile(ended!.findingsFile!, 'utf8'))
    const ctx: GateContext = { baseDir: base, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: ['server.js'] }
    const repro = await reconReproProvider({ pass }).run(ctx)
    expect(repro.status, repro.detail).toBe('fail')
    const evidence = repro.evidence as ReconReproEvidence
    expect(evidence.findings).toEqual([
      expect.objectContaining({ code: 'server-error', outcome: 'regressed', failing: [{ index: 0, base: { status: 'pass', httpStatus: 200 }, head: { status: 'fail', httpStatus: 500 } }] }),
    ])
    expect(objects()).toEqual(before)
  }, 20 * 60_000)
})
