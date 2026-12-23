import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSkill } from '../src/cli.js'
import { runClaudeCommand } from '../src/claude-cli.js'
import { writeClaudeMcpEntry } from '../src/cli.js'
import { ensureProjectIdentity } from '../src/project-identity.js'

// ADR-321 (superseding ADR-259's installer decision, #2278): the installers write
// no daemon address. A user-level entry that pinned one sent every repository on
// the machine to one project's daemon. The MCP server serves the project its session
// starts in; the entry carries NEAT's marker and, as before, a bearer this shell has.
// A re-run removes NEAT's earlier pin and keeps one the user set.

let home: string
let cwd: string
let claudeJson: string
let claudeSettings: string
let claudeMd: string
const saved: Record<string, string | undefined> = {}
const KEYS = ['NEAT_HOME', 'NEAT_CLAUDE_CONFIG', 'NEAT_CLAUDE_SETTINGS', 'NEAT_AUTH_TOKEN', 'NEAT_CORE_URL', 'NEAT_API_URL', 'NEAT_PROFILE', 'NEAT_CLAUDE_MD']

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  for (const k of KEYS) delete process.env[k]
  home = mkdtempSync(join(tmpdir(), 'neat-mcp-install-home-'))
  cwd = mkdtempSync(join(tmpdir(), 'neat-mcp-install-cwd-'))
  claudeJson = join(home, '.claude.json')
  claudeSettings = join(home, '.claude', 'settings.json')
  claudeMd = join(cwd, 'CLAUDE.md')
  process.env.NEAT_HOME = home
  process.env.NEAT_CLAUDE_CONFIG = claudeJson
  process.env.NEAT_CLAUDE_SETTINGS = claudeSettings
  process.env.NEAT_CLAUDE_MD = claudeMd
  mkdirSync(join(home, 'daemons'))
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  rmSync(home, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
})

// ADR-273 — the installing directory is a project (its .neat/project.json), and
// its daemon's record carries that projectId.
async function liveDaemon(project: string, rest: number): Promise<void> {
  const { identity } = await ensureProjectIdentity(cwd, { name: project })
  writeFileSync(
    join(home, 'daemons', `${identity.projectId}.json`),
    JSON.stringify({
      project,
      projectId: identity.projectId,
      projectPath: cwd,
      pid: process.pid,
      status: 'running',
      ports: { rest, otlp: rest + 1, web: rest + 2 },
      startedAt: '2026-10-17T00:00:00.000Z',
      neatVersion: '0.10.7',
    }),
  )
}

function neatEntry(): { env?: Record<string, string>; args: string[] } {
  return JSON.parse(readFileSync(claudeJson, 'utf8')).mcpServers.neat
}

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const log = console.log
  console.log = () => {}
  try {
    return await fn()
  } finally {
    console.log = log
  }
}

describe('installers write no daemon address (ADR-321)', () => {
  const MARKER = { NEAT_MCP_ENV: 'installer' }

  it('skill --apply --mcp-only writes no NEAT_CORE_URL, only the marker and the token from this shell', async () => {
    await liveDaemon('hotel', 8098)
    process.env.NEAT_AUTH_TOKEN = 'sekret'
    const prevCwd = process.cwd()
    process.chdir(cwd)
    try {
      expect((await quiet(() => runSkill({ apply: true, printConfig: false, mcpOnly: true }))).exitCode).toBe(0)
    } finally {
      process.chdir(prevCwd)
    }
    expect(neatEntry().env).toEqual({ ...MARKER, NEAT_AUTH_TOKEN: 'sekret' })
  })

  it('writes the marker alone when this shell has no token', async () => {
    const written = await writeClaudeMcpEntry()
    expect(written.env).toEqual(MARKER)
    expect(neatEntry().env).toEqual(MARKER)
    expect(neatEntry().args).toContain('@neat.is/mcp')
  })

  it("never writes this shell's own NEAT_CORE_URL into the user-level entry", async () => {
    process.env.NEAT_CORE_URL = 'http://core.internal:9000'
    await writeClaudeMcpEntry()
    expect(neatEntry().env).toEqual(MARKER)
  })

  it('claude install wires the MCP server the same way', async () => {
    await liveDaemon('hotel', 8098)
    process.env.NEAT_CLAUDE_MD = join(cwd, 'CLAUDE.md')
    let wired = ''
    const code = await quiet(() =>
      runClaudeCommand(['install'], async () => {
        const written = await writeClaudeMcpEntry()
        wired = `${written.target} ${written.env.NEAT_CORE_URL ?? '(no pin)'}`
        return wired
      }),
    )
    expect(code).toBe(0)
    expect(wired).toBe(`${claudeJson} (no pin)`)
    expect(neatEntry().env).toEqual(MARKER)
  })
})

