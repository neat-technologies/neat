// The one place packages/core reads YAML. It refuses a text nested more than MAX_PARSE_DEPTH levels deep
// and hands every other text to the `yaml` package unchanged.
// safe-parse.test.ts keeps every other source file from importing `yaml` directly.
//
// A refused text is never returned as an empty one: every reader throws TextLimitError, and callers
// report the file.

import { Lexer, Parser, parse, parseAllDocuments, parseDocument, type Document } from 'yaml'

export { isAlias, isMap, isScalar, isSeq, LineCounter, Document } from 'yaml'
export type { Node, Pair, YAMLMap } from 'yaml'

/** Nodes open at once: each map, list and unfinished value inside the one before it. */
export const MAX_PARSE_DEPTH = 100

/** A text nested past the limit, so it was not parsed. */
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

/** Run `read`, naming `file` on a TextLimitError it throws. */
export function readingFile<T>(file: string, read: () => T): T {
  try {
    return read()
  } catch (err) {
    if (err instanceof TextLimitError) err.file ??= file
    throw err
  }
}

/** `yaml`'s `parse`, within the limit. */
export function parseYaml(text: string, opts?: Parameters<typeof parse>[2]): unknown {
  checkYamlDepth(text)
  return parse(text, opts)
}

/** `yaml`'s `parseAllDocuments`, within the limit. */
export function parseAllYamlDocuments(text: string, opts?: Parameters<typeof parseAllDocuments>[1]): ReturnType<typeof parseAllDocuments> {
  checkYamlDepth(text)
  return parseAllDocuments(text, opts)
}

/** `yaml`'s `parseDocument`, within the limit. */
export function parseYamlDocument(text: string, opts?: Parameters<typeof parseDocument>[1]): Document.Parsed {
  checkYamlDepth(text)
  return parseDocument(text, opts)
}
