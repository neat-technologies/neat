import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureProjectIdentity } from '@neat.is/core/project-identity'
import { resolveServerTarget } from '../src/base-url.js'
import { unresolvedClient, type HttpClient } from '../src/client.js'
import { makeClientFor } from '../src/dir-client.js'

// A tool given `dir` or `project` reaches its project even when the MCP server was started outside
// any NEAT project (Sinan's QA: recon_suite_configure refused "no NEAT project here" with both set).

let home: string
let project: string
let elsewhere: string
let prev: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'neat-mcp-dirclient-home-'))
  project = mkdtempSync(join(tmpdir(), 'neat-mcp-dirclient-proj-'))
  elsewhere = mkdtempSync(join(tmpdir(), 'neat-mcp-dirclient-cwd-'))
  mkdirSync(join(home, 'daemons'))
  prev = process.env.NEAT_HOME
  process.env.NEAT_HOME = home
})
afterEach(() => {
  if (prev === undefined) delete process.env.NEAT_HOME
  else process.env.NEAT_HOME = prev
  for (const d of [home, project, elsewhere]) rmSync(d, { recursive: true, force: true })
})

async function registerProject(): Promise<void> {
  const { identity } = await ensureProjectIdentity(project, { name: 'shop' })
  writeFileSync(
    join(home, 'daemons', `${identity.projectId}.json`),
    JSON.stringify({ project: 'shop', projectId: identity.projectId, projectPath: project, pid: process.pid, status: 'running', ports: { rest: 18090, otlp: 18091, web: 18092 }, startedAt: '2026-12-15T00:00:00.000Z', neatVersion: '0.10.11' }),
  )  // The registry, which a project named without a dir is found through.
  writeFileSync(join(home, 'projects.json'), JSON.stringify({ version: 1, projects: [{ name: 'shop', path: project, registeredAt: '2026-12-15T00:00:00Z', languages: [], status: 'active' }] }))
}

describe('makeClientFor', () => {
  it('resolves the project from dir when the server started in another directory', async () => {
    await registerProject()
    const env = { NEAT_HOME: home }
    const server = resolveServerTarget(env, elsewhere)
    expect(server.error).toMatch(/no NEAT project here/)
    const urls: string[] = []
    const clientFor = makeClientFor(
      { client: unresolvedClient(server.error!), unresolved: true },
      { env, make: (url) => (urls.push(url), { get: async <T,>() => ({ ok: true }) as T }) as HttpClient },
    )
    const sub = join(project, 'src')
    mkdirSync(sub)
    await expect(clientFor({ dir: sub }).get('/recon/suite')).resolves.toEqual({ ok: true })
    expect(urls).toEqual(['http://localhost:18090'])
    // The same project again reuses its client.
    clientFor({ dir: project })
    expect(urls).toHaveLength(1)
  })

  it('resolves the project by name when only project is given', async () => {
    await registerProject()
    const urls: string[] = []
    const clientFor = makeClientFor({ client: unresolvedClient('no NEAT project here'), unresolved: true }, { env: { NEAT_HOME: home }, make: (url) => (urls.push(url), {} as HttpClient) })
    clientFor({ project: 'shop' })
    expect(urls).toEqual(['http://localhost:18090'])
  })

  it('keeps the server client when it resolved, or when the tool names neither, and says why when dir has no project', async () => {
    const own = { get: async () => 'own' } as unknown as HttpClient
    expect(makeClientFor({ client: own, unresolved: false })({ dir: elsewhere })).toBe(own)
    const unresolved = unresolvedClient('no NEAT project here')
    expect(makeClientFor({ client: unresolved, unresolved: true })({})).toBe(unresolved)
    await expect(makeClientFor({ client: unresolved, unresolved: true }, { env: { NEAT_HOME: home } })({ dir: elsewhere }).get('/x')).rejects.toThrow(/no NEAT project here/)
  })
})
