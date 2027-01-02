import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ExtractionPassRow } from '@neat.is/types'
import { buildApi } from '../src/api.js'
import { emitNeatEvent } from '../src/events.js'
import { countGraphDrops } from '../src/extract/drop-count.js'
import {
  EXTRACTIONS_MAX_ROWS,
  appendExtractionPass,
  readExtractionPasses,
  startExtractionLedger,
} from '../src/extraction-ledger.js'
import { buildFeed, parseFeedQuery, readIncidentTail, FeedQueryError } from '../src/feed.js'
import { getGraph, makeGraph, resetGraph } from '../src/graph.js'

// The project feed (rest-api.md, GET /feed) and the extractions ledger it reads
// (persistence.md). Items carry identifiers and counts only, newest first, with a
// stable cursor; an unreadable ledger is reported, never fatal.

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'neat-feed-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const pass = (at: string, over: Partial<ExtractionPassRow> = {}): ExtractionPassRow => ({
  at,
  project: 'default',
  fileCount: 2,
  nodesAdded: 3,
  edgesAdded: 5,
  nodesRemoved: 1,
  edgesRemoved: 2,
  ...over,
})

const errorEvent = (id: string, timestamp: string) =>
  JSON.stringify({
    id,
    timestamp,
    service: 'checkout',
    traceId: 't',
    spanId: 's',
    errorType: 'http-failure',
    errorMessage: 'secret token abc123 leaked here',
    affectedNode: 'service:checkout',
  })

const sha = (c: string) => c.repeat(40)
const fid = (c: string) => c.repeat(64)

describe('countGraphDrops', () => {
  it('counts the nodes and edges dropped while it listens, and stops counting after', () => {
    const g = makeGraph()
    g.addNode('a', {})
    g.addNode('b', {})
    g.addNode('c', {})
    g.addEdgeWithKey('e1', 'a', 'b', {})
    g.addEdgeWithKey('e2', 'b', 'c', {})
    const drops = countGraphDrops(g)
    g.dropEdge('e1')
    g.dropNode('c') // takes e2 with it
    expect(drops.stop()).toEqual({ nodesRemoved: 1, edgesRemoved: 2 })
    g.dropNode('a')
    expect(drops.stop()).toEqual({ nodesRemoved: 1, edgesRemoved: 2 })
  })
})

describe('the extractions ledger', () => {
  it('appends passes and reads them back in order', async () => {
    const p = path.join(dir, 'extractions.ndjson')
    await appendExtractionPass(p, pass('2026-11-29T00:00:00.000Z'))
    await appendExtractionPass(p, pass('2026-11-29T00:01:00.000Z', { nodesAdded: 9 }))
    const rows = readExtractionPasses(p)
    expect(rows.map((r) => r.nodesAdded)).toEqual([3, 9])
  })

  it('drops the oldest rows past the bound', async () => {
    const p = path.join(dir, 'extractions.ndjson')
    const lines = Array.from({ length: EXTRACTIONS_MAX_ROWS }, (_, i) =>
      JSON.stringify(pass(new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), { fileCount: i })),
    )
    await writeFile(p, lines.join('\n') + '\n')
    await appendExtractionPass(p, pass('2026-11-29T00:00:00.000Z', { fileCount: 99999 }))
    const rows = readExtractionPasses(p)
    expect(rows).toHaveLength(EXTRACTIONS_MAX_ROWS)
    expect(rows[0]!.fileCount).toBe(1)
    expect(rows.at(-1)!.fileCount).toBe(99999)
  })

  it('reads a missing ledger as empty and refuses a row it does not recognise', async () => {
    expect(readExtractionPasses(path.join(dir, 'nope.ndjson'))).toEqual([])
    const p = path.join(dir, 'extractions.ndjson')
    await writeFile(p, JSON.stringify({ at: 'x', message: 'source here' }) + '\n')
    expect(() => readExtractionPasses(p)).toThrow(/unavailable/)
  })

  it('records this project’s extraction-complete events, with the removal counts, and ignores other projects', async () => {
    const p = path.join(dir, 'extractions.ndjson')
    const ledger = startExtractionLedger({ project: 'mine', ledgerPath: p, now: () => new Date('2026-11-29T10:00:00Z') })
    try {
      const payload = { fileCount: 4, nodesAdded: 2, edgesAdded: 3, nodesRemoved: 1, edgesRemoved: 7 }
      emitNeatEvent({ type: 'extraction-complete', project: 'other', payload: { project: 'other', ...payload } })
      emitNeatEvent({ type: 'extraction-complete', project: 'mine', payload: { project: 'mine', ...payload } })
      await ledger.flushed()
    } finally {
      ledger.stop()
    }
    expect(readExtractionPasses(p)).toEqual([
      { at: '2026-11-29T10:00:00.000Z', project: 'mine', fileCount: 4, nodesAdded: 2, edgesAdded: 3, nodesRemoved: 1, edgesRemoved: 7 },
    ])
  })
})

