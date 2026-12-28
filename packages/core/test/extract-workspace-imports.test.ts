// Imports between a workspace's packages (static-extraction.md, "Imports between a workspace's packages", neat#2482).
import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { blastReach, unlinkedWorkspaceImports } from '../src/pr-verdict.js'
import { globsInside, splitBareSpecifier } from '../src/extract/workspace-imports.js'

type Files = Record<string, string>
const json = (o: unknown) => JSON.stringify(o, null, 2)
const dirs: string[] = []

afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

function repo(kind: 'pnpm' | 'npm' | 'yarn', libPkg: Record<string, unknown>, appDep: string | null, importLine: string, extra: Files = {}): Files {
  const root: Record<string, unknown> = { name: 'mono', private: true }
  if (kind !== 'pnpm') root.workspaces = ['packages/*']
  return {
    'package.json': json(root),
    ...(kind === 'pnpm' ? { 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n" } : {}),
    'packages/lib/package.json': json({ name: '@acme/lib', version: '1.0.0', ...libPkg }),
    'packages/lib/src/index.ts': 'export function greet(n: string) { return `hi ${n}` }\n',
    'packages/lib/src/client.ts': 'export function client() { return 1 }\n',
    'packages/lib/src/util.ts': 'export const util = 2\n',
    'packages/app/package.json': json({ name: '@acme/app', version: '1.0.0', dependencies: { lodash: '^4.17.21', ...(appDep ? { '@acme/lib': appDep } : {}) } }),
    'packages/app/src/main.ts': `${importLine}\nimport _ from 'lodash'\nexport const x = _.identity(1)\n`,
    ...extra,
  }
}

async function write(dir: string, files: Files): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text)
  }
}

/** Extract `files`, scanning `scan` (a subdirectory, or the root). */
async function extract(files: Files, scan = '', setup?: (dir: string) => Promise<void>): Promise<NeatGraph> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ws-imports-'))
  dirs.push(dir)
  await write(dir, files)
  if (setup) await setup(dir)
  const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  await extractFromDirectory(graph, path.join(dir, scan))
  return graph
}

/** Extract `files` at the root and keep the pass's result. */
async function extractWithResult(files: Files, setup?: (dir: string) => Promise<void>): Promise<{ graph: NeatGraph; result: Awaited<ReturnType<typeof extractFromDirectory>> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ws-imports-'))
  dirs.push(dir)
  await write(dir, files)
  if (setup) await setup(dir)
  const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  const result = await extractFromDirectory(graph, dir)
  return { graph, result }
}

/** The targets of IMPORTS edges out of the app's main file. */
function importsFromApp(graph: NeatGraph): string[] {
  const from = 'file:@acme/app:src/main.ts'
  if (!graph.hasNode(from)) return []
  return graph
    .outboundEdges(from)
    .filter((e) => (graph.getEdgeAttributes(e) as GraphEdge).type === 'IMPORTS')
    .map((e) => graph.target(e))
    .sort()
}

