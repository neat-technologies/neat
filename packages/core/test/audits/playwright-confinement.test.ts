import { readdirSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// recon-ui.md §2: Playwright lives only inside the pinned UI driver image, never in a
// NEAT package's dependencies. The driver script is a static .mjs asset, so nothing here
// needs Playwright's types either.
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, '../../../..')
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

// Every workspace the root declares (`workspaces` globs: `packages/*`, `demo/*`), plus the root.
// Only `dir/*` and plain directories are expected; any other pattern fails the test rather than
// being skipped quietly.
function manifests(): string[] {
  const root = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { workspaces?: string[] | { packages?: string[] } }
  const globs = Array.isArray(root.workspaces) ? root.workspaces : (root.workspaces?.packages ?? [])
  const out = [path.join(REPO, 'package.json')]
  for (const glob of globs) {
    if (glob.endsWith('/*') && !glob.slice(0, -2).includes('*')) {
      const dir = path.join(REPO, glob.slice(0, -2))
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir).sort()) {
        const file = path.join(dir, name, 'package.json')
        if (existsSync(file)) out.push(file)
      }
    } else if (!glob.includes('*')) {
      const file = path.join(REPO, glob, 'package.json')
      if (existsSync(file)) out.push(file)
    } else {
      throw new Error(`workspace glob this audit can't expand: ${glob}`)
    }
  }
  return out
}

describe('Playwright stays out of every NEAT package (recon-ui.md §2)', () => {
  it('finds the workspace manifests, packages and demos alike', () => {
    const found = manifests().map((f) => path.relative(REPO, f).split(path.sep)[0])
    expect(found.filter((d) => d === 'packages').length).toBeGreaterThan(3)
    expect(found).toContain('demo')
  })

  it('lists playwright in no dependency field of any workspace package.json', () => {
    const hits: string[] = []
    for (const file of manifests()) {
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, string> | undefined>
      for (const field of FIELDS) {
        for (const dep of Object.keys(pkg[field] ?? {})) {
          if (dep === 'playwright' || dep === 'playwright-core' || dep.startsWith('@playwright/')) {
            hits.push(`${path.relative(REPO, file)} ${field}.${dep}`)
          }
        }
      }
    }
    expect(hits).toEqual([])
  })
})
