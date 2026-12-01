import Parser from 'tree-sitter'
import Go from 'tree-sitter-go'

// Small tree-sitter-go helpers the Go call recognizers share (#1828).

const PARSE_CHUNK = 16384

export function makeGoParser(): Parser {
  const p = new Parser()
  p.setLanguage(Go)
  return p
}

export function parseGo(parser: Parser, source: string): Parser.Tree {
  return parser.parse((index: number) =>
    index >= source.length ? '' : source.slice(index, index + PARSE_CHUNK),
  )
}

export function walkGo(node: Parser.SyntaxNode, visit: (node: Parser.SyntaxNode) => void): void {
  visit(node)
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) walkGo(child, visit)
  }
}

// The value of a Go string literal, delimiters stripped. Both the double-quoted and the
// back-quoted form carry their delimiters in `.text`. null for anything else.
export function goStringValue(node: Parser.SyntaxNode | null | undefined): string | null {
  if (node?.type === 'interpreted_string_literal' || node?.type === 'raw_string_literal') {
    const t = node.text
    return t.length >= 2 ? t.slice(1, -1) : ''
  }
  return null
}

/**
 * The name a file refers to a package by, when it imports it: the alias if the import has one,
 * else `defaultName`. null when the file does not import it, or imports it only for side
 * effects (`_`) or into the file scope (`.`), where no qualified call names it.
 * `matches` decides which import paths count.
 */
export function goImportName(
  root: Parser.SyntaxNode,
  matches: (importPath: string) => boolean,
  defaultName: string,
): string | null {
  let found: string | null = null
  walkGo(root, (node) => {
    if (found !== null || node.type !== 'import_spec') return
    const importPath = goStringValue(node.childForFieldName('path'))
    if (importPath === null || !matches(importPath)) return
    const alias = node.childForFieldName('name')?.text
    if (alias === '_' || alias === '.') return
    found = alias ?? defaultName
  })
  return found
}

// `pkg.Name` as a selector expression: returns Name when the operand is the identifier `pkg`.
export function goQualifiedName(node: Parser.SyntaxNode | null | undefined, pkg: string): string | null {
  if (node?.type !== 'selector_expression') return null
  const operand = node.childForFieldName('operand')
  if (operand?.type !== 'identifier' || operand.text !== pkg) return null
  return node.childForFieldName('field')?.text ?? null
}

// Whether a type node is `pkg.Name` or `*pkg.Name`.
export function goIsQualifiedType(node: Parser.SyntaxNode | null | undefined, pkg: string, name: string): boolean {
  let type = node
  if (type?.type === 'pointer_type') type = type.namedChild(0)
  if (type?.type !== 'qualified_type') return false
  return type.childForFieldName('package')?.text === pkg && type.childForFieldName('name')?.text === name
}

// The single expression a `:=`, `var x =` or `const x =` binds to one name, as [name, value].
// null for a multi-name binding, which is read by the caller when it needs it.
export function goSingleBinding(node: Parser.SyntaxNode): [string, Parser.SyntaxNode] | null {
  if (node.type === 'short_var_declaration') {
    const left = node.childForFieldName('left')
    const right = node.childForFieldName('right')
    if (left?.namedChildCount !== 1 || right?.namedChildCount !== 1) return null
    const name = left.namedChild(0)
    const value = right.namedChild(0)
    return name?.type === 'identifier' && value ? [name.text, value] : null
  }
  if (node.type === 'var_spec' || node.type === 'const_spec') {
    const names = node.childrenForFieldName('name')
    const value = node.childForFieldName('value')
    if (names.length !== 1 || !value) return null
    const expr = value.type === 'expression_list' ? (value.namedChildCount === 1 ? value.namedChild(0) : null) : value
    return expr ? [names[0]!.text, expr] : null
  }
  return null
}
