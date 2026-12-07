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

const FUNCTION_NODES = new Set(['function_declaration', 'method_declaration', 'func_literal'])
const DECLARING = new Set(['parameter_declaration', 'variadic_parameter_declaration', 'var_spec', 'const_spec', 'short_var_declaration', 'range_clause', 'type_switch_statement'])

// Whether `name` is declared inside a function: a parameter, the receiver, or a local.
function declaresName(fn: Parser.SyntaxNode, name: string): boolean {
  for (const d of fn.descendantsOfType([...DECLARING])) {
    const holder =
      d.type === 'short_var_declaration' || d.type === 'range_clause'
        ? d.childForFieldName('left')
        : d.type === 'type_switch_statement'
          ? d.childForFieldName('alias')
          : null
    const ids = holder
      ? (holder.type === 'expression_list' ? holder.namedChildren : [holder]).filter((x) => x.type === 'identifier')
      : d.childrenForFieldName('name').filter((x) => x.type === 'identifier')
    if (ids.some((id) => id.text === name)) return true
  }
  return false
}

// The #1798 rule: inside any function that declares the name, the name is that local,
// not the import, so a call on it is never rewritten.
function shadowed(node: Parser.SyntaxNode, name: string): boolean {
  for (let n: Parser.SyntaxNode | null = node.parent; n; n = n.parent) {
    if (FUNCTION_NODES.has(n.type) && declaresName(n, name)) return true
  }
  return false
}

/**
 * Plan and apply the otelhttp/otelsql wrapping for one Go file. node-tree-sitter's
 * offsets index the JS string (UTF-16 units), so the splices run on the string.
 */
export function wrapGoSource(source: string): GoWrapResult {
  const tree = goParser().parse(source)
  const root = tree.rootNode
  const specs = importSpecs(root)
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const httpName = specs.find((s) => s.path === 'net/http')?.binding ?? null
  const sqlSpec = specs.find((s) => s.path === 'database/sql')
  const sqlName = sqlSpec?.binding ?? null
  // An existing import of either wrapper is used under the name the file gave it. A
  // blank or dot import of one names nothing to call it by, so that file is left
  // alone for that wrapper rather than given a reference that doesn't compile.
  const httpSpec = specs.find((s) => s.path === OTELHTTP_IMPORT)
  const sqlWrapSpec = specs.find((s) => s.path === OTELSQL_IMPORT)
  const wrapHttp = httpSpec ? httpSpec.binding : 'otelhttp'
  const wrapSql = sqlWrapSpec ? sqlWrapSpec.binding : 'otelsql'
  const splices: Splice[] = []
  const edits: GoWrapEdit[] = []
  let usesHttpWrap = false
  let usesSqlWrap = false
  let sqlOpensReplaced = 0
  const lineOf = (n: Parser.SyntaxNode) => n.startPosition.row + 1
  const oneLine = (t: string) => t.replace(/\s+/g, ' ')

  // `context` is the expression the plan shows: the whole call, or the `Handler:` field.
  const wrapHandler = (handler: Parser.SyntaxNode, context: Parser.SyntaxNode) => {
    if (handler.text.startsWith(`${wrapHttp}.NewHandler(`)) return
    const inner = handler.type === 'nil' ? `${httpName}.DefaultServeMux` : handler.text
    const text = `${wrapHttp}.NewHandler(${inner}, "${OPERATION}")`
    splices.push({ start: handler.startIndex, end: handler.endIndex, text })
    const before = context.text
    const after = before.slice(0, handler.startIndex - context.startIndex) + text + before.slice(handler.endIndex - context.startIndex)
    edits.push({ line: lineOf(context), before: oneLine(before), after: oneLine(after) })
    usesHttpWrap = true
  }

  if (httpName && wrapHttp) {
    for (const call of root.descendantsOfType('call_expression')) {
      const fn = call.childForFieldName('function')
      const args = call.childForFieldName('arguments')?.namedChildren ?? []
      if (shadowed(call, httpName)) continue
      if (isSelector(fn, httpName, ['ListenAndServe']) && args.length === 2) wrapHandler(args[1]!, call)
      else if (isSelector(fn, httpName, ['ListenAndServeTLS']) && args.length === 4) wrapHandler(args[3]!, call)
    }
    for (const lit of root.descendantsOfType('composite_literal')) {
      const type = lit.childForFieldName('type')
      if (type?.type !== 'qualified_type' || type.text !== `${httpName}.Server` || shadowed(lit, httpName)) continue
      const body = lit.childForFieldName('body')
      for (const kv of body?.namedChildren.filter((n) => n.type === 'keyed_element') ?? []) {
        const [key, value] = kv.namedChildren
        const keyText = key?.type === 'literal_element' ? key.namedChildren[0]?.text : key?.text
        const val = value?.type === 'literal_element' ? value.namedChildren[0] : value
        if (keyText === 'Handler' && val) wrapHandler(val, kv)
      }
    }
  }

  if (sqlName && wrapSql) {
    for (const call of root.descendantsOfType('call_expression')) {
      const fn = call.childForFieldName('function')
      if (!isSelector(fn, sqlName, ['Open']) || shadowed(call, sqlName)) continue
      const replacement = `${wrapSql}.Open`
      splices.push({ start: fn!.startIndex, end: fn!.endIndex, text: replacement })
      edits.push({ line: lineOf(call), before: oneLine(call.text), after: oneLine(replacement + call.text.slice(fn!.text.length)) })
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
      edits.push({ line: lineOf(decl), before: oneLine(sqlSpec.node.text), after: '(import removed: its only use was the Open above)' })
    }
  }
  const have = new Set(specs.map((s) => s.path))
  const add = [usesHttpWrap && !have.has(OTELHTTP_IMPORT) ? OTELHTTP_IMPORT : null, usesSqlWrap && !have.has(OTELSQL_IMPORT) ? OTELSQL_IMPORT : null].filter(
    (p): p is string => p !== null,
  )
  if (add.length > 0) {
    const imports = root.namedChildren.filter((n) => n.type === 'import_declaration')
    const anchor = imports.at(-1) ?? root.namedChildren.find((n) => n.type === 'package_clause')!
    splices.push({ start: anchor.endIndex, end: anchor.endIndex, text: add.map((p) => `${eol}import "${p}"`).join('') })
    for (const p of add) edits.push({ line: lineOf(anchor) + 1, before: '(no import)', after: `import "${p}"` })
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
