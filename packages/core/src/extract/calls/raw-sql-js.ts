import path from 'node:path'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import { infraId } from '@neat.is/types'
import { sqlClientOf, type SqlClient } from '../../compat.js'
import { namesInSqlStatement, tableFromSqlStatement } from '../../identity/sql-table.js'
import { GRAMMAR_BY_EXT, parseSource } from '../symbols.js'
import { collectJsImports, resolveJsImport, type RawImport, type TsPathConfig } from '../imports.js'
import { isTestOrFixturePath } from '../shared.js'
import { snippet, toPosix, type ExternalEndpoint, type SourceFile } from './shared.js'

// JS/TS raw-SQL data-axis recognizer (#1432, #2684): the JavaScript sibling of the
// Go `database/sql` reader (calls/go.ts, ADR-184). The JS ORM readers cover knex /
// sequelize / prisma / drizzle / typeorm; this reads the table (and the touched
// columns) off a literal statement handed to a plain driver, and mints the same
// `infra:sql-table:<name>` node every ORM reader and the OBSERVED ingest produce.
// Which packages are such drivers is data, `sqlClients` in compat.json.
//
//   const mysql = require('mysql')
//   conn.query("SELECT * FROM office", cb)                         // inline literal
//   const sql = "SELECT * FROM office " + where_sql; conn.query(sql, cb)   // var + head
//   conn.execute("INSERT INTO office (name) VALUES (?)", [n])      // mysql2
//
// THE POINT is fusion, not a static table list. The OBSERVED ingest recovers the
// table by running `tableFromSqlStatement` on a span's `db.statement` (there is no
// dedicated table attribute — ADR-152), so this recognizer runs the EXACT SAME
// shared helper on the SAME SQL text and the extracted table is byte-identical to
// the observed one — the two fuse on `infraId('sql-table', <name>)` rather than
// twinning. It lives in identity/sql-table.ts, its one home, and never a second SQL parser here, since
// divergence from the ingest parse is the one way this breaks.
//
// Statement shape (#1432 ruling a): a statement whose literal HEAD parses to
// `SELECT … FROM <t>` / `INSERT INTO <t>` / `UPDATE <t>` / `DELETE FROM <t>` is
// claimed with the table from the head; a runtime tail (`"… FROM office " + where`)
// does not block it. A `CREATE TABLE` has no FROM/INTO/UPDATE keyword, so
// `tableFromSqlStatement` returns null and it is left unclaimed — the honest,
// conservative default, never guessed.
//
// Variable resolution (#1432): the statement is usually built into a local variable
// first (`const sql = …; conn.query(sql, cb)`), so a `.query`/`.execute` whose first
// argument is an identifier is resolved to its SAME-FILE, ENCLOSING-FUNCTION,
// NEAREST-PRECEDING assignment, and only when that value is a string literal or a
// literal-headed concatenation. An identifier reassigned in between (the nearest
// assignment is then the non-literal one), a function parameter, or an argument with
// no literal head stays unclaimed. This is the same literal inlining the URL-helper
// recognizer (#1426) does for one-return helpers — precedent, not a new shape.
//
// Import gate (mirrors calls/go.ts' driver gate): recognized only in a file that
// imports such a driver, or that imports a module of its service that does (the
// client made once in `lib/db`, `rawSqlJsCrossFileEndpoints` below). Without it a
// `.query(...)` / `.execute(...)` on any object, an HTTP client or an ORM, could mint
// a phantom table from any string that happens to parse as SQL. The SQL-parse gate
// (`tableFromSqlStatement` returning a table) is the second filter, so a non-SQL
// `.execute("...")` in a driver-importing file still claims nothing.

