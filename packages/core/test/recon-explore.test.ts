import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SpawnOptions } from 'node:child_process'
import type { ReconExploreHttpResult, ReconFinding, ReconSubject } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { ReconExploreSessions, reconFindingsPath, type OpenExploreBox } from '../src/recon-explore.js'
import { LocalReconRunner, type SpawnFn } from '../src/recon-local.js'
import { reconFindingId } from '../src/sandbox/recon-repro.js'
import { actionContainerArgs, isTextual, parseExploreAnswer, withExploreBox } from '../src/sandbox/explore.js'
import { stubDockerfile } from '../src/sandbox/stub-container.js'
import { DRIVER_IMAGE } from '../src/sandbox/app.js'

// Explore sessions (recon-explore.md, neat-infra#502). Docker is stood in for at the box: the routes,
// the limits, the deny list, the teardown and the findings file are what's asserted here. The real
// boot is sandbox-explore-e2e.test.ts.

const TOKEN = 'x'.repeat(40)
let dir: string
let checkout: string
let ledger: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-explore-'))
  checkout = path.join(dir, 'shop')
  ledger = path.join(dir, 'neat-out', 'gate-runs.ndjson')
  await fs.mkdir(checkout)
})
afterEach(async () => {
  vi.useRealTimers()
  await fs.rm(dir, { recursive: true, force: true })
})

const answer = (over: Partial<ReconExploreHttpResult> = {}): ReconExploreHttpResult => ({
  kind: 'http',
  status: 200,
  headers: [['content-type', 'application/json']],
  headersTruncated: false,
  body: '{"ok":true}',
  encoding: 'utf8',
  bodyBytes: 11,
  truncated: false,
  ms: 3,
  ...over,
})

/** A box that comes up when `boot` resolves, answers every request with `reply`, and records its teardown. */
function fakeBox(opts: { fail?: boolean } = {}) {
  let up!: () => void
  const booted = new Promise<void>((r) => (up = r))
  const sent: unknown[] = []
  let torn = 0
  let opened = 0
  const open: OpenExploreBox = async (_dir, _graph, _options, use) => {
    opened++
    await booted
    if (opts.fail) return { ok: false, reason: 'build-failed', detail: 'the sandbox image did not build' }
    await use({
      bootMs: 1234,
      http: async (request) => {
        sent.push(request)
        return answer()
      },
    })
    torn++
    return { ok: true }
  }
  return { open, up, sent, torn: () => torn, opened: () => opened }
}

function harness(opts: { open: OpenExploreBox; actionsLimit?: number; publicRead?: boolean; scanPath?: boolean }) {
  const sessions = new ReconExploreSessions({
    open: opts.open,
    ...(opts.actionsLimit ? { actionsLimit: opts.actionsLimit } : {}),
    newId: (() => {
      let n = 0
      return () => (n++).toString(16).padStart(16, 'a')
    })(),
  })
  const registry = new Projects()
  const paths = { ...pathsForProject('shop', path.join(dir, 'neat-out')), gateRunsPath: ledger }
  registry.set('shop', { graph: makeGraph(), paths, ...(opts.scanPath === false ? {} : { scanPath: checkout }) })
  const app = buildApi({ projects: registry, authToken: TOKEN, publicRead: opts.publicRead === true, graphCommit: null, reconExplore: sessions })
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    (await app).inject({ method, url: `/projects/shop${url}`, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload !== undefined ? { payload: payload as object } : {}) })
  return { app, call, sessions }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

async function readySession(h: ReturnType<typeof harness>, box: ReturnType<typeof fakeBox>): Promise<string> {
  const res = await h.call('POST', '/recon/explore', {})
  const id = res.json().session.sessionId as string
  box.up()
  await settle()
  return id
}

const finding = (path: string, code: ReconFinding['code'] = 'server-error'): ReconFinding => ({
  code,
  nodes: ['service:shop'],
  steps: [{ name: 'load', request: { method: 'GET', path }, expect: { status: 200 } }],
})

