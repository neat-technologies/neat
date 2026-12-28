import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ErrorEvent } from '@neat.is/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DB_ERROR_REDACTED, DbErrorMessages } from '@neat.is/types/redact'
import { redactSecretValues } from '../src/credential-scrub.js'
import { buildOtelReceiver, parseOtlpRequest, type OtlpTracesRequest, type ParsedSpan } from '../src/otel.js'
import { MAX_EXCEPTION_EVENTS, OtlpLimitCounter, TEXT_KEYS, limitOtlpRequest, otlpLimits } from '../src/otlp-limits.js'
import { IDENTITY_KEYS, MAX_FIELD_CHARS, capStack, capText } from '../src/text-cap.js'
import { readErrorEvents } from '../src/ingest.js'
import { scrubLedgerAtRest } from '../src/ledger-scrub.js'
import { deepestApplicationFrame } from '../src/stacktrace.js'

// otel-ingest.md, §Ingest caps the size of a text field and the exception events on a span.

const quiet = (): OtlpLimitCounter => new OtlpLimitCounter(() => {})
const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } })
const exception = (attrs: Record<string, string>) => ({ name: 'exception', attributes: Object.entries(attrs).map(([k, v]) => attr(k, v)) })
const span = (over: Record<string, unknown> = {}) => ({ traceId: 't1', spanId: 's1', name: 'work', kind: 2, startTimeUnixNano: '1', endTimeUnixNano: '2', ...over })
const request = (spans: unknown[], resource: unknown[] = [attr('service.name', 'shop')]): OtlpTracesRequest =>
  ({ resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ spans }] }] }) as OtlpTracesRequest
const parse = (spans: unknown[], redact = true): ParsedSpan[] => parseOtlpRequest(request(spans), { redact, memory: new DbErrorMessages() })
const words = (n: number): string => 'some words '.repeat(Math.ceil(n / 11)).slice(0, n)
const NOTE = /\[cut by NEAT: (\d+) of (\d+) characters left out\]/

afterEach(() => vi.restoreAllMocks())

describe('text over the limit', () => {
  it('is cut at a whole word and says by how much', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const long = words(100_000)
    const [s] = parse([span({ attributes: [attr('app.note', long)], status: { code: 2, message: long }, events: [exception({ 'exception.message': long })] })])
    for (const stored of [s!.attributes['app.note'], s!.errorMessage, s!.exception!.message] as string[]) {
      expect(stored.length).toBeLessThanOrEqual(MAX_FIELD_CHARS)
      const [note, left, total] = NOTE.exec(stored)!
      const kept = stored.slice(0, -note.length).trimEnd()
      expect(long.startsWith(kept)).toBe(true)
      expect(long[kept.length]).toBe(' ')
      expect([Number(left), Number(total)]).toEqual([long.length - kept.length, long.length])
    }
  })

  it('is left alone at the limit, and in an array each string is held to it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const at = words(MAX_FIELD_CHARS)
    const [s] = parse([span({ attributes: [attr('app.note', at), { key: 'app.list', value: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: `${at} b` }] } } }] })])
    expect(s!.attributes['app.note']).toBe(at)
    const list = s!.attributes['app.list'] as string[]
    expect(list[0]).toBe('a')
    expect(list[1]).toMatch(NOTE)
  })

  it('never changes the request it was handed', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const body = request([span({ attributes: [attr('app.note', words(70_000))] })])
    const before = JSON.stringify(body)
    parseOtlpRequest(body)
    expect(JSON.stringify(body)).toBe(before)
  })
})

