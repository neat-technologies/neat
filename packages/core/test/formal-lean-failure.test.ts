import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureLean, forgetLeanFailure, LeanUnavailableError } from '../src/formal/lean.js'
import { proveStatedConditions } from '../src/formal/proofs.js'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'

// One gate run asks for several proofs. When Lean can't be installed, the run tries
// once, prints the install notice once, and every proof says the toolchain is missing.

let home: string
const saved = { home: process.env.NEAT_HOME, elan: process.env.NEAT_LEAN_ELAN_HOME }

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-lean-fail-'))
  process.env.NEAT_HOME = home
  delete process.env.NEAT_LEAN_ELAN_HOME
  forgetLeanFailure()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  forgetLeanFailure()
  if (saved.home === undefined) delete process.env.NEAT_HOME
  else process.env.NEAT_HOME = saved.home
  if (saved.elan !== undefined) process.env.NEAT_LEAN_ELAN_HOME = saved.elan
  await fs.rm(home, { recursive: true, force: true })
})

describe('a Lean install that fails', () => {
  it('is tried once per run, with one notice, and every proof names the missing toolchain', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    const writes: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => {
      writes.push(String(s))
      return true
    })

    const first = await ensureLean().then(() => null, (e: unknown) => e)
    const second = await ensureLean().then(() => null, (e: unknown) => e)
    expect(first).toBeInstanceOf(LeanUnavailableError)
    expect(second).toBe(first)
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(1)
    expect(writes.filter((w) => w.includes('installing Lean')).length).toBe(1)

    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    const r = await proveStatedConditions({
      base: g,
      head: g,
      conditions: [{ kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }],
      agentProofs: { 0: 'by decide' },
    })
    expect(r.status).toBe('unproven')
    expect(r.leanUnavailable).toBe((first as Error).message)
    expect(r.conditions[0]!.detail).toContain('Lean toolchain unavailable:')
    // The agent's proof run reused the remembered failure: still one notice.
    expect(writes.filter((w) => w.includes('installing Lean')).length).toBe(1)
  })

  it('names a download that got no response at all, so offline reads apart from a bad status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed')
    }))
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const err = await ensureLean().then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(LeanUnavailableError)
    expect((err as Error).message).toBe('elan download failed (no response; offline?)')
  })
})
