// The install runner has to start the package manager on every platform. On
// Windows npm, pnpm, yarn and bun are `.cmd` shims, which Node only starts
// through a shell; without one `neat <path>` reported "spawn npm ENOENT" and
// never installed the OTel SDK (#1919).
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { runPackageManagerInstall } from '../src/installers/package-manager.js'

const dir = mkdtempSync(path.join(os.tmpdir(), 'neat-pm-spawn-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('runPackageManagerInstall', () => {
  it('starts npm on this platform', async () => {
    const r = await runPackageManagerInstall({ pm: 'npm', args: ['--version'], cwd: dir })
    expect(r.stderr).not.toMatch(/ENOENT|EINVAL/)
    expect(r.exitCode).toBe(0)
  }, 60_000)
})
