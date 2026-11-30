import Parser from 'tree-sitter'
import Go from 'tree-sitter-go'

// The `--source-edit` wrapping for Go (ADR-290 decision 2): net/http servers get an
// otelhttp handler and database/sql opens go through otelsql, edited in the user's
// own source. Only used under an explicit `--source-edit`. Every edit is found on the
// parse tree, never by text search, so a comment or a string that looks like a call
// is never touched. Rewriting is idempotent: a wrapped handler or an otelsql.Open is
// not matched again.

export const OTELHTTP_IMPORT = 'go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp'
export const OTELSQL_IMPORT = 'github.com/XSAM/otelsql'
const OPERATION = 'http.server'

export interface GoWrapEdit {
  // 1-based line of the call or field, for the plan output.
  line: number
  before: string
  after: string
}

export interface GoWrapResult {
  edits: GoWrapEdit[]
  // The rewritten source, or null when nothing changes.
  source: string | null
}

let parser: Parser | null = null
function goParser(): Parser {
  if (!parser) {
    parser = new Parser()
    parser.setLanguage(Go)
  }
  return parser
}

interface Splice {
  start: number
  end: number
  text: string
}

interface ImportSpec {
  path: string
  // The name the file refers to the package by, or null for `_` and `.` imports.
  binding: string | null
  node: Parser.SyntaxNode
}

function importSpecs(root: Parser.SyntaxNode): ImportSpec[] {
  const out: ImportSpec[] = []
  for (const decl of root.namedChildren.filter((n) => n.type === 'import_declaration')) {
    for (const spec of decl.descendantsOfType('import_spec')) {
      const pathNode = spec.childForFieldName('path')
      if (!pathNode) continue
      const importPath = pathNode.text.slice(1, -1)
      const nameNode = spec.childForFieldName('name')
      const defaultName = importPath.split('/').pop()!
      const binding = nameNode ? (nameNode.text === '_' || nameNode.text === '.' ? null : nameNode.text) : defaultName
      out.push({ path: importPath, binding, node: spec })
    }
  }
  return out
}

function isSelector(node: Parser.SyntaxNode | null, operand: string, fields: readonly string[]): boolean {
  if (!node || node.type !== 'selector_expression') return false
  const op = node.childForFieldName('operand')
  const field = node.childForFieldName('field')
  return op?.type === 'identifier' && op.text === operand && !!field && fields.includes(field.text)
}

function alreadyWrapped(text: string): boolean {
  return /^otelhttp\.NewHandler\(/.test(text)
}

/**
 * Plan and apply the otelhttp/otelsql wrapping for one Go file. node-tree-sitter's
 * offsets index the JS string (UTF-16 units), so the splices run on the string.
 */
export function wrapGoSource(source: string): GoWrapResult {
  const tree = goParser().parse(source)
  const root = tree.rootNode
  const specs = importSpecs(root)
  const httpName = specs.find((s) => s.path === 'net/http')?.binding ?? null
  const sqlSpec = specs.find((s) => s.path === 'database/sql')
  const sqlName = sqlSpec?.binding ?? null
  const splices: Splice[] = []
  const edits: GoWrapEdit[] = []
  let usesHttpWrap = false
  let usesSqlWrap = false
  let sqlOpensReplaced = 0

  const wrapHandler = (handler: Parser.SyntaxNode) => {
    if (alreadyWrapped(handler.text)) return
    const inner = handler.type === 'nil' ? `${httpName}.DefaultServeMux` : handler.text
    const text = `otelhttp.NewHandler(${inner}, "${OPERATION}")`
    splices.push({ start: handler.startIndex, end: handler.endIndex, text })
    edits.push({ line: handler.startPosition.row + 1, before: handler.text, after: text })
    usesHttpWrap = true
  }

  if (httpName) {
    for (const call of root.descendantsOfType('call_expression')) {
      const fn = call.childForFieldName('function')
      const args = call.childForFieldName('arguments')?.namedChildren ?? []
      if (isSelector(fn, httpName, ['ListenAndServe']) && args.length === 2) wrapHandler(args[1]!)
      else if (isSelector(fn, httpName, ['ListenAndServeTLS']) && args.length === 4) wrapHandler(args[3]!)
    }
    for (const lit of root.descendantsOfType('composite_literal')) {
      const type = lit.childForFieldName('type')
      if (type?.type !== 'qualified_type' || type.text !== `${httpName}.Server`) continue
      const body = lit.childForFieldName('body')
      for (const kv of body?.namedChildren.filter((n) => n.type === 'keyed_element') ?? []) {
        const [key, value] = kv.namedChildren
        const keyText = key?.type === 'literal_element' ? key.namedChildren[0]?.text : key?.text
        const val = value?.type === 'literal_element' ? value.namedChildren[0] : value
        if (keyText === 'Handler' && val) wrapHandler(val)
      }
    }
  }

  if (sqlName) {
    for (const call of root.descendantsOfType('call_expression')) {
      const fn = call.childForFieldName('function')
      if (!isSelector(fn, sqlName, ['Open'])) continue
      splices.push({ start: fn!.startIndex, end: fn!.endIndex, text: 'otelsql.Open' })
      edits.push({ line: fn!.startPosition.row + 1, before: call.text, after: call.text.replace(fn!.text, 'otelsql.Open') })
      usesSqlWrap = true
      sqlOpensReplaced++
    }
  }

  if (splices.length === 0) return { edits: [], source: null }

  // Imports. A file whose only use of database/sql was the replaced Open would no
  // longer compile with the import left in, so it goes.
  if (usesSqlWrap && sqlSpec && sqlName) {
    const remaining = root
      .descendantsOfType('selector_expression')
      .filter((s) => s.childForFieldName('operand')?.text === sqlName).length
    const qualified = root.descendantsOfType('qualified_type').filter((q) => q.childForFieldName('package')?.text === sqlName).length
    if (remaining + qualified - sqlOpensReplaced === 0) {
      const decl = sqlSpec.node.parent?.type === 'import_spec_list' ? sqlSpec.node : sqlSpec.node.parent!
      splices.push({ start: decl.startIndex, end: decl.endIndex, text: '' })
    }
  }
  const have = new Set(specs.map((s) => s.path))
  const add = [usesHttpWrap && !have.has(OTELHTTP_IMPORT) ? OTELHTTP_IMPORT : null, usesSqlWrap && !have.has(OTELSQL_IMPORT) ? OTELSQL_IMPORT : null].filter(
    (p): p is string => p !== null,
  )
  if (add.length > 0) {
    const imports = root.namedChildren.filter((n) => n.type === 'import_declaration')
    const anchor = imports.at(-1) ?? root.namedChildren.find((n) => n.type === 'package_clause')!
    splices.push({ start: anchor.endIndex, end: anchor.endIndex, text: add.map((p) => `\nimport "${p}"`).join('') })
  }

  let out = ''
  let cursor = 0
  for (const sp of splices.sort((a, b) => a.start - b.start || a.end - b.end)) {
    out += source.slice(cursor, sp.start) + sp.text
    cursor = sp.end
  }
  out += source.slice(cursor)
  return { edits, source: out }
}
