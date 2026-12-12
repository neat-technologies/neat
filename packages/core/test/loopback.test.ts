import { describe, it, expect } from 'vitest'
import { isLoopbackHost } from '../src/loopback.js'
import { isLoopbackHost as fromAuth } from '../src/auth.js'
import { isLoopbackHost as fromSpan } from '../src/ingest/span.js'

// One loopback definition for the bind gate, ingest and the MCP footer (#1975).
// It is the union of what auth.ts and ingest/span.ts each accepted, so nothing
// either caller treated as loopback stops being loopback.
describe('isLoopbackHost', () => {
  it('accepts every name and address both callers accepted', () => {
    for (const h of ['localhost', 'LOCALHOST', 'ip6-localhost', '::1', '[::1]', '::ffff:127.0.0.1', '127.0.0.1', '127.0.0.2', '127.255.255.254']) {
      expect(isLoopbackHost(h), h).toBe(true)
    }
  })

  it('refuses everything that binds or points beyond this machine, and empty input', () => {
    for (const h of ['0.0.0.0', '::', '10.0.0.1', '192.168.1.5', 'api.neat.is', '128.0.0.1', 'localhost.example.com', '', undefined, null]) {
      expect(isLoopbackHost(h as string | undefined | null), String(h)).toBe(false)
    }
  })

  it('is the same function the bind gate and ingest use', () => {
    expect(fromAuth).toBe(isLoopbackHost)
    expect(fromSpan).toBe(isLoopbackHost)
  })
})
