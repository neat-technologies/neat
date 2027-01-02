import Parser from 'tree-sitter'
import Python from 'tree-sitter-python'
import { clientCallSite, type ClientCallSite } from './client-site.js'

// Python's outbound HTTP calls for route matching (#2739), the sibling of go-http.ts and route-match.ts's JavaScript
// reader. `requests` and `httpx`, called as the module (`requests.get(url)`, `httpx.post(url=...)`,
// `requests.request("GET", url)`). The URL is read as Go reads one: a string, an f-string, or `+` over them, with a
// module-level constant resolved (`BASE = "http://users"`) and anything else a `:param`. A name the enclosing function
// binds (a parameter, an assignment, a loop or `with` target) is never taken for the module's constant: its value is
// only known at runtime, so it gives no host and no edge.

const CLIENT_MODULES = new Set(['requests', 'httpx'])
const VERBS = new Map([
  ['get', 'GET'],
  ['post', 'POST'],
  ['put', 'PUT'],
  ['patch', 'PATCH'],
  ['delete', 'DELETE'],
  ['head', 'HEAD'],
  ['options', 'OPTIONS'],
])

export function makePythonParser(): Parser {
  const p = new Parser()
  p.setLanguage(Python)
  return p
}

const CHUNK = 16384
function parse(parser: Parser, source: string): Parser.Tree {
  return parser.parse((i: number) => (i >= source.length ? '' : source.slice(i, i + CHUNK)))
}

function walk(node: Parser.SyntaxNode, visit: (n: Parser.SyntaxNode) => void): void {
  visit(node)
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i)
    if (c) walk(c, visit)
  }
}

// The names this file imports the two clients under: `import requests`, `import httpx as hx`.
function clientAliases(root: Parser.SyntaxNode): Set<string> {
  const out = new Set<string>()
  walk(root, (n) => {
    if (n.type !== 'import_statement') return
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i)
      if (c?.type === 'dotted_name' && CLIENT_MODULES.has(c.text)) out.add(c.text)
      if (c?.type === 'aliased_import') {
        const name = c.childForFieldName('name')?.text
        const alias = c.childForFieldName('alias')?.text
        if (name && alias && CLIENT_MODULES.has(name)) out.add(alias)
      }
    }
  })
  return out
}

// A plain string's value, or null for an f-string or anything with an escape we don't model.
function plainString(node: Parser.SyntaxNode): string | null {
  if (node.type === 'concatenated_string') {
    let v = ''
    for (let i = 0; i < node.namedChildCount; i++) {
      const part = plainString(node.namedChild(i)!)
      if (part === null) return null
      v += part
    }
    return v
  }
  if (node.type !== 'string') return null
  let v = ''
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i)!
    if (c.type === 'interpolation') return null
    if (c.type === 'string_content' || c.type === 'escape_sequence') v += c.text
  }
  return v
}

// Module-level constants: `NAME = "..."` (or `+` over constants and strings) at the top of the file, assigned once.
function moduleConstants(root: Parser.SyntaxNode): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (let i = 0; i < root.namedChildCount; i++) {
    const stmt = root.namedChild(i)
    if (stmt?.type !== 'expression_statement') continue
    const a = stmt.namedChild(0)
    if (a?.type !== 'assignment') continue
    const left = a.childForFieldName('left')
    if (left?.type !== 'identifier') continue
    const value = staticValue(a.childForFieldName('right'), out, 0)
    // Assigned twice at module level: it stands for nothing we can read.
    out.set(left.text, out.has(left.text) ? null : value)
  }
  return out
}

function staticValue(node: Parser.SyntaxNode | null, consts: Map<string, string | null>, depth: number): string | null {
  if (!node || depth > 4) return null
  const s = plainString(node)
  if (s !== null) return s
  if (node.type === 'identifier') return consts.get(node.text) ?? null
  if (node.type === 'parenthesized_expression') return staticValue(node.namedChild(0), consts, depth + 1)
  if (node.type === 'binary_operator' && node.childForFieldName('operator')?.text === '+') {
    const l = staticValue(node.childForFieldName('left'), consts, depth + 1)
    const r = l === null ? null : staticValue(node.childForFieldName('right'), consts, depth + 1)
    return l !== null && r !== null ? l + r : null
  }
  return null
}

