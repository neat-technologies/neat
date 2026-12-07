import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, symbolId, type GraphEdge } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { getGraph, resetGraph } from '../src/graph.js'

// #1839: `new X(...)` runs X's constructor, so it is a CALLS edge from the enclosing
// symbol to X's `constructor` symbol (or to the class, when it declares none). Resolved
// the way a call is: a same-file class or a named import, exactly one candidate.
// csv-parse's streaming `parse` reaches its fixed code only through `new Parser()`.

const dirs: string[] = []
afterEach(async () => {
  resetGraph()
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-new-edges-'))
  dirs.push(root)
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'svc', version: '1.0.0' }))
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  return root
}

const sym = (file: string, q: string) => symbolId('svc', file, q)
const calls = () =>
  getGraph()
    .edges()
    .map((e) => getGraph().getEdgeAttributes(e) as GraphEdge)
    .filter((e) => e.type === EdgeType.CALLS && e.source.startsWith('symbol:svc:'))
    .map((e) => `${e.source.split('#')[1]} -> ${e.target.split('#')[1]}`)
    .sort()

describe('new expressions as CALLS edges', () => {
  it("goes to a same-file class's constructor, or to the class when it has none", async () => {
    const root = await fixture({
      'src/store.ts': [
        'function init() { return 1 }',
        'class Store {',
        '  constructor() {',
        '    init()',
        '  }',
        '}',
        'class Plain {}',
        'export function make() { return new Store() }',
        'export function mk() { return new Plain() }',
      ].join('\n'),
    })
    await extractFromDirectory(getGraph(), root, { announce: false })
    expect(calls()).toEqual(['Store.constructor -> init', 'make -> Store.constructor', 'mk -> Plain'])
    expect(getGraph().hasNode(sym('src/store.ts', 'Store.constructor'))).toBe(true)
  })

  it("goes to an imported class's constructor", async () => {
    const root = await fixture({
      'src/engine.ts': 'export class Engine {\n  constructor() {}\n}\n',
      'src/boot.ts': "import { Engine } from './engine'\nexport function boot() { return new Engine() }\n",
    })
    await extractFromDirectory(getGraph(), root, { announce: false })
    expect(calls()).toEqual(['boot -> Engine.constructor'])
  })

  it('leaves a namespaced, built-in or non-class constructor unresolved', async () => {
    const root = await fixture({
      'src/odd.ts': [
        "import * as ns from './lib'",
        'function helper() { return 1 }',
        'export function a() { return new ns.Thing() }',
        'export function b() { return new Date() }',
        'export function c() { return new (helper as any)() }',
        'export function d() { return new helper() }',
      ].join('\n'),
      'src/lib.ts': 'export class Thing {\n  constructor() {}\n}\n',
    })
    await extractFromDirectory(getGraph(), root, { announce: false })
    expect(calls()).toEqual([])
  })
})