describe('a cut and a secret', () => {
  // One word of the secret is a part of it: none may survive, wherever the cut falls.
  const parts = ['Zq7xKw9aa', 'pLm3vRt8bb', 'yHb5nJc2cc', 'dFs6gTa4dd']
  const solid = parts.join('')
  const spaced = parts.join(' ')
  const lined = parts.join('\n')
  const b64 = (t: string): string => Buffer.from(t).toString('base64url')
  const jwt = `eyJ${b64(parts[0]!)}.eyJ${b64(solid)}.${b64(solid)}`
  const forms: Array<[string, string[]]> = [
    ...[
      `password: "${spaced}"`, `{"token": "${spaced}", "a": 1}`, `{"password": "${lined}"}`, `"token":\n  "${spaced}"`,
      `API_TOKEN='${spaced}'`, `process.env.DB_PASSWORD || "${spaced}"`, `os.getenv("API_KEY",\n  "${spaced}")`,
      `Bearer ${solid}`, `Authorization: Basic ${solid}`, `https://user:${solid}@host/a`, `NPM_TOKEN=${solid}`,
      `//registry.npmjs.org/:_authToken=${solid}`, `ghp_${solid}`, `failed with password ${solid}`, `password=${solid}`,
      `-----BEGIN PRIVATE KEY-----\n${lined}\n-----END PRIVATE KEY-----`,
    ].map((f): [string, string[]] => [f, parts]),
    [jwt, [b64(solid).slice(0, 12)]],
  ]
  const LIMIT = 400

  it('leaves no part of it at any offset, at the start or the end of what is kept', () => {
    for (const [form, secret] of forms) {
      expect(secret.filter((p) => redactSecretValues(` ${form} then`).includes(p)), form).toEqual([])
      for (let before = 0; before <= LIMIT + 200; before++) {
        const text = `${words(before)} ${form} ${words(LIMIT * 2 - before)}`
        const frames = `${words(before)}\n${form}\n${'    at f (/app/a.js:1:2)\n'.repeat(3)}${words(LIMIT - before / 2)}`
        for (const cut of [capText(redactSecretValues(text), LIMIT), capStack(redactSecretValues(frames), LIMIT)]) {
          expect(secret.filter((p) => redactSecretValues(cut.text).includes(p)), `${form.slice(0, 20)} at ${before}`).toEqual([])
        }
      }
    }
  })

  it('goes through that cut in every field', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const [form, secret] of forms) {
      const text = `${words(MAX_FIELD_CHARS - 96 - Math.floor(form.length / 2))} ${form} ${words(9_000)}`
      const stack = `Error: failed\n${words(MAX_FIELD_CHARS / 2 - 70 - Math.floor(form.length / 2))}\n${form}\n${'    at f (/app/a.js:1:2)\n'.repeat(3_000)}`
      const spans = [
        span({ attributes: [attr('app.note', text), { key: 'app.list', value: { arrayValue: { values: [{ stringValue: text }] } } }], status: { code: 2, message: text } }),
        span({ events: [exception({ 'exception.message': text, 'exception.stacktrace': stack })] }),
        span({ attributes: [attr('db.system', 'redis'), attr('db.statement', `GET ${text}`)] }),
      ]
      const stored = parse(spans).flatMap((s) => [s.errorMessage, s.exception?.message, s.exception?.stacktrace, ...Object.values(s.attributes).flat()]).filter((v) => typeof v === 'string' && v !== 'redis')
      expect(stored).toHaveLength(6)
      for (const v of stored) {
        expect(v).toMatch(NOTE)
        expect(secret.filter((p) => String(v).includes(p)), form).toEqual([])
      }
    }
  })
})

describe('a statement and a secret', () => {
  it('leaves no part of it, wherever the masked part ends', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const parts = ['Zq7xKw9aa', 'pLm3vRt8bb', 'yHb5nJc2cc', 'dFs6gTa4dd']
    const solid = parts.join('')
    for (const form of [`ghp_${solid}`, `token=${solid}`, `"token": "${parts.join(' ')}"`, `/* https://u:${solid}@h/x */`, `-----BEGIN PRIVATE KEY-----\n${parts.join('\n')}\n-----END PRIVATE KEY-----`]) {
      for (let into = 0; into <= form.length + 2; into++) {
        const lead = `SELECT id FROM orders WHERE ${'a = b OR '.repeat(4_000)}`.slice(0, 32_768 - into)
        const stored = parse([span({ kind: 3, attributes: [attr('db.system', 'postgresql'), attr('db.statement', `${lead} ${form} ${'OR a = b '.repeat(9_000)}`)] })])[0]!.attributes['db.statement'] as string
        expect(stored).toMatch(/^SELECT .*FROM orders.*NEAT/s)
        expect(parts.filter((p) => stored.includes(p.slice(0, 5))), `${form.slice(0, 12)} at ${into}`).toEqual([])
      }
    }
  })
})

