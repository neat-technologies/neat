import type Parser from 'tree-sitter'
import { clientCallSite, type ClientCallSite } from './client-site.js'
import { goImportName, goIsQualifiedType, goQualifiedName, goSingleBinding, goStringValue, parseGo, walkGo } from './go-ast.js'

// Go HTTP client call sites, for route matching (#1828, ADR-119). The Go sibling of the
// fetch / axios reader in route-match.ts. It reads three shapes:
//
//   http.Get("http://users/users/42")                    net/http package helpers
//   client.Post("http://orders/orders", ctype, body)     a *http.Client the file binds
//   req, _ := http.NewRequest("PUT", url, body)          a request that reaches Do
//   client.Do(req)
//   resty.New().R().Get("http://users/users")            resty request chains
//
// Nothing is guessed. The package must be imported in the file, under whatever name the import
// gives it, and a function that declares its own variable or parameter of that name is not
// talking about the package. Names are resolved in scope: a function sees what it binds and
// what the file binds at package level, never what another function binds. A name that is
// bound twice or assigned again resolves to nothing. A method on a receiver counts only when the file shows the receiver is an
// http.Client: bound to a client literal, declared with that type as a variable, parameter or
// struct field, or http.DefaultClient. A NewRequest counts only when the request it builds is
// passed to a Do call in the same file. The URL has to resolve from the file alone: a string
// literal, a name bound to one, `+` over those, or a fmt.Sprintf format. A part that only
// exists at runtime becomes `:param` and marks the site approximate, and a host that only
// exists at runtime leaves the site with no target (ADR-219).

const NET_HTTP = 'net/http'
const isResty = (p: string): boolean => /^github\.com\/go-resty\/resty(\/v\d+)?$/.test(p) || p === 'resty.dev/v3'

// net/http helpers that take the URL first and fix the method.
const HTTP_HELPERS = new Map([
  ['Get', 'GET'],
  ['Head', 'HEAD'],
  ['Post', 'POST'],
  ['PostForm', 'POST'],
])

// http.MethodGet and friends.
const HTTP_METHOD_CONSTANTS = new Map([
  ['MethodGet', 'GET'],
  ['MethodHead', 'HEAD'],
  ['MethodPost', 'POST'],
  ['MethodPut', 'PUT'],
  ['MethodPatch', 'PATCH'],
  ['MethodDelete', 'DELETE'],
  ['MethodConnect', 'CONNECT'],
  ['MethodOptions', 'OPTIONS'],
  ['MethodTrace', 'TRACE'],
])

const RESTY_VERBS = new Map([
  ['Get', 'GET'],
  ['Head', 'HEAD'],
  ['Post', 'POST'],
  ['Put', 'PUT'],
  ['Patch', 'PATCH'],
  ['Delete', 'DELETE'],
  ['Options', 'OPTIONS'],
])