describe('buildFeed', () => {
  async function fixtures() {
    const errorsPath = path.join(dir, 'errors.ndjson')
    const findingsPath = path.join(dir, 'findings.ndjson')
    const extractionsPath = path.join(dir, 'extractions.ndjson')
    await writeFile(errorsPath, errorEvent('inc-1', '2026-11-29T00:02:00.000Z') + '\n')
    await writeFile(
      findingsPath,
      [
        JSON.stringify({
          findingId: fid('a'),
          kind: 'vulnerability',
          affectedNode: 'service:checkout',
          repository: 'acme/shop',
          sha: sha('1'),
          firstSeenAt: '2026-11-29T00:03:00.000Z',
          advisoryId: 'GHSA-xxxx-yyyy-zzzz',
        }),
        JSON.stringify({ findingId: fid('a'), kind: 'vulnerability', sha: sha('1'), clearedAt: '2026-11-29T00:04:00.000Z', cleared: true }),
      ].join('\n') + '\n',
    )
    await writeFile(extractionsPath, JSON.stringify(pass('2026-11-29T00:01:00.000Z')) + '\n')
    return { errorsPath, findingsPath, extractionsPath }
  }

  it('merges the ledgers newest first, from identifiers and counts only', async () => {
    const page = buildFeed(await fixtures(), { limit: 50 })
    expect(page.items.map((i) => i.type)).toEqual(['finding', 'finding', 'incident', 'extraction'])
    expect(page.items[0]).toMatchObject({ summary: `Vulnerability finding cleared at ${sha('1').slice(0, 7)}`, ref: fid('a') })
    expect(page.items[1]).toMatchObject({ summary: 'New vulnerability GHSA-xxxx-yyyy-zzzz on service:checkout', ref: fid('a') })
    expect(page.items[2]).toMatchObject({ id: 'incident:inc-1', summary: '5xx incident on checkout', ref: 'service:checkout' })
    expect(page.items[3]).toMatchObject({ summary: 'Extraction pass: +3/-1 nodes, +5/-2 edges', ref: 'default' })
    expect(JSON.stringify(page)).not.toContain('secret')
    expect(page.next).toBeUndefined()
    expect(page.unavailable).toBeUndefined()
  })

  it('pages with a stable cursor and no overlap', async () => {
    const sources = await fixtures()
    const first = buildFeed(sources, { limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.next).toBeDefined()
    const second = buildFeed(sources, parseFeedQuery({ limit: '2', before: first.next }))
    expect(second.items.map((i) => i.type)).toEqual(['incident', 'extraction'])
    expect(second.next).toBeUndefined()
    const ids = [...first.items, ...second.items].map((i) => i.id)
    expect(new Set(ids).size).toBe(4)
  })

  it('reports an unreadable ledger and still serves the rest', async () => {
    const sources = await fixtures()
    await writeFile(sources.findingsPath, 'not json\n')
    const page = buildFeed(sources, { limit: 50 })
    expect(page.unavailable).toEqual(['finding'])
    expect(page.items.map((i) => i.type)).toEqual(['incident', 'extraction'])
  })

  it('treats missing ledgers as empty', () => {
    expect(buildFeed({ errorsPath: path.join(dir, 'no.ndjson') }, { limit: 10 })).toEqual({ items: [] })
  })

  it('refuses a malformed limit or cursor', () => {
    expect(() => parseFeedQuery({ limit: '0' })).toThrow(FeedQueryError)
    expect(() => parseFeedQuery({ limit: '201' })).toThrow(FeedQueryError)
    expect(() => parseFeedQuery({ limit: 'many' })).toThrow(FeedQueryError)
    expect(() => parseFeedQuery({ before: 'not a cursor!' })).toThrow(FeedQueryError)
    expect(() => parseFeedQuery({ before: Buffer.from('[1,2]').toString('base64url') })).toThrow(FeedQueryError)
    expect(parseFeedQuery({})).toEqual({ limit: 50 })
  })
})

describe('GET /feed', () => {
  afterEach(() => resetGraph())

  it('serves the page on both mounts and answers 400 on a bad query', async () => {
    const extractionsPath = path.join(dir, 'extractions.ndjson')
    await writeFile(extractionsPath, JSON.stringify(pass('2026-11-29T00:01:00.000Z')) + '\n')
    const app = await buildApi({ graph: getGraph(), errorsPath: path.join(dir, 'errors.ndjson'), extractionsPath })
    try {
      const res = await app.inject({ method: 'GET', url: '/feed?limit=5' })
      expect(res.statusCode).toBe(200)
      expect(res.json().items).toHaveLength(1)
      const scoped = await app.inject({ method: 'GET', url: '/projects/default/feed' })
      expect(scoped.statusCode).toBe(200)
      expect(scoped.json().items[0].type).toBe('extraction')
      expect((await app.inject({ method: 'GET', url: '/feed?limit=0' })).statusCode).toBe(400)
    } finally {
      await app.close()
    }
    expect(await readFile(extractionsPath, 'utf8')).toContain('"nodesRemoved":1')
  })
})

describe('extraction-complete removal counts, from a real pass', () => {
  it('reports what a second pass dropped after a file was deleted', async () => {
    const { extractFromDirectory } = await import('../src/extract/index.js')
    const { eventBus, EVENT_BUS_CHANNEL } = await import('../src/events.js')
    const repo = path.join(dir, 'app')
    await import('node:fs/promises').then((fs) => fs.mkdir(path.join(repo, 'src'), { recursive: true }))
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }))
    await writeFile(path.join(repo, 'src', 'a.ts'), "import { b } from './b'\nexport const a = () => b()\n")
    await writeFile(path.join(repo, 'src', 'b.ts'), 'export const b = () => 1\n')
    const g = makeGraph()
    const payloads: Array<{ nodesRemoved: number; edgesRemoved: number; nodesAdded: number }> = []
    const listener = (e: { type: string; payload: never }) => {
      if (e.type === 'extraction-complete') payloads.push(e.payload)
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      await extractFromDirectory(g, repo, { project: 'removal-test' })
      await rm(path.join(repo, 'src', 'b.ts'))
      await extractFromDirectory(g, repo, { project: 'removal-test' })
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
    }
    expect(payloads).toHaveLength(2)
    expect(payloads[0]!.nodesAdded).toBeGreaterThan(0)
    expect(payloads[0]!.edgesRemoved).toBe(0)
    expect(payloads[1]!.edgesRemoved).toBeGreaterThan(0)
  })
})

