import { describe, expect, it } from 'vitest'
import { autoInstrumentationConfig, nextServesItsOwnRequests } from '../src/wire.js'

// Inside a Next.js server, Next makes a SERVER span for every request, so the http instrumentation must not make a
// second one around it (sdk-install.md, Framework hooks). Measured on Next 16.5.1: once anything required `http`
// after the SDK started, every request had two SERVER spans and counted twice.
describe('the http instrumentation inside a Next.js server', () => {
  it('leaves incoming requests to Next, with the switch that skips the server patch rather than suppressing it', () => {
    expect(nextServesItsOwnRequests({ NEXT_RUNTIME: 'nodejs' })).toBe(true)
    expect(autoInstrumentationConfig({ NEXT_RUNTIME: 'nodejs' })).toEqual({
      '@opentelemetry/instrumentation-http': { disableIncomingRequestInstrumentation: true },
    })
  })

  it('changes nothing outside Next or in its edge runtime', () => {
    expect(autoInstrumentationConfig({})).toBeUndefined()
    expect(autoInstrumentationConfig({ NEXT_RUNTIME: 'edge' })).toBeUndefined()
  })
})
