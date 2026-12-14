import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createHttpClient } from '../src/client.js'
import { registerResources } from '../src/resources.js'

// Debug mode (#878) records the agent's queries by the `x-neat-client` header.
// The resource poll is not the agent asking, so it reads through a client that
// tags itself `mcp-poll`, which the daemon's recorder leaves out. A real HTTP
// server stands in for the daemon and records each request's tag.

describe('the resource poll tags itself mcp-poll', () => {
  let server: http.Server | undefined
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()))
    server = undefined
  })

  it('polls incidents and violations as mcp-poll, and the main client stays mcp', async () => {
    const seen: Array<{ path: string; tag: string | undefined }> = []
    server = http.createServer((req, res) => {
      const tag = req.headers['x-neat-client']
      seen.push({ path: (req.url ?? '').split('?')[0]!, tag: Array.isArray(tag) ? tag[0] : tag })
      res.setHeader('content-type', 'application/json')
      if (req.url?.startsWith('/incidents')) res.end(JSON.stringify({ count: 0, total: 0, events: [] }))
      else if (req.url?.startsWith('/policies/violations')) res.end(JSON.stringify({ violations: [] }))
      else res.end(JSON.stringify({ ok: true, uptimeMs: 1 }))
    })
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const client = createHttpClient(url)
    const pollClient = createHttpClient(url, undefined, undefined, 'mcp-poll')
    const reg = registerResources(new McpServer({ name: 'neat-test', version: '0.0.0' }), client, {
      incidentsPollMs: 30,
      pollClient,
    })
    await new Promise((r) => setTimeout(r, 200))
    reg.stop()
    await client.get('/health')

    const polled = seen.filter((s) => s.path === '/incidents' || s.path === '/policies/violations')
    expect(polled.length).toBeGreaterThan(1)
    expect(new Set(polled.map((s) => s.tag))).toEqual(new Set(['mcp-poll']))
    expect(seen.find((s) => s.path === '/health')?.tag).toBe('mcp')
  })
})
