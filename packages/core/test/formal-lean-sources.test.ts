import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { expect, it } from 'vitest'

// The CLI builds the Lean library from the copy embedded in lean-sources.generated.ts
// (ADR-281). A change to packages/core/lean that isn't re-synced would ship stale proofs.
it('the embedded Lean sources match packages/core/lean', () => {
  const script = path.join(__dirname, '../../../scripts/sync-lean-sources.mjs')
  expect(() => execFileSync(process.execPath, [script, '--check'], { stdio: 'pipe' })).not.toThrow()
})
