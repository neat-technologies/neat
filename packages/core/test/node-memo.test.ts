import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import Python from 'tree-sitter-python'
import TypeScript from 'tree-sitter-typescript'
import Go from 'tree-sitter-go'
import Java from 'tree-sitter-java'
import CSharp from 'tree-sitter-c-sharp'
import Ruby from 'tree-sitter-ruby'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { installNodeMemo } from '../src/extract/node-memo.js'

// The extractor turns the memo on when it loads, so it is imported inside the test that needs it, and each test
// starts and ends with the library as it ships.
const proto = (Parser as unknown as { SyntaxNode: { prototype: object } }).SyntaxNode.prototype
const NAMES = ['type', 'children', 'namedChildren', 'childCount', 'namedChildCount', 'child', 'namedChild'] as const
const library = Object.fromEntries(NAMES.map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)!]))
function asShipped(): void {
  Object.defineProperties(proto, library)
  delete (proto as Record<symbol, unknown>)[Symbol.for('neat.is/node-memo')]
}
beforeEach(asShipped)
afterEach(asShipped)

const SOURCES: Record<string, [unknown, string]> = {
  javascript: [JavaScript, 'const a = require("x")\n// note\nfunction f(b, { c }) { return `${b}/x` + c }\nf(1, {})\n'],
  typescript: [TypeScript.typescript, 'export class A<T> implements B { constructor(private x: T) {} get y(): T { return this.x } }\n'],
  tsx: [TypeScript.tsx, 'export const P = () => <a href="/x">{items.map((i) => <b key={i}>{i}</b>)}</a>\n'],
  python: [Python, 'from a import b\n@app.get("/x")\ndef f(c, d=1):\n    return b(c)[d]\n'],
  go: [Go, 'package main\nimport "fmt"\nfunc main() { fmt.Println("a", 1) }\n'],
  java: [Java, 'class A { @Get("/x") int f(int b) { return g(b); } }\n'],
  csharp: [CSharp, 'class A { [HttpGet("x")] public int F(int b) => G(b); }\n'],
  ruby: [Ruby, 'class A < B\n  has_many :c\n  def f(d) = d.map { |e| e + 1 }\nend\n'],
  'a syntax error': [JavaScript, 'const = (\nfoo(1,,2)\n}\n'],
  'an empty file': [JavaScript, ''],
}

function rootOf(name: string): Parser.SyntaxNode {
  const [language, source] = SOURCES[name]!
  const parser = new Parser()
  parser.setLanguage(language)
  return parser.parse(source).rootNode
}

/** Everything the seven reads say about a tree, each child reached both ways, and one index too far. */
function describeTree(n: Parser.SyntaxNode): unknown {
  const at = (c: Parser.SyntaxNode | null) => c && [c.type, c.startIndex, c.endIndex, c.isNamed]
  return {
    type: n.type,
    span: [n.startIndex, n.endIndex],
    counts: [n.childCount, n.namedChildCount],
    byIndex: Array.from({ length: n.childCount + 1 }, (_, i) => at(n.child(i))),
    namedByIndex: Array.from({ length: n.namedChildCount + 1 }, (_, i) => at(n.namedChild(i))),
    named: n.namedChildren.map(at),
    children: n.children.map(describeTree),
  }
}

describe('nodes that remember their type and children (#2507)', () => {
  it.each(Object.keys(SOURCES))('say the same as the library: %s', (name) => {
    const plain = describeTree(rootOf(name))
    installNodeMemo()
    const root = rootOf(name)
    expect(describeTree(root)).toEqual(plain)
    // And again, now that every node has been read.
    expect(describeTree(root)).toEqual(plain)
  })

  it('read each child list and type from native code once', () => {
    const reads: string[] = []
    for (const k of ['type', 'children', 'namedChildren'] as const) {
      const get = library[k]!.get!
      Object.defineProperty(proto, k, { configurable: true, get() { reads.push(k); return get.call(this) } })
    }
    installNodeMemo()
    const root = rootOf('javascript')
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < root.namedChildCount; i++) expect(root.namedChild(i)!.type).toBeTruthy()
      for (let i = 0; i < root.childCount; i++) expect(root.child(i)).not.toBeNull()
      expect(root.namedChildren).toHaveLength(root.namedChildCount)
    }
    expect(reads.filter((k) => k === 'namedChildren')).toHaveLength(1)
    expect(reads.filter((k) => k === 'children')).toHaveLength(1)
    expect(reads.filter((k) => k === 'type')).toHaveLength(root.namedChildCount)
  })

  it('hand out a new list each time, so one walk changing its list leaves the next alone', () => {
    installNodeMemo()
    const root = rootOf('javascript')
    const before = root.namedChildren.map((n) => n.startIndex)
    root.namedChildren.reverse()
    root.namedChildren.length = 0
    root.children.pop()
    expect(root.namedChildren.map((n) => n.startIndex)).toEqual(before)
    expect(root.namedChildCount).toBe(before.length)
    expect(root.children).toHaveLength(root.childCount)
  })

  it('installing twice changes nothing more, and the first undo puts the library back', () => {
    const undo = installNodeMemo()
    const installed = NAMES.map((k) => Object.getOwnPropertyDescriptor(proto, k))
    const second = installNodeMemo()
    expect(NAMES.map((k) => Object.getOwnPropertyDescriptor(proto, k))).toEqual(installed)
    second()
    expect(NAMES.map((k) => Object.getOwnPropertyDescriptor(proto, k))).toEqual(installed)
    undo()
    expect(NAMES.map((k) => Object.getOwnPropertyDescriptor(proto, k))).toEqual(NAMES.map((k) => library[k]))
  })

  it('leaves a library of another shape alone', () => {
    Object.defineProperty(proto, 'namedChild', { configurable: true, value: undefined })
    const before = Object.getOwnPropertyDescriptor(proto, 'type')
    installNodeMemo()
    expect(Object.getOwnPropertyDescriptor(proto, 'type')).toEqual(before)
  })

  it('give the same graph', async () => {
    const { extractFromDirectory } = await import('../src/extract.js')
    const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../demo')
    const extract = async () => {
      const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
      await extractFromDirectory(graph, demo, { announce: false })
      return JSON.stringify(graph.export())
    }
    // Loading the extractor turned it on.
    expect(Object.getOwnPropertyDescriptor(proto, 'type')).not.toEqual(library.type)
    const remembered = await extract()
    asShipped()
    expect(remembered).toBe(await extract())
    expect(JSON.parse(remembered).nodes.length).toBeGreaterThan(5)
  }, 60_000)
})