describe('a value of the wrong type', () => {
  const long = words(1_000_000)
  const one = (attribute: unknown): ParsedSpan | undefined => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    return parse([span({ attributes: [attribute] })])[0]
  }
  const FIELDS = ['stringValue', 'boolValue', 'intValue', 'doubleValue']

  it('is read as text when it is text, and held to the limit', () => {
    for (const field of FIELDS) {
      const alone = one({ key: 'app.note', value: { [field]: long } })!.attributes['app.note']
      expect(alone, field).toMatch(NOTE)
      expect(String(alone).length, field).toBeLessThanOrEqual(MAX_FIELD_CHARS)
      expect(one({ key: 'app.note', value: { arrayValue: { values: [{ [field]: long }] } } })!.attributes['app.note']).toEqual([expect.stringMatching(NOTE)])
      expect(one({ key: 'http.route', value: { [field]: long } }), field).toBeUndefined()
      if (field !== 'stringValue') expect(one({ key: 'app.note', value: { stringValue: null, [field]: long } })!.attributes['app.note']).toMatch(NOTE)
    }
  })

  it('is dropped when it is an object or a list, and refuses the span when it is an identity', () => {
    for (const field of FIELDS) {
      for (const bad of [[long], { a: long }]) {
        expect(one({ key: 'app.note', value: { [field]: bad } })!.attributes['app.note'], field).toBeNull()
        expect(one({ key: 'http.route', value: { [field]: bad } }), field).toBeUndefined()
      }
    }
    for (const key of ['traceId', 'spanId', 'parentSpanId', 'name', 'startTimeUnixNano', 'endTimeUnixNano', 'kind']) expect(parse([span({ [key]: [long] })]), key).toEqual([])
    expect(parse([span({ status: { code: [long] } })])).toEqual([])
    expect(parse([span({ status: { code: 2, message: [long] } })])[0]!.errorMessage).toBeUndefined()
    expect(parse([span({ events: [{ name: [long] }] })])).toEqual([])
  })

  it('leaves the rest of a batch that holds nothing readable', () => {
    const odd = [null, 7, 'x', span({ attributes: 'x', events: 'x', status: 'x' }), span({ attributes: [null, { key: 3 }, { key: 'a' }, { key: 'b', value: null }], events: [null, 4] }), span({ spanId: 'good' })]
    expect(parse(odd).map((s) => s.spanId)).toEqual(['s1', 's1', 'good'])
    expect(parseOtlpRequest(request([span()], [{ key: 'service.name', value: { stringValue: ['x'] } }, null]))).toEqual([])
    expect(parseOtlpRequest({ resourceSpans: 'x' } as never)).toEqual([])
    expect(parseOtlpRequest({ resourceSpans: [null, { scopeSpans: [null, { spans: 'x' }] }] } as never)).toEqual([])
  })

  it('keeps numbers, booleans and enum names as they were', () => {
    const attributes = [{ key: 'a', value: { boolValue: false } }, { key: 'b', value: { intValue: '42' } }, { key: 'c', value: { doubleValue: 1.5 } }, { key: 'd', value: { doubleValue: 'NaN' } }, { key: 'e', value: { intValue: 0 } }]
    expect(parse([span({ attributes })])[0]!.attributes).toEqual({ a: false, b: 42, c: 1.5, d: 'NaN', e: 0 })
    expect(parse([span({ kind: 'SPAN_KIND_SERVER' })])).toHaveLength(1)
  })
})

describe('a record stored before the limit', () => {
  it('is held to it when it is read back, and by the rewrite at rest', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'neat-limits-'))
    const file = path.join(dir, 'errors.ndjson')
    const text = words(200_000)
    const row = { id: 'a:b', timestamp: '2026-01-01T00:00:00.000Z', service: 'shop', traceId: 'a', spanId: 'b', affectedNode: 'service:shop', errorMessage: text, exceptionStacktrace: `Error: x\n${'    at f (/app/a.js:1:2)\n'.repeat(9_000)}`, attributes: { 'app.note': text, 'app.list': [text], 'http.route': text, 'http.method': 'GET' } }
    writeFileSync(file, `${JSON.stringify(row)}\n`)
    const check = (ev: ErrorEvent): void => {
      for (const t of [ev.errorMessage, ev.exceptionStacktrace, ev.attributes!['app.note'], (ev.attributes!['app.list'] as string[])[0]]) {
        expect(t).toMatch(NOTE)
        expect(String(t).length).toBeLessThanOrEqual(MAX_FIELD_CHARS)
      }
      expect(ev.attributes).not.toHaveProperty(['http.route'])
      expect(ev.attributes!['http.method']).toBe('GET')
    }
    const read = await readErrorEvents(file)
    check(read[0]!)
    expect(await scrubLedgerAtRest(file)).toMatchObject({ status: 'rewritten', scrubbed: 1 })
    const once = JSON.parse(readFileSync(file, 'utf8')) as ErrorEvent
    check(once)
    expect(once).toEqual(read[0])
    expect((await readErrorEvents(file))[0]).toEqual(once)
    rmSync(dir, { recursive: true })
  })
})

