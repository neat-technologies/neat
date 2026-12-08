import { describe, it, expect } from 'vitest'
import { HttpError, type HttpClient } from '../src/client.js'
import { getFileSessions, submitSession } from '../src/tools.js'

// The opt-in `sessions` family (ADR-287, agent-sessions.md §8): get_file_sessions
// reads which sessions touched a file; submit_session POSTs an agent's own session
// to the daemon, which scrubs and ingests it (the server mutates no graph itself).

function makeClient(handlers: {
  get?: (p: string) => unknown
  post?: (p: string, b: unknown) => unknown
}): { client: HttpClient; calls: { get: string[]; post: Array<{ path: string; body: unknown }> } } {
  const calls = { get: [] as string[], post: [] as Array<{ path: string; body: unknown }> }
  const client = {
    async get<T>(p: string): Promise<T> {
      calls.get.push(p)
      if (!handlers.get) throw new HttpError(404, `404 on ${p}`)
      return handlers.get(p) as T
    },
    async post<T>(p: string, b: unknown): Promise<T> {
      calls.post.push({ path: p, body: b })
      if (!handlers.post) throw new HttpError(500, `no post handler for ${p}`)
      return handlers.post(p, b) as T
    },
  }
  return { client: client as unknown as HttpClient, calls }
}

describe('get_file_sessions', () => {
  it('reads the project-scoped route and lists the sessions that touched a file', async () => {
    const { client, calls } = makeClient({
      get: () => ({
        sessions: [
          {
            sessionNodeId: 'session:mcp:s1',
            agent: 'mcp',
            sessionId: 's1',
            title: 'work',
            actions: [
              { action: 'read', count: 2 },
              { action: 'edited', count: 1 },
            ],
          },
        ],
      }),
    })
    const res = await getFileSessions(client, { nodeId: 'file:app:a.ts', project: 'shop' })
    const text = res.content[0]!.text
    expect(calls.get[0]).toBe('/projects/shop/graph/file-sessions/file%3Aapp%3Aa.ts')
    expect(text).toContain('1 agent session touched file:app:a.ts')
    expect(text).toContain('mcp')
    expect(text).toContain('read 2, edited 1')
  })

  it('answers empty (not an error) when no session has touched the file', async () => {
    const { client } = makeClient({ get: () => ({ sessions: [] }) })
    const res = await getFileSessions(client, { nodeId: 'file:app:a.ts', project: 'shop' })
    expect(res.content[0]!.text).toContain('No recorded agent session has touched file:app:a.ts')
  })
})

describe('submit_session', () => {
  it('POSTs the session to the project-scoped route and reports what was linked', async () => {
    const { client, calls } = makeClient({
      post: () => ({
        project: 'shop',
        sessionNodeId: 'session:mcp:s9',
        agent: 'mcp',
        sessionId: 's9',
        filesLinked: 2,
        touchesOutsideGraph: 1,
      }),
    })
    const res = await submitSession(client, {
      sessionId: 's9',
      touches: [{ absPath: '/x', counts: { read: 1 } }],
      project: 'shop',
    })
    expect(calls.post[0]!.path).toBe('/projects/shop/graph/sessions')
    expect(calls.post[0]!.body).toMatchObject({ sessionId: 's9', touches: [{ absPath: '/x', counts: { read: 1 } }] })
    const text = res.content[0]!.text
    expect(text).toContain('linked 2 files')
    expect(text).toContain('1 touch')
    expect(text).toContain('session:mcp:s9')
  })

  it('defaults touches to an empty array when the agent omits them', async () => {
    const { client, calls } = makeClient({
      post: () => ({
        project: 'p',
        sessionNodeId: 'session:mcp:s',
        agent: 'mcp',
        sessionId: 's',
        filesLinked: 0,
        touchesOutsideGraph: 0,
      }),
    })
    await submitSession(client, { sessionId: 's' })
    expect(calls.post[0]!.body).toMatchObject({ touches: [] })
  })

  it('explains the opt-in gate when the daemon refuses with 403', async () => {
    const { client } = makeClient({
      post: () => {
        throw new HttpError(403, 'Forbidden')
      },
    })
    const res = await submitSession(client, { sessionId: 's', project: 'shop' })
    expect(res.content[0]!.text).toContain('Session recording is disabled')
    expect(res.content[0]!.text).toContain('NEAT_RECORD_SESSIONS')
  })
})
