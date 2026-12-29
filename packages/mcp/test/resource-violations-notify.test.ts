import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { PolicyViolation } from '@neat.is/types'
import { createHttpClient } from '../src/client.js'
import { notifiableViolationsKey, registerResources } from '../src/resources.js'

// policy-actions.md, ADR-297 decision 6: neat://policies/violations notifies when the
// set of alert and block violations changes. A log violation has no surface effect.

const v = (id: string, onViolation: PolicyViolation['onViolation']): PolicyViolation => ({
  id,
  policyId: id.split(':')[0]!,
  policyName: 'p',
  severity: 'warning',
  onViolation,
  ruleType: 'ownership',
  subject: { nodeId: 'service:a' },
  message: 'm',
  observedAt: '2026-12-14T00:00:00.000Z',
})

describe('notifiableViolationsKey', () => {
  it('leaves log violations out', () => {
    expect(notifiableViolationsKey([v('a:1', 'log')])).toBe('')
    expect(notifiableViolationsKey([v('a:1', 'log'), v('b:1', 'alert')])).toBe(notifiableViolationsKey([v('b:1', 'alert')]))
  })

  it('is the set, whatever order the daemon lists it in', () => {
    expect(notifiableViolationsKey([v('a:1', 'alert'), v('b:1', 'block')])).toBe(
      notifiableViolationsKey([v('b:1', 'block'), v('a:1', 'alert')]),
    )
  })

  it('changes when one violation is swapped for another at the same count', () => {
    expect(notifiableViolationsKey([v('a:1', 'alert')])).not.toBe(notifiableViolationsKey([v('a:2', 'alert')]))
  })
})

describe('the violations resource notifies only for alert and block', () => {
  let server: http.Server | undefined
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()))
    server = undefined
  })

  // A stand-in daemon whose current violations the test sets between polls. Each phase
  // is held until the poller has been answered with it twice, so the second answer
  // was compared against the first whatever the machine's load (a fixed hold let the
  // seeding poll slip into the next phase on a busy CI box, #2231).
  async function run(phases: PolicyViolation[][]): Promise<string[]> {
    let current: PolicyViolation[] = phases[0]!
    let served = 0
    server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.startsWith('/incidents')) res.end(JSON.stringify({ count: 0, total: 0, events: [] }))
      else if (req.url?.startsWith('/policies/violations')) {
        res.end(JSON.stringify({ violations: current }))
        served++
      } else res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const mcp = new McpServer({ name: 'neat-test', version: '0.0.0' })
    const sent: string[] = []
    mcp.server.sendResourceUpdated = async (p: { uri: string }) => {
      sent.push(p.uri)
    }
    const reg = registerResources(mcp, createHttpClient(url), { incidentsPollMs: 25, pollClient: createHttpClient(url) })
    for (const phase of phases) {
      current = phase
      const target = served + 2
      const deadline = Date.now() + 10_000
      while (served < target) {
        if (Date.now() > deadline) throw new Error('the poller stopped asking for violations')
        await new Promise((r) => setTimeout(r, 5))
      }
    }
    // One more poll, so the last phase's answer has been handled before stopping.
    const last = served + 1
    while (served < last) await new Promise((r) => setTimeout(r, 5))
    reg.stop()
    return sent.filter((u) => u === 'neat://policies/violations')
  }

  it('sends nothing when only log violations come and go', async () => {
    expect(await run([[], [v('a:1', 'log')], [v('a:1', 'log'), v('a:2', 'log')], []])).toEqual([])
  })

  it('sends one notification per change to the alert and block set', async () => {
    const sent = await run([[v('l:1', 'log')], [v('l:1', 'log'), v('b:1', 'block')], [v('b:1', 'block'), v('l:2', 'log')]])
    expect(sent).toEqual(['neat://policies/violations'])
  })

  it('notices a fix that swaps one alert violation for another', async () => {
    const sent = await run([[v('a:1', 'alert')], [v('a:2', 'alert')]])
    expect(sent).toEqual(['neat://policies/violations'])
  })

  it('does not notify on the first poll', async () => {
    expect(await run([[v('a:1', 'alert'), v('b:1', 'block')]])).toEqual([])
  })
})
