import { describe, expect, it } from 'vitest'
import { spawnExec } from '../src/sandbox/docker.js'

// A chatty run's closing lines survive the output cap when the caller asks for the tail (neat#2436).
describe('spawnExec output cap', () => {
  const chatty = ['-e', "process.stdout.write('x'.repeat(200000)); process.stdout.write('\\nFAILED tests/t.py::t - AssertionError\\n')"]

  it('keeps only the head by default', async () => {
    const r = await spawnExec(process.execPath, chatty, { timeoutMs: 20_000 })
    expect(r.stdout.length).toBe(64 * 1024)
    expect(r.stdout).not.toContain('FAILED')
  })

  it('keeps the head and the last part with keepTail, bounded', async () => {
    const r = await spawnExec(process.execPath, chatty, { timeoutMs: 20_000, keepTail: true })
    expect(r.stdout.startsWith('x'.repeat(100))).toBe(true)
    expect(r.stdout).toContain('\n[... output cut ...]\n')
    expect(r.stdout.trimEnd().endsWith('FAILED tests/t.py::t - AssertionError')).toBe(true)
    expect(r.stdout.length).toBeLessThanOrEqual(2 * 64 * 1024 + 32)
  })

  it('adds nothing when the output fits', async () => {
    const r = await spawnExec(process.execPath, ['-e', "console.log('short')"], { timeoutMs: 20_000, keepTail: true })
    expect(r.stdout).toBe('short\n')
  })

  it('ends the process once enough of its output is there, when that is all it needs', async () => {
    const endless = ['-e', "const w = () => { while (process.stdout.write('x'.repeat(4096))); process.stdout.once('drain', w) }; w()"]
    const r = await spawnExec(process.execPath, endless, { timeoutMs: 60_000, outputCap: 1024, stopAtCap: true })
    expect([r.stdout.length, r.timedOut]).toEqual([1024, false])
  })
})
