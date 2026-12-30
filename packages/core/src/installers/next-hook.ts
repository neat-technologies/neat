// Next.js framework hook (sdk-install.md, Framework hooks; ADR-335). Pure
// helpers: the hook file NEAT writes, the Next version it needs, and the
// `serverExternalPackages` edit to next.config. The planner and the apply live
// in javascript.ts with the rest of the Node installer.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import TypeScript from 'tree-sitter-typescript'

export const NEXT_HOOK_PACKAGE = '@neat.is/otel-node'
const HOOK_IMPORT = '@neat.is/otel-node/next'

// Hook files Next may load (its page extensions). NEAT writes only .ts or .js, but any of these already there means
// the app has a hook.
export const NEXT_HOOK_NAMES = ['instrumentation.ts', 'instrumentation.js', 'instrumentation.mjs', 'instrumentation.tsx', 'instrumentation.jsx']

export function renderNextHook(serviceName: string, instrumentations: string[]): string {
  const opts = [`serviceName: ${JSON.stringify(serviceName)}`]
  if (instrumentations.length > 0) {
    opts.push(`instrumentations: [${[...instrumentations].sort().map((i) => JSON.stringify(i)).join(', ')}]`)
  }
  return [
    "// Added by `neat init`: starts NEAT's OpenTelemetry tracing in the Next.js",
    '// server (sdk-install.md, Framework hooks). Delete this file to remove it.',
    'export async function register() {',
    "  if (process.env.NEXT_RUNTIME !== 'nodejs') return",
    '  try {',
    `    const { registerNeat } = await import('${HOOK_IMPORT}')`,
    `    registerNeat({ ${opts.join(', ')} })`,
    '  } catch (err) {',
    "    // Tracing never stops the app: without the package (not installed yet), it starts untraced.",
    "    console.warn('[neat] tracing not started: ' + String(err))",
    '  }',
    '}',
    '',
  ].join('\n')
}

// Packages that start a tracer of their own. An existing hook that names one already has an SDK, so NEAT adds no
// second one there and prints its lines instead.
export const OTHER_TRACERS = [
  '@vercel/otel',
  '@opentelemetry/sdk-node',
  '@opentelemetry/sdk-trace-node',
  '@opentelemetry/sdk-trace-base',
  '@sentry/',
  'dd-trace',
  '@highlight-run/',
  'newrelic',
  '@splunk/otel',
  '@honeycombio/',
  '@azure/monitor-opentelemetry',
  '@google-cloud/opentelemetry',
  '@traceloop/',
] as const

export function otherTracerIn(raw: string): string | undefined {
  return OTHER_TRACERS.find((t) => raw.includes(`'${t}`) || raw.includes(`"${t}`) || raw.includes(`\`${t}`))
}

export interface HookStyle {
  quote: '"' | "'"
  semi: boolean
}

// The block NEAT puts first in an existing register(), each line prefixed with `indent`. `require`, not `import()`:
// TypeScript types it through @types/node (which `next build` requires) without resolving the package, so a hook
// in a .ts file still type-checks while the package isn't installed yet. The bundler still sees the literal and
// Next's file tracing still carries the package, and the try keeps the app serving untraced without it.
export function hookBlock(serviceName: string, instrumentations: string[], indent: string, style: HookStyle): string {
  const q = (v: string) => style.quote + v.replace(/\\/g, '\\\\').replace(new RegExp(style.quote, 'g'), '\\' + style.quote) + style.quote
  const end = style.semi ? ';' : ''
  const opts = [`serviceName: ${q(serviceName)}`]
  if (instrumentations.length > 0) opts.push(`instrumentations: [${[...instrumentations].sort().map(q).join(', ')}]`)
  return [
    "// Added by `neat init`: starts NEAT's OpenTelemetry tracing (sdk-install.md, Framework hooks).",
    `if (process.env.NEXT_RUNTIME === ${q('nodejs')}) {`,
    '  try {',
    '    // eslint-disable-next-line',
    `    const { registerNeat } = require(${q(HOOK_IMPORT)})${end}`,
    `    registerNeat({ ${opts.join(', ')} })${end}`,
    '  } catch (err) {',
    `    console.warn(${q('[neat] tracing not started: ')} + String(err))${end}`,
    '  }',
    '}',
  ]
    .map((l) => indent + l)
    .join('\n')
}

// The lines to add as the first statement of an existing hook's register(), for the unplaced notice.
export function nextHookLines(serviceName: string, instrumentations: string[] = []): string {
  return hookBlock(serviceName, instrumentations, '  ', { quote: "'", semi: false })
}

