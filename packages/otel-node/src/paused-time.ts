// Marks a span that was open while the instance was paused (sdk-install.md, Platforms that pause; #2737).
//
// Vercel pauses an instance once its last request has finished. A span still open then, such as a database call
// waiting on a timeout, keeps counting: the SDK times spans from the process's clock, and that clock runs on while
// the instance is paused (measured: a database timeout recorded at up to 354 s). The span can't tell on its own.
//
// A timer that ticks every second can. No timer runs while the instance is paused, so a gap between ticks much
// longer than the interval, in which the process used next to no CPU, is a pause. A busy event loop also delays the
// tick, but it burns CPU the whole time, and the span really did last that long. A span that overlaps a pause gets
// `neat.paused_ms`, the paused time within it, and ingest keeps its duration out of latency.

export const PAUSED_MS_ATTRIBUTE = 'neat.paused_ms'
export const PAUSE_TICK_MS = 1000
// A gap this long between ticks, nearly all of it without CPU, is a pause.
export const PAUSE_GAP_MS = 5000
// At most this share of the gap spent on CPU still counts as paused.
const PAUSED_CPU_SHARE = 0.1
const KEPT_PAUSES = 64

export interface PauseClockDeps {
  now: () => number
  cpuMs: () => number
  every: (fn: () => void, ms: number) => { unref?: () => void }
}

const realDeps: PauseClockDeps = {
  // Epoch milliseconds on the same clock the SDK stamps spans with.
  now: () => performance.timeOrigin + performance.now(),
  cpuMs: () => {
    const { user, system } = process.cpuUsage()
    return (user + system) / 1000
  },
  every: (fn, ms) => setInterval(fn, ms),
}

export class PauseClock {
  private readonly pauses: Array<[number, number]> = []
  private lastTick: number
  private lastCpu: number

  constructor(private readonly deps: PauseClockDeps = realDeps) {
    this.lastTick = deps.now()
    this.lastCpu = deps.cpuMs()
    deps.every(() => this.tick(), PAUSE_TICK_MS).unref?.()
  }

  tick(): void {
    const now = this.deps.now()
    const cpu = this.deps.cpuMs()
    if (this.isPause(now, cpu)) {
      this.pauses.push([this.lastTick, now])
      if (this.pauses.length > KEPT_PAUSES) this.pauses.shift()
    }
    this.lastTick = now
    this.lastCpu = cpu
  }

  private isPause(now: number, cpu: number): boolean {
    const gap = now - this.lastTick
    return gap > PAUSE_GAP_MS && cpu - this.lastCpu <= gap * PAUSED_CPU_SHARE
  }

  // The paused time inside [start, end], in ms. A span ending just after the instance resumes, before the timer has
  // run again, sees the gap still open.
  pausedWithin(start: number, end: number): number {
    const all = [...this.pauses]
    const now = this.deps.now()
    if (this.isPause(now, this.deps.cpuMs())) all.push([this.lastTick, now])
    let paused = 0
    for (const [from, to] of all) paused += Math.max(0, Math.min(end, to) - Math.max(start, from))
    return paused
  }
}

type HrTime = [number, number]

interface EndedSpan {
  startTime?: HrTime
  endTime?: HrTime
  attributes?: Record<string, unknown>
}

const toMs = (t: HrTime): number => t[0] * 1000 + t[1] / 1e6

export class NeatPausedTimeProcessor {
  private clock: PauseClock | undefined

  constructor(private readonly makeClock: () => PauseClock = () => new PauseClock()) {}

  // The clock starts with the first span, so a process that never traces runs no timer.
  onStart(): void {
    this.clock ??= this.makeClock()
  }

  onEnd(span: EndedSpan): void {
    if (!this.clock || !span.startTime || !span.endTime || !span.attributes) return
    const paused = this.clock.pausedWithin(toMs(span.startTime), toMs(span.endTime))
    // The span has ended, so setAttribute is closed; the privacy strip edits attributes the same way (privacy.ts).
    if (paused >= 1) span.attributes[PAUSED_MS_ATTRIBUTE] = Math.round(paused)
  }

  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
