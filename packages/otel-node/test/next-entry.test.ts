import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { registerEsmHook } = require('../next.cjs') as { registerEsmHook: (g: Record<symbol, unknown>) => boolean }
const KEY = Symbol.for('neat.otel.registered')

// The /next entry registers the ESM loader hook once the SDK has started, so a package Next loads with `import()`
// (postgres.js kept external) is traced, and never a second hook (sdk-install.md, Framework hooks).
describe('the /next entry and the ESM loader hook', () => {
  it('registers nothing when no copy started the SDK, or one already registered a hook, or an older copy left no record', () => {
    expect(registerEsmHook({})).toBe(false)
    expect(registerEsmHook({ [KEY]: { path: '/x/register.cjs', version: '0.14.5', hook: { path: '/x/register.mjs' } } })).toBe(false)
    expect(registerEsmHook({ [KEY]: true })).toBe(false)
  })

  it('registers it for the copy that started the SDK, and records it', () => {
    const g: Record<symbol, unknown> = { [KEY]: { path: require.resolve('../register.cjs'), version: '0.14.5', hook: undefined } }
    expect(registerEsmHook(g)).toBe(true)
    expect((g[KEY] as { hook?: { path: string } }).hook?.path).toMatch(/next\.cjs$/)
    // A second call finds it recorded.
    expect(registerEsmHook(g)).toBe(false)
  })
})

describe('the /next entry with another tracer in the process', () => {
  const { otherTracer } = require('../next.cjs') as {
    otherTracer: (proc: { execArgv?: string[]; env: Record<string, string | undefined> }, g: Record<symbol, unknown>) => string | undefined
  }
  const API = Symbol.for('opentelemetry.js.api.1')

  it("finds OpenTelemetry's zero-code preload in NODE_OPTIONS or on the command line, and a provider another SDK registered", () => {
    expect(otherTracer({ env: { NODE_OPTIONS: '--require @opentelemetry/auto-instrumentations-node/register' } }, {})).toBe(
      '@opentelemetry/auto-instrumentations-node/register',
    )
    expect(otherTracer({ execArgv: ['--import=@opentelemetry/auto-instrumentations-node/register'], env: {} }, {})).toBe(
      '@opentelemetry/auto-instrumentations-node/register',
    )
    expect(otherTracer({ env: { NODE_OPTIONS: '-r dd-trace/init' } }, {})).toBe('dd-trace/init')
    expect(otherTracer({ env: {} }, { [API]: { trace: {} } })).toBe('a global tracer provider another SDK registered')
  })

  it("is quiet for NEAT's own preload, an unrelated preload, a guard, and Next's API with no provider", () => {
    expect(otherTracer({ env: { NODE_OPTIONS: '--require @neat.is/otel-node/register' } }, {})).toBeUndefined()
    expect(otherTracer({ env: { NODE_OPTIONS: '--require ./net-guard.cjs --max-old-space-size=4096' } }, {})).toBeUndefined()
    expect(otherTracer({ env: {} }, { [API]: { diag: {} } })).toBeUndefined()
    // NEAT already started in this process (its preload): not another tracer.
    expect(otherTracer({ env: {} }, { [Symbol.for('neat.otel.registered')]: { path: '/x' }, [API]: { trace: {} } })).toBeUndefined()
  })
})