describe('POST /recon/explore', () => {
  it('starts one session per project, booting, then ready with the boot time', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const first = await h.call('POST', '/recon/explore', { minutes: 5 })
    expect(first.statusCode).toBe(202)
    const s = first.json()
    expect(s.started).toBe(true)
    expect(s.session).toMatchObject({ status: 'booting', actions: { used: 0, limit: 200 } })
    expect(Date.parse(s.session.expiresAt) - Date.parse(s.session.startedAt)).toBe(5 * 60_000)

    const again = await h.call('POST', '/recon/explore', {})
    expect(again.statusCode).toBe(200)
    expect(again.json()).toMatchObject({ started: false, session: { sessionId: s.session.sessionId } })
    expect(box.opened()).toBe(1)

    box.up()
    await settle()
    const read = await h.call('GET', `/recon/explore/${s.session.sessionId}`)
    expect(read.json()).toMatchObject({ status: 'ready', bootMs: 1234 })
  })

  it('takes { minutes? } only, 1 to 30', async () => {
    const h = harness({ open: fakeBox().open })
    expect((await h.call('POST', '/recon/explore', { minutes: 31 })).statusCode).toBe(400)
    expect((await h.call('POST', '/recon/explore', { minutes: 5, image: 'x' })).statusCode).toBe(400)
  })

  it('refuses a public-read daemon, a project with no scan path, and a malformed recon.yml', async () => {
    expect((await harness({ open: fakeBox().open, publicRead: true }).call('POST', '/recon/explore', {})).statusCode).toBe(403)
    expect((await harness({ open: fakeBox().open, scanPath: false }).call('POST', '/recon/explore', {})).statusCode).toBe(409)
    await fs.mkdir(path.join(checkout, '.neat'))
    await fs.writeFile(path.join(checkout, '.neat', 'recon.yml'), 'flows: [unclosed')
    const res = await harness({ open: fakeBox().open }).call('POST', '/recon/explore', {})
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/malformed/)
  })

  it('a boot that fails ends the session with its reason', async () => {
    const box = fakeBox({ fail: true })
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    expect((await h.call('GET', `/recon/explore/${id}`)).json()).toMatchObject({ status: 'ended', endedBecause: 'boot-failed', reason: 'build-failed' })
    // The slot is free again.
    expect((await h.call('POST', '/recon/explore', {})).statusCode).toBe(202)
  })
})

describe('POST /recon/explore/:id/actions', () => {
  it('carries an http action out and hands the answer back with the count', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    const res = await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { method: 'POST', path: '/orders', body: { qty: 1 } } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ result: { status: 200, body: '{"ok":true}' }, session: { actions: { used: 1 } } })
    expect(box.sent).toEqual([{ method: 'POST', path: '/orders', body: { qty: 1 } }])
  })

  it('keeps nothing an action returned on the session', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { path: '/' } })
    const view = JSON.stringify((await h.call('GET', `/recon/explore/${id}`)).json())
    expect(view).not.toContain('ok')
  })

  it('answers 409 while booting, 404 for an unknown session, 400 for a bad shape', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const started = await h.call('POST', '/recon/explore', {})
    const id = started.json().session.sessionId
    expect((await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { path: '/' } })).statusCode).toBe(409)
    box.up()
    await settle()
    expect((await h.call('POST', '/recon/explore/ffffffffffffffff/actions', { kind: 'http', request: { path: '/' } })).statusCode).toBe(404)
    expect((await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { path: 'http://evil.test/' } })).statusCode).toBe(400)
    expect((await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { method: 'GET', path: '/', body: 'x' } })).statusCode).toBe(400)
    expect((await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'shell', command: 'ls' })).statusCode).toBe(400)
    expect(box.sent).toEqual([])
  })

  it('refuses a destructive GET under core list and the checkout deny words, without counting it', async () => {
    await fs.mkdir(path.join(checkout, '.neat'))
    await fs.writeFile(path.join(checkout, '.neat', 'recon.yml'), 'flows:\n  deny: [purge]\n')
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    const a = await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { path: '/account/delete' } })
    const b = await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { path: '/cache/purge' } })
    expect([a.statusCode, b.statusCode]).toEqual([422, 422])
    expect(b.json()).toMatchObject({ code: 'destructive-get', session: { actions: { used: 0 } } })
    // A POST is a write the agent means, and isn't judged by the GET list.
    expect((await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { method: 'POST', path: '/account/delete' } })).statusCode).toBe(200)
    expect(box.sent).toHaveLength(1)
  })

  it('refuses browser actions as not built', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    for (const action of [{ kind: 'navigate', path: '/' }, { kind: 'click', selector: 'button' }, { kind: 'type', selector: 'input', text: 'a' }, { kind: 'back' }, { kind: 'read' }]) {
      const res = await h.call('POST', `/recon/explore/${id}/actions`, action)
      expect(res.statusCode).toBe(501)
      expect(res.json().code).toBe('not-built')
    }
  })

  it('refuses past the action cap and keeps the session up to report', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open, actionsLimit: 2 })
    const id = await readySession(h, box)
    for (let i = 0; i < 2; i++) expect((await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { path: '/' } })).statusCode).toBe(200)
    const over = await h.call('POST', `/recon/explore/${id}/actions`, { kind: 'http', request: { path: '/' } })
    expect(over.statusCode).toBe(429)
    expect(over.json().session).toMatchObject({ status: 'ready', actions: { used: 2, limit: 2 } })
  })
})