export interface HookInsertPoint {
  // The offset just after the `{` of register()'s body.
  offset: number
  indent: string
  // The body is `{}` on one line: the block goes on its own lines with the closing brace after it.
  empty: boolean
  closeIndent: string
  style: HookStyle
}

const lineIndent = (raw: string, at: number): string => /^[ \t]*/.exec(raw.slice(raw.lastIndexOf('\n', at - 1) + 1))?.[0] ?? ''

function hookGrammar(file: string): unknown {
  if (/\.tsx$/.test(file)) return TypeScript.tsx
  if (/\.(?:ts|mts|cts)$/.test(file)) return TypeScript.typescript
  return JavaScript
}

/** Where NEAT's block goes in an existing hook, or why NEAT isn't sure it can put it there. */
export function hookInsertPoint(raw: string, file: string): HookInsertPoint | string {
  const parser = new Parser()
  parser.setLanguage(hookGrammar(file) as Parameters<Parser['setLanguage']>[0])
  const root = parser.parse((i: number) => (i < raw.length ? raw.slice(i, i + 8192) : null)).rootNode
  if (root.hasError) return 'the file does not parse'
  const tracer = otherTracerIn(raw)
  if (tracer) return `it already starts ${tracer.replace(/\/$/, '')}, and NEAT adds no second SDK`
  const decls: Parser.SyntaxNode[] = []
  let otherExports = 0
  for (const st of root.namedChildren) {
    if (st.type !== 'export_statement') continue
    const d = st.childForFieldName('declaration')
    if (d && (d.type === 'function_declaration' || d.type === 'generator_function_declaration') && d.childForFieldName('name')?.text === 'register') {
      decls.push(d)
      continue
    }
    if (d && (d.type === 'lexical_declaration' || d.type === 'variable_declaration')) {
      for (const v of d.namedChildren) if (v.type === 'variable_declarator' && v.childForFieldName('name')?.text === 'register') otherExports++
    }
    for (const c of st.namedChildren) {
      if (c.type !== 'export_clause') continue
      for (const sp of c.namedChildren) {
        const name = sp.childForFieldName('alias') ?? sp.childForFieldName('name')
        if (name?.text === 'register') otherExports++
      }
    }
  }
  if (decls.length === 0 || otherExports > 0) return 'its register() is not an exported function declaration NEAT recognises'
  if (decls.length > 1) return 'it exports register() more than once'
  const decl = decls[0]!
  if (decl.type !== 'function_declaration') return 'its register() is a generator'
  const body = decl.childForFieldName('body')
  if (body?.type !== 'statement_block') return 'its register() has no block body'
  const first = body.namedChildren[0]
  const declIndent = lineIndent(raw, decl.parent?.startIndex ?? decl.startIndex)
  const indent = first ? lineIndent(raw, first.startIndex) || `${declIndent}  ` : `${declIndent}  `
  const imports = root.namedChildren.filter((c) => c.type === 'import_statement')
  const firstString = imports[0]?.descendantsOfType('string')[0]?.text ?? raw.match(/["']/)?.[0] ?? "'"
  const stmts = root.namedChildren.filter((c) => c.type !== 'comment')
  const semi = stmts.length > 0 ? stmts.filter((c) => c.text.trimEnd().endsWith(';')).length * 2 >= stmts.length : false
  return {
    offset: body.startIndex + 1,
    indent,
    empty: body.namedChildren.length === 0 && !raw.slice(body.startIndex + 1, body.endIndex - 1).includes('\n'),
    closeIndent: declIndent,
    style: { quote: firstString.startsWith('"') ? '"' : "'", semi },
  }
}

/** The file with `block` (already indented) as the first statement of register(). */
export function spliceHookBlock(raw: string, point: HookInsertPoint, block: string): string {
  const insert = point.empty ? `\n${block}\n${point.closeIndent}` : `\n${block}`
  return raw.slice(0, point.offset) + insert + raw.slice(point.offset)
}

export function hookCarriesNeat(raw: string): boolean {
  return raw.includes(NEXT_HOOK_PACKAGE)
}

// The installed `next` version (its package.json, from the package up through
// each node_modules), else the lowest version the declared range allows.
export async function nextVersion(serviceDir: string, declared: string | undefined): Promise<string | null> {
  let dir = path.resolve(serviceDir)
  for (;;) {
    try {
      const raw = await fs.readFile(path.join(dir, 'node_modules', 'next', 'package.json'), 'utf8')
      const v = (JSON.parse(raw) as { version?: unknown }).version
      if (typeof v === 'string' && semver.valid(v)) return v
    } catch {
      // not installed here; keep walking up
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (!declared) return null
  try {
    const min = semver.minVersion(declared)
    return min ? min.version : null
  } catch {
    return null
  }
}

export type NextHookSupport = 'hook' | 'flagged' | 'none'

// Next 15+ loads the hook with no flag; 13.4 to 14 need
// experimental.instrumentationHook; earlier versions have no hook. An unknown
// version is treated as current: a hook Next doesn't load is inert.
export function nextHookSupport(version: string | null): NextHookSupport {
  if (!version) return 'hook'
  const v = semver.coerce(version)
  if (!v) return 'hook'
  if (v.major >= 15) return 'hook'
  if (semver.gte(v, '13.4.0')) return 'flagged'
  return 'none'
}

export const SERVER_EXTERNAL_LINE = `serverExternalPackages: ['${NEXT_HOOK_PACKAGE}'],`

export type ExternalEdit =
  | { kind: 'present' }
  | { kind: 'edit'; raw: string; before: string; after: string }
  | { kind: 'unrecognised'; reason: string }

const KEY = 'serverExternalPackages'
type Node = Parser.SyntaxNode

function parseConfig(file: string, raw: string): Node {
  const parser = new Parser()
  const grammar = /\.(?:ts|mts|cts)$/.test(file) ? TypeScript.typescript : JavaScript
  parser.setLanguage(grammar as Parameters<Parser['setLanguage']>[0])
  return parser.parse((i: number) => (i < raw.length ? raw.slice(i, i + 8192) : null)).rootNode
}

// `x satisfies T`, `x as T`, `(x)`: the expression inside.
function unwrap(node: Node | null): Node | null {
  let n = node
  while (n && (n.type === 'satisfies_expression' || n.type === 'as_expression' || n.type === 'parenthesized_expression')) {
    n = n.namedChildren.find((c) => c.type !== 'comment') ?? null
  }
  return n
}

const namesNextConfig = (text: string): boolean => /\bNextConfig\b/.test(text)

// What `export default` / `module.exports =` hands Next, when the file has exactly one.
function exportedExpression(root: Node): Node | null | 'many' {
  const found: Node[] = []
  for (const st of root.namedChildren) {
    if (st.type === 'export_statement' && /^export\s+default\b/.test(st.text)) {
      const v = st.childForFieldName('value') ?? st.childForFieldName('declaration')
      if (v) found.push(v)
    } else if (st.type === 'expression_statement') {
      const a = st.namedChildren[0]
      if (a?.type === 'assignment_expression' && a.childForFieldName('left')?.text.replace(/\s+/g, '') === 'module.exports') {
        const r = a.childForFieldName('right')
        if (r) found.push(r)
      }
    }
  }
  if (found.length > 1) return 'many'
  return found[0] ?? null
}

// The top-level `const|let|var <name> = ...` declarator, with the statement holding it.
function declarationOf(root: Node, name: string): { declarator: Node; statement: Node } | null {
  for (const st of root.namedChildren) {
    const decl = st.type === 'export_statement' ? st.childForFieldName('declaration') : st
    if (!decl || (decl.type !== 'lexical_declaration' && decl.type !== 'variable_declaration')) continue
    for (const d of decl.namedChildren) {
      if (d.type === 'variable_declarator' && d.childForFieldName('name')?.text === name) return { declarator: d, statement: st }
    }
  }
  return null
}

// Typed as the Next config: `: NextConfig`, `satisfies NextConfig`, or a JSDoc `@type {import('next').NextConfig}`.
function typedAsNextConfig(declarator: Node, statement: Node): boolean {
  const type = declarator.childForFieldName('type')
  if (type && namesNextConfig(type.text)) return true
  let v = declarator.childForFieldName('value')
  while (v && (v.type === 'satisfies_expression' || v.type === 'as_expression' || v.type === 'parenthesized_expression')) {
    if (v.type !== 'parenthesized_expression' && namesNextConfig(v.namedChildren.at(-1)?.text ?? '')) return true
    v = v.namedChildren[0] ?? null
  }
  const prev = statement.previousNamedSibling
  return prev?.type === 'comment' && /@type\s*\{\s*import\(\s*['"]next['"]\s*\)\.NextConfig\s*\}/.test(prev.text)
}

// The object literal NEAT is sure is the Next config, or why it isn't sure.
function configObject(root: Node): Node | string {
  const exported = exportedExpression(root)
  if (exported === 'many') return 'the config is exported more than once'
  const expr = unwrap(exported)
  if (!expr) return 'no `export default` or `module.exports =` NEAT recognises'
  if (expr.type === 'object') return expr
  const objectOf = (name: string, needType: boolean): Node | string => {
    const found = declarationOf(root, name)
    if (!found) return `\`${name}\` is not declared in this file`
    if (needType && !typedAsNextConfig(found.declarator, found.statement)) {
      return `\`${name}\` is passed to a wrapper and is not typed as NextConfig, so NEAT can't be sure it is the Next config`
    }
    const value = unwrap(found.declarator.childForFieldName('value'))
    if (value?.type !== 'object') return `\`${name}\` is not an object literal`
    return value
  }
  if (expr.type === 'identifier') return objectOf(expr.text, false)
  if (expr.type === 'call_expression') {
    const callee = expr.childForFieldName('function')
    if (!callee || callee.type === 'call_expression') return 'the config is passed through a curried wrapper'
    const first = expr.childForFieldName('arguments')?.namedChildren.find((c) => c.type !== 'comment')
    if (first?.type !== 'identifier') return "the wrapper's first argument is not a named config"
    return objectOf(first.text, true)
  }
  return 'the exported config is not an object NEAT recognises (a function or a computed value)'
}

const keyText = (key: Node | null): string | undefined =>
  key?.type === 'property_identifier' ? key.text : key?.type === 'string' ? key.text.slice(1, -1) : undefined

// Add '@neat.is/otel-node' to serverExternalPackages in a next.config, keeping every entry already there. Only an
// object NEAT is sure is the Next config is edited; anything else is reported, never guessed at.
export function addServerExternal(raw: string, file = 'next.config.js'): ExternalEdit {
  const root = parseConfig(file, raw)
  if (root.hasError) return { kind: 'unrecognised', reason: 'the config does not parse' }
  const obj = configObject(root)
  if (typeof obj === 'string') return { kind: 'unrecognised', reason: obj }
  const members = obj.namedChildren.filter((c) => c.type !== 'comment')
  if (members.some((c) => c.type === 'spread_element')) {
    return { kind: 'unrecognised', reason: 'the config object spreads another object, which could override the entry' }
  }
  if (members.some((c) => c.type === 'shorthand_property_identifier' && c.text === KEY)) {
    return { kind: 'unrecognised', reason: `${KEY} is set from a variable` }
  }
  const pairs = members.filter((c) => c.type === 'pair' && keyText(c.childForFieldName('key')) === KEY)
  if (pairs.length > 1) return { kind: 'unrecognised', reason: `${KEY} appears more than once` }
  const pair = pairs[0]
  if (pair) {
    const arr = pair.childForFieldName('value')
    if (arr?.type !== 'array') return { kind: 'unrecognised', reason: `${KEY} is not an array literal` }
    const items = arr.namedChildren.filter((c) => c.type !== 'comment')
    if (!items.every((c) => c.type === 'string')) {
      return { kind: 'unrecognised', reason: `${KEY} holds something other than plain package names` }
    }
    if (items.some((c) => c.text.slice(1, -1) === NEXT_HOOK_PACKAGE)) return { kind: 'present' }
    const quote = items[0]?.text.startsWith('"') ? '"' : "'"
    const ours = `${quote}${NEXT_HOOK_PACKAGE}${quote}`
    const last = items.at(-1)
    const at = last ? last.endIndex : arr.startIndex + 1
    const insert = last ? `, ${ours}` : ours
    const next = raw.slice(0, at) + insert + raw.slice(at)
    const after = next.slice(pair.startIndex, pair.endIndex + insert.length)
    return { kind: 'edit', raw: next, before: pair.text, after }
  }
  // A new property, first in the object, indented like the first member.
  const open = obj.startIndex + 1
  const firstMember = obj.namedChildren[0]
  const lineStart = firstMember ? raw.lastIndexOf('\n', firstMember.startIndex) : -1
  const indent = firstMember && lineStart >= open - 1 ? (/^[ \t]*/.exec(raw.slice(lineStart + 1))?.[0] ?? '  ') : '  '
  const line = `${indent || '  '}${SERVER_EXTERNAL_LINE}`
  const empty = members.length === 0 && raw.slice(open, obj.endIndex - 1).trim() === ''
  const insert = empty ? `\n${line}\n` : `\n${line}`
  const next = raw.slice(0, open) + insert + (empty ? raw.slice(obj.endIndex - 1) : raw.slice(open))
  return { kind: 'edit', raw: next, before: '(none)', after: SERVER_EXTERNAL_LINE }
}
