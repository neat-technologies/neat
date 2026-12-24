import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The redaction rules come from @neat.is/types/redact, the one implementation the
// daemon's ingest also runs (otel-ingest.md). They are bundled into this package's
// dist, so the preload imports nothing from @neat.is/types at runtime and lists it
// only as a devDependency. dist is built by build.global.ts before this runs.
const root = fileURLToPath(new URL('..', import.meta.url))
const dist = path.join(root, 'dist')

describe('@neat.is/types/redact is bundled, never imported at runtime', () => {
  it('no dist file requires or imports @neat.is/types', () => {
    const files = readdirSync(dist).filter((f) => /\.(c?js|mjs)$/.test(f))
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      const text = readFileSync(path.join(dist, f), 'utf8')
      expect(text, f).not.toMatch(/require\(\s*["']@neat\.is\/types/)
      expect(text, f).not.toMatch(/(?:^|[;\s])import\s[^;]*?from\s*["']@neat\.is\/types/m)
      expect(text, f).not.toMatch(/import\(\s*["']@neat\.is\/types/)
    }
  })
  it('the register files import nothing from @neat.is/types either', () => {
    for (const f of ['register.cjs', 'register.mjs']) expect(readFileSync(path.join(root, f), 'utf8'), f).not.toContain('@neat.is/types')
  })
  it('the shared rule is in the bundle', () => {
    expect(readFileSync(path.join(dist, 'index.cjs'), 'utf8')).toContain('database error text redacted')
  })
  it('@neat.is/types is a devDependency, not a dependency', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
    expect(pkg.dependencies?.['@neat.is/types']).toBeUndefined()
    expect(pkg.peerDependencies?.['@neat.is/types']).toBeUndefined()
    expect(pkg.devDependencies?.['@neat.is/types']).toBeDefined()
  })
})
