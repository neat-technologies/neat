import { execFileSync, spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defaultCloneCommit, defaultCloneRepo, runRepoSyncPass } from '../src/connectors/hosted-repos.js'
import { leavesRepository, treeLinksLeftOut } from '../src/copy-links.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { DirectoryPolicySources } from '../src/policy-sources.js'
import { createPrVerdictRunner } from '../src/pr-verdict.js'

// A clone a daemon makes keeps only the links that stay inside it (connectors.md section 3a). Real git, served over
// http from a throwaway repository, through the daemon's own two clone functions.

const MARKER = 'OUTSIDE_MARKER'
let server: Server
let root: string
let work: string
let outside: string
const git = (...a: string[]) => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { encoding: 'utf8' }).trim()
const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/repo/.git`
const put = async (files: Record<string, string>, links: Record<string, string> = {}) => {
  for (const f of [...Object.keys(files), ...Object.keys(links)]) {
    await fs.mkdir(path.dirname(path.join(work, f)), { recursive: true })
    await fs.rm(path.join(work, f), { recursive: true, force: true })
  }
  for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(work, f), text)
  for (const [f, to] of Object.entries(links)) await fs.symlink(to, path.join(work, f))
}
const commit = () => {
  git('add', '-A', '-f')
  git('commit', '-qm', 'change')
  return git('rev-parse', 'HEAD')
}
const policy = (id: string) => JSON.stringify({ version: 1, policies: [{ id, name: id, description: id, severity: 'error', onViolation: 'log', rule: { type: 'structural', fromNodeType: 'ServiceNode', edgeType: 'CALLS', toNodeType: 'ServiceNode' } }] })

beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x')
    const child = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, HOME: root, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers['content-type'] ?? '' } })
    const out: Buffer[] = []
    req.pipe(child.stdin)
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.on('close', () => {
      const all = Buffer.concat(out)
      const end = all.indexOf('\r\n\r\n')
      const headers = Object.fromEntries(all.subarray(0, end).toString().split('\r\n').map((l) => l.split(': ') as [string, string]))
      res.writeHead(parseInt(headers.Status ?? '200', 10), headers)
      res.end(all.subarray(end + 4))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
})
afterAll(() => new Promise<void>((done) => void server.close(() => done())))
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-clone-links-')))
  work = path.join(root, 'repo')
  outside = path.join(root, 'elsewhere')
  await fs.mkdir(path.join(outside, 'folder'), { recursive: true })
  await fs.mkdir(work)
  await fs.writeFile(path.join(outside, 'folder/f.txt'), MARKER)
  await fs.writeFile(path.join(outside, 'policy.json'), policy(MARKER))
  await fs.writeFile(path.join(outside, 'package.json'), JSON.stringify({ name: MARKER, dependencies: { [MARKER]: '1' } }))
  await fs.writeFile(path.join(outside, 'compose.yaml'), `services:\n  ${MARKER}:\n    image: postgres:15\n`)
  git('init', '-q', '-b', 'main')
  git('config', 'uploadpack.allowAnySHA1InWant', 'true')
  await put({ 'package.json': '{"name":"own","dependencies":{"express":"4"}}', 'index.js': 'require("express")\n' })
  commit()
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

const clones = {
  'a branch': async (dir: string) => void (await defaultCloneRepo(url(), 'main', dir)),
  'a commit': async (dir: string) => defaultCloneCommit(url(), git('rev-parse', 'HEAD'), dir),
}
describe.each(Object.entries(clones))('a clone of %s', (_name, clone) => {
  it('drops each link that leaves it, whatever its shape, and keeps the ones that stay', async () => {
    await put({ 'real/a.txt': 'in', 'pkg/deep/b.txt': 'in' }, {
      absolute: path.join(outside, 'policy.json'),
      'pkg/relative': '../../elsewhere/policy.json',
      folder: path.join(outside, 'folder'),
      nowhere: '/nothing/there',
      'pkg/self': '.',
      'pkg/through': 'self/self/../../elsewhere/policy.json',
      'real/chain': '../folder/f.txt',
      dot: '.',
      up: 'dot/dot/dot/dot/../elsewhere/folder',
      into: 'real/a.txt',
      'pkg/kept': '../real',
      'pkg/again': 'kept/a.txt',
      dangling: 'real/not-there',
    })
    commit()
    const dir = path.join(root, 'clone')
    await clone(dir)
    const left = ['absolute', 'folder', 'nowhere', 'pkg/relative', 'pkg/through', 'real/chain', 'up']
    expect(treeLinksLeftOut(dir)).toEqual(left)
    for (const l of left) {
      await expect(fs.lstat(path.join(dir, l))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await leavesRepository(dir, path.join(dir, l))).toBe(true)
    }
    for (const l of ['into', 'pkg/again', 'pkg/kept/a.txt', 'dot/real/a.txt']) expect(await fs.readFile(path.join(dir, l), 'utf8')).toBe('in')
    expect(await fs.readlink(path.join(dir, 'dangling'))).toBe('real/not-there')
    expect(await fs.readFile(path.join(outside, 'folder/f.txt'), 'utf8')).toBe(MARKER)
  })

  it('drops a link that would leave once its target is there, and keeps one that dangles inside', async () => {
    await put({ 'real/a.txt': 'in' }, {
      dot: '.',
      'policy.json': 'dot/dot/../later/f.txt',
      byChain: 'folderLater/f.txt',
      folderLater: 'dot/dot/../later',
      upFromMissing: 'made/../real/a.txt',
      built: 'dist/index.js',
      'pkg/built': '../dist/../real/b.txt',
      'pkg/kept': '../dist',
    })
    commit()
    const dir = path.join(root, 'clone')
    await clone(dir)
    expect(treeLinksLeftOut(dir)).toEqual(['byChain', 'folderLater', 'pkg/built', 'policy.json', 'upFromMissing'])
    await fs.mkdir(path.join(root, 'later'))
    await fs.writeFile(path.join(root, 'later/f.txt'), MARKER)
    await fs.mkdir(path.join(dir, 'dist'))
    await fs.writeFile(path.join(dir, 'dist/index.js'), 'built')
    for (const l of ['policy.json', 'byChain']) await expect(fs.readFile(path.join(dir, l), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    for (const l of ['built', 'pkg/kept/index.js', 'dot/built']) expect(await fs.readFile(path.join(dir, l), 'utf8')).toBe('built')
  })
})

describe("a local user's own checkout", () => {
  it('is told apart the same way, and never changed', async () => {
    await put({}, { dot: '.', out: 'dot/dot/../later/f.txt', built: 'dist/index.js', own: path.join(work, 'index.js'), ownLater: path.join(work, 'dist/x.js') })
    const leaves = async (l: string) => leavesRepository(work, path.join(work, l))
    expect(await leaves('out')).toBe(true)
    for (const l of ['built', 'own', 'ownLater', 'dot/built', 'not-there', 'no/such/file']) expect(await leaves(l)).toBe(false)
    expect(await fs.readlink(path.join(work, 'out'))).toBe('dot/dot/../later/f.txt')
  })
})

describe('what is read from the clone', () => {
  const graph = (): NeatGraph => makeGraph()
  async function sync(g: NeatGraph, branch = 'main') {
    const details: { syncStatus: string; detail?: string }[] = []
    let sources: DirectoryPolicySources | undefined
    const fetchImpl = (async (u: string, init?: RequestInit) => {
      if (init?.method === 'POST') details.push(JSON.parse(init.body as string) as { syncStatus: string })
      return new Response(JSON.stringify(u.endsWith('/repos') ? [{ owner: 'o', name: 'r', defaultBranch: branch, syncStatus: 'syncing', cloneUrl: 'https://github.com/o/r.git' }] : {}))
    }) as typeof fetch
    await runRepoSyncPass({ deps: { cpUrl: 'http://cp', projectId: 'p', daemonToken: 't', fetchImpl }, graph: g, project: 'p', tmpRoot: root, cloneRepo: (_u, ref, dir) => defaultCloneRepo(url(), ref, dir), onPolicySources: (_r, s) => (sources = s) })
    expect(details.at(-1)!.syncStatus).toBe('synced')
    expect(treeLinksLeftOut(root)).toEqual([])
    return { detail: details.at(-1)!.detail!, sources: sources!, text: JSON.stringify([g.export(), sources]) }
  }

  it('is never a file outside it, on the first sync, a later commit and another branch', async () => {
    const g = graph()
    await put({ 'policy.json': policy('inside') })
    commit()
    const first = await sync(g)
    expect(first.sources).toMatchObject({ status: 'loaded', policies: [{ id: 'inside' }] })
    expect(first.detail).not.toContain('link')

    await put({}, { 'policy.json': path.join(outside, 'policy.json'), 'docker-compose.yml': '../elsewhere/compose.yaml' })
    commit()
    const second = await sync(g)
    expect(second.sources).toEqual({ status: 'invalid', error: 'policy.json points outside the repository, so NEAT did not read it' })
    expect(second.detail).toContain('2 symbolic links leaving the checkout not copied: docker-compose.yml, policy.json')
    expect(second.text + second.detail).not.toMatch(/OUTSIDE_MARKER|elsewhere/)

    git('checkout', '-qb', 'other')
    await put({ 'policy.json': policy('inside') }, { 'package.json': path.join(outside, 'package.json') })
    commit()
    const third = await sync(g, 'other')
    expect(third.sources).toMatchObject({ status: 'loaded' })
    expect(third.text + third.detail).not.toMatch(/OUTSIDE_MARKER|elsewhere/)

    git('checkout', '-q', 'main')
    await put({ 'policy.json': policy('back'), 'docker-compose.yml': 'services: {}\n' })
    commit()
    const fourth = await sync(g)
    expect(fourth.sources).toMatchObject({ status: 'loaded', policies: [{ id: 'back' }] })
    expect(fourth.detail).not.toContain('link')
  })

  it('is not judged as "no policy" by a verdict, which names the link', async () => {
    const baseSha = git('rev-parse', 'HEAD')
    await put({}, { 'policy.json': path.join(outside, 'policy.json') })
    const headSha = commit()
    const run = createPrVerdictRunner({ tmpRoot: root, cloneCommit: (_u, sha, dir) => defaultCloneCommit(url(), sha, dir) })
    const verdict = await run({ owner: 'o', name: 'r', baseSha, headSha, cloneUrl: 'https://github.com/o/r.git' }, { liveGraph: graph() })
    const text = JSON.stringify(verdict)
    expect(verdict.gate.conditions).toContainEqual(expect.objectContaining({ name: 'proven-policies', status: 'unknown', detail: 'policy.json points outside the repository, so NEAT did not read it' }))
    expect(text).toContain('1 symbolic link leaving the checkout not copied: policy.json')
    expect(text).not.toMatch(/OUTSIDE_MARKER|elsewhere/)
  })
})
