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
// gives it. A method on a receiver counts only when the file shows the receiver is an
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
function reconstructUrl(node: Parser.SyntaxNode | null | undefined, strings: Map<string, string>, fmtName: string | null, depth = 0): Url | null {
  if (!node || depth > 8) return null
  const literal = goStringValue(node)
  if (literal !== null) return { url: literal, approximate: false }
  if (node.type === 'parenthesized_expression') return reconstructUrl(node.namedChild(0), strings, fmtName, depth + 1)
  if (node.type === 'identifier') {
    // A name the file does not bind to a literal is left alone here. Inside a `+` it stands
    // for runtime text (below); on its own there is no URL to read.
    const bound = strings.get(node.text)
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

// The trailing name of a receiver expression: `c` for `c`, `client` for `s.client`.
function receiverName(node: Parser.SyntaxNode | null | undefined): string | null {
  if (node?.type === 'identifier') return node.text
  if (node?.type === 'selector_expression') return node.childForFieldName('field')?.text ?? null
  return null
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

export function goClientCallSitesFromSource(source: string, parser: Parser, knownHosts: Set<string>): ClientCallSite[] {
  // Cheap textual pre-check: most Go files import neither client.
  if (!source.includes(NET_HTTP) && !source.includes('resty')) return []
  const root = parseGo(parser, source).rootNode
  const http = goImportName(root, (p) => p === NET_HTTP, 'http')
  const resty = goImportName(root, isResty, 'resty')
  if (http === null && resty === null) return []
  const fmtName = goImportName(root, (p) => p === 'fmt', 'fmt')

  // First pass: what the file binds. Names bound to a string literal, names that are an
  // http.Client, and request variables that are handed to Do.
  const strings = new Map<string, string>()
  const clients = new Set<string>()
  const doneRequests = new Set<string>()
  walkGo(root, (node) => {
    const binding = goSingleBinding(node)
    if (binding) {
      const [name, value] = binding
      const text = goStringValue(value)
      if (text !== null) strings.set(name, text)
      if (http !== null && isClientValue(value, http)) clients.add(name)
    }
    if (http !== null && (node.type === 'var_spec' || node.type === 'parameter_declaration' || node.type === 'field_declaration')) {
      if (goIsQualifiedType(node.childForFieldName('type'), http, 'Client')) {
        for (const name of node.childrenForFieldName('name')) clients.add(name.text)
      }
    }
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function')
      if (fn?.type === 'selector_expression' && fn.childForFieldName('field')?.text === 'Do') {
        const arg = node.childForFieldName('arguments')?.namedChild(0)
        if (arg?.type === 'identifier') doneRequests.add(arg.text)
      }
    }
  })

  const out: ClientCallSite[] = []
  const push = (urlNode: Parser.SyntaxNode | null | undefined, method: string | undefined, callNode: Parser.SyntaxNode): void => {
    const rec = reconstructUrl(urlNode, strings, fmtName)
    if (!rec) return
    const site = clientCallSite(rec, method, callNode.startPosition.row + 1, source, knownHosts)
    if (site) out.push(site)
  }
  // The method argument of NewRequest / Execute: a literal or an http.MethodX constant.
  const methodOf = (node: Parser.SyntaxNode | null | undefined): string | undefined => {
    const literal = goStringValue(node)
    if (literal !== null) return literal === '' ? 'GET' : literal.toUpperCase()
    if (http === null) return undefined
    const constant = goQualifiedName(node, http)
    return constant ? HTTP_METHOD_CONSTANTS.get(constant) : undefined
  }

  walkGo(root, (node) => {
    // req, err := http.NewRequest(method, url, body), where req later reaches Do.
    if (http !== null && (node.type === 'short_var_declaration' || node.type === 'assignment_statement' || node.type === 'var_spec')) {
      const left = node.childForFieldName('left') ?? node
      const right = node.childForFieldName('right') ?? node.childForFieldName('value')
      const call = right?.type === 'expression_list' ? right.namedChild(0) : right
      if (call?.type !== 'call_expression') return
      const name = goQualifiedName(call.childForFieldName('function'), http)
      if (name !== 'NewRequest' && name !== 'NewRequestWithContext') return
      const bound = node.type === 'var_spec' ? node.childrenForFieldName('name')[0] : left.namedChild(0)
      if (bound?.type !== 'identifier' || !doneRequests.has(bound.text)) return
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
      const onPackage = operand?.type === 'identifier' && operand.text === http
      const onDefault = goQualifiedName(operand, http) === 'DefaultClient'
      const name = receiverName(operand)
      const onClient = name !== null && clients.has(name) && !onPackage
      if (onPackage || onDefault || onClient) {
        push(args?.namedChild(0), HTTP_HELPERS.get(field), node)
        return
      }
    }
    if (resty !== null && fromRestyRequest(operand)) {
      if (RESTY_VERBS.has(field)) push(args?.namedChild(0), RESTY_VERBS.get(field), node)
      else if (field === 'Execute') push(args?.namedChild(1), methodOf(args?.namedChild(0)), node)
    }
  })
  return out
}