describe('the incident tail', () => {
  const at = (i: number) => new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString()

  it('serves the newest incidents of a ledger past the replay reader\'s 10,000-incident bound', async () => {
    const errorsPath = path.join(dir, 'errors.ndjson')
    const lines = Array.from({ length: 12_000 }, (_, i) => errorEvent(`inc-${i}`, at(i)))
    await writeFile(errorsPath, lines.join('\n') + '\n')
    const page = buildFeed({ errorsPath }, { limit: 3 })
    expect(page.unavailable).toBeUndefined()
    expect(page.items.map((i) => i.id)).toEqual(['incident:inc-11999', 'incident:inc-11998', 'incident:inc-11997'])
  })

  it('drops a line the byte bound cut, skips extraction-failure rows, and counts an id once', async () => {
    const errorsPath = path.join(dir, 'errors.ndjson')
    const extractRow = JSON.stringify({ source: 'extract', producer: 'p', file: 'src/a.ts', error: 'boom', ts: at(0) })
    const lines = [errorEvent('old', at(1)), extractRow, errorEvent('new', at(2)), errorEvent('new', at(2))]
    await writeFile(errorsPath, lines.join('\n') + '\n')
    // Enough bytes for the last three lines plus part of the first.
    const tail = Buffer.byteLength(lines.slice(1).join('\n') + '\n') + 10
    expect(readIncidentTail(errorsPath, tail).map((i) => i.id)).toEqual(['incident:new'])
    expect(readIncidentTail(errorsPath).map((i) => i.id)).toEqual(['incident:old', 'incident:new'])
  })

  it('reports incidents unavailable when a line inside the tail is corrupt', async () => {
    const errorsPath = path.join(dir, 'errors.ndjson')
    await writeFile(errorsPath, [errorEvent('a', at(1)), '{"not":"an incident"}'].join('\n') + '\n')
    expect(buildFeed({ errorsPath }, { limit: 10 }).unavailable).toEqual(['incident'])
  })
})

