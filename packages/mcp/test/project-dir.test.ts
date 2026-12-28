import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectDirOf, resolveServerTarget, unresolvedProjectHint } from '../src/base-url.js'

// ADR-321: the MCP server serves the project its session starts in. Claude Code
// names it in CLAUDE_PROJECT_DIR whatever cwd it spawns the server in; a server
// with no project at all says so, names the running projects, and never routes
// to one of them silently.

let home: string
let a: string
let b: string
const saved = { ...process.env }

function project(dir: string, name: string, rest: number): void {
  const projectId = name === 'alpha' ? 'prj_01MAFH86Q74V4B7VKK18SGPWMA' : 'prj_01MAFH86Q74V4B7VKK18SGPWMB'
  mkdirSync(join(dir, '.neat'), { recursive: true })
  writeFileSync(join(dir, '.neat', 'project.json'), JSON.stringify({ schemaVersion: 1, projectId, name }))
  writeFileSync(
    join(home, 'daemons', `${projectId}.json`),
    JSON.stringify({ project: name, projectId, projectPath: dir, pid: process.pid, status: 'running', ports: { rest, otlp: rest + 1, web: rest + 2 }, startedAt: '2026-12-22T00:00:00.000Z', neatVersion: '0.13.6' }),
  )
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'neat-projdir-home-'))
  mkdirSync(join(home, 'daemons'))
  a = mkdtempSync(join(tmpdir(), 'neat-projdir-a-'))
  b = mkdtempSync(join(tmpdir(), 'neat-projdir-b-'))
  process.env.NEAT_HOME = home
  delete process.env.NEAT_CORE_URL
  delete process.env.NEAT_API_URL
  delete process.env.NEAT_PROJECT
  delete process.env.NEAT_PROFILE
})
afterEach(() => {
  process.env = { ...saved }
  for (const d of [home, a, b]) rmSync(d, { recursive: true, force: true })
})

describe('projectDirOf', () => {
  it("is the client's CLAUDE_PROJECT_DIR when set, else the cwd", () => {
    expect(projectDirOf({ CLAUDE_PROJECT_DIR: '/work/repo' })).toBe('/work/repo')
    expect(projectDirOf({ CLAUDE_PROJECT_DIR: '' })).toBe(process.cwd())
    expect(projectDirOf({})).toBe(process.cwd())
  })
})

describe('two projects on one machine (#2278)', () => {
  it('each session gets its own project, and the line names it', () => {
    project(a, 'alpha', 18101)
    project(b, 'bravo', 18102)
    const env = { NEAT_HOME: home }
    const ta = resolveServerTarget({ ...env, CLAUDE_PROJECT_DIR: a })
    const tb = resolveServerTarget({ ...env, CLAUDE_PROJECT_DIR: b })
    expect(ta.url).toBe('http://localhost:18101')
    expect(tb.url).toBe('http://localhost:18102')
    expect(ta.line).toMatch(/^project=alpha \(prj_/)
    expect(tb.line).toMatch(/^project=bravo \(prj_/)
  })

  it('a session outside any project gets the named error, never one of the running daemons', () => {
    project(a, 'alpha', 18101)
    project(b, 'bravo', 18102)
    const outside = mkdtempSync(join(tmpdir(), 'neat-projdir-out-'))
    try {
      const t = resolveServerTarget({ NEAT_HOME: home }, outside)
      expect(t.source).toBe('unresolved')
      expect(t.error).toContain('Running: alpha, bravo.')
      expect(t.error).toContain('NEAT_PROJECT=<name>')
      expect(t.url).not.toBe('http://localhost:18101')
      expect(t.url).not.toBe('http://localhost:18102')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('unresolvedProjectHint', () => {
  it('says to start one when no daemon runs', () => {
    expect(unresolvedProjectHint('no NEAT project here')).toContain('No NEAT daemon is running')
  })
})