describe('a stack trace over the limit', () => {
  const stackOf = (stack: string): string => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const [s] = parse([span({ status: { code: 2 }, events: [exception({ 'exception.type': 'AppError', 'exception.stacktrace': stack })] })])
    return s!.exception!.stacktrace!
  }
  const vendor = (n: number): string => Array.from({ length: n }, (_, i) => `    at step${i} (/app/node_modules/lib/index.js:${i + 1}:5)`).join('\n')

  it('keeps the frame at its start', () => {
    const stored = stackOf(`AppError: failed\n    at pay (/app/src/pay.js:12:3)\n${vendor(3_000)}`)
    expect(stored.length).toBeLessThanOrEqual(MAX_FIELD_CHARS)
    expect(stored).toMatch(NOTE)
    expect(deepestApplicationFrame(stored)).toMatchObject({ file: '/app/src/pay.js', line: 12 })
  })

  it('keeps the frame at its end', () => {
    const frame = (f: string, l: number): string => `  File "${f}", line ${l}, in run\n    run()\n`
    const stored = stackOf(`Traceback (most recent call last):\n${frame('/v/site-packages/lib.py', 9).repeat(2_000)}${frame('/app/pay.py', 41)}AppError: failed`)
    expect(stored.startsWith('Traceback')).toBe(true)
    expect(stored.endsWith('AppError: failed')).toBe(true)
    expect(deepestApplicationFrame(stored)).toMatchObject({ file: '/app/pay.py', line: 41 })
  })

  it('starts its end at a frame, so a message cut in the middle leaves nothing there', () => {
    const stored = stackOf(`AppError: failed\n${vendor(600)}\n${'a line of the message\n'.repeat(4_000)}    at pay (/app/src/pay.js:12:3)`)
    const [, end] = stored.split(NOTE.exec(stored)![0])
    expect(end).toBe('\n    at pay (/app/src/pay.js:12:3)')
  })
})

describe('the exception events on a span', () => {
  it('stop at the limit, the first ones kept and other events untouched', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const events = Array.from({ length: 200 }, (_, i) => [exception({ 'exception.message': `failure ${i}` }), { name: 'message' }]).flat()
    const counter = quiet()
    const kept = limitOtlpRequest(request([span({ events })]), counter).body.resourceSpans![0]!.scopeSpans![0]!.spans![0]!.events!
    expect(kept.filter((e) => e.name === 'exception')).toHaveLength(MAX_EXCEPTION_EVENTS)
    expect(kept.filter((e) => e.name === 'message')).toHaveLength(200)
    expect(counter.health()).toMatchObject({ exceptionEventsDropped: 200 - MAX_EXCEPTION_EVENTS })
    expect(parse([span({ events })])[0]!.exception!.message).toBe('failure 0')
  })
})

describe('an identity over the limit', () => {
  const long = 'n'.repeat(MAX_FIELD_CHARS + 1)

  it('refuses the span and leaves the rest of the batch', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bad: unknown[] = [
      ...['traceId', 'spanId', 'parentSpanId', 'name', 'startTimeUnixNano'].map((k) => span({ [k]: long })),
      ...[...IDENTITY_KEYS].map((k) => span({ attributes: [attr(k, long)] })),
      span({ attributes: [attr(long, 'x')] }),
      span({ attributes: [{ key: 'http.request.header.upgrade', value: { arrayValue: { values: [{ stringValue: long }] } } }] }),
      span({ events: [exception({ 'exception.type': long })] }),
      span({ events: [{ name: long }] }),
    ]
    let refused = 0
    const spans = parseOtlpRequest(request([...bad, span({ spanId: 'good' })]), { onRefused: (n) => (refused = n) })
    expect(spans.map((s) => s.spanId)).toEqual(['good'])
    expect(refused).toBe(bad.length)
  })

  it('on the resource refuses every span under it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let refused = 0
    expect(parseOtlpRequest(request([span(), span()], [attr('service.name', long)]), { onRefused: (n) => (refused = n) })).toEqual([])
    expect(refused).toBe(2)
  })

  it('is told to the sender on both HTTP doors, still a 200, and counted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const got: string[] = []
    const app = await buildOtelReceiver({ onSpan: async (s) => void got.push(s.spanId), onProjectSpan: async (_p, s) => void got.push(s.spanId) })
    const before = otlpLimits.health().spansRefused
    for (const url of ['/v1/traces', '/projects/shop/v1/traces']) {
      const res = await app.inject({ method: 'POST', url, payload: request([span({ spanId: 'ok' }), span({ name: long })]) as object })
      expect(res.statusCode).toBe(200)
      expect(res.json().partialSuccess).toMatchObject({ rejectedSpans: 1, errorMessage: expect.stringContaining('refused') })
    }
    await app.flushPending()
    await app.close()
    expect(got).toEqual(['ok', 'ok'])
    expect(otlpLimits.health().spansRefused - before).toBe(2)
  })
})

