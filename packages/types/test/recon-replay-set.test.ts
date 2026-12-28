import { describe, it, expect } from 'vitest'
import { RECON_FINDINGS_LIMIT, RECON_REPLAY_SET_LIMIT, ReconAgentPassSchema, ReconReplaySetSchema } from '../src/index.js'

// One pass is held to 20 findings; a replay set, one or more passes together, to 100 (recon-findings.md section 1).
const set = (n: number) => ({
  findings: Array.from({ length: n }, (_, i) => ({ code: 'server-error', nodes: [], steps: [{ name: `s${i}`, request: { path: `/p/${i}` } }] })),
})

describe('ReconReplaySetSchema and ReconAgentPassSchema (neat#2460)', () => {
  it('takes 20, 21 and 100 findings as a replay set, and refuses 101', () => {
    expect(RECON_REPLAY_SET_LIMIT).toBe(100)
    for (const n of [20, 21, 100]) expect(ReconReplaySetSchema.safeParse(set(n)).success, String(n)).toBe(true)
    expect(ReconReplaySetSchema.safeParse(set(101)).success).toBe(false)
  })

  it('still holds one agent pass to 20', () => {
    expect(RECON_FINDINGS_LIMIT).toBe(20)
    expect(ReconAgentPassSchema.safeParse(set(20)).success).toBe(true)
    expect(ReconAgentPassSchema.safeParse(set(21)).success).toBe(false)
  })
})