const SPRINTF_VERB = /%[-+# 0]*\d*(?:\.\d+)?[a-zA-Z]/g

interface Url {
  url: string
  approximate: boolean
}

// Reconstruct the URL an expression names. null when the expression is not string-shaped at
// all (a call we do not know, a struct field), which leaves the call site unclaimed.
function reconstructUrl(node: Parser.SyntaxNode | null | undefined, strings: (name: string) => string | undefined, fmtName: string | null, depth = 0): Url | null {
  if (!node || depth > 8) return null
  const literal = goStringValue(node)
  if (literal !== null) return { url: literal, approximate: false }
  if (node.type === 'parenthesized_expression') return reconstructUrl(node.namedChild(0), strings, fmtName, depth + 1)
  if (node.type === 'identifier') {
    // A name the file does not bind to a literal is left alone here. Inside a `+` it stands
    // for runtime text (below); on its own there is no URL to read.
    const bound = strings(node.text)
    return bound !== undefined ? { url: bound, approximate: false } : null
  }
  if (node.type === 'binary_expression') {
    if (node.childForFieldName('operator')?.type !== '+') return null
    const left = reconstructUrl(node.childForFieldName('left'), strings, fmtName, depth + 1)
    const right = reconstructUrl(node.childForFieldName('right'), strings, fmtName, depth + 1)
    // A side that is not string-shaped still stands for some runtime text.
    const l = left ?? { url: ':param', approximate: true }
    const r = right ?? { url: ':param', approximate: true }
    if (left === null && right === null) return null
    return { url: l.url + r.url, approximate: l.approximate || r.approximate }
  }
  if (node.type === 'call_expression' && fmtName !== null) {
    if (goQualifiedName(node.childForFieldName('function'), fmtName) !== 'Sprintf') return null
    const format = goStringValue(node.childForFieldName('arguments')?.namedChild(0))
    if (format === null) return null
    const filled = format.replace(/%%/g, '%').replace(SPRINTF_VERB, ':param')
    return { url: filled, approximate: filled !== format.replace(/%%/g, '%') }
  }
  return null
}

// A value that constructs an http.Client: `http.Client{…}`, `&http.Client{…}`, `new(http.Client)`.
function isClientValue(node: Parser.SyntaxNode, http: string): boolean {
  let value = node
  if (value.type === 'unary_expression') value = value.childForFieldName('operand') ?? value
  if (value.type === 'composite_literal') return goIsQualifiedType(value.childForFieldName('type'), http, 'Client')
  if (value.type === 'call_expression' && value.childForFieldName('function')?.text === 'new') {
    return goIsQualifiedType(value.childForFieldName('arguments')?.namedChild(0), http, 'Client')
  }
  return false
}

// Whether a call chain starts from a resty request: some call up the chain is `.R()`.
function fromRestyRequest(node: Parser.SyntaxNode | null | undefined): boolean {
  let cursor = node
  for (let i = 0; cursor && i < 32; i++) {
    if (cursor.type !== 'call_expression') return false
    const fn = cursor.childForFieldName('function')
    if (fn?.type !== 'selector_expression') return false
    if (fn.childForFieldName('field')?.text === 'R' && cursor.childForFieldName('arguments')?.namedChildCount === 0) return true
    cursor = fn.childForFieldName('operand')
  }
  return false
}

// What one scope binds: the package level, or one top-level function with its closures.
interface Scope {
  // Every name the scope declares, so a local can shadow a package name or an import.
  declared: Set<string>
  // Names bound to exactly one string literal and never assigned again. null marks a name
  // that lost that standing: bound twice, or assigned.
  strings: Map<string, string | null>
  clients: Set<string>
  doneRequests: Set<string>
}

const newScope = (): Scope => ({ declared: new Set(), strings: new Map(), clients: new Set(), doneRequests: new Set() })

// The outermost function a node sits in, or null at package level. Closures share the scope of
// the function they are written in.
function owningFunction(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let owner: Parser.SyntaxNode | null = null
  for (let cursor = node.parent; cursor; cursor = cursor.parent) {
    if (cursor.type === 'function_declaration' || cursor.type === 'method_declaration' || cursor.type === 'func_literal') owner = cursor
  }
  return owner
}

export function goClientCallSitesFromSource(source: string, parser: Parser, knownHosts: Set<string>): ClientCallSite[] {
  // Cheap textual pre-check: most Go files import neither client.
  if (!source.includes(NET_HTTP) && !source.includes('resty')) return []
  const root = parseGo(parser, source).rootNode
  const http = goImportName(root, (p) => p === NET_HTTP, 'http')
  const resty = goImportName(root, isResty, 'resty')
  if (http === null && resty === null) return []
  const fmtName = goImportName(root, (p) => p === 'fmt', 'fmt')

  // First pass: what each scope binds.
  const packageScope = newScope()
  const scopes = new Map<number, Scope>()
  const scopeOf = (node: Parser.SyntaxNode): Scope => {
    const owner = owningFunction(node)
    if (owner === null) return packageScope
    let scope = scopes.get(owner.id)
    if (!scope) scopes.set(owner.id, (scope = newScope()))
    return scope
  }
  // Struct field names are not scoped: `s.client` reads the same in every method.
  const clientFields = new Set<string>()
  const isClientType = (node: Parser.SyntaxNode): boolean => http !== null && goIsQualifiedType(node.childForFieldName('type'), http, 'Client')

  walkGo(root, (node) => {
    const scope = scopeOf(node)
    const declare = (name: string, value: Parser.SyntaxNode | null): void => {
      const literal = value ? goStringValue(value) : null
      // A second declaration of a name leaves it standing for nothing we can read.
      scope.strings.set(name, scope.declared.has(name) || literal === null ? null : literal)
      scope.declared.add(name)
      if (value && http !== null && isClientValue(value, http)) scope.clients.add(name)
      else scope.clients.delete(name)
    }
    if (node.type === 'short_var_declaration') {
      const left = node.childForFieldName('left')
      const right = node.childForFieldName('right')
      const single = left?.namedChildCount === 1 && right?.namedChildCount === 1
      for (let i = 0; i < (left?.namedChildCount ?? 0); i++) {
        const name = left!.namedChild(i)
        if (name?.type === 'identifier') declare(name.text, single ? right!.namedChild(0) : null)
      }
    } else if (node.type === 'var_spec' || node.type === 'const_spec') {
      const binding = goSingleBinding(node)
      for (const name of node.childrenForFieldName('name')) declare(name.text, binding ? binding[1] : null)
      if (node.type === 'var_spec' && isClientType(node)) for (const name of node.childrenForFieldName('name')) scope.clients.add(name.text)
    } else if (node.type === 'parameter_declaration' || node.type === 'variadic_parameter_declaration') {
      for (const name of node.childrenForFieldName('name')) {
        declare(name.text, null)
        if (isClientType(node)) scope.clients.add(name.text)
      }
    } else if (node.type === 'field_declaration') {
      if (isClientType(node)) for (const name of node.childrenForFieldName('name')) clientFields.add(name.text)
    } else if (node.type === 'range_clause' || node.type === 'receive_statement' || node.type === 'type_switch_statement') {
      // Three more ways to declare a name from a runtime value: `for k, v := range m`,
      // `case u := <-ch` in a select, and `switch u := v.(type)`.
      const left = node.childForFieldName(node.type === 'type_switch_statement' ? 'alias' : 'left')
      for (let i = 0; i < (left?.namedChildCount ?? 0); i++) {
        const name = left!.namedChild(i)
        if (name?.type === 'identifier') declare(name.text, null)
      }
    } else if (node.type === 'assignment_statement' || node.type === 'inc_statement' || node.type === 'dec_statement') {
      // An assigned name no longer stands for the literal it was declared with, in the scope
      // that declares it.
      const left = node.childForFieldName('left') ?? node
      for (let i = 0; i < left.namedChildCount; i++) {
        const name = left.namedChild(i)
        if (name?.type !== 'identifier') continue
        const target = scope.declared.has(name.text) ? scope : packageScope
        target.strings.set(name.text, null)
        target.clients.delete(name.text)
      }
    } else if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function')
      if (fn?.type === 'selector_expression' && fn.childForFieldName('field')?.text === 'Do') {
        const arg = node.childForFieldName('arguments')?.namedChild(0)
        if (arg?.type === 'identifier') scope.doneRequests.add(arg.text)
      }
    }
  })

  const out: ClientCallSite[] = []
  walkGo(root, (node) => {
    const scope = scopeOf(node)
    // A package name is the package unless this function declares something of that name.
    const pkg = (name: string | null): string | null => (name !== null && !scope.declared.has(name) ? name : null)
    const httpHere = pkg(http)
    const restyHere = pkg(resty)
    const strings = (name: string): string | undefined => {
      const local = scope.declared.has(name)
      const value = (local ? scope : packageScope).strings.get(name)
      return value ?? undefined
    }
    const push = (urlNode: Parser.SyntaxNode | null | undefined, method: string | undefined, callNode: Parser.SyntaxNode): void => {
      const rec = reconstructUrl(urlNode, strings, pkg(fmtName))
      if (!rec) return
      const site = clientCallSite(rec, method, callNode.startPosition.row + 1, source, knownHosts)
      if (site) out.push(site)
    }
    // The method argument of NewRequest / Execute: a literal or an http.MethodX constant.
    const methodOf = (arg: Parser.SyntaxNode | null | undefined): string | undefined => {
      const literal = goStringValue(arg)
      if (literal !== null) return literal === '' ? 'GET' : literal.toUpperCase()
      if (httpHere === null) return undefined
      const constant = goQualifiedName(arg, httpHere)
      return constant ? HTTP_METHOD_CONSTANTS.get(constant) : undefined
    }

    // req, err := http.NewRequest(method, url, body), where req later reaches Do.
    if (httpHere !== null && (node.type === 'short_var_declaration' || node.type === 'assignment_statement' || node.type === 'var_spec')) {
      const left = node.childForFieldName('left') ?? node
      const right = node.childForFieldName('right') ?? node.childForFieldName('value')
      const call = right?.type === 'expression_list' ? right.namedChild(0) : right
      if (call?.type !== 'call_expression') return
      const name = goQualifiedName(call.childForFieldName('function'), httpHere)
      if (name !== 'NewRequest' && name !== 'NewRequestWithContext') return
      const bound = node.type === 'var_spec' ? node.childrenForFieldName('name')[0] : left.namedChild(0)
      if (bound?.type !== 'identifier' || !scope.doneRequests.has(bound.text)) return
      const args = call.childForFieldName('arguments')
      const at = name === 'NewRequest' ? 0 : 1
      push(args?.namedChild(at + 1), methodOf(args?.namedChild(at)), call)
      return
    }
    if (node.type !== 'call_expression') return
    const fn = node.childForFieldName('function')
    if (fn?.type !== 'selector_expression') return
    const field = fn.childForFieldName('field')?.text
    if (!field) return
    const operand = fn.childForFieldName('operand')
    const args = node.childForFieldName('arguments')

    if (http !== null && HTTP_HELPERS.has(field)) {
      // http.Get(url), or the same method on a receiver the file shows is an http.Client.
      const onPackage = httpHere !== null && operand?.type === 'identifier' && operand.text === httpHere
      const onDefault = httpHere !== null && goQualifiedName(operand, httpHere) === 'DefaultClient'
      const onLocal = operand?.type === 'identifier' && (scope.declared.has(operand.text) ? scope : packageScope).clients.has(operand.text)
      const onField = operand?.type === 'selector_expression' && clientFields.has(operand.childForFieldName('field')?.text ?? '')
      if (onPackage || onDefault || onLocal || onField) {
        push(args?.namedChild(0), HTTP_HELPERS.get(field), node)
        return
      }
    }
    if (restyHere !== null && fromRestyRequest(operand)) {
      if (RESTY_VERBS.has(field)) push(args?.namedChild(0), RESTY_VERBS.get(field), node)
      else if (field === 'Execute') push(args?.namedChild(1), methodOf(args?.namedChild(0)), node)
    }
  })
  return out
}
