import { describe, expect, it } from 'vitest'
import { NeatQueryStripSpanProcessor } from '../src/privacy.js'

// A health check loses its user agent like any request, and keeps one boolean saying it was a check (#2626).
const span = (traceId: string, spanId: string, attributes: Record<string, unknown>, kind = 1) => ({ kind, attributes, spanContext: () => ({ traceId, spanId }) })

describe('the check mark', () => {
  it('marks a check, drops its user agent, and leaves a person alone', () => {
    const p = new NeatQueryStripSpanProcessor()
    const probe = span('t1', 'a', { 'http.user_agent': 'kube-probe/1.31' }), person = span('t2', 'b', { 'user_agent.original': 'Mozilla/5.0' })
    for (const s of [probe, person]) { p.onStart(s); p.onEnd(s) }
    expect(probe.attributes).toEqual({ 'neat.check': true })
    expect(person.attributes).toEqual({})
  })

  it("marks a framework's own server span inside the same request, until the request ends", () => {
    const p = new NeatQueryStripSpanProcessor()
    const outer = span('t', 'a', { 'http.user_agent': 'GoogleHC/1.0' }), inner = span('t', 'b', {}), client = span('t', 'c', {}, 2)
    p.onStart(outer); p.onStart(inner); p.onStart(client); p.onEnd(client); p.onEnd(inner); p.onEnd(outer)
    expect(inner.attributes).toEqual({ 'neat.check': true })
    expect(client.attributes).toEqual({})
    const later = span('t', 'd', {})
    p.onStart(later)
    expect(later.attributes).toEqual({})
  })
})
