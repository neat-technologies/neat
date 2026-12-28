import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HttpError, type HttpClient } from '../src/client.js'
import { reconTools } from '../src/tools/recon.js'
import type { ToolContext } from '../src/tools/registry.js'

// Recon is on by default (#2271 finding 13 ruling), so a local session with no hosted
// binding, no control-plane key and no daemon lists every Recon tool. Each must
// answer that situation in a plain line an agent can act on, never a stack trace or
// an "undefined".

const dir = mkdtempSync(join(tmpdir(), 'neat-recon-unbound-'))
// The real client throws an HttpError when the daemon doesn't answer; both verbs do.
const client = {
  async get<T>(p: string): Promise<T> {
    throw new HttpError(503, `no daemon at ${p}`)
  },
  async post<T>(p: string): Promise<T> {
    throw new HttpError(503, `no daemon at ${p}`)
  },
} as HttpClient
const ctx = {
  client,
  projectFor: () => undefined,
  connectorDeps: null,
  recon: {
    env: {},
    fetchImpl: (async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:8080')
    }) as unknown as typeof fetch,
  },
} as unknown as ToolContext

const INPUTS: Record<string, Record<string, unknown>> = {
  recon_run: {},
  recon_status: {},
  recon_suite_get: {},
  recon_suite_propose: { dir },
  recon_suite_configure: { dir },
  recon_evidence: {},
  recon_cases_propose: { dir, cases: [{ name: 'home', request: { method: 'GET', path: '/' } }] },
  recon_explore_start: { minutes: 5 },
  recon_explore_http: { sessionId: 'missing', path: '/' },
  recon_explore_end: { sessionId: 'missing' },
}

describe('Recon tools with no hosted binding, key or daemon', () => {
  it('covers every Recon tool', () => {
    expect(reconTools.map((t) => t.name).sort()).toEqual(Object.keys(INPUTS).sort())
  })

  for (const tool of reconTools) {
    it(`${tool.name} answers in plain words`, async () => {
      const run = tool.build(ctx) as unknown as (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>
      const res = await run(INPUTS[tool.name] ?? {})
      const text = res.content.map((c) => c.text).join('\n')
      expect(text.length).toBeGreaterThan(0)
      expect(text).not.toMatch(/\n\s+at \S+ \(/)
      expect(text).not.toMatch(/\bundefined\b/)
      expect(text).not.toMatch(/\[object Object\]/)
    })
  }
})
