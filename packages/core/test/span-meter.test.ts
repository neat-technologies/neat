import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { SpanMeterReadSchema } from '@neat.is/types'
import { createSpanMeter, METER_BOOTS, METER_DAYS } from '../src/span-meter.js'
import { buildApi } from '../src/api.js'
import { makeGraph } from '../src/graph.js'

// ADR-316, otel-ingest.md §Span meter: the daemon counts each span it accepts for
// a project per UTC day of ingest, per boot, and serves the counts on
// GET /usage/spans. A reader keeps the highest count per (day, bootId) and sums a
// day's boots, so a restart never lowers a day.

const dirs: string[] = []
const pending: Array<() => Promise<void>> = []
afterEach(async () => {
  while (pending.length > 0) await pending.pop()!().catch(() => {})
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})
async function tmp(prefix: string): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
  dirs.push(d)
  return d
}

const T0 = Date.parse('2026-12-20T10:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('the span meter (ADR-316)', () => {
  it('counts per project and UTC day of ingest', async () => {
    let t = T0
    const m = createSpanMeter({ now: () => t, bootId: 'b1' })
    for (let i = 0; i < 3; i++) m.count('shop')
    m.count('other')
    t = Date.parse('2026-12-20T23:59:59.999Z')
    m.count('shop')
    t = Date.parse('2026-12-21T00:00:00.000Z')
    m.count('shop')
    m.count('shop')
    const read = await m.read('shop')
    expect(SpanMeterReadSchema.parse(read)).toEqual(read)
    expect(read.days).toEqual([
      { day: '2026-12-20', spans: 4 },
      { day: '2026-12-21', spans: 2 },
    ])
    expect(read.boots).toEqual([{ bootId: 'b1', current: true, days: read.days }])
    expect((await m.read('other')).days).toEqual([{ day: '2026-12-20', spans: 1 }])
    expect((await m.read('never-seen')).days).toEqual([])
  })

  it(`keeps ${METER_DAYS} days and drops older ones`, async () => {
    let t = T0
    const m = createSpanMeter({ now: () => t, bootId: 'b1' })
    for (let d = 0; d < METER_DAYS + 5; d++) {
      m.count('shop')
      t += DAY
    }
    t -= DAY
    const read = await m.read('shop')
    expect(read.days).toHaveLength(METER_DAYS)
    expect(read.days[0]!.day).toBe(new Date(t - (METER_DAYS - 1) * DAY).toISOString().slice(0, 10))
    expect(read.days.at(-1)!.day).toBe(new Date(t).toISOString().slice(0, 10))
  })

  it('a restart mid-day: the reader loses only what was counted after the last flush', async () => {
    const dir = await tmp('neat-span-meter-')
    const file = path.join(dir, 'span-meter.json')
    let t = T0
    const reader = new Map<string, number>()
    const take = (r: Awaited<ReturnType<ReturnType<typeof createSpanMeter>['read']>>): void => {
      for (const b of r.boots) {
        for (const d of b.days) {
          const k = `${d.day}/${b.bootId}`
          reader.set(k, Math.max(reader.get(k) ?? 0, d.spans))
        }
      }
    }

    const a = createSpanMeter({ now: () => t, bootId: 'a', fileFor: () => file })
    for (let i = 0; i < 700; i++) a.count('p')
    await a.flush()
    take(await a.read('p'))
    for (let i = 0; i < 300; i++) a.count('p')
    await a.flush()
    for (let i = 0; i < 40; i++) a.count('p') // never flushed: lost with the process

    const b = createSpanMeter({ now: () => t, bootId: 'b', fileFor: () => file })
    for (let i = 0; i < 500; i++) b.count('p')
    t += 15 * HOUR
    for (let i = 0; i < 20; i++) b.count('p')
    const read = await b.read('p')
    take(read)

    expect(read.boots.map((x) => [x.bootId, x.current])).toEqual([['b', true], ['a', false]])
    expect(read.days).toEqual([
      { day: '2026-12-20', spans: 1500 },
      { day: '2026-12-21', spans: 20 },
    ])
    const sum = [...reader.values()].reduce((x, y) => x + y, 0)
    expect(sum).toBe(1560 - 40)
  })

  it('a flush before the file is read keeps the earlier boots', async () => {
    const dir = await tmp('neat-span-meter-')
    const file = path.join(dir, 'span-meter.json')
    await fs.writeFile(file, JSON.stringify({ boots: [{ bootId: 'old', days: [{ day: '2026-12-20', spans: 9 }] }] }))
    const m = createSpanMeter({ now: () => T0, bootId: 'new', fileFor: () => file })
    m.count('p')
    await m.flush()
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { boots: { bootId: string }[] }
    expect(saved.boots.map((b) => b.bootId)).toEqual(['new', 'old'])
  })

  it(`keeps ${METER_BOOTS} boots, and reads a file it can't parse as none`, async () => {
    const dir = await tmp('neat-span-meter-')
    const file = path.join(dir, 'span-meter.json')
    const boots = Array.from({ length: METER_BOOTS + 4 }, (_, i) => ({ bootId: `b${i}`, days: [{ day: '2026-12-20', spans: 1 }] }))
    await fs.writeFile(file, JSON.stringify({ boots }))
    const m = createSpanMeter({ now: () => T0, bootId: 'now', fileFor: () => file })
    expect((await m.read('p')).boots).toHaveLength(METER_BOOTS)

    const bad = path.join(dir, 'bad.json')
    await fs.writeFile(bad, '{"boots": [{"bootId": 3}, {"bootId": "x", "days": [{"day": "today", "spans": -1}]}')
    const n = createSpanMeter({ now: () => T0, bootId: 'now', fileFor: () => bad })
    n.count('p')
    expect((await n.read('p')).boots).toEqual([{ bootId: 'now', current: true, days: [{ day: '2026-12-20', spans: 1 }] }])
  })

  it("a file it can't read is never overwritten, and is read again on the next flush", async () => {
    const dir = await tmp('neat-span-meter-')
    // A directory where the file should be: reading it fails with EISDIR, not ENOENT.
    const file = path.join(dir, 'span-meter.json')
    await fs.mkdir(file)
    const errors: string[] = []
    const original = console.error
    console.error = (msg: string) => { errors.push(msg) }
    try {
      const m = createSpanMeter({ now: () => T0, bootId: 'now', fileFor: () => file })
      m.count('p')
      await m.flush()
      expect((await fs.stat(file)).isDirectory()).toBe(true)
      expect(errors.join('\n')).toMatch(/couldn't read/)
      // Once the file reads, its earlier boots join and the next flush writes.
      await fs.rmdir(file)
      await fs.writeFile(file, JSON.stringify({ boots: [{ bootId: 'old', days: [{ day: '2026-12-20', spans: 5 }] }] }))
      await m.flush()
      const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { boots: { bootId: string }[] }
      expect(saved.boots.map((b) => b.bootId)).toEqual(['now', 'old'])
    } finally {
      console.error = original
    }
  })

  it('flushes one at a time, so the last flush started is the one on disk', async () => {
    const dir = await tmp('neat-span-meter-')
    const file = path.join(dir, 'span-meter.json')
    const m = createSpanMeter({ now: () => T0, bootId: 'b1', fileFor: () => file })
    m.count('p')
    const first = m.flush()
    for (let i = 0; i < 9; i++) m.count('p')
    const second = m.flush()
    await Promise.all([first, second])
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { boots: { days: { spans: number }[] }[] }
    expect(saved.boots[0]!.days[0]!.spans).toBe(10)
    expect((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('holds counts only: the file has no field but bootId, day and spans', async () => {
    const dir = await tmp('neat-span-meter-')
    const file = path.join(dir, 'span-meter.json')
    const m = createSpanMeter({ now: () => T0, bootId: 'b1', fileFor: () => file })
    m.count('shop')
    await m.flush()
    const keys = new Set<string>()
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.add(k); walk(x) }
    }
    walk(JSON.parse(await fs.readFile(file, 'utf8')))
    expect([...keys].sort()).toEqual(['bootId', 'boots', 'day', 'days', 'spans'])
  })
})

describe('GET /usage/spans (ADR-316)', () => {
  it('serves the meter, and 503 when the daemon runs none', async () => {
    const graph = makeGraph()
    const meter = createSpanMeter({ now: () => T0, bootId: 'b1' })
    meter.count('default')
    meter.count('default')
    const withMeter = await buildApi({ graph, spanMeter: meter })
    const res = await withMeter.inject({ method: 'GET', url: '/usage/spans' })
    expect(res.statusCode).toBe(200)
    expect(SpanMeterReadSchema.parse(res.json())).toEqual({
      days: [{ day: '2026-12-20', spans: 2 }],
      boots: [{ bootId: 'b1', current: true, days: [{ day: '2026-12-20', spans: 2 }] }],
    })
    await withMeter.close()

    const without = await buildApi({ graph })
    expect((await without.inject({ method: 'GET', url: '/usage/spans' })).statusCode).toBe(503)
    await without.close()
  })
})

describe('the daemon counts the spans it accepts (ADR-316)', () => {
  const ENV_KEYS = ['NEAT_HOME', 'PORT', 'OTEL_PORT', 'HOST', 'NEAT_AUTH_TOKEN', 'NEAT_OTEL_TOKEN', 'NEAT_AUTH_PROXY', 'NEAT_PUBLIC_READ', 'NEAT_PROJECT', 'NEAT_PROJECT_PATH']
  const span = (spanId: string): string =>
    JSON.stringify({
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'meter-app' } }] },
        scopeSpans: [{ spans: [{
          traceId: 'aabbccddeeff00112233445566778899', spanId, name: 'GET /upstream', kind: 3,
          startTimeUnixNano: '1770000000000000000', endTimeUnixNano: '1770000000050000000',
          attributes: [{ key: 'server.address', value: { stringValue: 'api.example.test' } }],
          status: { code: 0 },
        }] }],
      }],
    })

  async function start(dir: string, home: string) {
    const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]] as const))
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.NEAT_HOME = home
    process.env.HOST = '127.0.0.1'
    const { startDaemon } = await import('../src/daemon.js')
    const daemon = await startDaemon({ project: 'meter-app', projectPath: dir, restPort: 0, otlpPort: 0 })
    await daemon.initialBootstrap
    const stop = async (): Promise<void> => {
      await daemon.stop()
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    return { daemon, stop }
  }
  const spans = async (rest: string): Promise<number> => {
    const r = SpanMeterReadSchema.parse(await (await fetch(`${rest}/usage/spans`)).json())
    return r.days.reduce((n, d) => n + d.spans, 0)
  }

  it('counts each accepted span, and the next boot serves the last one beside its own', async () => {
    const home = await tmp('neat-span-meter-home-')
    const dir = await tmp('neat-span-meter-proj-')
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'meter-app', version: '0.0.0' }))

    const first = await start(dir, home)
    pending.push(first.stop)
    for (const id of ['1111111111111111', '2222222222222222', '3333333333333333']) {
      const res = await fetch(`${first.daemon.otlpAddress}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: span(id) })
      expect(res.status).toBe(200)
    }
    const deadline = Date.now() + 10_000
    while ((await spans(first.daemon.restAddress)) < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    expect(await spans(first.daemon.restAddress)).toBe(3)
    await pending.pop()!()

    const second = await start(dir, home)
    pending.push(second.stop)
    const read = SpanMeterReadSchema.parse(await (await fetch(`${second.daemon.restAddress}/usage/spans`)).json())
    expect(read.boots).toHaveLength(2)
    expect(read.boots[0]!.current).toBe(true)
    expect(read.boots[0]!.days).toEqual([])
    expect(read.boots[1]!.days.reduce((n, d) => n + d.spans, 0)).toBe(3)
  }, 60_000)
})
