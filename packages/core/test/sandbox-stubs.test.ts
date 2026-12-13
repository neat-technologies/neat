import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readStubFixtures, STUBS_PATH, StubsFileSchema, STUB_FIXTURES_LIMIT } from '../src/sandbox/stubs.js'

// `.neat/stubs.json` (sandbox-qa.md §8, neat#1987).

async function writeStubs(dir: string, content: unknown): Promise<void> {
  await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
  await fs.writeFile(path.join(dir, STUBS_PATH), typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
}

const fixture = { host: 'api.vendor.test', method: 'GET', path: '/v1/items/{id}', status: 200, body: { id: 'x' } }

describe('the stub fixtures schema', () => {
  it('accepts a fixture with or without a body', () => {
    const { body: _body, ...noBody } = fixture
    expect(StubsFileSchema.safeParse({ fixtures: [fixture, { ...noBody, path: '/v1/send', method: 'post', status: 429 }] }).success).toBe(true)
  })

  it('rejects unknown fields, a scheme or port in the host, a query in the path, and a bad status', () => {
    const bad = [
      { ...fixture, headers: { a: 'b' } },
      { ...fixture, host: 'https://api.vendor.test' },
      { ...fixture, host: 'api.vendor.test:443' },
      { ...fixture, path: '/v1/items?id=1' },
      { ...fixture, path: 'v1/items' },
      { ...fixture, status: 99 },
      { ...fixture, method: 'GET /x' },
    ]
    for (const f of bad) expect(StubsFileSchema.safeParse({ fixtures: [f] }).success).toBe(false)
    expect(StubsFileSchema.safeParse({ fixtures: [], extra: 1 }).success).toBe(false)
  })

  it('rejects two fixtures for the same host, method and path, compared without case on host and method', () => {
    const twin = { ...fixture, host: 'API.vendor.test', method: 'get', status: 404 }
    expect(StubsFileSchema.safeParse({ fixtures: [fixture, twin] }).success).toBe(false)
  })

  it('caps the number of fixtures and the body size', () => {
    const many = Array.from({ length: STUB_FIXTURES_LIMIT + 1 }, (_, i) => ({ ...fixture, path: `/v1/n${i}` }))
    expect(StubsFileSchema.safeParse({ fixtures: many }).success).toBe(false)
    expect(StubsFileSchema.safeParse({ fixtures: [{ ...fixture, body: 'x'.repeat(8001) }] }).success).toBe(false)
  })
})

describe('readStubFixtures reads base only', () => {
  let base: string
  let head: string
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-stubs-base-'))
    head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-stubs-head-'))
  })
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true })
    await fs.rm(head, { recursive: true, force: true })
  })

  it('is empty when neither side has the file', async () => {
    expect(await readStubFixtures(base, head)).toEqual({ ok: true, fixtures: [], from: 'none' })
  })

  it("uses base's fixtures and ignores a head that changed them", async () => {
    await writeStubs(base, { fixtures: [fixture] })
    await writeStubs(head, { fixtures: [{ ...fixture, status: 500 }] })
    const r = await readStubFixtures(base, head)
    expect(r).toMatchObject({ ok: true, from: 'base' })
    expect(r.ok && r.fixtures[0]?.status).toBe(200)
  })

  it("uses head's on the change that first adds the file", async () => {
    await writeStubs(head, { fixtures: [fixture] })
    expect(await readStubFixtures(base, head)).toMatchObject({ ok: true, from: 'head', fixtures: [fixture] })
  })

  it('reports a malformed base file even when head fixed it, and never echoes content', async () => {
    await writeStubs(base, '{ "fixtures": [ { "host": "secret-token-123" ')
    await writeStubs(head, { fixtures: [fixture] })
    const r = await readStubFixtures(base, head)
    expect(r).toEqual({ ok: false, reason: `${STUBS_PATH} is not valid JSON`, from: 'base' })

    await writeStubs(base, { fixtures: [{ ...fixture, host: 'secret-token-123:1' }] })
    const shape = await readStubFixtures(base, head)
    expect(shape).toMatchObject({ ok: false, from: 'base' })
    // The file and the key path, never the value it rejected.
    const reason = shape.ok ? '' : shape.reason
    expect(reason.startsWith(`${STUBS_PATH}: fixtures.0.host: `)).toBe(true)
    expect(reason).not.toContain('secret-token-123')
  })
})
