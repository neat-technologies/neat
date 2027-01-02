// Next.js framework hook (sdk-install.md, Framework hooks; ADR-335). Pure
// helpers: the hook file NEAT writes, the Next version it needs, and the
// `serverExternalPackages` edit to next.config. The planner and the apply live
// in javascript.ts with the rest of the Node installer.
import { promises as fs } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import semver from 'semver'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import TypeScript from 'tree-sitter-typescript'
import { detectPackageManager } from './package-manager.js'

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
  // OpenTelemetry's own zero-code setup (\`--require @opentelemetry/auto-instrumentations-node/register\`), and its
  // loader hook registered by hand.
  '@opentelemetry/auto-instrumentations-node',
  '@opentelemetry/instrumentation/hook.mjs',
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

// The package a text names as a module (a quoted specifier), never a bare word: a hand-written reporter that reads
// SENTRY_DSN names no package.
export function otherTracerIn(raw: string): string | undefined {
  for (const t of OTHER_TRACERS) {
    const esc = t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    const m = new RegExp(`(['"\`])(${esc}${t.endsWith('/') ? '[^\'"\`]+' : '(?:/[^\'"\`]*)?'})\\1`).exec(raw)
    if (m) return m[2]
  }
  return undefined
}

const tracerName = (t: string): string => t.replace(/\/$/, '')

