import { describe, it, expect } from 'vitest'
import { daemonStartedLine } from '../src/daemon.js'

// neatd's start line used to print the finished-slot count, which is 0 at startup
// because projects bootstrap afterwards: `0 project(s)` right before
// `project "shop" active` (#1975). It counts the registered projects instead.
describe('daemonStartedLine (#1975)', () => {
  const tracker = (names: string[]) => ({
    list: () => names.map((name) => ({ name, status: 'bootstrapping' as const, elapsedMs: 0 })),
  })

  it('counts the projects that are starting, not the zero finished slots', () => {
    expect(daemonStartedLine(42, tracker(['shop']))).toBe('neatd: started, PID 42, 1 project registered, starting')
    expect(daemonStartedLine(42, tracker(['shop', 'api']))).toBe('neatd: started, PID 42, 2 projects registered, starting')
  })

  it('says plainly when nothing is registered', () => {
    expect(daemonStartedLine(42, tracker([]))).toBe('neatd: started, PID 42, 0 projects registered')
  })
})
