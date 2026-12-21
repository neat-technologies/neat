import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { SpanMeterBoot, SpanMeterDay, SpanMeterRead } from '@neat.is/types'

// The span meter (ADR-316, otel-ingest.md §Span meter): how many OBSERVED spans
// the daemon ingested for each project on each UTC day. The hosted console's
// "Spans a day" and hosted metering read it. It holds counts and nothing else: no
// span content, attribute, service name or id ever enters it.
//
// The hot path is one Map lookup and one increment. The UTC day is worked out
// once per day boundary, not per span.
//
// Counts belong to a boot. `bootId` is new every time the daemon starts, and the
// days an earlier boot flushed are kept beside the current boot's, so a reader
// that keeps the highest count it has seen per (project, day, bootId) and sums a
// day's boots never lowers a day after a restart, and can still collect what an
// earlier boot counted after its last read. A crash loses at most what the
// current boot counted since its last flush, which only ever undercounts.
//
// Bounded: METER_DAYS days per boot, and METER_BOOTS boots per project.

export const METER_DAYS = 35
export const METER_BOOTS = 16
export const METER_FLUSH_MS = 60_000
const DAY_MS = 86_400_000

export interface SpanMeter {
  readonly bootId: string
  /** Count one ingested span for `project`. */
  count(project: string): void
  /** The project's counts, once its meter file's earlier boots are read. */
  read(project: string): Promise<SpanMeterRead>
  /** Write every project's current and earlier boots to its meter file. */
  flush(): Promise<void>
}

export interface SpanMeterOptions {
  now?: () => number
  bootId?: string
  /** Where a project's meter file lives. Absent, or undefined for a project: memory only. */
  fileFor?: (project: string) => string | undefined
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

type Days = Map<string, number>
interface Boot {
  bootId: string
  days: Days
}

function toList(days: Days): SpanMeterDay[] {
  return [...days.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([day, spans]) => ({ day, spans }))
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

// A meter file this daemon didn't write, or wrote in part, reads as no earlier boots.
function parseBoots(text: string): Boot[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  const boots = (raw as { boots?: unknown } | null)?.boots
  if (!Array.isArray(boots)) return []
  const out: Boot[] = []
  for (const b of boots) {
    const bootId = (b as { bootId?: unknown } | null)?.bootId
    const days = (b as { days?: unknown } | null)?.days
    if (typeof bootId !== 'string' || bootId === '' || !Array.isArray(days)) continue
    const m: Days = new Map()
    for (const d of days) {
      const day = (d as { day?: unknown } | null)?.day
      const spans = (d as { spans?: unknown } | null)?.spans
      if (typeof day === 'string' && DAY_RE.test(day) && Number.isSafeInteger(spans) && (spans as number) >= 0) {
        m.set(day, spans as number)
      }
    }
    out.push({ bootId, days: m })
  }
  return out
}

export function createSpanMeter(options: SpanMeterOptions = {}): SpanMeter {
  const now = options.now ?? Date.now
  const bootId = options.bootId ?? randomUUID()
  const current = new Map<string, Days>()
  const earlier = new Map<string, Boot[]>()
  // A project's meter file is read the first time the project is counted or read,
  // and the earlier boots it holds join the read. A flush waits for that read, so
  // it never writes the file before the earlier boots are in memory.
  const loads = new Map<string, Promise<void>>()
  let day = ''
  let dayStart = 0
  let flushing: Promise<void> = Promise.resolve()

  const today = (): string => {
    const t = now()
    if (t < dayStart || t >= dayStart + DAY_MS) {
      day = utcDay(t)
      dayStart = Date.parse(`${day}T00:00:00.000Z`)
    }
    return day
  }

  // Days more than METER_DAYS back drop out of every boot, and a boot with none
  // left drops with them.
  const cutoff = (): string => utcDay(Date.parse(`${today()}T00:00:00.000Z`) - (METER_DAYS - 1) * DAY_MS)
  const trim = (days: Days, from: string): void => {
    for (const d of days.keys()) if (d < from) days.delete(d)
  }

  // Only a missing file means no earlier boots. Any other read error is loud, and the project's load stays
  // failed: a flush never writes over a file it couldn't read, and the next flush or read tries it again.
  const failed = new Set<string>()
  const load = async (project: string): Promise<void> => {
    const file = options.fileFor?.(project)
    if (!file) return
    let text: string
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      failed.add(project)
      console.error(`neat: span meter for project "${project}" couldn't read ${file}, so it won't be rewritten until it can: ${(err as Error).message}`)
      return
    }
    failed.delete(project)
    const from = cutoff()
    const boots = parseBoots(text).filter((b) => b.bootId !== bootId)
    for (const b of boots) trim(b.days, from)
    earlier.set(project, boots.filter((b) => b.days.size > 0).slice(0, METER_BOOTS - 1))
  }
  const ensure = (project: string): Promise<void> => {
    let loading = loads.get(project)
    if (loading && failed.has(project)) {
      // The last read failed: try it again, once it has settled.
      loading = loading.then(() => load(project))
      loads.set(project, loading)
    } else if (!loading) {
      loading = load(project)
      loads.set(project, loading)
    }
    return loading
  }
  const snapshot = (project: string): SpanMeterRead => {
    const from = cutoff()
    const mine = current.get(project) ?? new Map<string, number>()
    trim(mine, from)
    const boots: SpanMeterBoot[] = [{ bootId, current: true, days: toList(mine) }]
    for (const b of earlier.get(project) ?? []) {
      trim(b.days, from)
      if (b.days.size > 0) boots.push({ bootId: b.bootId, current: false, days: toList(b.days) })
    }
    const total: Days = new Map()
    for (const b of boots) for (const d of b.days) total.set(d.day, (total.get(d.day) ?? 0) + d.spans)
    return { days: toList(total), boots }
  }

  const meter: SpanMeter = {
    bootId,
    count(project) {
      if (!loads.has(project)) void ensure(project)
      const d = today()
      let days = current.get(project)
      if (!days) {
        days = new Map()
        current.set(project, days)
      }
      const before = days.get(d)
      if (before === undefined) {
        days.set(d, 1)
        trim(days, cutoff())
      } else {
        days.set(d, before + 1)
      }
    },
    async read(project) {
      await ensure(project)
      return snapshot(project)
    },
    flush() {
      // One flush at a time, in order, so an interval flush that started first can never land its older counts
      // after the shutdown flush's.
      const run = flushing.then(() => flushAll())
      flushing = run.catch(() => {})
      return run
    },
  }
  return meter

  async function flushAll(): Promise<void> {
    for (const project of [...loads.keys()]) {
      const file = options.fileFor?.(project)
      if (!file) continue
      await ensure(project)
      if (failed.has(project)) continue
      const { boots } = snapshot(project)
      const body = JSON.stringify({ boots: boots.map((b) => ({ bootId: b.bootId, days: b.days })) })
      try {
        await fs.mkdir(path.dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
        await fs.writeFile(tmp, body)
        await fs.rename(tmp, file)
      } catch (err) {
        console.warn(`neat: span meter for project "${project}" not saved: ${(err as Error).message}`)
      }
    }
  }
}
