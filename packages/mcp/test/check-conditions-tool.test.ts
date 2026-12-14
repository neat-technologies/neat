import { describe, it, expect, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { ConditionsCheckResponse } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { checkConditions, gitWorkingTreeRoot } from '../src/tools.js'

// check_conditions (mcp-tools.md, ADR-281 target 4): the daemon resolves and previews,
// and this server writes .neat/conditions.json under the guards the contract names.

const resolved = [{ kind: 'keeps-edge' as const, from: 'service:web', to: 'service:api', edgeType: 'CALLS' }]
const okResponse = (over: Partial<ConditionsCheckResponse> = {}): ConditionsCheckResponse => ({
  project: 'shop',
  resolved,
  previews: [{ index: 0, condition: resolved[0]!, status: 'holds', detail: 'the CALLS edge service:web -> service:api is in the graph now' }],
  problems: [],
  dirInProject: true,
  ...over,
})

function clientWith(reply: ConditionsCheckResponse | Error): { client: HttpClient; posts: Array<{ path: string; body: unknown }> } {
  const posts: Array<{ path: string; body: unknown }> = []
  const client = {
    async get<T>(): Promise<T> {
      throw new Error('not used')
    },
    async post<T>(p: string, body: unknown): Promise<T> {
      posts.push({ path: p, body })
      if (reply instanceof Error) throw reply
      return reply as T
    },
  } as HttpClient
  return { client, posts }
}

const text = (r: { content: Array<{ text: string }> }) => r.content[0]!.text
const input = { conditions: [{ kind: 'keeps-edge', from: 'web', to: 'api', edgeType: 'CALLS' }] }

describe('check_conditions', () => {
  let root: string | undefined
  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    root = undefined
  })
  async function repo(): Promise<string> {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-check-conditions-'))
    await fs.mkdir(path.join(root, '.git'))
    await fs.mkdir(path.join(root, 'pkg', 'src'), { recursive: true })
    return root
  }

  it('writes the resolved conditions at the git root, atomically, and says to commit them', async () => {
    const r = await repo()
    const { client, posts } = clientWith(okResponse())
    const out = await checkConditions(client, { ...input, dir: path.join(r, 'pkg', 'src') })
    expect(posts[0]!.path).toBe('/gate/conditions/check')
    expect(posts[0]!.body).toEqual({ ...input, dir: path.join(r, 'pkg', 'src') })
    const written = JSON.parse(await fs.readFile(path.join(r, '.neat', 'conditions.json'), 'utf8'))
    expect(written).toEqual(resolved)
    expect((await fs.readdir(path.join(r, '.neat'))).filter((f) => f.endsWith('.tmp'))).toEqual([])
    expect(text(out)).toContain('Commit `.neat/conditions.json` with the change')
    expect(text(out)).toContain('`neat gate`')
    expect(text(out)).toContain("Preview over the daemon's graph")
  })

  it('over HTTP, ignores dir and writes nothing on the server, returning the contents (ADR-296)', async () => {
    const r = await repo()
    const { client, posts } = clientWith(okResponse())
    const out = await checkConditions(client, { ...input, dir: r, remote: true })
    expect(posts[0]!.body).toEqual(input)
    await expect(fs.stat(path.join(r, '.neat'))).rejects.toThrow()
    expect(text(out)).toContain('reached over HTTP, so nothing was written on its machine')
    expect(text(out)).toContain('"service:web"')
  })

  it('writes a condition whose preview fails, since neat gate decides', async () => {
    const r = await repo()
    const failing = okResponse({ previews: [{ index: 0, condition: resolved[0]!, status: 'fails', detail: 'no such edge now', witness: { kind: 'missing-edge', edge: { from: 'service:web', to: 'service:api', edgeType: 'CALLS' } } }] })
    const out = await checkConditions(clientWith(failing).client, { ...input, dir: r })
    expect(JSON.parse(await fs.readFile(path.join(r, '.neat', 'conditions.json'), 'utf8'))).toEqual(resolved)
    expect(text(out)).toContain('missing: service:web -CALLS-> service:api')
  })

  it('writes nothing when a condition did not resolve, and lists each problem with its index', async () => {
    const r = await repo()
    const bad = okResponse({
      resolved: undefined,
      problems: [{ index: 1, field: 'from', message: '"handler.ts" names 2 nodes; use one of their ids', candidates: [{ id: 'file:a:handler.ts', type: 'FileNode', file: 'handler.ts' }] }],
    })
    const out = await checkConditions(clientWith(bad).client, { ...input, dir: r })
    expect(out.isError).toBe(true)
    expect(text(out)).toContain('condition 1: from')
    expect(text(out)).toContain('file:a:handler.ts (FileNode, handler.ts)')
    await expect(fs.access(path.join(r, '.neat'))).rejects.toThrow()
  })

  it('refuses a dir outside the daemon project, outside a git tree, or relative', async () => {
    const r = await repo()
    expect(text(await checkConditions(clientWith(okResponse({ dirInProject: false })).client, { ...input, dir: r }))).toContain("outside the daemon's project")
    const loose = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-no-git-'))
    try {
      // os.tmpdir() may itself sit inside a git tree on some machines; only assert when it doesn't.
      if (!(await gitWorkingTreeRoot(loose))) {
        expect(text(await checkConditions(clientWith(okResponse()).client, { ...input, dir: loose }))).toContain('not inside a git working tree')
      }
    } finally {
      await fs.rm(loose, { recursive: true, force: true })
    }
    expect(text(await checkConditions(clientWith(okResponse()).client, { ...input, dir: 'pkg/src' }))).toContain('must be an absolute path')
    await expect(fs.access(path.join(r, '.neat'))).rejects.toThrow()
  })

  it('refuses to write through a symbolic link', async (ctx) => {
    const r = await repo()
    const elsewhere = path.join(r, 'elsewhere')
    await fs.mkdir(elsewhere)
    try {
      await fs.symlink(elsewhere, path.join(r, '.neat'), 'junction')
    } catch {
      ctx.skip()
    }
    const out = await checkConditions(clientWith(okResponse()).client, { ...input, dir: r })
    expect(text(out)).toContain('symbolic link')
    expect(await fs.readdir(elsewhere)).toEqual([])
  })

  it('returns the contents without dir, and writes nothing', async () => {
    const out = await checkConditions(clientWith(okResponse()).client, input)
    expect(text(out)).toContain('No dir was given, so nothing was written')
    expect(text(out)).toContain('"kind": "keeps-edge"')
  })

  it('writes nothing with the daemon down, and says to start it', async () => {
    const r = await repo()
    const out = await checkConditions(clientWith(new TypeError('fetch failed')).client, { ...input, dir: r })
    expect(out.isError).toBe(true)
    expect(text(out)).toContain('`neat up`')
    await expect(fs.access(path.join(r, '.neat'))).rejects.toThrow()
    const refused = await checkConditions(clientWith(new HttpError(400, 'invalid conditions')).client, { ...input, dir: r })
    expect(text(refused)).toContain('The daemon refused the conditions')
  })
})
