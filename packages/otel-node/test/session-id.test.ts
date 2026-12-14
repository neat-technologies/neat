import { describe, it, expect } from 'vitest'
import { propagation, ROOT_CONTEXT } from '@opentelemetry/api'
import { NeatSessionIdSpanProcessor, SESSION_ID } from '../src/session.js'

// recon-flows.md section 1: copy `session.id`, and only that key, from baggage onto a span.
function span(attributes: Record<string, unknown> = {}) {
  return { attributes, setAttribute(k: string, v: string) { this.attributes[k] = v } }
}
const withBaggage = (entries: Record<string, string>) =>
  propagation.setBaggage(ROOT_CONTEXT, propagation.createBaggage(Object.fromEntries(Object.entries(entries).map(([k, value]) => [k, { value }]))))

describe('NeatSessionIdSpanProcessor', () => {
  it('copies session.id from the parent context\'s baggage, and nothing else', () => {
    const s = span()
    new NeatSessionIdSpanProcessor().onStart(s, withBaggage({ [SESSION_ID]: 's-123', 'enduser.id': 'alice', 'synthetic_request': 'true' }))
    expect(s.attributes).toEqual({ [SESSION_ID]: 's-123' })
  })


  it('keeps a session.id the span already carries, and adds none without baggage', () => {
    const own = span({ [SESSION_ID]: 'from-app' })
    new NeatSessionIdSpanProcessor().onStart(own, withBaggage({ [SESSION_ID]: 'from-baggage' }))
    expect(own.attributes[SESSION_ID]).toBe('from-app')
    const none = span()
    new NeatSessionIdSpanProcessor().onStart(none, ROOT_CONTEXT)
    expect(none.attributes).toEqual({})
  })
})
