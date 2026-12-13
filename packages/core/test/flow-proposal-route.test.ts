import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FlowProposalSchema } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { flushSessionLedger, resetSessionLedgerState } from '../src/ingest/session-sequence.js'

// The flow proposal read (rest-api.md, recon-flows.md section 5, neat#1984), end to end on the
// #1961 shop's real captured spans: ingest writes the ledger, the route mines and proposes.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')
const TOKEN = 'p'.repeat(40)
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
// The capture's clock (the spans are from 2026-12-12), so the ledger's 7-day cap keeps them.
const CAPTURED = 1_797_040_917_986 + 60 * 60 * 1000
let dir: string
let shop: string

beforeEach(async () => {
  resetSessionLedgerState()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-flow-route-'))
  shop = path.join(dir, 'shop')
  await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function daemon(opts: { publicRead?: boolean; envs?: string[]; scanPath?: boolean } = {}) {
  const graph: NeatGraph = makeGraph()
  await extractFromDirectory(graph, shop)
  const paths = { ...pathsForProject('shop', path.join(dir, 'neat-out')), sessionSaltPath: path.join(dir, 'home', 'salts', 'sessions.shop.salt') }
  const ctx: IngestContext = { graph, errorsPath: paths.errorsPath, sessionsPath: paths.sessionsPath, sessionSaltPath: paths.sessionSaltPath, scanPath: shop, now: () => CAPTURED }
  const traces = new Map<string, number>()
  let i = 0
  for (const line of (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).trim().split('\n').sort()) {
    for (const span of parseOtlpRequest(JSON.parse(line.replaceAll('__SHOP__', shop)) as OtlpTracesRequest)) {
      if (!traces.has(span.traceId)) traces.set(span.traceId, traces.size)
      const tagged = span.kind === 2 ? { ...span, attributes: { ...span.attributes, 'session.id': `s-${traces.get(span.traceId)! % 3}` } } : span
      await handleSpan(ctx, opts.envs ? { ...tagged, env: opts.envs[i++ % opts.envs.length]! } : tagged)
    }
  }
  await flushSessionLedger(paths.sessionsPath!)
  // The route reads the ledger against the real clock, so bring the captured rows up to now,
  // keeping their order and spacing; otherwise the 7-day cap would age the fixture out.
  const text = await fs.readFile(paths.sessionsPath!, 'utf8').catch(() => '')
  const rows = text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { time: string })
  const shift = Date.now() - 60_000 - Math.max(...rows.map((r) => Date.parse(r.time)))
  await fs.writeFile(paths.sessionsPath!, rows.map((r) => JSON.stringify({ ...r, time: new Date(Date.parse(r.time) + shift).toISOString() })).join('\n') + (rows.length ? '\n' : ''))
  const registry = new Projects()
  registry.set('shop', { graph, paths, ...(opts.scanPath === false ? {} : { scanPath: shop }) })
  const app = await buildApi({ projects: registry, authToken: TOKEN, publicRead: opts.publicRead === true, graphCommit: null })
  const get = (auth = true) => app.inject({ method: 'GET', url: '/projects/shop/recon/flows/proposal', headers: auth ? { authorization: `Bearer ${TOKEN}` } : {} })
  return { app, get }
}

describe('GET /recon/flows/proposal', () => {
  it('mines the real ledger and proposes /data then /query, with its basis and session count', async () => {
    const d = await daemon()
    try {
      const res = await d.get()
      expect(res.statusCode).toBe(200)
      const p = res.json()
      expect(FlowProposalSchema.safeParse(p).success).toBe(true)
      expect(p.add[0]).toMatchObject({ steps: [{ method: 'GET', template: '/data' }, { method: 'GET', template: '/query' }], sessions: 3 })
      expect(p.sessions).toBe(3)
      expect(p.basis).toEqual({ qaSteps: 0, reconFileHash: sha('') })
      expect(p.patch.recon.flows.add).toContain(p.add[0].ref)
      // Nothing from a session reaches the answer, and nothing was written.
      expect(JSON.stringify(p)).not.toMatch(/s-[0-2]|localhost/)
      await expect(fs.stat(path.join(shop, '.neat', 'recon.yml'))).rejects.toThrow()
    } finally {
      await d.app.close()
    }
  })

  it('reads the checkout\'s recon.yml and qa.json: a skipped flow is listed, and the basis names both', async () => {
    const first = await daemon()
    const ref = (await first.get()).json().add[0].ref as string
    await first.app.close()
    resetSessionLedgerState()
    await fs.mkdir(path.join(shop, '.neat'), { recursive: true })
    const yml = `flows:\n  skip: ["${ref}"]\n`
    await fs.writeFile(path.join(shop, '.neat', 'recon.yml'), yml)
    await fs.writeFile(path.join(shop, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'health', request: { path: '/health' } }] }))
    const d = await daemon()
    try {
      const p = (await d.get()).json()
      expect(p.listed).toContain(ref)
      expect(p.patch.recon.flows.add).not.toContain(ref)
      expect(p.basis).toEqual({ qaSteps: 1, reconFileHash: sha(yml) })
    } finally {
      await d.app.close()
    }
  })

  it('answers 409 for a malformed recon.yml or qa.json, naming the key path and never the value', async () => {
    await fs.mkdir(path.join(shop, '.neat'), { recursive: true })
    await fs.writeFile(path.join(shop, '.neat', 'recon.yml'), 'flows:\n  deny: ["Secret Value"]\n')
    const d = await daemon()
    try {
      const res = await d.get()
      expect(res.statusCode).toBe(409)
      expect(res.json().error).toMatch(/^\.neat\/recon\.yml: flows\.deny/)
      expect(res.body).not.toContain('Secret Value')
    } finally {
      await d.app.close()
    }
    await fs.rm(path.join(shop, '.neat', 'recon.yml'))
    await fs.writeFile(path.join(shop, '.neat', 'qa.json'), '{ not json')
    resetSessionLedgerState()
    const q = await daemon()
    try {
      expect((await q.get()).statusCode).toBe(409)
    } finally {
      await q.app.close()
    }
    // A qa.json that parses but breaks its schema names the key path, never the value.
    await fs.writeFile(path.join(shop, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'ok', request: { path: 'private-token-xyz' } }] }))
    resetSessionLedgerState()
    const shape = await daemon()
    try {
      const res = await shape.get()
      expect(res.statusCode).toBe(409)
      expect(res.json().error).toMatch(/^\.neat\/qa\.json: steps\.0\.request\.path: /)
      expect(res.body).not.toContain('private-token-xyz')
    } finally {
      await shape.app.close()
    }
  })

  it('answers 409 with the environments when evidence spans several and none is production', async () => {
    const d = await daemon({ envs: ['staging', 'preview'] })
    try {
      const res = await d.get()
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ code: 'environment_required', environments: expect.arrayContaining(['staging', 'preview']) })
    } finally {
      await d.app.close()
    }
  })

  it('answers 401 without the bearer, 403 on a public-read daemon, and 409 with no scan path', async () => {
    const d = await daemon()
    const pub = await daemon({ publicRead: true })
    const noScan = await daemon({ scanPath: false })
    try {
      expect((await d.get(false)).statusCode).toBe(401)
      expect((await pub.get()).statusCode).toBe(403)
      expect((await pub.get(false)).statusCode).toBe(403)
      expect((await noScan.get()).statusCode).toBe(409)
    } finally {
      await d.app.close()
      await pub.app.close()
      await noScan.app.close()
    }
  })
})
