import { describe, it, expect } from 'vitest'
import { CASES_LIMIT, QaCaseSchema, QaConfigSchema, QaStepSchema } from '../src/sandbox/qa-config.js'

// `cases` in `.neat/qa.json` (sandbox-qa.md §4 and §9, neat#1987).

const request = { method: 'POST', path: '/orders', body: { sku: 'a' } }
const fullCase = {
  name: 'order emails the buyer once under a 429',
  service: 'web',
  profiles: ['seed'],
  request,
  expect: { status: 201 },
  faults: [{ host: 'api.mail.test', method: 'POST', path: '/v1/send', fault: '429' }],
  effects: [
    {
      host: 'api.mail.test',
      method: 'POST',
      path: '/v1/send',
      exactly: 1,
      recipients: { fields: ['to', 'message.cc'], distinct: 1, values: ['buyer@example.test'] },
    },
  ],
}

describe('a case', () => {
  it('accepts the contract example and a bare case', () => {
    expect(QaCaseSchema.safeParse(fullCase).success).toBe(true)
    expect(QaCaseSchema.safeParse({ name: 'ping', request: { path: '/' } }).success).toBe(true)
    expect(QaConfigSchema.safeParse({ steps: [], cases: [fullCase] }).success).toBe(true)
  })

  it('has exactly the step shape for request and expect', () => {
    // The same request and expect pass or fail on both.
    const step = { name: 's', request, expect: { status: 201 } }
    expect(QaStepSchema.safeParse(step).success).toBe(true)
    for (const bad of [
      { ...request, extra: 1 },
      { method: 'GET', path: '/x', body: 'no' },
      { path: 'no-slash' },
      { method: 'POST', path: '/x', body: 'x'.repeat(8001) },
    ]) {
      expect(QaStepSchema.safeParse({ ...step, request: bad }).success).toBe(false)
      expect(QaCaseSchema.safeParse({ ...fullCase, request: bad }).success).toBe(false)
    }
    expect(QaCaseSchema.safeParse({ ...fullCase, expect: { status: 201, class: ['2xx'] } }).success).toBe(false)
  })

  it('accepts expect.class on a case, as on a step', () => {
    for (const expectation of [{ class: ['2xx'] }, { class: ['2xx', '3xx', '4xx'] }, { class: ['4xx'], bodyContains: 'out of stock' }]) {
      expect(QaCaseSchema.safeParse({ ...fullCase, expect: expectation }).success).toBe(true)
      expect(QaStepSchema.safeParse({ name: 's', request, expect: expectation }).success).toBe(true)
    }
    expect(QaCaseSchema.safeParse({ ...fullCase, expect: { class: [] } }).success).toBe(false)
  })

  it('counts rows per table, exactly or atMost, and takes only a plain table name', () => {
    const rows = (r: unknown) => QaCaseSchema.safeParse({ ...fullCase, rows: [r] }).success
    expect(rows({ table: 'orders', exactly: 1 })).toBe(true)
    expect(rows({ table: 'shop.order_lines', atMost: 0 })).toBe(true)
    for (const bad of [{ table: 'orders' }, { table: 'orders', exactly: 1, atMost: 1 }, { table: 'orders"; DROP TABLE x', exactly: 1 }, { table: 'a.b.c', exactly: 1 }, { table: 'orders', exactly: -1 }]) {
      expect(rows(bad)).toBe(false)
    }
    expect(QaCaseSchema.safeParse({ ...fullCase, rows: [] }).success).toBe(false)
  })

  it('takes the six faults, optionally narrowed, and nothing else', () => {
    for (const fault of ['429', '500', '401', 'timeout', 'slow-once', 'observed']) {
      expect(QaCaseSchema.safeParse({ ...fullCase, faults: [{ host: 'api.mail.test', fault }] }).success).toBe(true)
    }
    for (const f of [
      { host: 'api.mail.test', fault: '503' },
      { host: 'https://api.mail.test', fault: '500' },
      { host: 'api.mail.test', path: '/v1/send?x=1', fault: '500' },
      { host: 'api.mail.test', fault: '500', status: 500 },
    ]) {
      expect(QaCaseSchema.safeParse({ ...fullCase, faults: [f] }).success).toBe(false)
    }
  })

  it('needs exactly or atMost, not both, on an effect, or recipients', () => {
    const effect = fullCase.effects[0]!
    const { exactly: _e, recipients: _r, ...bare } = effect
    expect(QaCaseSchema.safeParse({ ...fullCase, effects: [{ ...bare, atMost: 1 }] }).success).toBe(true)
    expect(QaCaseSchema.safeParse({ ...fullCase, effects: [{ ...bare, exactly: 1, atMost: 1 }] }).success).toBe(false)
    expect(QaCaseSchema.safeParse({ ...fullCase, effects: [bare] }).success).toBe(false)
    expect(QaCaseSchema.safeParse({ ...fullCase, effects: [{ ...bare, recipients: { fields: ['to'], distinct: 2 } }] }).success).toBe(true)
    // An effect is keyed per host, method and path template.
    const { method: _m, ...noMethod } = effect
    expect(QaCaseSchema.safeParse({ ...fullCase, effects: [noMethod] }).success).toBe(false)
  })

  it('checks recipients: fields named, distinct or values given, no unknown keys', () => {
    const effect = fullCase.effects[0]!
    for (const recipients of [
      { fields: [], distinct: 1 },
      { fields: ['to'] },
      { fields: ['to;drop'], distinct: 1 },
      { fields: ['to'], distinct: 1, hashes: ['x'] },
    ]) {
      expect(QaCaseSchema.safeParse({ ...fullCase, effects: [{ ...effect, recipients }] }).success).toBe(false)
    }
  })

  it('rejects unknown case fields, a bad service or profile name, and too many cases', () => {
    expect(QaCaseSchema.safeParse({ ...fullCase, timeout: 5 }).success).toBe(false)
    expect(QaCaseSchema.safeParse({ ...fullCase, service: '../web' }).success).toBe(false)
    expect(QaCaseSchema.safeParse({ ...fullCase, profiles: [] }).success).toBe(false)
    const many = Array.from({ length: CASES_LIMIT + 1 }, (_, i) => ({ ...fullCase, name: `c${i}` }))
    expect(QaConfigSchema.safeParse({ cases: many }).success).toBe(false)
  })
})
