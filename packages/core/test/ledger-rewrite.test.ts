import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ledgerScrubMarkerPath, scrubLedgerAtRest } from '../src/ledger-scrub.js'
import { appendLedgerRecords } from '../src/ledger-write.js'
import { readErrorEvents } from '../src/ingest.js'

afterEach(() => vi.restoreAllMocks())

const row = (id: string, errorMessage = 'x') => ({ id, nodeId: 'service:a', timestamp: '2026-01-01T00:00:00.000Z', service: 'a', traceId: id, spanId: id, errorMessage })
const needsScrub = (id: string) => row(id, 'GET /a?token=tok-9')
async function ledger(...rows: object[]): Promise<string> {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ledger-rewrite-')), 'errors.ndjson')
  await fs.writeFile(file, rows.map((r) => JSON.stringify(r) + '\n').join(''))
  return file
}
const ids = async (file: string) => (await readErrorEvents(file)).map((e) => e.id)
const beside = async (file: string) => (await fs.readdir(path.dirname(file))).sort()
const gonePid = () => spawnSync(process.execPath, ['-e', '']).pid

describe('the scrub at rest', () => {
  it('keeps every record appended while it runs', async () => {
    const file = await ledger(needsScrub('a'), ...Array.from({ length: 2_000 }, (_, i) => row(`n${i}`)))
    const scrub = scrubLedgerAtRest(file)
    const late = Array.from({ length: 50 }, (_, i) => `late${i}`)
    for (const id of late) await appendLedgerRecords(file, [row(id)])
    expect((await scrub).status).toBe('rewritten')
    await vi.waitFor(async () => expect(await ids(file)).toHaveLength(2_051), { timeout: 3_000 })
    const read = await ids(file)
    expect(read.filter((id) => id.startsWith('late')).sort()).toEqual([...late].sort())
  })

  it.each(['rename', 'open'] as const)('leaves the ledger as it was when %s fails, and tries again next time', async (step) => {
    const file = await ledger(needsScrub('a'), row('b'))
    const before = await fs.readFile(file, 'utf8')
    const real = fs[step].bind(fs) as (...args: unknown[]) => Promise<unknown>
    const spy = vi.spyOn(fs, step as 'rename').mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]).endsWith('.tmp')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
      return real(...args)
    }) as never)
    await expect(scrubLedgerAtRest(file)).rejects.toThrow('no space')
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect(await beside(file)).toEqual(['errors.ndjson'])
    spy.mockRestore()
    expect((await scrubLedgerAtRest(file)).status).toBe('rewritten')
    expect(await ids(file)).toEqual(['a', 'b'])
  })

  it('removes the copies killed rewrites left beside this ledger, and nothing else', async () => {
    const file = await ledger(row('a'))
    const gone = gonePid()
    const keep = [`errors.ndjson.scrub-${process.ppid}.tmp`, `errors.other.ndjson.scrub-${gone}.tmp`, `errors.ndjson.scrub-${gone}.tmp.bak`, `my-errors.ndjson.scrub-${gone}.tmp`, `errors.ndjson.scrub-${gone}-0123.tmp`, 'errors.ndjson.scrub-x.tmp']
    const names = [...keep, ...[gone, process.pid].flatMap((pid) => [`errors.ndjson.scrub-${pid}.tmp`, `errors.ndjson.scrub-${pid}-0123456789abcdef.tmp`])]
    for (const name of names) await fs.writeFile(path.join(path.dirname(file), name), 'part')
    await fs.writeFile(ledgerScrubMarkerPath(file), JSON.stringify({ version: 1_000 }))
    expect((await scrubLedgerAtRest(file)).status).toBe('current')
    expect(await beside(file)).toEqual(['errors.ndjson', 'errors.ndjson.scrubbed', ...keep].sort())
  })

  it('keeps a record whose write was under way when the ledger was replaced', async () => {
    const file = await ledger(needsScrub('a'))
    const open = await fs.open(file, 'a')
    const scrub = scrubLedgerAtRest(file)
    while ((await fs.stat(file)).ino === (await open.stat()).ino) await new Promise((r) => setTimeout(r, 1))
    await open.writeFile(JSON.stringify(row('late')) + '\n')
    await open.close()
    expect((await scrub).status).toBe('rewritten')
    await vi.waitFor(async () => expect(await ids(file)).toEqual(['a', 'late']), { timeout: 3_000 })
  })

  it('puts no record inside one that is half written when the ledger is replaced', async () => {
    const file = await ledger(needsScrub('a'))
    const slow = JSON.stringify(row('slow')) + '\n'
    const open = await fs.open(file, 'a')
    await open.writeFile(slow.slice(0, 40))
    expect((await scrubLedgerAtRest(file)).status).toBe('rewritten')
    await appendLedgerRecords(file, [row('b')])
    await open.writeFile(slow.slice(40, 60))
    await new Promise((r) => setTimeout(r, 100))
    await open.writeFile(slow.slice(60))
    await open.close()
    await vi.waitFor(async () => expect(await ids(file)).toEqual(['a', 'b', 'slow']), { timeout: 3_000 })
  })

  it('keeps the part of a record at the end of the ledger', async () => {
    const file = await ledger(needsScrub('a'))
    await fs.appendFile(file, '{"id":"cut')
    expect((await scrubLedgerAtRest(file)).status).toBe('rewritten')
    await vi.waitFor(async () => expect((await fs.readFile(file, 'utf8')).endsWith('\n{"id":"cut')).toBe(true), { timeout: 3_000 })
  })

  it('leaves the ledger alone while another process rewrites it, and does not wait on a copy long abandoned', async () => {
    const file = await ledger(needsScrub('a'))
    const before = await fs.readFile(file, 'utf8')
    const other = `${file}.scrub-${process.ppid}.tmp`
    await fs.writeFile(other, 'part')
    expect((await scrubLedgerAtRest(file)).status).toBe('skipped-busy')
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect(await beside(file)).toEqual(['errors.ndjson', path.basename(other)])

    const old = new Date(Date.now() - 2 * 60 * 60_000)
    await fs.utimes(other, old, old)
    expect((await scrubLedgerAtRest(file)).status).toBe('rewritten')
    expect(await beside(file)).toEqual(['errors.ndjson', 'errors.ndjson.scrubbed'])
  })

  it('leaves the ledger alone when its copy was removed by a rewrite that could not see its process', async () => {
    const file = await ledger(needsScrub('a'))
    const before = await fs.readFile(file, 'utf8')
    const real = fs.stat.bind(fs)
    const spy = vi.spyOn(fs, 'stat').mockImplementation((async (name: string) => {
      // The last look before the rename.
      if (name === file) for (const n of await beside(file)) if (n.endsWith('.tmp')) await fs.rm(path.join(path.dirname(file), n))
      return real(name)
    }) as never)
    expect((await scrubLedgerAtRest(file)).status).toBe('skipped-busy')
    spy.mockRestore()
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect((await scrubLedgerAtRest(file)).status).toBe('rewritten')
  })

  it('keeps every record when one process number rewrites it several times at once', async () => {
    for (let round = 0; round < 20; round++) {
      const file = await ledger(...Array.from({ length: 300 }, (_, i) => needsScrub(`r${i}`)))
      const results = await Promise.all([1, 2, 3].map(() => scrubLedgerAtRest(file)))
      expect(results.filter((r) => r.status === 'rewritten').length).toBeLessThanOrEqual(1)
      expect(results.every((r) => ['rewritten', 'skipped-busy', 'current'].includes(r.status))).toBe(true)
      expect(await ids(file)).toHaveLength(300)
      await scrubLedgerAtRest(file)
      expect(await fs.readFile(file, 'utf8')).not.toContain('tok-9')
      expect(await beside(file)).toEqual(['errors.ndjson', 'errors.ndjson.scrubbed'])
    }
  })

  it('leaves the ledger alone when another process replaced it meanwhile', async () => {
    const file = await ledger(needsScrub('a'))
    const real = fs.open.bind(fs)
    vi.spyOn(fs, 'open').mockImplementation((async (name: string, ...rest: []) => {
      const handle = await real(name, ...rest)
      if (String(name).endsWith('.tmp')) {
        await fs.writeFile(`${file}.new`, JSON.stringify(row('b')) + '\n')
        await fs.rename(`${file}.new`, file)
      }
      return handle
    }) as never)
    expect((await scrubLedgerAtRest(file)).status).toBe('skipped-busy')
    expect(await ids(file)).toEqual(['b'])
  })

  it.skipIf(process.getuid?.() === 0)('appends in a folder that takes no new files, with a copy left there', async () => {
    const file = await ledger(needsScrub('a'))
    const before = await fs.readFile(file, 'utf8')
    await fs.writeFile(`${file}.scrub-${gonePid()}.tmp`, 'part')
    await fs.chmod(path.dirname(file), 0o500)
    try {
      await expect(scrubLedgerAtRest(file)).rejects.toThrow('EACCES')
      expect(await fs.readFile(file, 'utf8')).toBe(before)
      await appendLedgerRecords(file, [row('b')])
      expect(await ids(file)).toEqual(['a', 'b'])
    } finally {
      await fs.chmod(path.dirname(file), 0o700)
    }
  })
})
