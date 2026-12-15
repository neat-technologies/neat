import { describe, expect, it } from 'vitest'
import type { ReconExploreSessionView } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { reconExploreEnd, reconExploreHttp, reconExploreStart } from '../src/tools.js'

// The explore tools (mcp-tools.md, the explore pass; recon-explore.md). The daemon is a fake here.

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n')
const ID = 'aaaaaaaaaaaaaaa0'

const session = (over: Partial<ReconExploreSessionView> = {}): ReconExploreSessionView => ({
  sessionId: ID,
  status: 'ready',
  startedAt: '2026-12-14T10:00:00.000Z',
  expiresAt: '2026-12-14T10:20:00.000Z',
  actions: { used: 0, limit: 200 },
  ...over,
})

function daemon(answers: { post?: (path: string, body: unknown) => unknown; get?: (path: string) => unknown }) {
  const posts: Array<{ path: string; body: unknown }> = []
  const gets: string[] = []
  const client: HttpClient = {
    async get<T>(p: string): Promise<T> {
      gets.push(p)
      return answers.get!(p) as T
    },
    async post<T>(p: string, body: unknown): Promise<T> {
      posts.push({ path: p, body })
      return answers.post!(p, body) as T
    },
  }
  return { client, posts, gets }
}

describe('recon_explore_start', () => {
  it('starts a session and waits out the boot', async () => {
    let reads = 0
    const d = daemon({
      post: () => ({ started: true, session: session({ status: 'booting' }) }),
      get: () => session({ status: ++reads < 2 ? 'booting' : 'ready' }),
    })
    const out = text(await reconExploreStart(d.client, { minutes: 10 }, { sleep: async () => {}, waitMs: 60_000 }))
    expect(d.posts).toEqual([{ path: '/recon/explore', body: { minutes: 10 } }])
    expect(d.gets).toEqual([`/recon/explore/${ID}`, `/recon/explore/${ID}`])
    expect(out).toMatch(/Started an explore session \(aaaaaaaaaaaaaaa0\), and the app is up/)
    expect(out).toMatch(/recon_explore_http/)
  })

  it('answers booting when the wait runs out, and names the live session when one exists', async () => {
    const d = daemon({ post: () => ({ started: false, session: session({ status: 'booting' }) }), get: () => session({ status: 'booting' }) })
    const out = text(await reconExploreStart(d.client, {}, { sleep: async () => {}, waitMs: 0 }))
    expect(out).toMatch(/already live .*still building and booting/)
  })

  it('says why a boot failed, as an error', async () => {
    const d = daemon({ post: () => ({ started: true, session: session({ status: 'ended', endedBecause: 'boot-failed', reason: 'compose-not-built', detail: 'the checkout has a compose file' }) }) })
    const res = await reconExploreStart(d.client, {}, { sleep: async () => {} })
    expect(res.isError).toBe(true)
    expect(text(res)).toMatch(/could not be booted \(compose-not-built\)/)
  })

  it('does nothing over HTTP', async () => {
    const d = daemon({})
    const res = await reconExploreStart(d.client, {}, { remote: true })
    expect(res.isError).toBe(true)
    expect(d.posts).toEqual([])
  })
})

describe('recon_explore_http', () => {
  it('sends one http action and renders the status, headers and body', async () => {
    const d = daemon({
      post: () => ({
        result: { kind: 'http', status: 500, headers: [['content-type', 'application/json']], headersTruncated: false, body: '{"error":"boom"}', encoding: 'utf8', bodyBytes: 16, truncated: false, ms: 7 },
        session: session({ actions: { used: 3, limit: 200 } }),
      }),
    })
    const out = text(await reconExploreHttp(d.client, { sessionId: ID, method: 'post', path: '/orders', body: { qty: 0 } }))
    expect(d.posts).toEqual([{ path: `/recon/explore/${ID}/actions`, body: { kind: 'http', request: { method: 'post', path: '/orders', body: { qty: 0 } } } }])
    expect(out).toMatch(/POST \/orders answered 500 in 7 ms \(16 bytes\)\. 3 of 200 actions used/)
    expect(out).toContain('content-type: application/json')
    expect(out).toContain('{"error":"boom"}')
  })

  it("passes the daemon's refusal on", async () => {
    const d = daemon({
      post: () => {
        throw new HttpError(422, `422 Unprocessable Entity on POST /x: ${JSON.stringify({ error: 'refused: a destructive GET under the deny list, so it was not sent', code: 'destructive-get' })}`)
      },
    })
    const res = await reconExploreHttp(d.client, { sessionId: ID, path: '/logout' })
    expect(res.isError).toBe(true)
    expect(text(res)).toMatch(/destructive GET .*\(422\)/)
  })
})

describe('recon_explore_end', () => {
  it('reports kept and refused findings by id and where they are kept, never a step', async () => {
    const d = daemon({
      post: () => ({
        session: session({ status: 'ended', endedBecause: 'ended' }),
        kept: [{ id: 'finding:0123456789ab', code: 'server-error' }],
        refused: [{ index: 1, id: 'finding:ba9876543210', reason: 'destructive-get' }],
        total: 1,
        findingsFile: '/home/u/.neat/recon-findings.shop.json',
      }),
    })
    const findings = [{ code: 'server-error', nodes: [], steps: [{ name: 'secret-step', request: { path: '/orders/7' } }] }]
    const out = text(await reconExploreEnd(d.client, { sessionId: ID, findings }))
    expect(d.posts[0]).toEqual({ path: `/recon/explore/${ID}/end`, body: { findings } })
    expect(out).toMatch(/1 finding\(s\) kept, 1 refused/)
    expect(out).toContain('finding:0123456789ab (server-error)')
    expect(out).toContain('/home/u/.neat/recon-findings.shop.json')
    expect(out).not.toContain('/orders/7')
  })

  it('sends an empty report when there are no findings', async () => {
    const d = daemon({ post: () => ({ session: session({ status: 'ended', endedBecause: 'ended' }), kept: [], refused: [], total: 0 }) })
    await reconExploreEnd(d.client, { sessionId: ID })
    expect(d.posts[0]!.body).toEqual({ findings: [] })
  })
})