describe('the deadline', () => {
  it('tears the session down at its time limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const box = fakeBox()
    const sessions = new ReconExploreSessions({ open: box.open })
    const { session } = await sessions.start('shop', checkout, makeGraph(), 1)
    box.up()
    await vi.advanceTimersByTimeAsync(0)
    expect(sessions.get('shop', session.sessionId)?.status).toBe('ready')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sessions.get('shop', session.sessionId)).toMatchObject({ status: 'ended', endedBecause: 'timeout' })
    expect(box.torn()).toBe(1)
    const late = await sessions.act('shop', session.sessionId, { kind: 'http', request: { path: '/' } })
    expect(late).toMatchObject({ ok: false, error: 'ended' })
  })

  it('a deadline during the boot tears the box down as soon as it comes up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const box = fakeBox()
    const sessions = new ReconExploreSessions({ open: box.open })
    const { session } = await sessions.start('shop', checkout, makeGraph(), 1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sessions.get('shop', session.sessionId)).toMatchObject({ status: 'ended', endedBecause: 'timeout' })
    box.up()
    await vi.advanceTimersByTimeAsync(0)
    expect(box.torn()).toBe(1)
  })

  it('closing the daemon ends every live session', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    await (await h.app).close()
    expect(h.sessions.get('shop', id)).toMatchObject({ status: 'ended', endedBecause: 'daemon-closed' })
    expect(box.torn()).toBe(1)
  })
})

describe('POST /recon/explore/:id/end', () => {
  it('tears the session down, keeps findings beside the ledger, and never echoes a step', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    const f = finding('/orders/7')
    const res = await h.call('POST', `/recon/explore/${id}/end`, { findings: [f] })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(box.torn()).toBe(1)
    expect(body.session).toMatchObject({ status: 'ended', endedBecause: 'ended' })
    expect(body.kept).toEqual([{ id: reconFindingId(f), code: 'server-error' }])
    expect(body.findingsFile).toBe(reconFindingsPath(ledger, 'shop'))
    expect(JSON.stringify(body)).not.toContain('/orders/7')
    const file = JSON.parse(await fs.readFile(body.findingsFile, 'utf8'))
    expect(file).toEqual({ findings: [f] })
    expect((await fs.stat(body.findingsFile)).mode & 0o777).toBe(0o600)
    expect(path.dirname(body.findingsFile)).toBe(path.dirname(ledger))
  })

  it('merges later sessions, deduplicated by id, and refuses past 20 by name', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const first = await readySession(h, box)
    const many = Array.from({ length: 19 }, (_, i) => finding(`/items/${i}`))
    await h.call('POST', `/recon/explore/${first}/end`, { findings: many })
    const second = (await h.call('POST', '/recon/explore', {})).json().session.sessionId
    await settle()
    const res = await h.call('POST', `/recon/explore/${second}/end`, { findings: [many[0], finding('/new/1'), finding('/new/2')] })
    const body = res.json()
    expect(body.kept.map((k: { id: string }) => k.id)).toEqual([reconFindingId(many[0]!), reconFindingId(finding('/new/1'))])
    expect(body.refused).toEqual([{ index: 2, id: reconFindingId(finding('/new/2')), reason: 'limit' }])
    expect(body.total).toBe(20)
  })

  it('refuses a finding with a destructive GET and keeps the rest', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    const res = await h.call('POST', `/recon/explore/${id}/end`, { findings: [finding('/logout'), finding('/cart')] })
    expect(res.json().refused).toEqual([{ index: 0, id: reconFindingId(finding('/logout')), reason: 'destructive-get' }])
    expect(res.json().kept).toHaveLength(1)
  })

  it('takes { findings } only, and an empty report writes nothing', async () => {
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    expect((await h.call('POST', `/recon/explore/${id}/end`, { findings: [], note: 'x' })).statusCode).toBe(400)
    const res = await h.call('POST', `/recon/explore/${id}/end`, { findings: [] })
    expect(res.statusCode).toBe(200)
    expect(existsSync(reconFindingsPath(ledger, 'shop'))).toBe(false)
  })

  it('leaves a malformed findings file alone', async () => {
    await fs.mkdir(path.dirname(ledger), { recursive: true })
    await fs.writeFile(reconFindingsPath(ledger, 'shop'), '{"findings": "no"}')
    const box = fakeBox()
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    const res = await h.call('POST', `/recon/explore/${id}/end`, { findings: [finding('/a')] })
    expect(res.statusCode).toBe(409)
    expect(await fs.readFile(reconFindingsPath(ledger, 'shop'), 'utf8')).toBe('{"findings": "no"}')
  })

  it('still takes a report after the session timed out', async () => {
    const box = fakeBox({ fail: true })
    const h = harness({ open: box.open })
    const id = await readySession(h, box)
    const res = await h.call('POST', `/recon/explore/${id}/end`, { findings: [finding('/a')] })
    expect(res.statusCode).toBe(200)
    expect(res.json().session.endedBecause).toBe('boot-failed')
  })
})

