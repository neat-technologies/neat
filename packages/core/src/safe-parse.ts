// The one place packages/core reads YAML. It refuses a text nested more than MAX_PARSE_DEPTH levels deep,
// or whose aliases, merge keys or maps used as keys repeat more than MAX_REPEATED_NODES nodes, and hands
// every other text to the `yaml` package.
// safe-parse.test.ts keeps every other source file from importing `yaml` directly.
//
// A refused text is never returned as an empty one: every reader throws TextLimitError, and callers
// report the file.

import { isAlias, isMap, isPair, isScalar, isSeq, Lexer, Parser, parseAllDocuments, parseDocument, visit, type Document, type Node, type parse } from 'yaml'

export { isAlias, isMap, isScalar, isSeq, LineCounter, Document } from 'yaml'
export type { Node, Pair, YAMLMap } from 'yaml'

/** Nodes open at once: each map, list and unfinished value inside the one before it. */
export const MAX_PARSE_DEPTH = 100

/** Repeated nodes counted for one text, over its aliases, merge keys and maps used as keys. The limit bounds the work of reading it. */
export const MAX_REPEATED_NODES = 1_000_000

/** A text past a limit, so nothing in it was used. */
export class TextLimitError extends Error {
  /** The file it came from, where the reader knows it. */
  file?: string

  constructor(what: string) {
    super(`not read: ${what}`)
    this.name = 'TextLimitError'
  }
}

/**
 * Throw when a YAML text is nested past the limit. It runs the package's own lexer and parser one token
 * at a time and looks at the parser's stack after each, so the depth is the depth the full parse would
 * build, malformed text included, and it stops at the first token past the limit. Text inside a scalar
 * or a comment is one token and adds no depth.
 */
export function checkYamlDepth(text: string): void {
  const parser = new Parser()
  // The nodes being built, outermost first. Public in the package's types but not in its docs, so
  // package.json pins the exact version and safe-parse.test.ts pins what it holds.
  const stack = parser.stack
  for (const token of new Lexer().lex(text)) {
    const out = parser.next(token)
    while (!out.next().done);
    if (stack.length > MAX_PARSE_DEPTH) throw new TextLimitError(`nested more than ${MAX_PARSE_DEPTH} levels deep`)
  }
}

/**
 * How many nodes a document repeats through its aliases, merge keys and maps used as keys, counted in one
 * walk before it is converted. It also tells each alias which node it names.
 */
export function repeatedNodes(doc: Document): number {
  const on = doc.schema?.tags.some((t) => t.tag === 'tag:yaml.org,2002:merge' && t.default) ?? false
  // `<<` without quotes where the document's schema has merge keys, or any key tagged `!!merge`.
  const merges = (key: unknown): boolean => isScalar(key) && ('addToJSMap' in key || (on && key.value === '<<' && key.type === 'PLAIN'))
  let merging = false
  let allAnchored = 0
  visit(doc, {
    Pair: (_, pair) => void (merging ||= merges(pair.key)),
    Value: (_, node) => void (node.anchor && allAnchored++),
  })
  const anchors = new Map<string, Node>()
  const sizes = new Map<Node, number>()
  const empty = new Set<Node>()
  let anchored = 0
  let values = 0
  let nodes = 0
  // For each list holding aliases to a map or list around it, what they name and how often.
  const around = new Map<Node, Map<Node, number>>()
  // How often a map or list is named from inside itself.
  const own = new Map<Node, number>()
  // `merged` is whether the node is what a merge key merges.
  const visits = (node: unknown, merged = false): number => {
    if (isPair(node)) {
      const before = nodes
      const key = node.key as Node | null
      let sum = visits(key)
      // A key that is not a plain value counts its nodes, its text and the anchors.
      if (isScalar(key) ? key.value instanceof Object : key) sum += nodes - before + textLength(key) / 20 + (merging ? allAnchored : anchored) / 50
      return sum + visits(node.value, merges(key))
    }
    nodes++
    if (isAlias(node)) {
      const source = anchors.get(node.source)
      Object.defineProperty(node, 'resolve', { value: () => source, configurable: true })
      if (source && !sizes.has(source)) own.set(source, (own.get(source) ?? 0) + 1)
      if (!source || !(merging || empty.has(source))) return 1
      // An alias to a map around it is one reference. A map that merges itself is over the limit.
      if (!merged) return 1 + (sizes.get(source) ?? 0)
      let sum = 1 + (sizes.get(source) ?? Infinity)
      for (const [outer, times] of around.get(source) ?? []) sum += times * (sizes.get(outer) ?? Infinity)
      return sum
    }
    if (isScalar(node)) values++
    else if (!isMap(node) && !isSeq(node)) return 1
    if (node.anchor) {
      anchors.set(node.anchor, node)
      anchored++
    }
    const before = values
    const start = nodes
    let sum = 1
    if (!isScalar(node)) {
      for (const item of node.items) {
        sum += visits(item, merged)
        const source = isAlias(item) && anchors.get(item.source)
        if (source && !sizes.has(source)) {
          const outers = around.get(node) ?? new Map<Node, number>()
          around.set(node, outers.set(source, (outers.get(source) ?? 0) + 1))
        }
      }
    }
    if (node.anchor) {
      const size = nodes - start + 1
      if (values === before && !isScalar(node)) {
        empty.add(node)
        sum += (own.get(node) ?? 0) * size
      }
      // Without merge keys an alias inside it counts as one node.
      sizes.set(node, merging ? sum : size)
    }
    return sum
  }
  return visits(doc.contents) - nodes
}

const textLength = (node: Node | null): number => (node?.range ? node.range[1] - node.range[0] : 0)

function withinRepeats<T extends Document.Parsed>(docs: T[]): T[] {
  if (docs.reduce((sum, doc) => sum + repeatedNodes(doc), 0) > MAX_REPEATED_NODES) {
    throw new TextLimitError(`its aliases, merge keys or maps used as keys repeat more than ${MAX_REPEATED_NODES} nodes`)
  }
  return docs
}

/** Run `read`, naming `file` on a TextLimitError it throws. */
export function readingFile<T>(file: string, read: () => T): T {
  try {
    return read()
  } catch (err) {
    if (err instanceof TextLimitError) err.file ??= file
    throw err
  }
}

/** `yaml`'s `parse`, within the limits. */
export function parseYaml(text: string, opts?: Parameters<typeof parse>[2]): unknown {
  const doc = parseYamlDocument(text, opts)
  if (doc.options.logLevel !== 'silent') {
    for (const warning of doc.warnings) process.emitWarning(warning)
    if (doc.errors.length > 0) throw doc.errors[0]!
  }
  return doc.toJS(opts) as unknown
}

/** `yaml`'s `parseAllDocuments`, within the limits. */
export function parseAllYamlDocuments(text: string, opts?: Parameters<typeof parseAllDocuments>[1]): ReturnType<typeof parseAllDocuments> {
  checkYamlDepth(text)
  const docs = parseAllDocuments(text, opts)
  withinRepeats(docs as Document.Parsed[])
  return docs
}

/** `yaml`'s `parseDocument`, within the limits. */
export function parseYamlDocument(text: string, opts?: Parameters<typeof parseDocument>[1]): Document.Parsed {
  checkYamlDepth(text)
  return withinRepeats([parseDocument(text, opts)])[0]!
}
