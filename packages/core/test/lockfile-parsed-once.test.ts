import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { LockfileReader } from '../src/extract/dependencies/lockfile-reader.js'

// A workspace's services share one lockfile, parsed once per pass (#2497). The parsed
// value is shared, so every parse here returns it frozen: a resolver that changed it
// would throw, and its service would lose its dependencies.

const parsed: string[] = []

function frozen<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  if (value instanceof Map) {
    const refuse = (): never => { throw new TypeError('the shared lockfile was changed') }
    for (const v of value.values()) frozen(v)
    Object.assign(value, { set: refuse, delete: refuse, clear: refuse })
  }
  Object.freeze(value)
  for (const v of Object.values(value)) frozen(v)
  return value
}

vi.mock('../src/extract/dependencies/pnpm-lock.js', async (original) => {
  const real = await original<typeof import('../src/extract/dependencies/pnpm-lock.js')>()
  return {
    ...real,
    parsePnpmLock: (text: string) => {
      parsed.push('pnpm')
      return frozen(real.parsePnpmLock(text))
    },
  }
})
vi.mock('../src/extract/dependencies/yarn-lock.js', async (original) => {
  const real = await original<typeof import('../src/extract/dependencies/yarn-lock.js')>()
  return {
    ...real,
    parseYarnLock: (text: string) => {
      parsed.push('yarn')
      return frozen(real.parseYarnLock(text))
    },
  }
})

const dirs: string[] = []
beforeEach(() => {
  parsed.length = 0
  const parse = JSON.parse
  vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: never) => {
    if (typeof text !== 'string' || !text.includes('"lockfileVersion"')) return parse(text, reviver)
    parsed.push('npm')
    return frozen(parse(text))
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

const pkg = (name: string, dep: string) => JSON.stringify({ name, version: '1.0.0', dependencies: { [dep]: '^1.0.0' } })

// a → x → z and b → y → z, in each lockfile format.
const LOCKS: Record<string, { file: string; text: string }> = {
  npm: {
    file: 'package-lock.json',
    text: JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'root', workspaces: ['packages/*'] },
        'packages/a': { name: 'a', dependencies: { x: '^1.0.0' } },
        'packages/b': { name: 'b', dependencies: { y: '^1.0.0' } },
        'node_modules/x': { version: '1.0.1', dependencies: { z: '^1.0.0' } },
        'node_modules/y': { version: '1.0.2', dependencies: { z: '^1.0.0' } },
        'node_modules/z': { version: '1.0.3' },
      },
    }),
  },
  pnpm: {
    file: 'pnpm-lock.yaml',
    text: [
      "lockfileVersion: '9.0'",
      'importers:',
      '  packages/a: { dependencies: { x: { specifier: ^1.0.0, version: 1.0.1 } } }',
      '  packages/b: { dependencies: { y: { specifier: ^1.0.0, version: 1.0.2 } } }',
      'snapshots:',
      '  x@1.0.1: { dependencies: { z: 1.0.3 } }',
      '  y@1.0.2: { dependencies: { z: 1.0.3 } }',
      '  z@1.0.3: {}',
      '',
    ].join('\n'),
  },
  yarn: {
    file: 'yarn.lock',
    text: [
      '__metadata:',
      '  version: 8',
      ...[['x', '1.0.1'], ['y', '1.0.2']].flatMap(([n, v]) => [
        `"${n}@npm:^1.0.0":`, `  version: ${v}`, `  resolution: "${n}@npm:${v}"`, '  dependencies:', '    z: "npm:^1.0.0"',
      ]),
      '"z@npm:^1.0.0":',
      '  version: 1.0.3',
      '  resolution: "z@npm:1.0.3"',
      '',
    ].join('\n'),
  },
}

async function workspace(file: string, text: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-lock-once-'))
  dirs.push(root)
  for (const [name, dep] of [['a', 'x'], ['b', 'y']] as const) {
    await fs.mkdir(path.join(root, 'packages', name), { recursive: true })
    await fs.writeFile(path.join(root, 'packages', name, 'package.json'), pkg(name, dep))
  }
  await fs.writeFile(path.join(root, file), text)
  return root
}

async function extract(root: string): Promise<{ deps: (svc: string) => string[]; errors: number }> {
  const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  const { extractionErrors } = await extractFromDirectory(graph, root, { announce: false })
  return {
    errors: extractionErrors,
    deps: (svc) => graph.outNeighbors(`service:${svc}`).filter((id) => id.startsWith('dep:')).sort(),
  }
}

describe.each(Object.keys(LOCKS))('a shared %s lockfile', (kind) => {
  const { file, text } = LOCKS[kind]!

  it('is parsed once, and each service still gets its own tree', async () => {
    const { deps, errors } = await extract(await workspace(file, text))
    expect(parsed).toEqual([kind])
    expect(errors).toBe(0)
    expect(deps('a')).toEqual(['dep:npm:x@1.0.1', 'dep:npm:z@1.0.3'])
    expect(deps('b')).toEqual(['dep:npm:y@1.0.2', 'dep:npm:z@1.0.3'])
  })

  it('is let go when the pass ends', async () => {
    const root = await workspace(file, text)
    await extract(root)
    await extract(root)
    expect(parsed).toEqual([kind, kind])
  })

  it('is read again when it changed', async () => {
    const root = await workspace(file, text)
    await extract(root)
    await fs.writeFile(path.join(root, file), text.replaceAll('1.0.3', '1.0.4'))
    const { deps } = await extract(root)
    expect(parsed).toEqual([kind, kind])
    expect(deps('a')).toEqual(['dep:npm:x@1.0.1', 'dep:npm:z@1.0.4'])
  })
})

it('a lockfile that does not parse is reported for each service', async () => {
  const { errors, deps } = await extract(await workspace('pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters: [\n"))
  expect(parsed).toEqual(['pnpm'])
  expect(errors).toBe(2)
  expect(deps('a')).toEqual([])
})

describe('LockfileReader', () => {
  let calls = 0
  const upper = (s: string) => {
    calls++
    return { value: s.toUpperCase() }
  }
  beforeEach(() => {
    calls = 0
  })

  it('never answers from the path alone, nor from the content alone', () => {
    const r = new LockfileReader()
    const first = r.read('/head/yarn.lock', 'one', upper)
    expect(r.read('/head/yarn.lock', 'one', upper)).toBe(first)
    expect(r.read('/head/yarn.lock', 'two', upper)).toEqual({ value: 'TWO' })
    expect(r.read('/base/yarn.lock', 'two', upper)).toEqual({ value: 'TWO' })
    expect(calls).toBe(3)
  })

  it('keeps the lockfile above, and lets a sibling go', () => {
    const r = new LockfileReader()
    r.read('/repo/yarn.lock', 'root', upper)
    r.read('/repo/examples/one/yarn.lock', 'one', upper)
    r.read('/repo/examples/two/yarn.lock', 'two', upper)
    calls = 0
    r.read('/repo/yarn.lock', 'root', upper)
    expect(calls).toBe(0)
    r.read('/repo/examples/one/yarn.lock', 'one', upper)
    expect(calls).toBe(1)
  })
})
