// The published @neat.is/mcp, imported the way a host imports it (#2110): packed with `npm pack`, unpacked into a
// clean directory that holds only the package's declared dependencies, and loaded as ESM and as CJS. The other
// tests read dist from inside the workspace, where every package resolves, so a bundle that inlines a CommonJS
// dependency into the ESM entry (and then crashes on its `require` of a Node builtin) or that needs a package it
// doesn't declare passes there and breaks for the control plane, which is ESM.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const pkgDir = join(here, '..')

/** The installed directory of `name` as the workspace resolves it from this package, walking up node_modules. */
function installedDir(name: string): string {
  for (let dir = pkgDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    if (dirname(dir) === dir) throw new Error(`${name} is not installed in the workspace`)
  }
}

describe('the packed @neat.is/mcp', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'neat-mcp-packed-'))
    const out = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root], { cwd: pkgDir, encoding: 'utf8' })
    const [{ filename }] = JSON.parse(out) as [{ filename: string }]
    const target = join(root, 'node_modules', '@neat.is', 'mcp')
    mkdirSync(target, { recursive: true })
    execFileSync('tar', ['-xzf', join(root, filename), '-C', target, '--strip-components=1'])
    // Only what the package declares is reachable; each resolves its own dependencies from where it is installed.
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      const link = join(root, 'node_modules', dep)
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(installedDir(dep), link, 'dir')
    }
    writeFileSync(join(root, 'esm.mjs'), "const m = await import('@neat.is/mcp/server'); if (typeof m.createNeatMcpServer !== 'function') process.exit(2)\n")
    writeFileSync(join(root, 'cjs.cjs'), "const m = require('@neat.is/mcp/server'); if (typeof m.createNeatMcpServer !== 'function') process.exit(2)\n")
  }, 60_000)

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  for (const entry of ['esm.mjs', 'cjs.cjs']) {
    it(`loads ./server as ${entry.startsWith('esm') ? 'ESM' : 'CJS'} from a clean directory`, () => {
      const run = spawnSync(process.execPath, [entry], { cwd: root, env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' })
      expect(run.stderr).toBe('')
      expect(run.status).toBe(0)
    })
  }
})
