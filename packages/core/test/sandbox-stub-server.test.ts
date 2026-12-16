import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { CaseEffect, CaseFault } from '@neat.is/types'
import { createStub, type Stub } from '../src/sandbox/stub-server.js'
import type { StubPlan } from '../src/sandbox/stub-plan.js'

// The stub's request handler, in process with no Docker (sandbox-qa.md §8 and §9, neat#1987).

const plan: StubPlan = {
  hosts: [{ host: 'api.pay.test', observedErrorStatus: 503 }, { host: 'api.mail.test' }],
  unservable: [],
  fixtures: [
    { host: 'api.pay.test', method: 'GET', path: '/v1/items/{id}', status: 200, body: { kind: 'any' } },
    { host: 'api.pay.test', method: 'GET', path: '/v1/items/special', status: 404 },
  ],
}

interface Reply {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

let server: http.Server
let port: number
let stub: Stub

function call(host: string, method: string, path: string, body?: unknown, timeoutMs = 2000, contentType?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const type = contentType ?? 'application/json'
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: { host: `${host}:443`, ...(payload ? { 'content-type': type } : {}) } },
      (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      },
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

beforeEach(async () => {
  stub = createStub({ plan, slowOnceMs: 60 })
  server = http.createServer(stub.handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})

afterEach(async () => {
  stub.close()
  server.closeAllConnections()
  await new Promise<void>((r) => server.close(() => r()))
})

describe('answers', () => {
  it('serves the most specific fixture, else 200 {}, and logs each answer with method, concrete path and template', async () => {
    stub.activateCase({})
    expect(await call('api.pay.test', 'GET', '/v1/items/special?x=1')).toMatchObject({ status: 404 })
    expect(await call('API.pay.test', 'get', '/v1/items/7')).toMatchObject({ status: 200, body: '{"kind":"any"}' })
    expect(await call('api.mail.test', 'POST', '/v1/send', { to: 'a@x.test' })).toMatchObject({ status: 200, body: '{}' })
    expect(stub.log().map(({ ms: _ms, ...r }) => r)).toEqual([
      { host: 'api.pay.test', method: 'GET', path: '/v1/items/special', template: '/v1/items/special', status: 404 },
      { host: 'api.pay.test', method: 'GET', path: '/v1/items/7', template: '/v1/items/{id}', status: 200 },
      { host: 'api.mail.test', method: 'POST', path: '/v1/send', status: 200 },
    ])
  })
})

describe('vendor answer packs', () => {
  it("answers from a pack below the repo's fixtures and logs the pack that answered", async () => {
    const packed = createStub({ plan: { ...plan, packs: [
      { host: 'api.pay.test', method: 'GET', path: '/v1/items/{id}', status: 200, body: { from: 'pack' }, pack: 'pay@1' },
      { host: 'api.mail.test', method: 'POST', path: '/v1/send', status: 202, body: { id: 'm1' }, pack: 'mail@1' },
    ] } })
    const local = http.createServer(packed.handler)
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', () => r()))
    const was = port
    port = (local.address() as AddressInfo).port
    try {
      packed.activateCase({})
      expect(await call('api.pay.test', 'GET', '/v1/items/7')).toMatchObject({ status: 200, body: '{"kind":"any"}' })
      expect(await call('api.mail.test', 'POST', '/v1/send', { to: 'a@x.test' })).toMatchObject({ status: 202, body: '{"id":"m1"}' })
      expect(packed.log().map(({ ms: _ms, ...r }) => r)).toEqual([
        { host: 'api.pay.test', method: 'GET', path: '/v1/items/7', template: '/v1/items/{id}', status: 200 },
        { host: 'api.mail.test', method: 'POST', path: '/v1/send', template: '/v1/send', pack: 'mail@1', status: 202 },
      ])
    } finally {
      port = was
      local.closeAllConnections()
      await new Promise<void>((r) => local.close(() => r()))
    }
  })
})

describe('faults, each proven served in the log', () => {
  const f = (fault: CaseFault['fault'], extra: Partial<CaseFault> = {}): CaseFault => ({ host: 'api.pay.test', fault, ...extra }) as CaseFault

  it('serves 429 with Retry-After: 1, 500 and 401', async () => {
    for (const [fault, status] of [['429', 429], ['500', 500], ['401', 401]] as const) {
      stub.activateCase({ faults: [f(fault)] })
      const reply = await call('api.pay.test', 'GET', '/v1/items/7')
      expect(reply.status).toBe(status)
      if (fault === '429') expect(reply.headers['retry-after']).toBe('1')
      expect(stub.log()).toEqual([expect.objectContaining({ fault, status, path: '/v1/items/7' })])
    }
  })

  it('narrows a fault by method and path, and logs the fault on a request with no template too', async () => {
    stub.activateCase({ faults: [f('500', { method: 'POST', path: '/v1/charge/{id}' })] })
    expect((await call('api.pay.test', 'GET', '/v1/charge/1')).status).toBe(200)
    expect((await call('api.pay.test', 'POST', '/v1/charge/1')).status).toBe(500)
    stub.activateCase({ faults: [f('500')] })
    await call('api.pay.test', 'DELETE', '/anything')
    expect(stub.log()).toEqual([expect.objectContaining({ method: 'DELETE', path: '/anything', fault: '500' })])
  })

  it("serves observed as the host's last production error, and leaves it unserved when there is none", async () => {
    stub.activateCase({ faults: [f('observed')] })
    expect((await call('api.pay.test', 'GET', '/v1/x')).status).toBe(503)
    expect(stub.log()[0]).toMatchObject({ fault: 'observed', status: 503 })
    stub.activateCase({ faults: [f('observed', { host: 'api.mail.test' })] })
    expect((await call('api.mail.test', 'GET', '/v1/x')).status).toBe(200)
    expect(stub.log()[0]!.fault).toBeUndefined()
  })

  it('holds a timeout unanswered, logged as served with no status, until the case moves on', async () => {
    stub.activateCase({ faults: [f('timeout')] })
    await expect(call('api.pay.test', 'GET', '/v1/x', undefined, 150)).rejects.toThrow()
    expect(stub.log()).toEqual([expect.objectContaining({ fault: 'timeout', status: null })])
    stub.activateCase({})
    expect((await call('api.pay.test', 'GET', '/v1/x')).status).toBe(200)
  })

  it('delays only the first matching request for slow-once, then answers normally', async () => {
    stub.activateCase({ faults: [f('slow-once')] })
    const first = await call('api.pay.test', 'GET', '/v1/items/7')
    const second = await call('api.pay.test', 'GET', '/v1/items/7')
    expect([first.status, second.status]).toEqual([200, 200])
    const [a, b] = stub.log()
    expect(a).toMatchObject({ fault: 'slow-once', template: '/v1/items/{id}' })
    expect(a!.ms).toBeGreaterThanOrEqual(50)
    expect(b!.fault).toBeUndefined()
  })
})

describe('side effects', () => {
  const effect: CaseEffect = { host: 'api.mail.test', method: 'POST', path: '/v1/send', exactly: 1, recipients: { fields: ['to', 'cc'], distinct: 2 } }

  it('marks matching rows per effect and keeps recipients only as hashes', async () => {
    stub.activateCase({ effects: [effect, { host: 'api.mail.test', method: 'POST', path: '/v1/{op}', atMost: 5 }] })
    await call('api.mail.test', 'POST', '/v1/send', { to: 'buyer@example.test', cc: ['ops@example.test', ' buyer@example.test '], secret: 'x' })
    const [row] = stub.log()
    // Both effects count the one request (§9: counted independently).
    expect(row!.effects!.map((e) => e.effect)).toEqual([0, 1])
    const hashes = row!.effects![0]!.recipients!
    expect(hashes).toEqual([stub.hashRecipient('buyer@example.test'), stub.hashRecipient('ops@example.test')].sort())
    expect(JSON.stringify(stub.log())).not.toContain('example.test')
    expect(row!.effects![1]!.recipients).toBeUndefined()
  })
})

describe('recipient bodies the stub must read or mark unread', () => {
  const effect: CaseEffect = { host: 'api.sms.test', method: 'POST', path: '/2010-04-01/Messages.json', exactly: 1, recipients: { fields: ['To', 'message.to'], distinct: 1 } }

  it('reads a form-encoded body, the key as written or its bracket form, every repeat', async () => {
    stub.activateCase({ effects: [effect] })
    await call('api.sms.test', 'POST', '/2010-04-01/Messages.json', 'To=%2B15550001&To=%2B15550002&message%5Bto%5D=%2B15550003&Body=hi', 2000, 'application/x-www-form-urlencoded; charset=utf-8')
    const match = stub.log()[0]!.effects![0]!
    expect(match.recipientsUnread).toBeUndefined()
    expect(match.recipients).toEqual(['+15550001', '+15550002', '+15550003'].map((v) => stub.hashRecipient(v)).sort())
  })

  it('answers a 4 MB body cleanly: the client gets its 200, and the effect is unread', async () => {
    stub.activateCase({ effects: [effect] })
    const reply = await call('api.sms.test', 'POST', '/2010-04-01/Messages.json', JSON.stringify({ To: 'x', pad: 'y'.repeat(4 * 1024 * 1024) }), 5000)
    expect(reply.status).toBe(200)
    expect(stub.log()[0]!.effects![0]).toEqual({ effect: 0, recipientsUnread: true })
  })

  it('marks an oversized, a non-JSON and an empty body unread, never zero recipients', async () => {
    stub.activateCase({ effects: [effect] })
    await call('api.sms.test', 'POST', '/2010-04-01/Messages.json', JSON.stringify({ To: 'x', pad: 'y'.repeat(1024 * 1024) }))
    await call('api.sms.test', 'POST', '/2010-04-01/Messages.json', '<xml>To</xml>', 2000, 'application/xml')
    await call('api.sms.test', 'POST', '/2010-04-01/Messages.json')
    const matches = stub.log().map((r) => r.effects![0]!)
    expect(matches).toEqual([
      { effect: 0, recipientsUnread: true },
      { effect: 0, recipientsUnread: true },
      { effect: 0, recipientsUnread: true },
    ])
    // The stub still answered each one.
    expect(stub.log().map((r) => r.status)).toEqual([200, 200, 200])
  })
})

describe('cases and attempts', () => {
  it('logs per case, so a fault always belongs to the case that ran', async () => {
    stub.activateCase({ faults: [{ host: 'api.pay.test', fault: '500' } as CaseFault] })
    await call('api.pay.test', 'GET', '/v1/x')
    stub.activateCase({})
    expect(stub.log()).toEqual([])
    expect((await call('api.pay.test', 'GET', '/v1/x')).status).toBe(200)
  })

  it('makes a Flakes re-run fresh: empty log, slow-once fires again, a new hash key', async () => {
    stub.activateCase({ faults: [{ host: 'api.pay.test', fault: 'slow-once' } as CaseFault] })
    await call('api.pay.test', 'GET', '/v1/x')
    const before = stub.hashRecipient('a@x.test')
    stub.reset()
    expect(stub.log()).toEqual([])
    expect(stub.hashRecipient('a@x.test')).not.toBe(before)
    stub.activateCase({ faults: [{ host: 'api.pay.test', fault: 'slow-once' } as CaseFault] })
    await call('api.pay.test', 'GET', '/v1/x')
    expect(stub.log()[0]).toMatchObject({ fault: 'slow-once' })
  })

  it('never writes a log line', async () => {
    const spies = ['log', 'info', 'warn', 'error', 'debug'] as const
    const seen: unknown[] = []
    const saved = spies.map((k) => console[k])
    for (const k of spies) console[k] = (...a: unknown[]) => seen.push(a)
    try {
      stub.activateCase({ faults: [{ host: 'api.pay.test', fault: '500' } as CaseFault] })
      await call('api.pay.test', 'POST', '/v1/reset/token-abc', { to: 'a@x.test' })
    } finally {
      spies.forEach((k, i) => (console[k] = saved[i]!))
    }
    expect(seen).toEqual([])
  })
})
