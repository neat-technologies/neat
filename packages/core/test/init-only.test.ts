import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// #2642: `neat init --apply --only <dir>` sets up one service in a monorepo. The whole repo is still discovered and
// extracted; only that service's files change, the other services are named as left alone, and an unknown
// directory is refused with the services there are.

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

async function repo(): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-only-')))
  dirs.push(root)
  const files: Record<string, string | object> = {
    'package.json': { name: 'mono', private: true, workspaces: ['apps/*'] },
    'apps/web/package.json': { name: 'web', main: 'server.js', scripts: { start: 'node server.js' }, dependencies: { express: '^4.21.0' } },
    'apps/web/server.js': "require('express')().get('/health', (q, r) => r.send('ok')).listen(3000)\n",
    'apps/api/package.json': { name: 'api', main: 'index.js', scripts: { start: 'node index.js' }, dependencies: { express: '^4.21.0' } },
    'apps/api/index.js': "require('express')().get('/orders', (q, r) => r.json([])).listen(3001)\n",
    'apps/worker/package.json': { name: 'worker', main: 'worker.js', scripts: { start: 'node worker.js' } },
    'apps/worker/worker.js': 'setInterval(() => {}, 1000)\n',
  }
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
  }
  return root
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  async function walk(dir: string): Promise<void> {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      else out[path.relative(root, p)] = await fs.readFile(p, 'utf8')
    }
  }
  await walk(root)
  return out
}

async function init(root: string, only: string | undefined): Promise<{ code: number; out: string; err: string }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-only-home-'))
  dirs.push(home)
  const prev = { home: process.env.NEAT_HOME, adv: process.env.NEAT_ADVISORIES, log: console.log, error: console.error, warn: console.warn }
  const out: string[] = []
  const err: string[] = []
  process.env.NEAT_HOME = home
  process.env.NEAT_ADVISORIES = 'off'
  console.log = (...a: unknown[]) => void out.push(a.join(' '))
  console.warn = (...a: unknown[]) => void out.push(a.join(' '))
  console.error = (...a: unknown[]) => void err.push(a.join(' '))
  try {
    const { runInit } = await import('../src/cli.js')
    const res = await runInit({
      scanPath: root,
      outPath: path.join(root, 'neat-out', 'graph.json'),
      project: 'mono',
      projectExplicit: true,
      apply: true,
      dryRun: false,
      noInstall: false,
      verbose: false,
      ...(only !== undefined ? { only: path.resolve(root, only) } : {}),
    })
    return { code: res.exitCode, out: out.join('\n'), err: err.join('\n') }
  } finally {
    console.log = prev.log
    console.warn = prev.warn
    console.error = prev.error
    if (prev.home === undefined) delete process.env.NEAT_HOME
    else process.env.NEAT_HOME = prev.home
    if (prev.adv === undefined) delete process.env.NEAT_ADVISORIES
    else process.env.NEAT_ADVISORIES = prev.adv
  }
}

describe('neat init --only <dir> (#2642)', () => {
  it('changes only that service, names the services it left, and keeps every other file as it was', async () => {
    const root = await repo()
    const before = await snapshot(root)
    const { code, out } = await init(root, 'apps/web')
    expect(code).toBe(0)
    expect(out).toContain('only:      apps/web; left as they are: apps/api, apps/worker')
    const after = await snapshot(root)
    const changed = Object.keys(after)
      .filter((f) => after[f] !== before[f])
      .filter((f) => !f.startsWith('neat-out/') && !f.startsWith('.neat/') && f !== '.gitignore')
      .sort()
    // Only the web service's own files: nothing in api, worker or the root package.json.
    expect(changed.length).toBeGreaterThan(0)
    expect(changed.filter((f) => !f.startsWith('apps/web/'))).toEqual([])
    expect(changed).toContain('apps/web/package.json')
    expect(after['apps/web/package.json']).toContain('@neat.is/otel-node')
    // The repo's service map names only the service set up.
    const map = JSON.parse(after['.neat/services.json'] ?? '{}') as Record<string, unknown>
    expect(Object.keys(map)).toEqual(['apps/web'])
  })

  it('refuses a directory that is not a service, listing the services there are, and writes nothing', async () => {
    const root = await repo()
    const before = await snapshot(root)
    const { code, err } = await init(root, 'apps/nope')
    expect(code).toBe(2)
    expect(err).toContain('neat init: --only apps/nope is not a service NEAT found. The services are: apps/api, apps/web, apps/worker')
    expect(await snapshot(root)).toEqual(before)
  })

  it('without --only, every service is set up as before', async () => {
    const root = await repo()
    const before = await snapshot(root)
    await init(root, undefined)
    const after = await snapshot(root)
    for (const svc of ['apps/web', 'apps/api', 'apps/worker']) expect(after[`${svc}/package.json`], svc).not.toBe(before[`${svc}/package.json`])
  })
})