describe('gate runs in the feed', () => {
  const run = (computedAt: string | undefined, passed: boolean, over: Record<string, unknown> = {}) =>
    JSON.stringify({
      verdict: {
        conditions: [
          { name: 'tests', status: passed ? 'pass' : 'unknown', detail: 'x' },
          { name: 'security', status: passed ? 'pass' : 'fail', detail: 'y' },
        ],
        findings: [],
        passed,
      },
      baseSha: 'b'.repeat(40),
      ...(computedAt ? { computedAt } : {}),
      ...over,
    })

  it('lists each stored run with its outcome, keyed to the head sha, or the base for the working tree', async () => {
    const gateRunsPath = path.join(dir, 'gate-runs.ndjson')
    await writeFile(
      gateRunsPath,
      [
        run('2026-11-30T10:00:00.000Z', false),
        run('2026-11-30T11:00:00.000Z', true, { headSha: 'h'.repeat(40) }),
        run(undefined, true),
      ].join('\n') + '\n',
    )
    const page = buildFeed({ gateRunsPath }, { limit: 10 })
    expect(page.items.map((i) => [i.type, i.summary, i.ref])).toEqual([
      ['gate-verdict', 'Gate passed', 'h'.repeat(40)],
      ['gate-verdict', 'Gate did not pass: 2 condition(s) not passing', 'b'.repeat(40)],
    ])
    expect(buildFeed({ gateRunsPath }, { limit: 10 }).items.map((i) => i.id)).toEqual(page.items.map((i) => i.id))
  })

  it('says what nothing tested ahead of a pass (ADR-347)', async () => {
    const gateRunsPath = path.join(dir, 'gate-runs.ndjson')
    const verdict = { conditions: [{ name: 'routes', status: 'pass', detail: 'x', coverage: { note: 'y', untested: "1 write wasn't tested: POST /loans" } }], findings: [], passed: true }
    await writeFile(gateRunsPath, run('2026-11-30T10:00:00.000Z', true, { verdict }) + '\n')
    expect(buildFeed({ gateRunsPath }, { limit: 10 }).items[0]!.summary).toBe("1 write wasn't tested: POST /loans. The rest of the gate passed")
  })

  it('reports gate runs unavailable when a row is not a gate run', async () => {
    const gateRunsPath = path.join(dir, 'gate-runs.ndjson')
    await writeFile(gateRunsPath, JSON.stringify({ not: 'a run' }) + '\n')
    expect(buildFeed({ gateRunsPath }, { limit: 10 }).unavailable).toEqual(['gate-verdict'])
  })

  it('serves gate runs through GET /feed', async () => {
    const gateRunsPath = path.join(dir, 'gate-runs.ndjson')
    await writeFile(gateRunsPath, run('2026-11-30T11:00:00.000Z', true) + '\n')
    const app = await buildApi({ graph: getGraph(), errorsPath: path.join(dir, 'errors.ndjson'), gateRunsPath })
    try {
      const res = await app.inject({ method: 'GET', url: '/feed' })
      expect(res.json().items.map((i: { type: string }) => i.type)).toEqual(['gate-verdict'])
    } finally {
      await app.close()
      resetGraph()
    }
  })
})
