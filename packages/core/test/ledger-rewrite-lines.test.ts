import { afterEach, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scrubLedgerAtRest } from '../src/ledger-scrub.js'
import { readErrorEvents } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'

afterEach(() => vi.restoreAllMocks())

const long = 'some words '.repeat(9_000)
const row = (id: string, errorMessage: string) => JSON.stringify({ id, nodeId: 'service:a', timestamp: '2026-01-01T00:00:00.000Z', service: 'a', traceId: id, spanId: id, errorMessage }) + '\n'
async function ledger(text: string): Promise<string> {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ledger-lines-')), 'errors.ndjson')
  await fs.writeFile(file, text)
  return file
}

it('keeps a record whole when its text holds a Unicode line separator', async () => {
  const file = await ledger(row('a', long) + row('b', 'before\u2028after\u2029end') + row('c', 'x'))
  expect((await scrubLedgerAtRest(file)).status).toBe('rewritten')
  const read = await readErrorEvents(file)
  expect(read.map((e) => e.id)).toEqual(['a', 'b', 'c'])
  expect(read[1]!.errorMessage).toBe('before\u2028after\u2029end')
})

it('keeps a record appended just as the ledger is replaced', async () => {
  const file = await ledger(row('a', long))
  const rename = fs.rename.bind(fs)
  vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
    await fs.appendFile(file, row('late', 'x'))
    await rename(from, to)
  })
  expect((await scrubLedgerAtRest(file)).status).toBe('rewritten')
  expect((await readErrorEvents(file)).map((e) => e.id)).toEqual(['a', 'late'])
})

const parse = (span: object) =>
  parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 't', spanId: 's', name: 'q', kind: 3, startTimeUnixNano: '1', endTimeUnixNano: '2', ...span }] }] }] } as never, { redact: true })

it('masks a long statement whose start, up to a credential, holds no literal', () => {
  const sql = `SELECT a FROM users WHERE token=8812345 AND email = 'canary@example.com'${' AND x = y'.repeat(9_000)}`
  const [span] = parse({ attributes: [{ key: 'db.system', value: { stringValue: 'postgresql' } }, { key: 'db.statement', value: { stringValue: sql } }] })
  expect(String(span!.attributes['db.statement'])).not.toMatch(/canary|8812345/)
})

it('reads a time sent as its two halves', () => {
  const [span] = parse({ startTimeUnixNano: { low: 1786401088, high: 418728547 }, endTimeUnixNano: { low: 1786401088, high: 418728547 } })
  expect(span!.startTimeIso).toBe('2026-12-28T02:36:57.053Z')
})

it('reads the time of an event sent as its two halves', () => {
  const event = (timeUnixNano: unknown) => parse({ events: [{ name: 'exception', timeUnixNano, attributes: [{ key: 'exception.message', value: { stringValue: 'boom' } }] }] })
  expect(event({ low: 1786401088, high: 418728547 })).toHaveLength(1)
  expect(event({ seconds: 1 })).toEqual([])
})

it('scrubs a long statement that is not masked over its whole length', () => {
  const [span] = parse({ attributes: [{ key: 'db.system', value: { stringValue: 'redis' } }, { key: 'db.statement', value: { stringValue: `AUTH password=hunter2222 ${'x '.repeat(40_000)}` } }] })
  expect(String(span!.attributes['db.statement'])).not.toContain('hunter2222')
})
