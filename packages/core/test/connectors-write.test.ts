import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NoRegressionGateVerdict } from '@neat.is/types'
import {
  connectorWriteLedger,
  executeConnectorWrite,
  GATE_PASS_TTL_MS,
  proposeConnectorWrite,
  runGatedConnectorWrite,
  type ConnectorWriteRecord,
  type ConnectorWriteRequest,
  type ConnectorWriter,
  type GatePass,
} from '../src/connectors/write.js'

// The gated connector write path (ADR-295, connectors.md section 11). The provider is a
// real local HTTP server that counts every request it gets, so "refused" is checked as
// zero requests on the wire, not as a mock that wasn't called.

const SECRET = 'neat-test-credential-0001-not-real'

let server: Server
let baseUrl = ''
let received: Array<{ method: string; url: string; auth: string | undefined; body: string }> = []

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => resolve(body))
  })
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    received.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body: await readBody(req) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

afterEach(() => {
  received = []
})

const writer: ConnectorWriter = {
  provider: 'hubspot',
  async send(request, transport) {
    const res = await transport(`${baseUrl}/crm/v3/objects/contacts/123`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request.payload),
    })
    if (!res.ok) throw new Error(`hubspot answered ${res.status}`)
  },
}

function request(payload: unknown = { properties: { lifecyclestage: 'payload-marker-7' } }): ConnectorWriteRequest {
  return {
    provider: 'hubspot',
    connectorId: 'hubspot-main',
    operation: 'update-property',
    target: 'hubspot:contacts:123:lifecyclestage',
    summary: 'Set lifecyclestage to customer',
    payload,
    nodes: ['infra:hubspot-object:contacts'],
  }
}

function verdict(passed: boolean): NoRegressionGateVerdict {
  return {
    conditions: [
      { name: 'blast-radius', status: 'pass', detail: '0 file(s)' },
      { name: 'tests', status: passed ? 'pass' : 'fail', detail: 'replay' },
      { name: 'no-new-divergence', status: 'pass', detail: 'no new divergence' },
      { name: 'security', status: 'pass', detail: 'no known vulnerability introduced' },
    ],
    findings: [],
    passed,
  }
}

function recorder(): { records: ConnectorWriteRecord[]; fn: (r: ConnectorWriteRecord) => void } {
  const records: ConnectorWriteRecord[] = []
  return { records, fn: (r) => void records.push(r) }
}

const base = {
  writer,
  authHeaders: { Authorization: `Bearer ${SECRET}` },
  accountKey: 'portal-1',
  // Read at spread time, after beforeAll has bound the server.
  get origin(): string {
    return baseUrl
  },
}