const PRELOAD_FLAG = /(?:^|\s)(?:--require|-r|--import|--loader|--experimental-loader)(?:=|\s+)(['"]?)([^\s'"]+)\1/g

/** A tracer a package script preloads (\`node --require <tracer>\`, \`NODE_OPTIONS="--import <tracer>"\`), by script. */
export function tracerInScripts(scripts: Record<string, string> | undefined): { script: string; tracer: string } | undefined {
  for (const [script, cmd] of Object.entries(scripts ?? {})) {
    for (const m of cmd.matchAll(PRELOAD_FLAG)) {
      const spec = m[2]!
      if (spec.startsWith('@neat.is/')) continue
      const hit = OTHER_TRACERS.find((t) => spec === t || spec.startsWith(t.endsWith('/') ? t : `${t}/`))
      if (hit) return { script, tracer: spec }
    }
  }
  return undefined
}

/** A tracer the package declares in package.json, by name. */
export function tracerInDeps(deps: Record<string, string>): string | undefined {
  for (const name of Object.keys(deps)) {
    const hit = OTHER_TRACERS.find((t) => (t.endsWith('/') ? name.startsWith(t) : name === t))
    if (hit) return name
  }
  return undefined
}

const LOCAL_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs']

/** The relative modules a hook imports or requires, one level, as written. */
export function relativeImports(raw: string, file: string): string[] {
  const parser = new Parser()
  parser.setLanguage(hookGrammar(file) as Parameters<Parser['setLanguage']>[0])
  const root = parser.parse((i: number) => (i < raw.length ? raw.slice(i, i + 8192) : null)).rootNode
  const out: string[] = []
  const take = (n: Parser.SyntaxNode | null | undefined) => {
    const t = n?.type === 'string' ? n.text.slice(1, -1) : undefined
    if (t && (t.startsWith('./') || t.startsWith('../'))) out.push(t)
  }
  for (const imp of root.descendantsOfType('import_statement')) take(imp.childForFieldName('source'))
  for (const call of root.descendantsOfType('call_expression')) {
    const fn = call.childForFieldName('function')
    if (fn?.type === 'import' || fn?.text === 'require') take(call.childForFieldName('arguments')?.namedChildren[0])
  }
  for (const exp of root.descendantsOfType('export_statement')) take(exp.childForFieldName('source'))
  return [...new Set(out)]
}

/** A tracer one of the hook's own modules names, one level deep: Sentry's server config, an `./otel` module. */
export async function tracerInLocalImports(hookFile: string, raw: string): Promise<{ file: string; tracer: string } | undefined> {
  for (const spec of relativeImports(raw, hookFile)) {
    const base = path.resolve(path.dirname(hookFile), spec)
    for (const ext of LOCAL_EXTENSIONS) {
      let text: string
      try {
        text = await fs.readFile(base + ext, 'utf8')
      } catch {
        continue
      }
      const tracer = otherTracerIn(text)
      if (tracer) return { file: base + ext, tracer: tracerName(tracer) }
      break
    }
  }
  return undefined
}

export interface HookStyle {
  quote: '"' | "'"
  semi: boolean
}

// The block NEAT puts first in an existing register(), each line prefixed with `indent`. `require`, not `import()`:
// TypeScript types it through @types/node (which `next build` requires) without resolving the package, so a hook
// in a .ts file still type-checks while the package isn't installed yet. The bundler still sees the literal and
// Next's file tracing still carries the package, and the try keeps the app serving untraced without it.
export function hookBlock(serviceName: string, instrumentations: string[], indent: string, style: HookStyle, eol = '\n'): string {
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
    .join(eol)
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
  // The file's own line ending, so a CRLF file stays CRLF.
  eol: '\n' | '\r\n'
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
  if (tracer) return `it already starts ${tracerName(tracer)}, and NEAT adds no second SDK`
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
    eol: raw.includes('\r\n') ? '\r\n' : '\n',
  }
}

/** The file with `block` (already indented) as the first statement of register(). */
export function spliceHookBlock(raw: string, point: HookInsertPoint, block: string): string {
  const insert = point.empty ? `${point.eol}${block}${point.eol}${point.closeIndent}` : `${point.eol}${block}`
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

/** The line to add for these package names, for a config NEAT can't edit itself. */
export function serverExternalLine(names: readonly string[]): string {
  return `serverExternalPackages: [${names.map((n) => `'${n}'`).join(', ')}],`
}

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
// `names` are kept in order; the ones already listed are skipped.
export function addServerExternal(raw: string, file = 'next.config.js', names: readonly string[] = [NEXT_HOOK_PACKAGE]): ExternalEdit {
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
    const listed = new Set(items.map((c) => c.text.slice(1, -1)))
    const missing = names.filter((n) => !listed.has(n))
    if (missing.length === 0) return { kind: 'present' }
    const quote = items[0]?.text.startsWith('"') ? '"' : "'"
    const ours = missing.map((n) => `${quote}${n}${quote}`).join(', ')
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
  const added = serverExternalLine(names)
  const line = `${indent || '  '}${added}`
  const empty = members.length === 0 && raw.slice(open, obj.endIndex - 1).trim() === ''
  const insert = empty ? `\n${line}\n` : `\n${line}`
  const next = raw.slice(0, open) + insert + (empty ? raw.slice(obj.endIndex - 1) : raw.slice(open))
  return { kind: 'edit', raw: next, before: '(none)', after: added }
}

// Packages the app or its workspace packages use that NEAT's hooks patch: a database driver, an ORM, a cache or
// queue client. Next bundles a package into its server chunks unless it is external, and a bundled copy never
// passes through the hooks, so its calls go unseen (measured: postgres.js through a transpiled workspace package
// gave no spans). Each such package goes into serverExternalPackages with NEAT's own, except one Next already
// keeps external. The names come from the instrumentation registry, never a list here.
export async function tracedPackagesToKeepExternal(
  serviceDir: string,
  deps: Record<string, string>,
  traced: (name: string) => boolean,
): Promise<{
  names: string[]
  unread: string[]
  viaWorkspace: Record<string, string>
  problems: string[]
  // Each package the app uses, directly or through a workspace package, with the folders whose source uses it.
  usedIn: Record<string, string[]>
}> {
  const used = new Set(Object.keys(deps))
  const usedIn = new Map<string, Set<string>>(Object.keys(deps).map((d) => [d, new Set([path.resolve(serviceDir)])]))
  const repo = await repositoryRoot(serviceDir)
  const workspaceNames = await workspacePackageNames(repo)
  const unread: string[] = []
  // Each traced package only workspace packages declare, as each declares it. Webpack (Next 15, or
  // \`next build --webpack\`) keeps a package external only when it resolves from the app's own folder, which under
  // pnpm it doesn't, so the planner adds it to the app's dependencies too (measured: bundled until then).
  const declared = new Map<string, Array<{ from: string; dir: string; range: string; version?: string }>>()
  // One level into the workspace packages the app depends on, read where the install put them.
  for (const [name, spec] of Object.entries(deps)) {
    // A workspace package: a `workspace:` range, which can only name one of this repository's packages (pnpm may
    // inject it as a copy under node_modules), or any other range whose installed real path is inside the repository
    // and outside any node_modules (#2727). That covers a `file:`, `link:` or `portal:` path into the repository, and
    // npm and Yarn workspaces, which link a plain range like "*". One whose real path is elsewhere (`npm link`, a
    // `file:`, `link:` or `portal:` path outside the repository) is never read, and neither is a `file:` tarball, which
    // the install unpacks into node_modules.
    const installed = await readInstalledManifest(serviceDir, name)
    if (installed) {
      const fromRepo = isInside(repo, installed.dir) && !path.relative(repo, installed.dir).split(path.sep).includes('node_modules')
      if (!spec.startsWith('workspace:') && !fromRepo) continue
    } else {
      // Not installed yet: said so, without reading anything, when the range or the repository's workspaces name it.
      if (/^(?:workspace:|file:|link:|portal:)/.test(spec) || workspaceNames.has(name)) unread.push(name)
      continue
    }
    const manifest = installed.manifest
    for (const [dep, range] of Object.entries({ ...(manifest.peerDependencies ?? {}), ...(manifest.dependencies ?? {}) })) {
      used.add(dep)
      usedIn.set(dep, (usedIn.get(dep) ?? new Set()).add(installed.dir))
      if (dep in deps) continue
      // The version really installed under the workspace package, so the app gets the same one.
      const version = /^(?:workspace:|catalog:)/.test(range) ? undefined : (await readInstalledManifest(installed.dir, dep))?.manifest.version
      declared.set(dep, [...(declared.get(dep) ?? []), { from: name, dir: installed.dir, range, ...(version ? { version } : {}) }])
    }
  }
  const builtIn = await nextBuiltInExternals(serviceDir)
  const builtins = new Set(builtinModules)
  const tracedUsed = [...used].filter((n) => n !== 'next' && n !== NEXT_HOOK_PACKAGE && !builtins.has(n) && traced(n)).sort()
  // A package Next keeps external on its own needs no serverExternalPackages entry.
  const names = tracedUsed.filter((n) => !builtIn.has(n))
  // But webpack keeps even those external only when they resolve from the app's folder, so one only a workspace
  // package declares still goes into the app's dependencies (#2704: pg, mongodb, mongoose and @prisma/client were
  // bundled and untraced). Never a guess: nothing is added when the package already resolves from the app (npm and
  // Yarn hoist it), and when it isn't installed or the workspace packages disagree, the person is told what to do.
  const kept: Record<string, string> = {}
  const problems: string[] = []
  for (const n of tracedUsed) {
    const from = declared.get(n)
    if (!from) continue
    const fromApp = await readInstalledManifest(serviceDir, n)
    if (fromApp) {
      // Resolving from the app isn't enough when a workspace package has its own copy: webpack bundles the copy the
      // workspace package resolves, and its calls go unseen (measured: npm nested mongodb under the workspace package
      // when it was added later, and the app's copy didn't help, 0 spans on webpack).
      const twice: string[] = []
      for (const f of from) {
        const own = await readInstalledManifest(f.dir, n)
        if (own && own.dir !== fromApp.dir) twice.push(f.from)
      }
      if (twice.length > 0)
        problems.push(`${serviceDir}: ${n} is installed twice, once for the app and once under ${twice.join(' and ')}, so a webpack build bundles the copy under ${twice.join(' and ')} and its calls may go unseen. Make them share one copy (the same version in both, then \`npm dedupe\` or a fresh install), then build again.`)
      continue
    }
    const refs = from.filter((f) => /^(?:workspace:|catalog:)/.test(f.range))
    if (refs.length === from.length) {
      if (new Set(refs.map((f) => f.range)).size === 1) kept[n] = refs[0]!.range
      else problems.push(`${serviceDir}: ${from.map((f) => `${f.from} declares ${n} as ${f.range}`).join(', ')}, so NEAT added no ${n} to the app, and its calls may go unseen. Add ${n} to the app's dependencies at the version you want, then install and build again.`)
      continue
    }
    const missing = from.filter((f) => !f.version || !semver.valid(f.version))
    if (missing.length > 0) {
      problems.push(`${serviceDir}: ${n}, which ${missing.map((f) => f.from).join(' and ')} uses, isn't installed, so NEAT couldn't tell which version the app should get and added none, and its calls may go unseen. Install, then re-run \`neat init --apply\`.`)
      continue
    }
    const majors = new Set(from.map((f) => semver.major(f.version!)))
    if (majors.size > 1) {
      problems.push(`${serviceDir}: ${from.map((f) => `${f.from} uses ${n} ${f.version}`).join(' and ')}, so NEAT couldn't pick one for the app and added none, and its calls may go unseen. Use one major version in both, or add ${n} to the app's dependencies yourself, then install and build again.`)
      continue
    }
    const f = from[0]!
    kept[n] = f.range.trim().startsWith('~') ? `~${f.version}` : semver.valid(f.range.trim()) ? f.version! : `^${f.version}`
  }
  return {
    names,
    unread: unread.sort(),
    viaWorkspace: kept,
    problems,
    usedIn: Object.fromEntries([...usedIn].map(([k, v]) => [k, [...v].sort()])),
  }
}

function isInside(root: string, dir: string): boolean {
  const rel = path.relative(root, dir)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// The repository an app sits in: the folder that owns its install (the lockfile's, or the nearest `packageManager`
// field's), or, before any install, the nearest folder that declares workspaces or has a `.git`. Falls back to the
// app's own folder.
async function repositoryRoot(serviceDir: string): Promise<string> {
  const pm = await detectPackageManager(serviceDir)
  const app = path.resolve(serviceDir)
  if (pm.cwd !== app) return await fs.realpath(pm.cwd).catch(() => pm.cwd)
  const has = (p: string) => fs.stat(p).then(() => true, () => false)
  for (let dir = app; ; ) {
    const declares = await fs.readFile(path.join(dir, 'package.json'), 'utf8').then((t) => (JSON.parse(t) as { workspaces?: unknown }).workspaces !== undefined, () => false)
    if (declares || (await has(path.join(dir, 'pnpm-workspace.yaml'))) || (await has(path.join(dir, '.git')))) return await fs.realpath(dir).catch(() => dir)
    const parent = path.dirname(dir)
    if (parent === dir) return await fs.realpath(app).catch(() => app)
    dir = parent
  }
}

// The names of the repository's own workspace packages, from the root's `workspaces` (npm, Yarn, Bun) and
// `pnpm-workspace.yaml`. Only plain folders and one-level `dir/*` globs are read; anything else is left out.
async function workspacePackageNames(repo: string): Promise<Set<string>> {
  const patterns: string[] = []
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8')) as { workspaces?: unknown }
    const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces as { packages?: unknown } | undefined)?.packages
    if (Array.isArray(ws)) patterns.push(...ws.filter((w): w is string => typeof w === 'string'))
  } catch {
    // no package.json, or not JSON
  }
  try {
    const yaml = await fs.readFile(path.join(repo, 'pnpm-workspace.yaml'), 'utf8')
    for (const m of yaml.matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*$/gm)) patterns.push(m[1]!)
  } catch {
    // no pnpm workspace file
  }
  const dirs: string[] = []
  for (const raw of patterns) {
    if (raw.startsWith('!')) continue
    const p = raw.replace(/\/+$/, '')
    if (/^[^*?{[]+\/\*{1,2}$/.test(p)) {
      const base = path.join(repo, p.replace(/\/\*{1,2}$/, ''))
      const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => [])
      for (const e of entries) if (e.isDirectory()) dirs.push(path.join(base, e.name))
    } else if (!/[*?{[]/.test(p)) dirs.push(path.join(repo, p))
  }
  const names = new Set<string>()
  for (const dir of dirs) {
    try {
      const name = (JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown }).name
      if (typeof name === 'string') names.add(name)
    } catch {
      // no package here
    }
  }
  return names
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const SKIPPED_DIRS = new Set(['node_modules', '.next', '.vercel', 'dist', 'build', 'out', '.git', '.turbo', 'coverage'])

// Whether any source file under these folders imports one of `names` from `pkg`: the file names the package and
// one of the names as a whole word (#2728: Neon's Pool and Client, where neon() alone is seen). At most 2000 files.
export async function sourceUsesNames(dirs: string[], pkg: string, names: string[]): Promise<boolean> {
  const word = new RegExp(`\\b(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`)
  let budget = 2000
  const walk = async (dir: string): Promise<boolean> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (budget <= 0) return false
      const at = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name) && (await walk(at))) return true
      } else if (e.isFile() && SOURCE_FILE.test(e.name)) {
        budget--
        const text = await fs.readFile(at, 'utf8').catch(() => '')
        if (text.includes(pkg) && word.test(text)) return true
      }
    }
    return false
  }
  for (const dir of dirs) if (await walk(dir)) return true
  return false
}

