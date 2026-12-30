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
