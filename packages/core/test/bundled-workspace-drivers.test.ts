import { describe, it, expect, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, type GraphEdge, type GraphNode } from '@neat.is/types'
import { bundledWorkspaceDrivers } from '../src/installers/next-hook.js'
import { keptOutOfBundles } from '../src/installers/javascript.js'
import { bundledDriverNotes } from '../src/pr-verdict.js'
import { checkBundledDrivers } from '../src/doctor-cli.js'

// neat#2692: webpack keeps a package external only when it resolves from the Next app's own folder, so a driver only a
// workspace package declares is bundled and its calls go unseen. One plain sentence per driver, and silence whenever
// the check isn't sure.

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

async function workspace(opts: {
  next?: string
  build?: string
  appDeps?: Record<string, string>
  rootDeps?: Record<string, string>
  db?: Record<string, string>
  pnpm?: boolean
  npmrc?: string
  second?: Record<string, string>
  // Next's own external list, as the installed next ships it (#2740).
  builtIns?: string[]
  config?: { file: string; body: string }
  // A copy of the driver installed under the workspace package itself.
  nested?: string
} = {}): Promise<{ root: string; app: string }> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2692-')))
  dirs.push(root)
  const write = async (rel: string, body: unknown) => {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), typeof body === 'string' ? body : JSON.stringify(body))
  }
  const pnpm = opts.pnpm ?? true
  await write('package.json', { name: 'mono', private: true, ...(pnpm ? {} : { workspaces: ['apps/*', 'packages/*'] }), ...(opts.rootDeps ? { dependencies: opts.rootDeps } : {}) })
  if (pnpm) await write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n')
  if (opts.npmrc) await write('.npmrc', opts.npmrc)
  await write('packages/db/package.json', { name: '@mono/db', version: '1.0.0', dependencies: opts.db ?? { pg: '^8.13.1' } })
  if (opts.second) await write('packages/cache/package.json', { name: '@mono/cache', version: '1.0.0', dependencies: opts.second })
  if (opts.builtIns) await write('node_modules/next/dist/lib/server-external-packages.json', opts.builtIns)
  if (opts.config) await write(`apps/web/${opts.config.file}`, opts.config.body)
  if (opts.nested) await write(`packages/db/node_modules/${opts.nested}/package.json`, { name: opts.nested, version: '1.0.0' })
  await write('apps/web/package.json', {
    name: 'web',
    private: true,
    scripts: { build: opts.build ?? 'next build' },
    dependencies: { next: opts.next ?? '15.5.4', '@mono/db': pnpm ? 'workspace:*' : '*', ...(opts.second ? { '@mono/cache': 'workspace:*' } : {}), ...(opts.appDeps ?? {}) },
  })
  return { root, app: path.join(root, 'apps/web') }
}

const sentences = async (w: { root: string; app: string }) => (await bundledWorkspaceDrivers(w.root, w.app, keptOutOfBundles)).map((d) => d.sentence)
const PG = "web reaches pg through @mono/db, and Next will bundle it, so its calls can't be seen: run neat init --apply again, then install and build."