describe('imports between a workspace package and another (neat#2482)', () => {
  const shapes: Array<[string, Files, string]> = [
    ['pnpm, workspace:*, exports to src', repo('pnpm', { exports: { '.': './src/index.ts' } }, 'workspace:*', "import { greet } from '@acme/lib'"), 'file:@acme/lib:src/index.ts'],
    ['pnpm, exports to dist, not built', repo('pnpm', { main: './dist/index.js', types: './dist/index.d.ts', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } } }, 'workspace:*', "import { greet } from '@acme/lib'"), 'file:@acme/lib:src/index.ts'],
    ['pnpm, exports to dist, built', repo('pnpm', { main: './dist/index.js', exports: { '.': './dist/index.js' } }, 'workspace:*', "import { greet } from '@acme/lib'", { 'packages/lib/dist/index.js': 'export function greet(n) { return n }\n' }), 'file:@acme/lib:src/index.ts'],
    ['a subpath export', repo('pnpm', { exports: { '.': './src/index.ts', './client': './src/client.ts' } }, 'workspace:*', "import { client } from '@acme/lib/client'"), 'file:@acme/lib:src/client.ts'],
    ['a subpath pattern export', repo('pnpm', { exports: { './*': './src/*.ts' } }, 'workspace:*', "import { util } from '@acme/lib/util'"), 'file:@acme/lib:src/util.ts'],
    ['no exports, main to src', repo('pnpm', { main: './src/index.ts' }, 'workspace:*', "import { greet } from '@acme/lib'"), 'file:@acme/lib:src/index.ts'],
    ['npm workspaces, a version range', repo('npm', { exports: { '.': './src/index.ts' } }, '^1.0.0', "import { greet } from '@acme/lib'"), 'file:@acme/lib:src/index.ts'],
    ['yarn workspaces, workspace:^', repo('yarn', { exports: { '.': './src/index.ts' } }, 'workspace:^', "import { greet } from '@acme/lib'"), 'file:@acme/lib:src/index.ts'],
    ['require()', repo('yarn', { main: './src/index.ts' }, '*', "const { greet } = require('@acme/lib')"), 'file:@acme/lib:src/index.ts'],
    [
      'tsconfig paths from a base config through extends, nothing declared',
      repo('pnpm', {}, null, "import { greet } from '@acme/lib'", {
        'tsconfig.base.json': '{\n  // a comment, as TypeScript allows\n  "compilerOptions": { "baseUrl": ".", "paths": { "@acme/lib": ["packages/lib/src/index.ts"], }, },\n}\n',
        'packages/app/tsconfig.json': json({ extends: '../../tsconfig.base.json' }),
      }),
      'file:@acme/lib:src/index.ts',
    ],
    ['tsconfig paths in the importer to a sibling', repo('pnpm', {}, null, "import { greet } from '@acme/lib'", { 'packages/app/tsconfig.json': json({ compilerOptions: { paths: { '@acme/lib': ['../lib/src/index.ts'] } } }) }), 'file:@acme/lib:src/index.ts'],
  ]

  for (const [name, files, target] of shapes) {
    it(`links ${name}, and leaves the npm package external`, async () => {
      const graph = await extract(files)
      expect(importsFromApp(graph)).toEqual([target])
      expect(graph.getEdgeAttributes(graph.edges('file:@acme/app:src/main.ts', target)[0]!)).toMatchObject({ provenance: 'EXTRACTED', evidence: { file: 'src/main.ts', line: 1 } })
    })
  }

  it('counts the importing package as a dependent when the shared one changes, and drops the unlinked note', async () => {
    const graph = await extract(shapes[0]![1])
    const reach = blastReach(graph, ['file:@acme/lib:src/index.ts'])
    expect(reach.dependents).toEqual(['file:@acme/app:src/main.ts'])
    expect(reach.services).toEqual(['@acme/app', '@acme/lib'])
    expect(unlinkedWorkspaceImports(graph, ['file:@acme/app:src/main.ts'])).toEqual([])
  })

  it('keeps a same-named package outside the workspace external, unless declared with a workspace protocol', async () => {
    // pnpm: every package is discovered, and pnpm-workspace.yaml says which are members.
    const outside = repo('pnpm', { exports: { '.': './src/index.ts' } }, '^1.0.0', "import { greet } from '@acme/lib'")
    const moved: Files = {}
    for (const [k, v] of Object.entries(outside)) moved[k.replace('packages/lib/', 'tools/lib/')] = v
    expect(importsFromApp(await extract(moved))).toEqual([])
    const declared = { ...moved, 'packages/app/package.json': json({ name: '@acme/app', dependencies: { '@acme/lib': 'file:../../tools/lib' } }) }
    expect(importsFromApp(await extract(declared))).toEqual(['file:@acme/lib:src/index.ts'])
  })

  it('links nothing for a target that is not there, and the gate still says so', async () => {
    const graph = await extract(repo('pnpm', { exports: { '.': './src/missing.ts' } }, 'workspace:*', "import { greet } from '@acme/lib'"))
    expect(importsFromApp(graph)).toEqual([])
    expect(unlinkedWorkspaceImports(graph, ['file:@acme/app:src/main.ts'])).toEqual(['@acme/lib'])
  })

  it('links a name two packages declare only to the one discovery keeps', async () => {
    const files = repo('pnpm', { exports: { '.': './src/index.ts' } }, 'workspace:*', "import { greet } from '@acme/lib'", {
      'packages/lib2/package.json': json({ name: '@acme/lib', version: '2.0.0', main: './index.ts' }),
      'packages/lib2/index.ts': 'export const other = 1\n',
    })
    const graph = await extract(files)
    // Discovery keeps the first and ignores the second, whose files are not in the graph.
    expect(graph.hasNode('file:@acme/lib:index.ts')).toBe(false)
    expect(importsFromApp(graph)).toEqual(['file:@acme/lib:src/index.ts'])
  })

  describe('links only what the importer\'s own manifest resolves locally', () => {
    const lib = { exports: { '.': './src/index.ts' } }
    it('a registry range the local copy does not satisfy stays external', async () => {
      expect(importsFromApp(await extract(repo('npm', lib, '^2.0.0', "import { greet } from '@acme/lib'")))).toEqual([])
    })
    it('an npm: alias stays external', async () => {
      expect(importsFromApp(await extract(repo('npm', lib, 'npm:other-lib@^1.0.0', "import { greet } from '@acme/lib'")))).toEqual([])
    })
    it('an undeclared name stays external', async () => {
      expect(importsFromApp(await extract(repo('npm', lib, null, "import { greet } from '@acme/lib'")))).toEqual([])
    })
    it('a file: path that names another directory stays external', async () => {
      expect(importsFromApp(await extract(repo('pnpm', lib, 'file:../elsewhere', "import { greet } from '@acme/lib'")))).toEqual([])
    })
    it('a package the workspace excludes stays external', async () => {
      const files = repo('npm', lib, '^1.0.0', "import { greet } from '@acme/lib'")
      files['package.json'] = json({ name: 'mono', private: true, workspaces: ['packages/*', '!packages/lib'] })
      expect(importsFromApp(await extract(files))).toEqual([])
    })
    it('a Node builtin stays a builtin, whatever a package is called', async () => {
      const files = repo('npm', { name: 'events', exports: { '.': './src/index.ts' } }, null, "import { EventEmitter } from 'events'")
      files['packages/lib/package.json'] = json({ name: 'events', version: '1.0.0', exports: { '.': './src/index.ts' } })
      files['packages/app/package.json'] = json({ name: '@acme/app', version: '1.0.0', dependencies: { events: '^1.0.0' } })
      expect(importsFromApp(await extract(files))).toEqual([])
    })
  })

  describe('reads nothing outside the scan root', () => {
    it('an extends above the scan root is not followed', async () => {
      const files: Files = {}
      for (const [k, v] of Object.entries(repo('pnpm', {}, null, "import { greet } from '@acme/lib'"))) files[`repo/${k}`] = v
      files['tsconfig.base.json'] = json({ compilerOptions: { baseUrl: '.', paths: { '@acme/lib': ['repo/packages/lib/src/index.ts'] } } })
      files['repo/packages/app/tsconfig.json'] = json({ extends: '../../../tsconfig.base.json' })
      expect(importsFromApp(await extract(files, 'repo'))).toEqual([])
    })
    it('a manifest that is a symlink out of the repository is not read', async () => {
      const graph = await extract(repo('pnpm', { exports: { '.': './src/index.ts' } }, 'workspace:*', "import { greet } from '@acme/lib'"), 'repo-root', async (dir) => {
        await fs.mkdir(path.join(dir, 'repo-root'), { recursive: true })
        for (const name of await fs.readdir(dir)) if (name !== 'repo-root') await fs.rename(path.join(dir, name), path.join(dir, 'repo-root', name))
        // The package's manifest lives outside the scan root and is reached through a symlink.
        await fs.rename(path.join(dir, 'repo-root/packages/lib/package.json'), path.join(dir, 'outside-package.json'))
        await fs.symlink(path.join(dir, 'outside-package.json'), path.join(dir, 'repo-root/packages/lib/package.json'))
      })
      expect(importsFromApp(graph)).toEqual([])
    })
    it('a pnpm-workspace.yaml that is a symlink out of the repository is not read', async () => {
      const files = repo('pnpm', { exports: { '.': './src/index.ts' } }, '^1.0.0', "import { greet } from '@acme/lib'")
      const { graph } = await extractWithResult(files, async (dir) => {
        // The workspace file lives outside the scan root and is reached through a symlink. A range links only inside a declared workspace.
        const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ws-outside-'))
        dirs.push(outside)
        await fs.rename(path.join(dir, 'pnpm-workspace.yaml'), path.join(outside, 'pnpm-workspace.yaml'))
        await fs.symlink(path.join(outside, 'pnpm-workspace.yaml'), path.join(dir, 'pnpm-workspace.yaml'))
      })
      expect(importsFromApp(graph)).toEqual([])
    })
    it('a scan that starts inside a monorepo does not look up for its workspace, and keeps the note', async () => {
      // npm workspaces declared at the root, above the scan; a range links only inside one workspace.
      const graph = await extract(repo('npm', { exports: { '.': './src/index.ts' } }, '^1.0.0', "import { greet } from '@acme/lib'"), 'packages')
      expect(graph.hasNode('file:@acme/lib:src/index.ts')).toBe(true)
      expect(importsFromApp(graph)).toEqual([])
      expect(unlinkedWorkspaceImports(graph, ['file:@acme/app:src/main.ts'])).toEqual(['@acme/lib'])
    })
  })

  describe('after the second review', () => {
    it('links the development condition before default, so a stub under default is not the target', async () => {
      const files = repo('pnpm', { exports: { '.': { development: './src/index.ts', default: './stub.ts' } } }, 'workspace:*', "import { greet } from '@acme/lib'", {
        'packages/lib/stub.ts': 'export const greet = () => ""\n',
      })
      expect(importsFromApp(await extract(files))).toEqual(['file:@acme/lib:src/index.ts'])
    })
    it('takes the paths pattern with the longest prefix, as TypeScript does', async () => {
      const files = repo('pnpm', {}, null, "import { util } from '@acme/lib/util'", {
        'packages/other/package.json': json({ name: '@acme/other', version: '1.0.0' }),
        'packages/other/lib/util.ts': 'export const util = 0\n',
        // The shorter pattern comes first and also resolves to a real file.
        'packages/app/tsconfig.json': json({ compilerOptions: { paths: { '@acme/*': ['../other/*'], '@acme/lib/*': ['../lib/src/*'] } } }),
      })
      expect(importsFromApp(await extract(files))).toEqual(['file:@acme/lib:src/util.ts'])
    })
    it('drops a workspace glob that leaves the scan root before expanding it', () => {
      expect(globsInside(['packages/*', '../**', '!../x', './apps/*', '**'], '/r', '/r')).toEqual(['packages/*', './apps/*', '**'])
      expect(globsInside(['packages/*'], '/r/sub', '/r')).toEqual(['packages/*'])
    })
  })

  it('names a pnpm-workspace.yaml the shared reader refuses as refused, once, and links nothing through it', async () => {
    const files = repo('pnpm', { exports: { '.': './src/index.ts' } }, '^1.0.0', "import { greet } from '@acme/lib'")
    files['pnpm-workspace.yaml'] = `packages:\n  - 'packages/*'\nx: ${'['.repeat(150)}\n`
    const { graph, result } = await extractWithResult(files)
    expect(result.refusedFiles).toContain('pnpm-workspace.yaml')
    const mine = result.errorEntries.filter((e) => e.producer === 'workspace imports')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ file: 'pnpm-workspace.yaml', refused: true })
    expect(importsFromApp(graph)).toEqual([])
  })

  it('splits a bare specifier into its package name and subpath', () => {
    expect(splitBareSpecifier('@acme/lib/client/x')).toEqual({ name: '@acme/lib', subpath: 'client/x' })
    expect(splitBareSpecifier('lodash/fp')).toEqual({ name: 'lodash', subpath: 'fp' })
    expect(splitBareSpecifier('./x')).toBeNull()
    expect(splitBareSpecifier('node:fs')).toBeNull()
    expect(splitBareSpecifier('@acme')).toBeNull()
  })
})