interface InstalledManifest {
  version?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

// A package's manifest where Node would find it from `from`, and its real directory (pnpm links resolved).
async function readInstalledManifest(from: string, name: string): Promise<{ manifest: InstalledManifest; dir: string } | null> {
  let dir = path.resolve(from)
  for (;;) {
    try {
      const at = path.join(dir, 'node_modules', name)
      const manifest = JSON.parse(await fs.readFile(path.join(at, 'package.json'), 'utf8')) as InstalledManifest
      return { manifest, dir: await fs.realpath(at) }
    } catch {
      // not here; keep walking up
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// The packages Next keeps external on its own (next/dist/lib/server-external-packages.json[c]).
async function nextBuiltInExternals(serviceDir: string): Promise<Set<string>> {
  let dir = path.resolve(serviceDir)
  for (;;) {
    for (const name of ['server-external-packages.jsonc', 'server-external-packages.json']) {
      try {
        const raw = await fs.readFile(path.join(dir, 'node_modules', 'next', 'dist', 'lib', name), 'utf8')
        const list = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*\])/g, '$1')) as unknown
        return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [])
      } catch {
        // not this name or not here
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return new Set()
    dir = parent
  }
}

/** The next.config NEAT creates for an app that has none (#2711): only serverExternalPackages. */
export function renderNextConfig(names: readonly string[]): string {
  return [
    "// Added by `neat init`: keeps NEAT's tracing package, and the database drivers it traces, out of Next's server",
    '// bundle, so their calls can be seen (sdk-install.md, Framework hooks). Add your own settings beside it.',
    "/** @type {import('next').NextConfig} */",
    'const nextConfig = {',
    `  serverExternalPackages: [${names.map((n) => `'${n}'`).join(', ')}],`,
    '}',
    '',
    'export default nextConfig',
    '',
  ].join('\n')
}

/** A traced package a Next app reaches only through a workspace package, which webpack will bundle (neat#2692). */
export interface BundledWorkspaceDriver {
  // The app's package name.
  service: string
  driver: string
  // The workspace package that declares it.
  via: string
  sentence: string
}

const readJsonFile = async (file: string): Promise<Record<string, unknown> | null> => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}
const depsOf = (pkg: Record<string, unknown> | null, fields = ['dependencies']): Record<string, string> =>
  Object.assign({}, ...fields.map((f) => (pkg?.[f] && typeof pkg[f] === 'object' ? (pkg[f] as Record<string, string>) : {})))