describe('a re-run migrates an earlier entry (ADR-321)', () => {
  const seed = (env: Record<string, string>): void => {
    writeFileSync(claudeJson, JSON.stringify({ mcpServers: { other: { command: 'x' }, neat: { type: 'stdio', command: 'npx', args: ['-y', '@neat.is/mcp'], env } } }))
  }

  it("removes the daemon address an earlier NEAT wrote, keeping the user's other keys", async () => {
    await liveDaemon('hotel', 8098)
    seed({ NEAT_CORE_URL: 'http://localhost:8098', NEAT_AUTH_TOKEN: 'sekret', MY_FLAG: '1' })
    const written = await writeClaudeMcpEntry()
    expect(written.removed).toBe('http://localhost:8098')
    expect(neatEntry().env).toEqual({ NEAT_MCP_ENV: 'installer', NEAT_AUTH_TOKEN: 'sekret', MY_FLAG: '1' })
    // Every other server is left as it was.
    expect(JSON.parse(readFileSync(claudeJson, 'utf8')).mcpServers.other).toEqual({ command: 'x' })
  })

  it("removes the old fixed default http://localhost:8080 too (the shipped skill's and Codex's)", async () => {
    seed({ NEAT_CORE_URL: 'http://localhost:8080' })
    expect((await writeClaudeMcpEntry()).removed).toBe('http://localhost:8080')
    expect(neatEntry().env).toEqual({ NEAT_MCP_ENV: 'installer' })
  })

  it('keeps a NEAT_CORE_URL the user set for a remote daemon, and says so', async () => {
    seed({ NEAT_CORE_URL: 'https://neat.example.com' })
    const written = await writeClaudeMcpEntry()
    expect(written.kept).toBe('https://neat.example.com')
    expect(neatEntry().env).toEqual({ NEAT_CORE_URL: 'https://neat.example.com', NEAT_MCP_ENV: 'installer' })
  })

  it('keeps a loopback pin set beside the marker: the marker says NEAT no longer writes pins, so it is the user\'s', async () => {
    seed({ NEAT_MCP_ENV: 'installer', NEAT_CORE_URL: 'http://localhost:8080' })
    const written = await writeClaudeMcpEntry()
    expect(written.kept).toBe('http://localhost:8080')
    expect(written.removed).toBeUndefined()
    expect(neatEntry().env).toEqual({ NEAT_MCP_ENV: 'installer', NEAT_CORE_URL: 'http://localhost:8080' })
  })

  it('a loopback address no NEAT daemon has used is not NEAT\'s', async () => {
    seed({ NEAT_CORE_URL: 'http://localhost:9999' })
    expect((await writeClaudeMcpEntry()).kept).toBe('http://localhost:9999')
  })
})

describe('skill --apply installs the full agent surface (#1705)', () => {
  it('writes the MCP server, the graph-first directive, and the PreToolUse nudge hook', async () => {
    expect((await quiet(() => runSkill({ apply: true, printConfig: false, mcpOnly: false }))).exitCode).toBe(0)
    expect(neatEntry().args).toContain('@neat.is/mcp')
    expect(readFileSync(claudeMd, 'utf8')).toContain('## neat')
    const settings = readFileSync(claudeSettings, 'utf8')
    expect(settings).toContain('PreToolUse')
    expect(settings).toContain('neat-search-nudge')
  })

  it('is idempotent and keeps the user\'s own hooks and CLAUDE.md content', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(
      claudeSettings,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'mine' }] }] } }),
    )
    writeFileSync(claudeMd, '## my notes\n\nkeep me\n')
    await quiet(() => runSkill({ apply: true, printConfig: false, mcpOnly: false }))
    await quiet(() => runSkill({ apply: true, printConfig: false, mcpOnly: false }))
    const settings = readFileSync(claudeSettings, 'utf8')
    expect(settings).toContain('"command": "mine"')
    // Re-running does not duplicate NEAT's hook entry.
    expect((settings.match(/neat-search-nudge/g) ?? []).length).toBe(1)
    const md = readFileSync(claudeMd, 'utf8')
    expect(md).toContain('## my notes')
    expect(md).toContain('keep me')
    expect(md).toContain('## neat')
  })

  it('--mcp-only writes only the MCP server', async () => {
    expect((await quiet(() => runSkill({ apply: true, printConfig: false, mcpOnly: true }))).exitCode).toBe(0)
    expect(neatEntry().args).toContain('@neat.is/mcp')
    expect(existsSync(claudeMd)).toBe(false)
    expect(existsSync(claudeSettings)).toBe(false)
  })

  it('without --apply writes nothing (prints the plan)', async () => {
    expect((await quiet(() => runSkill({ apply: false, printConfig: false, mcpOnly: false }))).exitCode).toBe(0)
    expect(existsSync(claudeJson)).toBe(false)
    expect(existsSync(claudeMd)).toBe(false)
    expect(existsSync(claudeSettings)).toBe(false)
  })
})
