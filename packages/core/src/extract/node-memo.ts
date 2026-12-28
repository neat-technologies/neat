import Parser from 'tree-sitter'

// In node-tree-sitter, `node.type`, `node.namedChildCount` and `node.namedChild(i)` each call into native code. The
// extractors walk trees with loops over exactly those, and most files are walked by several of them. A parsed node's
// type and children never change, so here each node keeps them after the first read (#2507).
//
// What a caller sees is what the library gives: `children` and `namedChildren` are a new array each time, and an
// index past the end is null. What a node keeps goes when the node does; there is no table of nodes.

type Node = Parser.SyntaxNode
type Remembering = Node & { [TYPE]?: string; [ALL]?: readonly Node[]; [NAMED]?: readonly Node[] }

const TYPE = Symbol('neat.type')
const ALL = Symbol('neat.children')
const NAMED = Symbol('neat.namedChildren')
/** Shared by every copy of this module in the process, so a second copy (ESM beside CJS) doesn't wrap the first's. */
const INSTALLED = Symbol.for('neat.is/node-memo')

const GETTERS = ['type', 'children', 'namedChildren', 'childCount', 'namedChildCount'] as const
const METHODS = ['child', 'namedChild'] as const

/**
 * Make syntax nodes remember their type and children, for the whole process. Answers a function that puts the
 * library's own back. Does nothing when it is already done, or when the library isn't shaped as expected.
 */
export function installNodeMemo(): () => void {
  const proto = (Parser as unknown as { SyntaxNode?: { prototype: object } }).SyntaxNode?.prototype
  if (!proto || Object.hasOwn(proto, INSTALLED)) return () => {}
  const own = Object.getOwnPropertyDescriptors(proto) as Record<string, PropertyDescriptor | undefined>
  if (GETTERS.some((k) => !own[k]?.get || !own[k]?.configurable) || METHODS.some((k) => typeof own[k]?.value !== 'function' || !own[k]?.configurable)) {
    return () => {}
  }

  const readType = own.type!.get as (this: Node) => string
  const readAll = own.children!.get as (this: Node) => Node[]
  const readNamed = own.namedChildren!.get as (this: Node) => Node[]
  const all = (n: Remembering): readonly Node[] => (n[ALL] ??= readAll.call(n))
  const named = (n: Remembering): readonly Node[] => (n[NAMED] ??= readNamed.call(n))

  const getter = (get: (this: Remembering) => unknown): PropertyDescriptor => ({ configurable: true, get })
  const method = (value: (this: Remembering, index: number) => Node | null): PropertyDescriptor => ({ configurable: true, writable: true, value })
  Object.defineProperties(proto, {
    type: getter(function () { return (this[TYPE] ??= readType.call(this)) }),
    children: getter(function () { return all(this).slice() }),
    namedChildren: getter(function () { return named(this).slice() }),
    childCount: getter(function () { return all(this).length }),
    namedChildCount: getter(function () { return named(this).length }),
    child: method(function (index) { return all(this)[index] ?? null }),
    namedChild: method(function (index) { return named(this)[index] ?? null }),
    [INSTALLED]: { configurable: true, value: true },
  })

  return () => {
    for (const k of [...GETTERS, ...METHODS]) Object.defineProperty(proto, k, own[k]!)
    delete (proto as Record<symbol, unknown>)[INSTALLED]
  }
}
