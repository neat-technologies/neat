import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ErrorEvent } from '@neat.is/types'
import { buildErrorEventForReceiver } from '../src/ingest.js'
import type { ParsedSpan } from '../src/otel.js'
import { scrubIncidentEvent } from '../src/credential-scrub.js'
import { LEDGER_SCRUB_VERSION, ledgerScrubMarkerPath, scrubLedgerAtRest } from '../src/ledger-scrub.js'

// User-identity span attributes never reach errors.ndjson (otel-ingest.md, neat#1984). An app's
// SDK, or otel-node's baggage copy, can put session.id on every span, and an SDK may add
// enduser.id and user.* beside it. A failing span copies its attributes onto the incident, so
// the scrub drops these the way it drops credential headers: on write, on read, and at rest.
const IDENTITY = {
  'session.id': 'sess-7f3a',
  'session.previous_id': 'sess-0001',
  'enduser.id': 'alice',
  'enduser.pseudo.id': 'pseudo-9',
  'user.id': 'u-42',
  'user.email': 'alice@example.com',
  'user.name': 'alice',
  'user.full_name': 'Alice Example',
  'user.hash': 'abc123',
  'Session.Id': 'sess-case',
}
const SECRETS = ['sess-7f3a', 'sess-0001', 'alice', 'pseudo-9', 'u-42', 'Alice Example', 'abc123', 'sess-case']

function failingSpan(): ParsedSpan {
  return {
    service: 'frontend',
    traceId: 'trace-1',
    spanId: 'span-1',
    name: 'GET /cart',
    kind: 2,
    startTimeUnixNano: '0',
    endTimeUnixNano: '0',
    durationNanos: 0n,
    startTimeIso: '2026-12-13T12:00:00.000Z',
    statusCode: 2,
    attributes: { ...IDENTITY, 'code.filepath': 'src/cart.ts', 'http.route': '/cart', 'http.response.status_code': 500, 'enduser.role': 'admin' },
  }
}

let dir: string
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-identity-scrub-'))
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('user-identity attributes are dropped from incidents', () => {
  it('on write: the incident ingest builds keeps context and none of the identity keys', () => {
    const attrs = buildErrorEventForReceiver(failingSpan())!.attributes ?? {}
    for (const key of Object.keys(IDENTITY)) expect(attrs[key]).toBeUndefined()
    expect(attrs['code.filepath']).toBe('src/cart.ts')
    expect(attrs['http.route']).toBe('/cart')
    // A role names no one; it stays.
    expect(attrs['enduser.role']).toBe('admin')
    const dumped = JSON.stringify(attrs)
    for (const s of SECRETS) expect(dumped).not.toContain(s)
  })

  const old: ErrorEvent = {
    id: 'old', timestamp: '2026-12-01T00:00:00.000Z', service: 'frontend', traceId: 't', spanId: 's',
    errorMessage: 'boom', affectedNode: 'service:frontend',
    attributes: { ...IDENTITY, 'code.filepath': 'src/cart.ts' },
  }

  it('on read: a record written before the fix comes back without them', () => {
    expect(scrubIncidentEvent(old).attributes).toEqual({ 'code.filepath': 'src/cart.ts' })
  })

  it('at rest: the ledger rewrite drops them from records already on disk', async () => {
    const p = path.join(dir, 'errors.ndjson')
    await fs.writeFile(p, JSON.stringify(old) + '\n', { mode: 0o600 })
    expect(await scrubLedgerAtRest(p)).toMatchObject({ status: 'rewritten', scrubbed: 1 })
    const text = await fs.readFile(p, 'utf8')
    for (const s of SECRETS) expect(text).not.toContain(s)
    expect(text).toContain('src/cart.ts')
  })

  it('at rest: a ledger the previous scrub version already marked is rewritten once more', async () => {
    const p = path.join(dir, 'errors.marked.ndjson')
    await fs.writeFile(p, JSON.stringify(old) + '\n', { mode: 0o600 })
    // Version 3 is what every ledger scrubbed before this fix is marked with. A literal, not
    // LEDGER_SCRUB_VERSION - 1, so the test fails if the version isn't bumped past it.
    const previous = 3
    expect(LEDGER_SCRUB_VERSION).toBeGreaterThan(previous)
    await fs.writeFile(ledgerScrubMarkerPath(p), JSON.stringify({ version: previous }) + '\n')
    expect(await scrubLedgerAtRest(p)).toMatchObject({ status: 'rewritten', scrubbed: 1 })
    const text = await fs.readFile(p, 'utf8')
    for (const s of SECRETS) expect(text).not.toContain(s)
    expect(JSON.parse(await fs.readFile(ledgerScrubMarkerPath(p), 'utf8')).version).toBe(LEDGER_SCRUB_VERSION)
  })
})
