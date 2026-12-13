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

function manifests(): string[] {
  const out = [path.join(REPO, 'package.json')]
  const pkgs = path.join(REPO, 'packages')
  for (const name of readdirSync(pkgs)) {
    const file = path.join(pkgs, name, 'package.json')
    if (existsSync(file)) out.push(file)
  }
  return out
}

describe('Playwright stays out of every NEAT package (recon-ui.md §2)', () => {
  it('finds the workspace manifests', () => {
    expect(manifests().length).toBeGreaterThan(3)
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