// The names a function binds itself, in the functions a node sits in: those shadow the module's constants.
function boundInFunctions(node: Parser.SyntaxNode): Set<string> {
  const out = new Set<string>()
  for (let f: Parser.SyntaxNode | null = node.parent; f; f = f.parent) {
    if (f.type !== 'function_definition' && f.type !== 'lambda') continue
    const params = f.childForFieldName('parameters')
    if (params) walk(params, (n) => { if (n.type === 'identifier') out.add(n.text) })
    const body = f.childForFieldName('body')
    if (!body) continue
    walk(body, (n) => {
      if (n.type === 'assignment' || n.type === 'augmented_assignment') {
        const left = n.childForFieldName('left')
        if (left) walk(left, (m) => { if (m.type === 'identifier') out.add(m.text) })
      } else if (n.type === 'for_statement' || n.type === 'for_in_clause') {
        const left = n.childForFieldName('left')
        if (left) walk(left, (m) => { if (m.type === 'identifier') out.add(m.text) })
      } else if (n.type === 'as_pattern' || n.type === 'with_item') {
        walk(n, (m) => { if (m.type === 'as_pattern_target') walk(m, (k) => { if (k.type === 'identifier') out.add(k.text) }) })
      } else if (n.type === 'global_statement') {
        // `global NAME` reads the module's own: not bound here.
        for (let i = 0; i < n.namedChildCount; i++) out.delete(n.namedChild(i)!.text)
      }
    })
  }
  return out
}

// The URL an expression names: a string, an f-string, or `+` over parts. `:param` for what isn't known statically;
// null when nothing in it is a string.
function reconstruct(node: Parser.SyntaxNode, resolve: (name: string) => string | null): { url: string; approximate: boolean } | null {
  const parts: Parser.SyntaxNode[] = []
  const flatten = (n: Parser.SyntaxNode | null): void => {
    if (!n) return
    if (n.type === 'parenthesized_expression' && n.namedChild(0)) return flatten(n.namedChild(0))
    if (n.type === 'binary_operator' && n.childForFieldName('operator')?.text === '+') {
      flatten(n.childForFieldName('left'))
      flatten(n.childForFieldName('right'))
    } else parts.push(n)
  }
  flatten(node)
  if (parts.length > 16) return null
  // A bare name is a URL only when it resolves: one that doesn't may be anything.
  if (parts.length === 1 && parts[0]!.type === 'identifier') {
    const v = resolve(parts[0]!.text)
    return v === null ? null : { url: v, approximate: false }
  }
  if (!parts.some((p) => p.type === 'string' || p.type === 'concatenated_string')) return null
  let url = ''
  let approximate = false
  const add = (v: string | null): void => {
    if (v !== null) url += v
    else {
      url += ':param'
      approximate = true
    }
  }
  for (const part of parts) {
    if (part.type === 'string') {
      for (let i = 0; i < part.namedChildCount; i++) {
        const c = part.namedChild(i)!
        if (c.type === 'string_content' || c.type === 'escape_sequence') url += c.text
        else if (c.type === 'interpolation') {
          const expr = c.namedChild(0)
          add(expr?.type === 'identifier' ? resolve(expr.text) : null)
        }
      }
    } else if (part.type === 'concatenated_string') add(plainString(part))
    else if (part.type === 'identifier') add(resolve(part.text))
    else add(null)
  }
  return { url, approximate }
}

export function pythonClientCallSitesFromSource(source: string, parser: Parser, knownHosts: Set<string>): ClientCallSite[] {
  // Cheap textual pre-check: most Python files use neither client.
  if (!source.includes('requests') && !source.includes('httpx')) return []
  const root = parse(parser, source).rootNode
  const clients = clientAliases(root)
  if (clients.size === 0) return []
  const consts = moduleConstants(root)
  const out: ClientCallSite[] = []
  walk(root, (node) => {
    if (node.type !== 'call') return
    const fn = node.childForFieldName('function')
    if (fn?.type !== 'attribute') return
    const object = fn.childForFieldName('object')
    const attr = fn.childForFieldName('attribute')?.text
    if (object?.type !== 'identifier' || !clients.has(object.text) || !attr) return
    const args = node.childForFieldName('arguments')
    if (!args) return
    const positional: Parser.SyntaxNode[] = []
    let urlKw: Parser.SyntaxNode | null = null
    let methodKw: Parser.SyntaxNode | null = null
    for (let i = 0; i < args.namedChildCount; i++) {
      const a = args.namedChild(i)!
      if (a.type === 'keyword_argument') {
        const k = a.childForFieldName('name')?.text
        if (k === 'url') urlKw = a.childForFieldName('value')
        if (k === 'method') methodKw = a.childForFieldName('value')
      } else if (a.type !== 'comment') positional.push(a)
    }
    let method: string | undefined
    let urlNode: Parser.SyntaxNode | null
    if (attr === 'request') {
      const m = methodKw ?? positional[0] ?? null
      const mv = m ? plainString(m) : null
      method = mv ? mv.toUpperCase() : undefined
      urlNode = urlKw ?? (methodKw ? positional[0] : positional[1]) ?? null
    } else {
      method = VERBS.get(attr)
      if (!method) return
      urlNode = urlKw ?? positional[0] ?? null
    }
    if (!urlNode) return
    const shadowed = boundInFunctions(node)
    const resolve = (name: string): string | null => (shadowed.has(name) ? null : consts.get(name) ?? null)
    const rec = reconstruct(urlNode, resolve)
    if (!rec) return
    const site = clientCallSite(rec, method, node.startPosition.row + 1, source, knownHosts)
    if (site) out.push(site)
  })
  return out
}
