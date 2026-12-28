import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addProject, canonicalPathSync, findProjectByPathSync, normalizeProjectPath, registeredDaemonForPathSync, registryPath } from '../src/registry.js'

// A directory typed in the wrong case on a case-insensitive filesystem (macOS) is the
// same project as its true-case path, which is what CLAUDE_PROJECT_DIR carries
// (ADR-321, #2285). `realpathSync` kept the typed case; the registry now keys paths by
// their on-disk case, and compares both sides that way, so an entry already stored in
// the wrong case still matches.

let home: string
let root: string
let trueDir: string
let typedDir: string
const savedHome = process.env.NEAT_HOME

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'neat-case-home-'))
  root = mkdtempSync(join(tmpdir(), 'neat-case-root-'))
  trueDir = join(root, 'Newdryve')
  typedDir = join(root, 'newdryve')
  mkdirSync(trueDir)
  process.env.NEAT_HOME = home
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.NEAT_HOME
  else process.env.NEAT_HOME = savedHome
  rmSync(home, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
})

// Only meaningful where the filesystem ignores case (macOS's default, Windows).
const caseInsensitive = (): boolean => existsSync(typedDir)

describe('registry paths are keyed by their on-disk case', () => {
  it('canonicalPathSync gives the true case for a wrongly-typed path', () => {
    if (!caseInsensitive()) return
    expect(canonicalPathSync(typedDir)).toBe(canonicalPathSync(trueDir))
    expect(canonicalPathSync(typedDir).endsWith('/Newdryve')).toBe(true)
  })

  it('a project registered from a wrongly-typed cwd is stored in its true case', async () => {
    if (!caseInsensitive()) return
    expect(await normalizeProjectPath(typedDir)).toBe(canonicalPathSync(trueDir))
    await addProject({ name: 'newdryve', path: typedDir })
    const stored = JSON.parse(readFileSync(registryPath(), 'utf8')).projects[0].path as string
    expect(stored).toBe(canonicalPathSync(trueDir))
  })

  it('an entry already stored in the wrong case still matches the true-case path', () => {
    if (!caseInsensitive()) return
    // A registry written before this change: the typed case, verbatim.
    writeFileSync(registryPath(), JSON.stringify({ version: 1, projects: [{ name: 'newdryve', path: typedDir, registeredAt: '2026-12-01T00:00:00.000Z', languages: ['javascript'], status: 'active' }] }))
    expect(findProjectByPathSync(trueDir)?.name).toBe('newdryve')
    expect(findProjectByPathSync(join(trueDir))?.name).toBe('newdryve')
    expect(registeredDaemonForPathSync(trueDir).registered).toBe(true)
  })
})