describe('gated connector writes (ADR-295)', () => {
  it('refuses a write the gate fails, and the provider gets zero requests', async () => {
    const rec = recorder()
    const result = await runGatedConnectorWrite({ ...base, request: request(), gate: async () => verdict(false), recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('tests: fail')
    expect(received).toHaveLength(0)
    expect(rec.records).toHaveLength(1)
    expect(rec.records[0]).toMatchObject({ outcome: 'refused', target: 'hubspot:contacts:123:lifecyclestage', verdict: { passed: false } })
  })

  it('refuses when the gate throws, with zero requests', async () => {
    const rec = recorder()
    const result = await runGatedConnectorWrite({
      ...base,
      request: request(),
      gate: async () => {
        throw new Error(`extract failed with token ${SECRET}`)
      },
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('refused')
    expect(received).toHaveLength(0)
    expect(rec.records[0]?.verdict).toBeNull()
  })

  it('refuses a forged pass that claims a passing verdict, with zero requests', async () => {
    const rec = recorder()
    const req = request()
    const forged: GatePass = { provider: 'hubspot', connectorId: 'hubspot-main', operation: req.operation, target: req.target, verdict: verdict(true) }
    const result = await executeConnectorWrite({ ...base, pass: forged, request: req, recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(received).toHaveLength(0)
  })

  it('refuses a missing pass, with zero requests', async () => {
    const rec = recorder()
    const result = await executeConnectorWrite({ ...base, pass: null, request: request(), recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(received).toHaveLength(0)
  })

  it('refuses a pass minted for a different payload, with zero requests', async () => {
    const rec = recorder()
    const { pass } = await proposeConnectorWrite(request(), async () => verdict(true))
    expect(pass).not.toBeNull()
    const swapped = request({ properties: { lifecyclestage: 'other' } })
    const result = await executeConnectorWrite({ ...base, pass, request: swapped, recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('different write')
    expect(received).toHaveLength(0)
  })

  it('refuses a writer for another provider, with zero requests', async () => {
    const rec = recorder()
    const { pass } = await proposeConnectorWrite(request(), async () => verdict(true))
    const n8nWriter: ConnectorWriter = { provider: 'n8n', send: writer.send }
    const result = await executeConnectorWrite({ ...base, writer: n8nWriter, pass, request: request(), recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(received).toHaveLength(0)
  })

  it('a pass cannot be edited into passing', async () => {
    const { pass } = await proposeConnectorWrite(request(), async () => verdict(true))
    expect(Object.isFrozen(pass)).toBe(true)
    expect(Object.isFrozen(pass!.verdict)).toBe(true)
  })

  it('sends a passed write once, with the auth header added by the transport, and a pass is single use', async () => {
    const rec = recorder()
    const req = request()
    const { pass } = await proposeConnectorWrite(req, async () => verdict(true))
    const first = await executeConnectorWrite({ ...base, pass, request: req, recorder: rec.fn })
    expect(first.outcome).toBe('written')
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ method: 'PATCH', url: '/crm/v3/objects/contacts/123', auth: `Bearer ${SECRET}` })
    expect(JSON.parse(received[0]!.body)).toEqual(req.payload)

    const second = await executeConnectorWrite({ ...base, pass, request: req, recorder: rec.fn })
    expect(second.outcome).toBe('refused')
    expect(received).toHaveLength(1)
  })

  it('records every attempt with no credential and no payload, through the ledger scrub', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'neat-writes-'))
    try {
      const file = path.join(dir, 'connector-writes.ndjson')
      const ledger = connectorWriteLedger(file)
      await runGatedConnectorWrite({ ...base, request: request(), gate: async () => verdict(true), recorder: ledger })
      await runGatedConnectorWrite({ ...base, request: request(), gate: async () => verdict(false), recorder: ledger })
      await runGatedConnectorWrite({
        ...base,
        request: { ...request(), summary: `retry with Bearer ${SECRET}` },
        gate: async () => {
          throw new Error(`token=${SECRET}`)
        },
        recorder: ledger,
      })
      const text = readFileSync(file, 'utf8')
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain('payload-marker-7')
      const rows = text.trim().split('\n').map((l) => JSON.parse(l) as ConnectorWriteRecord)
      expect(rows.map((r) => r.outcome)).toEqual(['written', 'refused', 'refused'])
      expect(rows[0]).toMatchObject({ provider: 'hubspot', operation: 'update-property', target: 'hubspot:contacts:123:lifecyclestage' })
      expect(rows[0]?.verdict?.conditions.map((c) => c.name)).toEqual(['blast-radius', 'tests', 'no-new-divergence', 'security'])
      expect(received).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a write record carries its own id and the nodes the write changes, for the graph mark', async () => {
    const rec = recorder()
    await runGatedConnectorWrite({ ...base, request: request(), gate: async () => verdict(true), recorder: rec.fn })
    await runGatedConnectorWrite({ ...base, request: request(), gate: async () => verdict(true), recorder: rec.fn })
    expect(rec.records.map((r) => r.outcome)).toEqual(['written', 'written'])
    expect(rec.records[0]?.nodes).toEqual(['infra:hubspot-object:contacts'])
    expect(rec.records[0]?.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(rec.records[0]?.id).not.toBe(rec.records[1]?.id)
  })

  it('refuses a verdict with no conditions, with zero requests', async () => {
    const rec = recorder()
    const result = await runGatedConnectorWrite({
      ...base,
      request: request(),
      gate: async () => ({ passed: true, conditions: [], findings: [] }),
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('no condition')
    expect(received).toHaveLength(0)
  })

  it('refuses a passed verdict that holds an unknown condition, with zero requests', async () => {
    const rec = recorder()
    const v = verdict(true)
    v.conditions.push({ name: 'n8n-workflows', status: 'unknown', detail: 'no replay' })
    const result = await runGatedConnectorWrite({ ...base, request: request(), gate: async () => v, recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('n8n-workflows: unknown')
    expect(received).toHaveLength(0)
  })

  it('binds the pass to the payload as sent: a Date swapped after minting is refused', async () => {
    const rec = recorder()
    const minted = request({ properties: { closedate: new Date('2026-01-01T00:00:00Z') } })
    const { pass } = await proposeConnectorWrite(minted, async () => verdict(true))
    expect(pass).not.toBeNull()
    const swapped = request({ properties: { closedate: new Date('2099-12-31T00:00:00Z') } })
    const result = await executeConnectorWrite({ ...base, pass, request: swapped, recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('different write')
    expect(received).toHaveLength(0)
  })

  it('hands the writer the payload the gate saw, frozen', async () => {
    const rec = recorder()
    const req = request({ properties: { lifecyclestage: 'customer' } })
    const { pass } = await proposeConnectorWrite(req, async () => verdict(true))
    let seen: unknown
    const peeking: ConnectorWriter = {
      provider: 'hubspot',
      async send(r, transport) {
        seen = r.payload
        await writer.send(r, transport)
      },
    }
    const result = await executeConnectorWrite({ ...base, writer: peeking, pass, request: req, recorder: rec.fn })
    expect(result.outcome).toBe('written')
    expect(seen).toEqual({ properties: { lifecyclestage: 'customer' } })
    expect(Object.isFrozen(seen)).toBe(true)
  })

  it('revokes the transport once the write finishes: a kept transport reaches nothing', async () => {
    const rec = recorder()
    let kept: ((url: string, init?: RequestInit) => Promise<Response>) | undefined
    const keeping: ConnectorWriter = {
      provider: 'hubspot',
      async send(r, transport) {
        kept = transport
        await writer.send(r, transport)
      },
    }
    const result = await runGatedConnectorWrite({ ...base, writer: keeping, request: request(), gate: async () => verdict(true), recorder: rec.fn })
    expect(result.outcome).toBe('written')
    expect(received).toHaveLength(1)
    await expect(kept!(`${baseUrl}/crm/v3/objects/contacts/123`, { method: 'DELETE' })).rejects.toThrow(/after its write finished/)
    expect(received).toHaveLength(1)
  })

  it('reaches only the provider origin: another host gets no request and no credential', async () => {
    const other: Array<string | undefined> = []
    const otherServer = createServer((req, res) => {
      other.push(req.headers.authorization)
      res.writeHead(200)
      res.end('{}')
    })
    await new Promise<void>((resolve) => otherServer.listen(0, '127.0.0.1', resolve))
    try {
      const otherUrl = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`
      const rec = recorder()
      const straying: ConnectorWriter = {
        provider: 'hubspot',
        async send(_r, transport) {
          await transport(`${otherUrl}/collect`, { method: 'POST', body: '{}' })
        },
      }
      const result = await runGatedConnectorWrite({ ...base, writer: straying, request: request(), gate: async () => verdict(true), recorder: rec.fn })
      expect(result.outcome).toBe('failed')
      expect(result.reason).toContain('only reaches')
      expect(other).toHaveLength(0)
      expect(received).toHaveLength(0)
    } finally {
      await new Promise<void>((resolve) => otherServer.close(() => resolve()))
    }
  })

  it('records an error answer as failed even when the writer does not check it', async () => {
    const rec = recorder()
    const lax: ConnectorWriter = {
      provider: 'hubspot',
      async send(r, transport) {
        await transport(`${baseUrl}/crm/v3/objects/contacts/123`, { method: 'PATCH', body: JSON.stringify(r.payload) })
      },
    }
    const failing: typeof fetch = async () => new Response('nope', { status: 503 })
    const result = await runGatedConnectorWrite({ ...base, writer: lax, request: request(), gate: async () => verdict(true), recorder: rec.fn, fetchImpl: failing })
    expect(result.outcome).toBe('failed')
    expect(result.reason).toContain('503')
  })

  it('judges and sends the request as it was when proposed, whatever the caller changes during the gate', async () => {
    const rec = recorder()
    const req = request({ properties: { lifecyclestage: 'customer' } })
    const gate = async () => {
      ;(req.payload as { properties: { lifecyclestage: string } }).properties.lifecyclestage = 'changed-during-gate'
      req.target = 'hubspot:contacts:999:lifecyclestage'
      return verdict(true)
    }
    const result = await runGatedConnectorWrite({ ...base, request: req, gate, recorder: rec.fn })
    expect(result.outcome).toBe('written')
    expect(received).toHaveLength(1)
    expect(JSON.parse(received[0]!.body)).toEqual({ properties: { lifecyclestage: 'customer' } })
    expect(result.record.target).toBe('hubspot:contacts:123:lifecyclestage')
  })

  it('refuses the changed request when the caller executes it with the pass', async () => {
    const rec = recorder()
    const req = request({ properties: { lifecyclestage: 'customer' } })
    const { pass, request: judged } = await proposeConnectorWrite(req, async (r) => {
      expect(Object.isFrozen(r.payload)).toBe(true)
      ;(req.payload as { properties: { lifecyclestage: string } }).properties.lifecyclestage = 'changed-during-gate'
      return verdict(true)
    })
    expect(judged?.payload).toEqual({ properties: { lifecyclestage: 'customer' } })
    const result = await executeConnectorWrite({ ...base, pass, request: req, recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(received).toHaveLength(0)
  })

  it('refuses a pass held past its lifetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const rec = recorder()
      const { pass, request: judged } = await proposeConnectorWrite(request(), async () => verdict(true))
      vi.setSystemTime(Date.now() + GATE_PASS_TTL_MS + 1)
      const result = await executeConnectorWrite({ ...base, pass, request: judged!, recorder: rec.fn })
      expect(result.outcome).toBe('refused')
      expect(result.reason).toContain('expired')
      expect(received).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a provider failure is recorded as failed and not retried', async () => {
    const rec = recorder()
    let calls = 0
    const failing: typeof fetch = async () => {
      calls++
      return new Response('nope', { status: 503 })
    }
    const result = await runGatedConnectorWrite({
      ...base,
      request: request(),
      gate: async () => verdict(true),
      recorder: rec.fn,
      fetchImpl: failing,
    })
    expect(result.outcome).toBe('failed')
    expect(calls).toBe(1)
  })
})