describe('a statement over the limit', () => {
  const values = Array.from({ length: 12_000 }, (_, i) => `'v${i}'`).join(', ')
  const db = (sql: string, more: unknown[] = []) => span({ kind: 3, attributes: [attr('db.system', 'postgresql'), attr('db.statement', sql), ...more] })

  it('names no table or columns from the part that is left', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sql = `SELECT id FROM orders WHERE id IN (${values}) AND EXISTS (SELECT 1 FROM carts)`
    const [s, named] = parse([db(sql), db(sql, [attr('db.sql.table', 'orders')])])
    expect([s!.dbTable, s!.dbColumns, s!.dbSystem]).toEqual([undefined, undefined, 'postgresql'])
    expect(named!.dbTable).toBe('orders')
  })

  it('is still masked, and still says it was cut', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sql = `SELECT id FROM orders WHERE id IN (${values})`
    const masked = parse([db(sql)])[0]!.attributes['db.statement'] as string
    expect(masked).toMatch(NOTE)
    expect(masked).not.toContain("'v")
    expect(Number(NOTE.exec(masked)![2])).toBe(sql.length)
    expect(parse([db(sql)], false)[0]!.attributes['db.statement']).toMatch(NOTE)
  })
})

describe('a cut and the database error redaction', () => {
  const VALUE = 'canary-7f3a@example.com'
  const DB_MESSAGE = `invalid input syntax for type integer: "${VALUE}"`
  const dbSpan = (message: string) => span({ spanId: 'db', kind: 3, attributes: [attr('db.system', 'postgresql')], status: { code: 2, message } })
  const stored = (s: ParsedSpan[]): string => JSON.stringify(s, (_k, v) => (typeof v === 'bigint' ? String(v) : v))

  it('takes the value even where the cut splits the message that carries it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let into = 0; into <= DB_MESSAGE.length; into += 3) {
      const text = `${words(MAX_FIELD_CHARS - 97 - into)} ${DB_MESSAGE} ${words(9_000)}`
      const app = span({ status: { code: 0, message: text }, events: [exception({ 'exception.type': 'Error', 'exception.message': text, 'exception.stacktrace': `Error: ${text}\n    at a (/app/a.js:1:2)` })] })
      for (const order of [[dbSpan(DB_MESSAGE), app], [app, dbSpan(DB_MESSAGE)]]) {
        const out = parse(order)
        expect(stored(out)).not.toContain('canary')
        expect(out.find((s) => s.spanId === 's1')!.exception!.message).toBe(DB_ERROR_REDACTED)
      }
    }
  })

  it('takes it from a cut gRPC error text too', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let into = 0; into <= DB_MESSAGE.length; into += 3) {
      const text = `${words(MAX_FIELD_CHARS - 97 - into)} ${DB_MESSAGE} ${words(9_000)}`
      expect(stored(parse([dbSpan(DB_MESSAGE), span({ attributes: [attr('grpc.error_message', text)] })]))).not.toContain('canary')
    }
  })

  it('remembers a cut database message by what was sent', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const long = `${DB_MESSAGE.replaceAll(' ', '_')}${'x'.repeat(80_000)}`
    const out = parse([dbSpan(long), span({ status: { code: 0, message: long.slice(0, 500) } })])
    expect(stored(out)).not.toContain('canary')
  })

  it('takes the error text of a span whose dropped events hold a database error', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const events = Array.from({ length: MAX_EXCEPTION_EVENTS }, () => exception({ 'exception.type': 'Error', 'exception.message': 'something else failed' }))
    const last = exception({ 'exception.type': 'psycopg2.errors.InvalidTextRepresentation', 'exception.message': DB_MESSAGE })
    const out = parse([span({ status: { code: 2, message: `lookup failed (${VALUE})` }, events: [...events, last] })])
    expect(stored(out)).not.toContain('canary')
  })

  it('leaves a cut text alone when its trace has no database error', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parse([span({ status: { code: 2, message: words(70_000) } })])[0]!.errorMessage).toMatch(NOTE)
  })

  it('keeps the note on a redacted stack trace', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const stack = `error: ${DB_MESSAGE}\n${'    at f (/app/a.js:1:2)\n'.repeat(4_000)}`
    const [s] = parse([span({ kind: 3, attributes: [attr('db.system', 'postgresql')], events: [exception({ 'exception.type': '22P02', 'exception.stacktrace': stack })] })])
    expect(s!.exception!.stacktrace).toMatch(NOTE)
    expect(s!.exception!.stacktrace).not.toContain('canary')
  })
})