const IMPORT_SPECIFIER_RE = /(?:\bfrom\s*|\brequire\(\s*|\bimport\s*\(?\s*)['"`]([^'"`\n]+)['"`]/g

/** What the SQL clients this source imports accept, together. */
export function sqlClientIn(content: string): SqlClient | undefined {
  const found = [...content.matchAll(IMPORT_SPECIFIER_RE)].flatMap((m) => sqlClientOf(m[1]!) ?? [])
  if (found.length === 0) return undefined
  return {
    methods: found.flatMap((c) => c.methods),
    callbacks: found.flatMap((c) => c.callbacks ?? []),
    checkouts: found.flatMap((c) => c.checkouts ?? []),
    tag: found.some((c) => c.tag),
  }
}

// A tag and a call on an imported name say less about what they take, so there the
// text has to start as a statement.
const STATEMENT_RE = /^\s*(?:select|insert|update|delete|with)\b/i

const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])

// Nodes that open a new function scope — the boundary variable resolution does not
// cross (a `.query(sql)` resolves `sql` only within its own enclosing function).
const FUNCTION_NODE_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'generator_function',
  'generator_function_declaration',
])

function parserForExt(ext: string): Parser {
  const p = new Parser()
  p.setLanguage(GRAMMAR_BY_EXT[ext] ?? JavaScript)
  return p
}

function namedChildren(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = []
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i)
    if (c) out.push(c)
  }
  return out
}

// The full literal value of a plain `string` node (quotes stripped); null for a
// template / any non-string node. An empty `''` has no `string_fragment` child.
function stringLiteralValue(node: Parser.SyntaxNode | null): string | null {
  if (!node || node.type !== 'string') return null
  for (const c of namedChildren(node)) {
    if (c.type === 'string_fragment') return c.text
  }
  return ''
}

// The value of an expression that is ENTIRELY string-literal — a `string`, a
// template with no `${}`, or a `+` concatenation of such — else null.
function pureLiteral(node: Parser.SyntaxNode | null): string | null {
  if (!node) return null
  if (node.type === 'string') return stringLiteralValue(node)
  if (node.type === 'template_string') {
    let v = ''
    for (const c of namedChildren(node)) {
      if (c.type === 'template_substitution') return null
      if (c.type === 'string_fragment') v += c.text
      else if (c.type === 'escape_sequence') return null
    }
    return v
  }
  if (node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+') {
    const l = pureLiteral(node.childForFieldName('left'))
    const r = pureLiteral(node.childForFieldName('right'))
    return l !== null && r !== null ? l + r : null
  }
  return null
}

// The leading literal portion of an expression (#1432 ruling a): the statement head
// even when a runtime tail follows. null when there is no literal head.
function literalHead(node: Parser.SyntaxNode | null): string | null {
  if (!node) return null
  const whole = pureLiteral(node)
  if (whole !== null) return whole
  if (node.type === 'template_string') {
    let head = ''
    let saw = false
    for (const c of namedChildren(node)) {
      if (c.type === 'template_substitution') break
      if (c.type === 'string_fragment') {
        head += c.text
        saw = true
      } else if (c.type === 'escape_sequence') break
    }
    return saw ? head : null
  }
  if (node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+') {
    const left = node.childForFieldName('left')
    const leftFull = pureLiteral(left)
    if (leftFull !== null) {
      const rightHead = literalHead(node.childForFieldName('right'))
      return rightHead !== null ? leftFull + rightHead : leftFull
    }
    return literalHead(left)
  }
  return null
}

function enclosingFunction(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let cur = node.parent
  while (cur) {
    if (FUNCTION_NODE_TYPES.has(cur.type)) return cur
    cur = cur.parent
  }
  return null
}

// The value node of the nearest preceding assignment to `name` within `scope`, not
// descending into nested function scopes. Handles both `var/let/const name = …`
// (`variable_declarator`) and `name = …` (`assignment_expression`).
export function nearestAssignmentValue(
  scope: Parser.SyntaxNode,
  name: string,
  beforeIndex: number,
): Parser.SyntaxNode | null {
  let best: { pos: number; value: Parser.SyntaxNode } | null = null
  const visit = (node: Parser.SyntaxNode): void => {
    for (const c of namedChildren(node)) {
      if (c.type === 'variable_declarator') {
        const nm = c.childForFieldName('name')
        const val = c.childForFieldName('value')
        if (nm?.type === 'identifier' && nm.text === name && val && c.startIndex < beforeIndex) {
          if (!best || c.startIndex > best.pos) best = { pos: c.startIndex, value: val }
        }
      } else if (c.type === 'assignment_expression') {
        const lhs = c.childForFieldName('left')
        const val = c.childForFieldName('right')
        if (lhs?.type === 'identifier' && lhs.text === name && val && c.startIndex < beforeIndex) {
          if (!best || c.startIndex > best.pos) best = { pos: c.startIndex, value: val }
        }
      }
      if (!FUNCTION_NODE_TYPES.has(c.type)) visit(c)
    }
  }
  visit(scope)
  // `best` is assigned inside visit's closure, which TypeScript's narrowing doesn't follow.
  const found = best as { pos: number; value: Parser.SyntaxNode } | null
  return found ? found.value : null
}

/** A statement's text, and whether it is all there: false when part of it is only known as it runs. */
interface Statement {
  text: string
  whole: boolean
}

// A tagged statement with a placeholder for each value, the text the client sends. A value made by the tag
// itself is a piece of SQL (`${sql`AND paid`}`, `${sql(columns)}`), except a list after IN or VALUES.
function taggedStatement(template: Parser.SyntaxNode, tag: string): Statement {
  let text = ''
  let values = 0
  let whole = true
  for (const c of namedChildren(template)) {
    if (c.type !== 'template_substitution') {
      text += c.text
      continue
    }
    const list = /\b(?:in|values)\s*$/i.test(text)
    for (const call of c.descendantsOfType('call_expression')) {
      const piece = call.childForFieldName('arguments')?.type === 'template_string'
      if (piece || (call.childForFieldName('function')?.text === tag && !list)) whole = false
    }
    text += `$${++values}`
  }
  return { text, whole }
}

// Whether an expression's text is all in the code. A string with an escape is read only up to it.
const isWhole = (node: Parser.SyntaxNode): boolean => pureLiteral(node) !== null && node.descendantsOfType('escape_sequence').length === 0

// Whether a variable gets its value in one place, so the assignment found is the statement that runs.
function setOnce(scope: Parser.SyntaxNode, name: string): boolean {
  const sets = scope.descendantsOfType(['variable_declarator', 'assignment_expression', 'augmented_assignment_expression']).filter((n) => {
    const to = n.type === 'variable_declarator' ? n.childForFieldName('name') : n.childForFieldName('left')
    return to?.text === name && (n.type !== 'variable_declarator' || n.childForFieldName('value') !== null)
  })
  return sets.length === 1
}

// The name a call starts from: `pool` in `pool.query`, `(await pool.connect()).query`.
export function rootName(node: Parser.SyntaxNode | null): string | undefined {
  for (let at = node; at; ) {
    if (at.type === 'identifier') return at.text
    at =
      at.type === 'member_expression' ? at.childForFieldName('object')
      : at.type === 'call_expression' ? at.childForFieldName('function')
      : at.type === 'await_expression' || at.type === 'parenthesized_expression' ? at.namedChild(0)
      : null
  }
  return undefined
}

// The statement a call hands the client, or null. `imported` holds the names a file
// imports from the module that makes the client; absent, the file imports it itself.
function statementOf(call: Parser.SyntaxNode, root: Parser.SyntaxNode, client: SqlClient, imported?: ReadonlySet<string>): Statement | null {
  // The grammar reads `await pool.query<Row>(…)` as a call of `await pool.query`.
  const callee = call.childForFieldName('function')
  const fn = callee?.type === 'await_expression' ? callee.namedChild(0) : callee
  const args = call.childForFieldName('arguments')
  if (!fn || !args) return null
  if (imported && !imported.has(rootName(fn) ?? '')) return null
  if (args.type === 'template_string') {
    const tagged = client.tag ? taggedStatement(args, fn.text) : null
    return tagged && STATEMENT_RE.test(tagged.text) ? tagged : null
  }
  const method = fn.type === 'member_expression' ? fn.childForFieldName('property')?.text : undefined
  const takesSql = method !== undefined ? client.methods.includes(method) : imported !== undefined && fn.type === 'identifier'
  const first = takesSql ? namedChildren(args)[0] : undefined
  if (!first) return null
  let head = literalHead(first)
  let whole = isWhole(first)
  if (head === null && first.type === 'identifier') {
    const scope = enclosingFunction(call) ?? root
    const val = nearestAssignmentValue(scope, first.text, call.startIndex)
    if (val) {
      head = literalHead(val)
      whole = isWhole(val) && setOnce(scope, first.text)
    }
  }
  return head === null || (imported && !STATEMENT_RE.test(head)) ? null : { text: head, whole }
}

export function endpointsIn(file: SourceFile, serviceDir: string, root: Parser.SyntaxNode, client: SqlClient, imported?: ReadonlySet<string>): ExternalEndpoint[] {
  const out: ExternalEndpoint[] = []
  const walk = (node: Parser.SyntaxNode): void => {
    const statement = node.type === 'call_expression' ? statementOf(node, root, client, imported) : null
    const table = statement !== null ? tableFromSqlStatement(statement.text) : null
    if (statement !== null && table) {
      const { names, perhaps, whole } = namesInSqlStatement(statement.text)
      const line = node.startPosition.row + 1
      out.push({
        infraId: infraId('sql-table', table),
        name: table,
        kind: 'sql-table',
        edgeType: 'CALLS',
        confidenceKind: 'verified-call-site',
        evidence: {
          file: toPosix(path.relative(serviceDir, file.path)),
          line,
          snippet: snippet(file.content, line),
          // A query names the columns it uses, which isn't the table's schema, so they stay on the edge (#2684, #2716).
          confirmsOnly: true,
          ...(names.length > 0 ? { namedColumns: names } : {}),
          ...(perhaps.length > 0 ? { perhapsColumns: perhaps } : {}),
          ...(whole && statement.whole ? {} : { columnsUnread: true as const }),
        },
      })
    }
    for (const c of namedChildren(node)) walk(c)
  }
  walk(root)
  return out
}

export function rawSqlJsEndpointsFromFile(file: SourceFile, serviceDir: string): ExternalEndpoint[] {
  const ext = path.extname(file.path)
  if (!JS_EXTS.has(ext) || isTestOrFixturePath(path.relative(serviceDir, file.path))) return []
  // Cheap textual pre-check before parsing: inert on files that import no driver.
  const client = sqlClientIn(file.content)
  if (!client) return []
  return endpointsIn(file, serviceDir, parseSource(parserForExt(ext), file.content).rootNode, client)
}

const SQL_TEXT_RE = /\b(?:select|insert|update|delete)\b/i

/** The statements of files that import the client from the module of their service that makes it, one step away. */
export async function rawSqlJsCrossFileEndpoints(
  files: readonly SourceFile[],
  serviceDir: string,
  tsPaths: TsPathConfig | null,
): Promise<ExternalEndpoint[]> {
  const makers = new Map<string, SqlClient>()
  const others: SourceFile[] = []
  for (const f of files) {
    if (!JS_EXTS.has(path.extname(f.path)) || isTestOrFixturePath(path.relative(serviceDir, f.path))) continue
    const client = sqlClientIn(f.content)
    if (client) makers.set(toPosix(path.relative(serviceDir, f.path)), client)
    else if (SQL_TEXT_RE.test(f.content)) others.push(f)
  }
  if (makers.size === 0) return []

  const out: ExternalEndpoint[] = []
  for (const f of others) {
    const root = parseSource(parserForExt(path.extname(f.path)), f.content).rootNode
    const imports: RawImport[] = []
    collectJsImports(root, imports)
    for (const i of imports) {
      if (!i.bindings?.length) continue
      const from = await resolveJsImport(i.specifier, path.dirname(f.path), serviceDir, tsPaths)
      const client = from ? makers.get(from) : undefined
      if (client) out.push(...endpointsIn(f, serviceDir, root, client, new Set(i.bindings)))
    }
  }
  return out
}