/**
 * The traced packages (a database driver, a cache client) a Next app at `appDir` reaches only through a workspace
 * package it depends on, when the app is sure to build with webpack, which keeps a package external only when it
 * resolves from the app's own folder. Such a package is bundled into the app's server chunks, where NEAT's hooks never
 * see its calls; `neat init --apply` adds it to the app's dependencies and keeps it external, so this says to run it
 * again, once per package. Read from the checkout's manifests, not node_modules, so it works on a clone that was never
 * installed. Says nothing whenever it isn't sure:
 * - the bundler: webpack only for Next before 16 without `--turbopack`, or Next 16 and later with `--webpack`, read from
 *   the app's `next` range and build script;
 * - the layout: only a pnpm workspace with no hoisting settings in `.npmrc`. npm and Yarn hoist a workspace package's
 *   dependencies to the root, where the app resolves them, and Yarn's Plug'n'Play resolves differently again.
 * - a package the app or the workspace root already declares resolves from the app, so it isn't named.
 */
export async function bundledWorkspaceDrivers(
  repoRoot: string,
  appDir: string,
  traced: (name: string) => boolean,
): Promise<BundledWorkspaceDriver[]> {
  const app = await readJsonFile(path.join(appDir, 'package.json'))
  const appDeps = depsOf(app)
  // Anything the app itself declares resolves from its folder, whatever the field.
  const appDeclares = depsOf(app, ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])
  const nextRange = appDeclares.next
  if (!app || !nextRange) return []
  // A range that could install either side of Next 16 (`>=15`, `*`, `latest`) doesn't say which bundler runs: silent.
  let major: number | undefined
  try {
    const spansBoth = semver.intersects(nextRange, '<16.0.0-0') && semver.intersects(nextRange, '>=16.0.0-0')
    major = spansBoth ? undefined : semver.minVersion(nextRange)?.major
  } catch {
    major = undefined
  }
  if (major === undefined) return []
  const build = typeof (app.scripts as Record<string, unknown> | undefined)?.build === 'string' ? String((app.scripts as Record<string, string>).build) : ''
  const webpack = major < 16 ? !/--turbo(?:pack)?\b/.test(build) : /--webpack\b/.test(build)
  if (!webpack) return []
  const exists = (f: string) => fs.access(f).then(() => true, () => false)
  const pnpm =
    (await exists(path.join(repoRoot, 'pnpm-workspace.yaml'))) ||
    (await import('./package-manager.js').then((m) => m.detectPackageManager(repoRoot)).then((c) => c.pm === 'pnpm', () => false))
  if (!pnpm) return []
  for (const dir of new Set([repoRoot, appDir])) {
    const npmrc = await fs.readFile(path.join(dir, '.npmrc'), 'utf8').catch(() => '')
    if (/^\s*(?:shamefully-hoist|node-linker|public-hoist-pattern|hoist-pattern)\s*=/m.test(npmrc)) return []
  }
  // pnpm 10 also takes these settings in pnpm-workspace.yaml.
  const workspaceYaml = await fs.readFile(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf8').catch(() => '')
  if (/^\s*(?:shamefullyHoist|nodeLinker|publicHoistPattern|hoistPattern)\s*:/m.test(workspaceYaml)) return []
  const { monorepoGlobs } = await import('../sandbox/test-scope.js')
  const { expandWorkspaceGlobs } = await import('../extract/services.js')
  const globs = await monorepoGlobs(repoRoot).catch(() => null)
  if (!globs) return []
  const packages = new Map<string, Record<string, unknown>>()
  for (const dir of await expandWorkspaceGlobs(repoRoot, globs)) {
    const pkg = await readJsonFile(path.join(dir, 'package.json'))
    if (pkg && typeof pkg.name === 'string') packages.set(pkg.name, pkg)
  }
  const rootDeps = depsOf(await readJsonFile(path.join(repoRoot, 'package.json')), ['dependencies', 'devDependencies'])
  const service = typeof app.name === 'string' ? app.name : path.basename(appDir)
  const out = new Map<string, BundledWorkspaceDriver>()
  for (const [name, spec] of Object.entries(appDeps)) {
    if (!/^(?:workspace:|file:|link:|portal:)/.test(spec)) continue
    const pkg = packages.get(name)
    if (!pkg) continue
    for (const driver of Object.keys({ ...depsOf(pkg, ['peerDependencies']), ...depsOf(pkg) })) {
      if (out.has(driver) || driver in appDeclares || driver in rootDeps || packages.has(driver) || !traced(driver)) continue
      out.set(driver, {
        service,
        driver,
        via: name,
        sentence: `${service} reaches ${driver} through ${name}, and Next will bundle it, so its calls can't be seen: run neat init --apply again, then install and build.`,
      })
    }
  }
  return [...out.values()].sort((a, b) => a.driver.localeCompare(b.driver))
}
