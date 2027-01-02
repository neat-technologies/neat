import { describe, expect, it } from 'vitest'
import { NeatPausedTimeProcessor, PauseClock, PAUSED_MS_ATTRIBUTE, type PauseClockDeps } from '../src/paused-time.js'

// A clock driven by hand: `at` is the wall time in ms, `cpu` the process's CPU time in ms.
function fakeClock() {
  const state = { at: 1_000_000, cpu: 0 }
  let tick: () => void = () => {}
  const deps: PauseClockDeps = {
    now: () => state.at,
    cpuMs: () => state.cpu,
    every: (fn) => {
      tick = fn
      return {}
    },
  }
  const clock = new PauseClock(deps)
  // Runs the timer every second for `ms`, spending `cpuShare` of it on CPU.
  const run = (ms: number, cpuShare = 0.02) => {
    for (let t = 0; t < ms; t += 1000) {
      state.at += 1000
      state.cpu += 1000 * cpuShare
      tick()
    }
  }
  // The instance is paused for `ms`: no timer runs and no CPU is used.
  const pause = (ms: number) => {
    state.at += ms
  }
  return { state, clock, run, pause, tick: () => tick() }
}

const hr = (ms: number): [number, number] => [Math.floor(ms / 1000), Math.round((ms % 1000) * 1e6)]

function endedSpan(start: number, end: number) {
  return { startTime: hr(start), endTime: hr(end), attributes: {} as Record<string, unknown> }
}

describe('time while paused (#2737)', () => {
  it('finds a pause between ticks and counts only the part inside a span', () => {
    const c = fakeClock()
    c.run(3000)
    const start = c.state.at
    c.run(2000)
    c.pause(350_000)
    c.tick()
    c.run(1000)
    const end = c.state.at
    // The gap runs from the last tick before the pause to the first after it.
    expect(c.clock.pausedWithin(start, end)).toBe(350_000)
    // A span that ended before the pause isn't touched.
    expect(c.clock.pausedWithin(start, start + 2000)).toBe(0)
  })

  it('counts a pause that the timer has not seen yet, for a span ending right after the instance resumes', () => {
    const c = fakeClock()
    c.run(2000)
    const start = c.state.at
    c.pause(60_000)
    // No tick since resuming: the span ends first, as a timed-out call can.
    expect(c.clock.pausedWithin(start, c.state.at)).toBe(60_000)
  })

  it('never takes a busy event loop for a pause: the process used CPU the whole time', () => {
    const c = fakeClock()
    c.run(2000)
    const start = c.state.at
    // A 20 s synchronous task: the tick is late, but CPU ran the whole time.
    c.state.at += 20_000
    c.state.cpu += 19_000
    c.tick()
    expect(c.clock.pausedWithin(start, c.state.at)).toBe(0)
  })

  it('ignores a late tick shorter than a pause', () => {
    const c = fakeClock()
    c.run(2000)
    const start = c.state.at
    c.pause(3000)
    c.tick()
    expect(c.clock.pausedWithin(start, c.state.at)).toBe(0)
  })

  it('marks an ended span with the paused time, and leaves one with no pause alone', () => {
    const c = fakeClock()
    const processor = new NeatPausedTimeProcessor(() => c.clock)
    processor.onStart()
    c.run(2000)
    const start = c.state.at
    c.pause(354_000)
    c.tick()
    const paused = endedSpan(start, c.state.at + 10)
    processor.onEnd(paused)
    expect(paused.attributes[PAUSED_MS_ATTRIBUTE]).toBe(354_000)
    c.run(2000)
    const clean = endedSpan(c.state.at - 1500, c.state.at)
    processor.onEnd(clean)
    expect(clean.attributes).toEqual({})
  })

  it('starts no timer until the first span', () => {
    let made = 0
    const processor = new NeatPausedTimeProcessor(() => {
      made++
      return fakeClock().clock
    })
    const span = endedSpan(0, 1)
    processor.onEnd(span)
    expect(made).toBe(0)
    expect(span.attributes).toEqual({})
    processor.onStart()
    processor.onStart()
    expect(made).toBe(1)
  })

  it('keeps the real timer from holding the process open', () => {
    let unrefed = false
    new PauseClock({ now: () => 0, cpuMs: () => 0, every: () => ({ unref: () => (unrefed = true) }) })
    expect(unrefed).toBe(true)
  })
})
