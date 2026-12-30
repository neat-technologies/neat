import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { javascriptInstaller, startUnplacedLines } from '../src/installers/index.js'
import { detectPackageManager, installFollowUpLines } from '../src/installers/package-manager.js'

// #2373: attachment adds @neat.is/otel-node only to a package where a start
// carries the preload, and the summary names the repo's own package manager
// and says when the lockfile no longer matches package.json.

const dirs: string[] = []

async function tree(files: Record<string, string | object>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-started-only-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
  }
  return root
}

afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

// Plan and apply every package, as `neat init --apply` does, and report which
// package.json files changed.
async function applyAll(root: string, pkgDirs: string[]): Promise<{ changed: string[]; outcomes: Record<string, string>; lines: string[] }> {
  const before = new Map<string, string>()
  for (const d of pkgDirs) before.set(d, await fs.readFile(path.join(root, d, 'package.json'), 'utf8'))
  const outcomes: Record<string, string> = {}
  const lines: string[] = []
  for (const d of pkgDirs) {
    const plan = await javascriptInstaller.plan(path.join(root, d), { project: 'shop', repoRoot: root })
    lines.push(...startUnplacedLines(plan))
    outcomes[d] = (await javascriptInstaller.apply(plan)).outcome
  }
  const changed: string[] = []
  for (const d of pkgDirs) {
    if ((await fs.readFile(path.join(root, d, 'package.json'), 'utf8')) !== before.get(d)) changed.push(d)
  }
  return { changed, outcomes, lines }
}

describe('dependencies only where a start carries the preload (#2373)', () => {
  it('pnpm workspace: only the app with a start gets otel-node; pnpm is named and the lockfile called stale', async () => {
    const root = await tree({
      'package.json': { name: 'mono', private: true, packageManager: 'pnpm@10.0.0' },
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'apps/api/package.json': { name: 'api', main: 'src/index.js', scripts: { start: 'node src/index.js' }, dependencies: { '@prisma/client': '^6.1.0' } },
      'apps/api/src/index.js': "require('http').createServer().listen(3000)\n",
      'apps/web/package.json': { name: 'web', scripts: { dev: 'next dev', start: 'next start' }, dependencies: { next: '^15.0.0', react: '^19.0.0' } },
      'apps/web/next.config.js': 'module.exports = {}\n',
      'apps/web/app/page.js': 'export default function Page() { return null }\n',
      'packages/db/package.json': { name: 'db', main: 'index.js', dependencies: { '@prisma/client': '^6.1.0' } },
      'packages/db/index.js': 'module.exports = {}\n',
    })
    const { changed, outcomes, lines } = await applyAll(root, ['apps/api', 'apps/web', 'packages/db'])
    // apps/web is a Next.js app: it gets its framework hook (ADR-335), not a preload.
    expect(changed).toEqual(['apps/api', 'apps/web'])
    const api = JSON.parse(await fs.readFile(path.join(root, 'apps/api/package.json'), 'utf8'))
    expect(Object.keys(api.dependencies)).toEqual(['@neat.is/otel-node', '@prisma/client', '@prisma/instrumentation'])
    expect(outcomes).toEqual({ 'apps/api': 'instrumented', 'apps/web': 'instrumented', 'packages/db': 'start-unplaced' })
    await expect(fs.access(path.join(root, 'apps/web/instrumentation.js'))).resolves.toBeUndefined()
    await expect(fs.access(path.join(root, 'apps/web/.env.neat'))).rejects.toThrow()
    await expect(fs.access(path.join(root, 'packages/db/.env.neat'))).rejects.toThrow()
    expect(lines.join('\n')).toContain('add @neat.is/otel-node, @prisma/instrumentation to its dependencies')

    const cmd = await detectPackageManager(path.join(root, 'apps/api'))
    expect(cmd).toMatchObject({ pm: 'pnpm', cwd: root, lockfile: path.join(root, 'pnpm-lock.yaml') })
    const out = installFollowUpLines(cmd).join('\n')
    expect(out).toContain(`run \`pnpm install\` in ${root}`)
    expect(out).toContain('pnpm-lock.yaml no longer matches package.json')
    expect(out).toContain('`pnpm install --frozen-lockfile` fails')
    expect(out).not.toMatch(/(^|[^p])npm install/)
  })

  it('npm workspaces: the started package alone changes; npm ci is named as the build that fails', async () => {
    const root = await tree({
      'package.json': { name: 'mono', private: true, workspaces: ['services/*', 'libs/*'] },
      'package-lock.json': '{"lockfileVersion":3}\n',
      'services/orders/package.json': { name: 'orders', main: 'index.js', scripts: { start: 'node index.js' } },
      'services/orders/index.js': "require('http').createServer().listen(3000)\n",
      'libs/util/package.json': { name: 'util', main: 'index.js' },
      'libs/util/index.js': 'module.exports = {}\n',
    })
    const { changed } = await applyAll(root, ['services/orders', 'libs/util'])
    expect(changed).toEqual(['services/orders'])
    const cmd = await detectPackageManager(path.join(root, 'services/orders'))
    expect(cmd.pm).toBe('npm')
    expect(cmd.cwd).toBe(root)
    const out = installFollowUpLines(cmd).join('\n')
    expect(out).toContain('run `npm install`')
    expect(out).toContain('package-lock.json no longer matches package.json: `npm ci` fails')
  })

  it('single package with no lockfile: npm is named and no lockfile claim is made', async () => {
    const root = await tree({
      'package.json': { name: 'solo', main: 'server.js', scripts: { start: 'node server.js' } },
      'server.js': "require('http').createServer().listen(3000)\n",
    })
    const { changed } = await applyAll(root, ['.'])
    expect(changed).toEqual(['.'])
    const cmd = await detectPackageManager(root)
    expect(cmd.lockfile).toBeUndefined()
    const out = installFollowUpLines(cmd)
    expect(out).toEqual([`neat: dependencies added to package.json; run \`npm install\` in ${root} to install them.`])
  })

  it('takes the manager from the packageManager field when no lockfile exists yet', async () => {
    const root = await tree({
      'package.json': { name: 'mono', private: true, packageManager: 'pnpm@10.0.0' },
      'apps/api/package.json': { name: 'api' },
    })
    const cmd = await detectPackageManager(path.join(root, 'apps/api'))
    expect(cmd).toMatchObject({ pm: 'pnpm', cwd: root })
    expect(cmd.args[0]).toBe('install')
  })

  it('after an install NEAT ran: a success says to commit the lockfile, a failure says it is still stale', () => {
    const cmd = { pm: 'pnpm' as const, cwd: '/r', args: ['install'], lockfile: '/r/pnpm-lock.yaml' }
    expect(installFollowUpLines(cmd, { ok: true }).join('\n')).toMatch(/updated \/r\/pnpm-lock.yaml; commit it with the package.json changes/)
    const failed = installFollowUpLines(cmd, { ok: false }).join('\n')
    expect(failed).toContain('run `pnpm install` in /r once the error above is fixed')
    expect(failed).toContain('pnpm-lock.yaml no longer matches package.json')
  })
})