describe('the local Recon run replays kept findings', () => {
  class FakeChild extends EventEmitter {
    pid = 1
    unref() {}
  }
  const SUBJECT: ReconSubject = { owner: 'acme', name: 'shop', commit: 'a'.repeat(40), clean: true, pushed: true, subjectDigest: 'd'.repeat(64) }
  const runner = (spawned: Array<readonly string[]>) =>
    new LocalReconRunner({
      spawn: ((_c: string, args: readonly string[], _o: SpawnOptions) => {
        spawned.push(args)
        return new FakeChild() as never
      }) as SpawnFn,
      cliEntry: '/opt/neat/cli.cjs',
      readSubject: async () => SUBJECT,
    })

  it('adds --findings with the daemon path when the file exists, and nothing otherwise', async () => {
    const spawned: Array<readonly string[]> = []
    await runner(spawned).start('shop', checkout, ledger)
    expect(spawned[0]).toEqual(['/opt/neat/cli.cjs', 'gate', '--sandbox', '--json'])
    await fs.mkdir(path.dirname(ledger), { recursive: true })
    await fs.writeFile(reconFindingsPath(ledger, 'shop'), JSON.stringify({ findings: [finding('/a')] }))
    await runner(spawned).start('shop', checkout, ledger)
    expect(spawned[1]).toEqual(['/opt/neat/cli.cjs', 'gate', '--sandbox', '--json', '--findings', reconFindingsPath(ledger, 'shop')])
  })
})

describe('the explore box', () => {
  it('parses the action container line, text as UTF-8 and anything else as base64', () => {
    const text = parseExploreAnswer(JSON.stringify({ status: 500, headers: [['content-type', 'text/html; charset=utf-8']], headersTruncated: false, body: Buffer.from('<h1>boom</h1>').toString('base64'), bodyBytes: 13, truncated: false, ms: 4 }))
    expect(text).toMatchObject({ status: 500, encoding: 'utf8', body: '<h1>boom</h1>', bodyBytes: 13 })
    const bin = parseExploreAnswer(JSON.stringify({ status: 200, headers: [['content-type', 'image/png']], body: Buffer.from([1, 2, 3]).toString('base64'), truncated: true, ms: 1 }))
    expect(bin).toMatchObject({ encoding: 'base64', body: 'AQID', bodyBytes: 3, truncated: true })
    expect(parseExploreAnswer('{"status":null,"ms":10000}')).toMatchObject({ status: null, body: '' })
    expect(parseExploreAnswer('not json')).toBeNull()
    expect(isTextual(null)).toBe(true)
    expect(isTextual('application/problem+json')).toBe(true)
    expect(isTextual('application/octet-stream')).toBe(false)
  })

  it('the action container is the pinned driver, capped, on the app network only', () => {
    const args = actionContainerArgs('neat-explore-act-abc', 'neat-sandbox-net-abc', 'abc')
    expect(args).toContain(DRIVER_IMAGE)
    expect(args.join(' ')).toContain('--network neat-sandbox-net-abc')
    expect(args.join(' ')).toContain('--cap-drop ALL')
    expect(args.join(' ')).toContain('--label neat-sandbox=abc')
    for (const flag of ['-v', '--volume', '--mount', '-p', '--publish', '--env-file', '--privileged']) expect(args).not.toContain(flag)
  })

  it('refuses a checkout with a compose file before building anything', async () => {
    await fs.writeFile(path.join(checkout, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n')
    const calls: string[][] = []
    const out = await withExploreBox(checkout, makeGraph(), { exec: async (_c, args) => (calls.push(args), { code: 0, stdout: '', stderr: '', timedOut: false }) }, async () => {})
    expect(out).toMatchObject({ ok: false, reason: 'compose-not-built' })
    expect(calls).toEqual([])
  })

  it('a stub base leaves the apt install out', () => {
    expect(stubDockerfile()).toContain('apt-get')
    const local = stubDockerfile('neat-local/stub-base:x')
    expect(local.split('\n')[0]).toBe('FROM neat-local/stub-base:x')
    expect(local).not.toContain('apt-get')
  })
})