describe('a driver a Next app reaches only through a workspace package (neat#2692)', () => {
  it('says so once, in one plain sentence, for a pnpm workspace building with webpack', async () => {
    expect(await sentences(await workspace())).toEqual([PG])
  })

  it('once per driver, however many workspace packages declare it', async () => {
    // Sorted by driver; pg through @mono/db counts once although @mono/cache declares it too.
    expect(await sentences(await workspace({ second: { pg: '^8.13.1', ioredis: '^5.4.1' } }))).toEqual([
      "web reaches ioredis through @mono/cache, and Next will bundle it, so its calls can't be seen: run neat init --apply again, then install and build.",
      PG,
    ])
  })

  it('is silent when the driver resolves from the app: the app or the root declares it', async () => {
    expect(await sentences(await workspace({ appDeps: { pg: '^8.13.1' } }))).toEqual([])
    expect(await sentences(await workspace({ rootDeps: { pg: '^8.13.1' } }))).toEqual([])
  })

  it('speaks only when webpack is certain: Next 16 only with --webpack, Next 15 unless --turbopack, nothing on a range it cannot read', async () => {
    expect(await sentences(await workspace({ next: '16.1.0' }))).toEqual([])
    expect(await sentences(await workspace({ next: '^16.1.0', build: 'next build --webpack' }))).toEqual([PG])
    expect(await sentences(await workspace({ next: '15.5.4', build: 'next build --turbopack' }))).toEqual([])
    expect(await sentences(await workspace({ next: 'latest' }))).toEqual([])
  })

  it('is silent about a driver Next keeps external itself when the layout hoists: npm or Yarn workspaces, or pnpm hoisting settings', async () => {
    expect(await sentences(await workspace({ pnpm: false }))).toEqual([])
    expect(await sentences(await workspace({ npmrc: 'shamefully-hoist=true\n' }))).toEqual([])
    expect(await sentences(await workspace({ npmrc: 'node-linker=hoisted\n' }))).toEqual([])
  })

  describe('a hoisted layout: npm or Yarn workspaces, or pnpm hoisting settings (#2740)', () => {
    const BUILT_IN = ['pg', 'mongodb', 'mongoose', '@prisma/client']
    const POSTGRES = "web reaches postgres through @mono/db, and Next will bundle it, so its calls can't be seen: run neat init --apply again, then install and build."

    it('names a driver Next does not keep external, on webpack and Turbopack alike', async () => {
      expect(await sentences(await workspace({ pnpm: false, db: { postgres: '^3.4.7' }, builtIns: BUILT_IN }))).toEqual([POSTGRES])
      expect(await sentences(await workspace({ pnpm: false, db: { postgres: '^3.4.7' }, builtIns: BUILT_IN, build: 'next build --turbopack' }))).toEqual([POSTGRES])
      expect(await sentences(await workspace({ npmrc: 'node-linker=hoisted\n', db: { postgres: '^3.4.7' }, builtIns: BUILT_IN }))).toEqual([POSTGRES])
    })

    it("is silent once the app's config keeps it external, or when the config can't be read for sure", async () => {
      const kept = { file: 'next.config.mjs', body: "export default { serverExternalPackages: ['@neat.is/otel-node', 'postgres'] }\n" }
      expect(await sentences(await workspace({ pnpm: false, db: { postgres: '^3.4.7' }, builtIns: BUILT_IN, config: kept }))).toEqual([])
      const spread = { file: 'next.config.mjs', body: 'const base = {}\nexport default { ...base }\n' }
      expect(await sentences(await workspace({ pnpm: false, db: { postgres: '^3.4.7' }, builtIns: BUILT_IN, config: spread }))).toEqual([])
      const other = { file: 'next.config.mjs', body: "export default { serverExternalPackages: ['@neat.is/otel-node'] }\n" }
      expect(await sentences(await workspace({ pnpm: false, db: { postgres: '^3.4.7' }, builtIns: BUILT_IN, config: other }))).toEqual([POSTGRES])
    })

    it("is silent about a driver on Next's own list, which it keeps external itself", async () => {
      expect(await sentences(await workspace({ pnpm: false, db: { pg: '^8.13.1', mongodb: '6.12.0' }, builtIns: BUILT_IN }))).toEqual([])
    })

    it("is silent without Next's own list, since it can't tell a built-in driver from another", async () => {
      expect(await sentences(await workspace({ pnpm: false, db: { postgres: '^3.4.7' } }))).toEqual([])
    })

    it('names a workspace package with its own copy of a driver, built in or not', async () => {
      expect(await sentences(await workspace({ pnpm: false, db: { mongodb: '6.12.0' }, builtIns: BUILT_IN, nested: 'mongodb' }))).toEqual([
        "@mono/db has its own copy of mongodb, so Next bundles that copy into web and its calls can't be seen: make them share one copy (the same version in both, then `npm dedupe` or a fresh install), then build again.",
      ])
    })

    it("is silent under Yarn's Plug'n'Play", async () => {
      const w = await workspace({ pnpm: false, db: { postgres: '^3.4.7' }, builtIns: BUILT_IN })
      await fs.writeFile(path.join(w.root, '.pnp.cjs'), '')
      expect(await sentences(w)).toEqual([])
    })
  })

  // Review of #2702.
  it('stays silent on an open Next range that could be either side of 16', async () => {
    expect(await sentences(await workspace({ next: '>=15' }))).toEqual([])
    expect(await sentences(await workspace({ next: '*' }))).toEqual([])
    expect(await sentences(await workspace({ next: '^15.5.4' }))).toEqual([PG])
  })

  it("counts the app's dev, optional and peer dependencies as resolvable", async () => {
    for (const field of ['devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const w = await workspace()
      const pkgPath = path.join(w.app, 'package.json')
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'))
      pkg[field] = { pg: '^8.13.1' }
      await fs.writeFile(pkgPath, JSON.stringify(pkg))
      expect(await sentences(w)).toEqual([])
    }
  })

  it('reads hoisting settings in pnpm-workspace.yaml too', async () => {
    const w = await workspace()
    await fs.appendFile(path.join(w.root, 'pnpm-workspace.yaml'), 'publicHoistPattern:\n  - "*pg*"\n')
    expect(await sentences(w)).toEqual([])
  })

  it('names only packages NEAT traces', async () => {
    expect(await sentences(await workspace({ db: { lodash: '^4.17.21' } }))).toEqual([])
  })

  it('reaches the pull request check as a note for the services in reach, and doctor as a warning', async () => {
    const w = await workspace()
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web', language: 'typescript', repoPath: 'apps/web' } as unknown as GraphNode)
    expect(await bundledDriverNotes(w.root, g as never, ['web'])).toEqual([PG])
    expect(await bundledDriverNotes(w.root, g as never, [])).toEqual([])
    const check = await checkBundledDrivers(w.app)
    expect(check).toMatchObject({ name: 'bundling', ok: true, warning: true, detail: PG })
    expect(await checkBundledDrivers(os.tmpdir())).toBeUndefined()
  })
})