describe('what the limits are measured and counted against', () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(path.join(dir, f)).isDirectory() ? walk(path.join(dir, f)) : [path.join(dir, f)]))

  it('changes nothing in the captures of real apps', () => {
    let spans = 0
    for (const file of walk(path.join(import.meta.dirname, 'fixtures')).filter((f) => /\.otlp\.(nd)?json$/.test(f))) {
      const text = readFileSync(file, 'utf8')
      for (const doc of file.endsWith('.ndjson') ? text.split('\n').filter(Boolean) : [text]) {
        const parsed = JSON.parse(doc) as OtlpTracesRequest | OtlpTracesRequest[]
        for (const body of [parsed].flat().filter((b) => b.resourceSpans)) {
          const { cuts, refused, body: out } = limitOtlpRequest(body, quiet())
          expect([file, cuts.size, refused]).toEqual([file, 0, 0])
          expect(out).toEqual(body)
          for (const rs of body.resourceSpans!) for (const ss of rs.scopeSpans ?? []) spans += ss.spans?.length ?? 0
        }
      }
    }
    expect(spans).toBeGreaterThan(300)
  })

  it('has every attribute ingest reads classed as an identity or as text', () => {
    const src = path.join(import.meta.dirname, '../src')
    const files = [...walk(path.join(src, 'ingest')), ...walk(path.join(src, 'identity')), ...['ingest', 'otel', 'otel-redact', 'otel-code-attrs', 'traffic-source', 'flags', 'traverse'].map((f) => path.join(src, `${f}.ts`))]
    const NAMESPACES = /^(?:service|k8s|deployment|session|next|http|url|server|client|net|network|peer|db|messaging|rpc|grpc|graphql|code|exception|error|feature_flag|message|faas|cloud|aws|gcp|host|user|enduser)\./
    const NOT_ATTRIBUTES = new Set(['feature_flag.evaluation'])
    const read = new Set(files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/'([a-z_0-9]+(?:\.[a-z_0-9]+)+)'/g)].map((m) => m[1]!)).filter((k) => NAMESPACES.test(k) && !NOT_ATTRIBUTES.has(k)))
    expect(read.size).toBeGreaterThan(45)
    expect([...read].filter((k) => !IDENTITY_KEYS.has(k) && !TEXT_KEYS.has(k))).toEqual([])
    expect([...TEXT_KEYS].filter((k) => IDENTITY_KEYS.has(k))).toEqual([])
  })

  it('counts since start, and logs at most once a minute with no content', () => {
    const lines: string[] = []
    let now = 0
    const counter = new OtlpLimitCounter((l) => lines.push(l), () => now)
    const text = `private ${words(70_000)}`
    const once = (): unknown => limitOtlpRequest(request([span({ attributes: [attr('app.note', text)] })]), counter)
    once()
    once()
    now = 60_000
    once()
    limitOtlpRequest(request([span()]), counter)
    expect(lines).toHaveLength(2)
    expect(lines.join()).not.toContain('private')
    expect(counter.health()).toMatchObject({ fieldsCut: 3, exceptionEventsDropped: 0, spansRefused: 0 })
    expect(counter.health().charactersLeftOut).toBeGreaterThan(3 * 4_000)
  })
})
