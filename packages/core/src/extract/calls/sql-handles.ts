import type Parser from 'tree-sitter'
import type { SqlClient } from '../../compat.js'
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
// to its callback passes a handle its own client gave it. Anything less leaves the statement unread.

interface Given {
  /** Which argument of the helper is the callback, and which argument of the callback is the handle. */
  callback: number
  handle: number
  client: SqlClient
}

const INLINE = new Set(['arrow_function', 'function_expression'])
// A statement in a template or a string, in a file that names no client itself.
const SQL_RE = /[`'"]\s*(?:select|insert|update|delete|with)\s/i

function params(fn: Parser.SyntaxNode): Array<string | null> {
  const one = fn.childForFieldName('parameter')
  if (one) return [one.text]
  return (fn.childForFieldName('parameters')?.namedChildren ?? [])
    .filter((p) => p.type !== 'comment')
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

  async endpoints(id: string, file: ModuleFile, serviceDir: string): Promise<ExternalEndpoint[]> {
    const out: ExternalEndpoint[] = []
    const root = this.modules.parse(file)
    for (const call of calls(root)) {
      const inline = argsOf(call).flatMap((fn, callback) => (INLINE.has(fn.type) ? [{ fn, callback }] : []))
      if (inline.length === 0) continue
      const callee = call.childForFieldName('function')
      let given: Given[] = []
      if (callee?.type === 'identifier') {
        const declared = await this.modules.declarationOf(id, callee.text)
        if (declared) given = await this.givenBy(declared.id, declared.local)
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
