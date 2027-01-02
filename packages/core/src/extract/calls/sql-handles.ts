import type Parser from 'tree-sitter'
import { sqlClientOf, type SqlClient } from '../../compat.js'
import type { ExternalEndpoint } from './shared.js'
import type { ModuleFile, Modules } from '../modules.js'
import type { DiscoveredService } from '../shared.js'
import { endpointsIn, nearestAssignmentValue, rootName, sqlClientIn } from './raw-sql-js.js'

// SQL run through a handle a helper passes to a callback (static-extraction.md, #2720):
//
//   export const withTenant = (id, work) => sql.begin((tx) => work(tx))      // the helper
//   withTenant(id, (tx) => tx`SELECT name FROM projects`)                    // the caller
//
// The caller never names a client. `tx` is one only when the helper is found, and every call it makes
// to its callback passes a handle its own client gave it, or when the helper is a parameter whose type
// says it does. Anything less leaves the statement unread.

interface Given {
  /** Which argument of the helper is the callback, and which argument of the callback is the handle. */
  callback: number
  handle: number
  client: SqlClient
}

const INLINE = new Set(['arrow_function', 'function_expression'])
// A statement in a template or a string, in a file that names no client itself.
const SQL_RE = /[`'"]\s*(?:select|insert|update|delete|with)\s/i

const paramNodes = (fn: Parser.SyntaxNode): Parser.SyntaxNode[] => (fn.childForFieldName('parameters')?.namedChildren ?? []).filter((p) => p.type !== 'comment')

function params(fn: Parser.SyntaxNode): Array<string | null> {
  const one = fn.childForFieldName('parameter')
  if (one) return [one.text]
  return paramNodes(fn)
    .map((p) => (p.type === 'identifier' ? p : p.childForFieldName('pattern')))
    .map((p) => (p?.type === 'identifier' ? p.text : null))
}

const calls = (node: Parser.SyntaxNode): Parser.SyntaxNode[] => node.descendantsOfType('call_expression')
const argsOf = (call: Parser.SyntaxNode): Parser.SyntaxNode[] => {
  const args = call.childForFieldName('arguments')
  return args?.type === 'arguments' ? args.namedChildren.filter((a) => a.type !== 'comment') : []
}
const method = (call: Parser.SyntaxNode): string | undefined => {
  const fn = call.childForFieldName('function')
  return fn?.type === 'member_expression' ? fn.childForFieldName('property')?.text : undefined
}

/** Is `name` bound again inside `fn`, so that a use of it may not be the parameter? */
function rebound(fn: Parser.SyntaxNode, name: string): boolean {
  const inner = fn.descendantsOfType([...INLINE, 'function_declaration', 'method_definition']).filter((f) => f.id !== fn.id)
  return inner.some((f) => params(f).includes(name)) || fn.descendantsOfType('variable_declarator').some((d) => d.childForFieldName('name')?.text === name)
}

function functionNamed(root: Parser.SyntaxNode, name: string): Parser.SyntaxNode | null {
  for (const top of root.namedChildren) {
    const node = top.type === 'export_statement' ? top.childForFieldName('declaration') : top
    if (node?.type === 'function_declaration' && node.childForFieldName('name')?.text === name) return node
    for (const d of node?.namedChildren ?? []) {
      const value = d.type === 'variable_declarator' && d.childForFieldName('name')?.text === name ? d.childForFieldName('value') : null
      if (value && INLINE.has(value.type)) return value
    }
  }
  return null
}

/** The type a parameter is given, or null when it has none. */
function typeOf(param: Parser.SyntaxNode | undefined): Parser.SyntaxNode | null {
  const type = param?.childForFieldName('type')?.namedChild(0) ?? null
  return type?.type === 'parenthesized_type' ? type.namedChild(0) : type
}

/** The type of the parameter `name` is at `at`. Undefined when no function around it takes one by that name. */
function paramType(at: Parser.SyntaxNode, name: string): Parser.SyntaxNode | null | undefined {
  for (let node = at.parent; node; node = node.parent) {
    if (!INLINE.has(node.type) && node.type !== 'function_declaration' && node.type !== 'method_definition') continue
    const index = params(node).indexOf(name)
    if (index >= 0) return rebound(node, name) ? null : typeOf(paramNodes(node)[index])
  }
  return undefined
}

/** The module `name` is imported from, as a type or a value, and its name there. */
function importedFrom(root: Parser.SyntaxNode, name: string): { from: string; name: string } | null {
  for (const node of root.namedChildren) {
    const from = node.type === 'import_statement' ? node.childForFieldName('source')?.text.slice(1, -1) : undefined
    const clause = node.namedChildren.find((c) => c.type === 'import_clause')
    if (!from || !clause) continue
    for (const part of clause.namedChildren) {
      if (part.type === 'identifier' && part.text === name) return { from, name: 'default' }
      if (part.type === 'namespace_import' && part.namedChild(0)?.text === name) return { from, name: '*' }
      for (const spec of part.type === 'named_imports' ? part.namedChildren : []) {
        const there = spec.childForFieldName('name')
        if (there && (spec.childForFieldName('alias') ?? there).text === name) return { from, name: there.text }
      }
    }
  }
  return null
}

class Handles {
  private readonly helpers = new Map<string, Promise<Given[]>>()
  constructor(private readonly modules: Modules) {}

  /** The client behind a name: the one the file imports, or the one its declaring module does. */
  private async clientOf(id: string, name: string | undefined): Promise<SqlClient | undefined> {
    const own = sqlClientIn(this.modules.files.get(id)!.content)
    if (own || name === undefined) return own
    const made = await this.modules.declarationOf(id, name)
    return made ? sqlClientIn(this.modules.files.get(made.id)!.content) : undefined
  }

  /** The client when `call` is `<client>.<method>(…)` and the method is one of `kind`. */
  private async clientCall(id: string, call: Parser.SyntaxNode | null, kind: 'callbacks' | 'checkouts'): Promise<SqlClient | undefined> {
    const name = call?.type === 'call_expression' ? method(call) : undefined
    if (!call || name === undefined) return undefined
    const client = await this.clientOf(id, rootName(call.childForFieldName('function')))
    return client?.[kind]?.includes(name) ? client : undefined
  }

  /** The client that gave `name`, as it is used at `at`: the parameter of its callback, or a connection checked out. */
  private async giverOf(id: string, name: string, at: Parser.SyntaxNode, helper: Parser.SyntaxNode): Promise<SqlClient | undefined> {
    for (let node = at.parent; node && node.id !== helper.id; node = node.parent) {
      if (!INLINE.has(node.type)) continue
      const index = params(node).indexOf(name)
      if (index === 0) return this.clientCall(id, node.parent?.parent ?? null, 'callbacks')
      if (index > 0) return undefined
    }
    const value = nearestAssignmentValue(helper, name, at.startIndex)
    return this.clientCall(id, value?.type === 'await_expression' ? value.namedChild(0) : value, 'checkouts')
  }

  private async read(id: string, name: string): Promise<Given[]> {
    const helper = functionNamed(this.modules.parse(this.modules.files.get(id)!), name)
    if (!helper) return []
    const given: Given[] = []
    for (const [callback, param] of params(helper).entries()) {
      if (param === null || rebound(helper, param)) continue
      const found: Array<Given | null> = []
      for (const call of calls(helper)) {
        const args = argsOf(call)
        if (call.childForFieldName('function')?.text === param) {
          const passed = await Promise.all(args.map((a) => (a.type === 'identifier' ? this.giverOf(id, a.text, call, helper) : undefined)))
          const handle = passed.findIndex((c) => c !== undefined)
          found.push(handle < 0 ? null : { callback, handle, client: passed[handle]! })
        } else if (args[0]?.type === 'identifier' && args[0].text === param) {
          // Handed to the client as it is: `sql.begin(work)`.
          const client = await this.clientCall(id, call, 'callbacks')
          if (client) found.push({ callback, handle: 0, client })
        }
      }
      // Every call has to pass the same handle, or what the callback gets isn't certain.
      if (found.length > 0 && found.every((f) => f !== null && f.handle === found[0]?.handle)) given.push(found[0]!)
    }
    return given
  }

  private givenBy(id: string, name: string): Promise<Given[]> {
    const key = `${id} ${name}`
    const known = this.helpers.get(key) ?? this.read(id, name)
    this.helpers.set(key, known)
    return known
  }

  /** The function type `type` is, as written or in the module that declares it. */
  private async functionType(id: string, type: Parser.SyntaxNode | null, seen = new Set<string>()): Promise<{ id: string; type: Parser.SyntaxNode } | null> {
    if (type?.type === 'function_type') return { id, type }
    const name = type?.type === 'generic_type' ? type.childForFieldName('name') : type
    return name?.type === 'type_identifier' ? this.aliasNamed(id, name.text, seen) : null
  }

  private async aliasNamed(id: string | null, name: string, seen: Set<string>): Promise<{ id: string; type: Parser.SyntaxNode } | null> {
    const file = id === null ? undefined : this.modules.files.get(id)
    if (!id || !file || seen.has(`${id} ${name}`)) return null
    seen.add(`${id} ${name}`)
    const root = this.modules.parse(file)
    for (const top of root.namedChildren) {
      const node = top.type === 'export_statement' ? top.childForFieldName('declaration') : top
      if (node?.type === 'type_alias_declaration' && node.childForFieldName('name')?.text === name) return this.functionType(id, node.childForFieldName('value'), seen)
    }
    const from = importedFrom(root, name)
    if (from) return this.aliasNamed(await this.modules.resolve(file, from.from), from.name, seen)
    // `export type { X } from` and `export * from`, which the module reader leaves out for a type.
    for (const top of root.namedChildren) {
      const source = top.type === 'export_statement' ? top.childForFieldName('source')?.text.slice(1, -1) : undefined
      const clause = top.namedChildren.find((c) => c.type === 'export_clause')
      const spec = clause?.namedChildren.find((s) => (s.childForFieldName('alias') ?? s.childForFieldName('name'))?.text === name)
      if (!source || (clause ? !spec : top.namedChildren.some((c) => c.type === 'namespace_export'))) continue
      const found = await this.aliasNamed(await this.modules.resolve(file, source), spec?.childForFieldName('name')?.text ?? name, seen)
      if (found) return found
    }
    return null
  }

  /** What a helper of this type gives its callbacks: a handle where the callback takes a type of a SQL client's. */
  private async givenByType(id: string, type: Parser.SyntaxNode): Promise<Given[]> {
    const helper = await this.functionType(id, type)
    const given: Given[] = []
    for (const [callback, param] of (helper ? paramNodes(helper.type) : []).entries()) {
      const takes = await this.functionType(helper!.id, typeOf(param))
      if (!takes) continue
      const root = this.modules.parse(this.modules.files.get(takes.id)!)
      for (const [handle, taken] of paramNodes(takes.type).entries()) {
        const written = typeOf(taken)
        const named = written?.type === 'generic_type' ? written.childForFieldName('name') : written
        const name = named?.type === 'nested_type_identifier' ? named.childForFieldName('module') : named
        const from = name?.type === 'type_identifier' || name?.type === 'identifier' ? importedFrom(root, name.text) : null
        const client = from ? sqlClientOf(from.from) : undefined
        if (!client) continue
        given.push({ callback, handle, client })
        break
      }
    }
    return given
  }

  async endpoints(id: string, file: ModuleFile, serviceDir: string): Promise<ExternalEndpoint[]> {
    const out: ExternalEndpoint[] = []
    const root = this.modules.parse(file)
    for (const call of calls(root)) {
      const inline = argsOf(call).flatMap((fn, callback) => (INLINE.has(fn.type) ? [{ fn, callback }] : []))
      if (inline.length === 0) continue
      const callee = call.childForFieldName('function')
      let given: Given[] = []
      if (callee?.type === 'identifier') {
        const type = paramType(call, callee.text)
        const declared = type === undefined ? await this.modules.declarationOf(id, callee.text) : null
        if (type) given = await this.givenByType(id, type)
        else if (declared) given = await this.givenBy(declared.id, declared.local)
      } else {
        const client = await this.clientCall(id, call, 'callbacks')
        if (client) given = [{ callback: 0, handle: 0, client }]
      }
      for (const { fn, callback } of inline) {
        const g = given.find((x) => x.callback === callback)
        const name = g ? params(fn)[g.handle] : null
        if (g && name && !rebound(fn, name)) out.push(...endpointsIn(file, serviceDir, fn, g.client, new Set([name])))
      }
    }
    return out
  }
}

/** The statements of each service run through such a handle. `modules` is loaded only when a file could hold one. */
export function sqlHandleReader(load: () => Promise<Modules>): (service: DiscoveredService, files: ReadonlyArray<{ content: string }>) => Promise<ExternalEndpoint[]> {
  let handles: Handles | undefined
  return async (service, files) => {
    if (!files.some((f) => SQL_RE.test(f.content))) return []
    const modules = await load()
    handles ??= new Handles(modules)
    const out: ExternalEndpoint[] = []
    for (const [id, file] of modules.files) {
      if (file.service !== service || !SQL_RE.test(file.content) || sqlClientIn(file.content)) continue
      out.push(...(await handles.endpoints(id, file, service.dir)))
    }
    return out
  }
}
