import { describe, expect, it } from 'vitest'
import { spawnExec } from '../src/sandbox/docker.js'

describe('spawnExec output cap', () => {
  const chatty = ['-e', "process.stdout.write('x'.repeat(200000)); process.stdout.write('\\nFAILED tests/t.py::t - AssertionError\\n')"]

  it('keeps the first part of a chatty command's output, and no more', async () => {
    const r = await spawnExec(process.execPath, chatty, { timeoutMs: 20_000 })
    expect(r.stdout.length).toBe(64 * 1024)
    expect(r.stdout).not.toContain('FAILED')
  })
})
