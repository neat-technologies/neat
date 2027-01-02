import path from 'node:path'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import type { ExtractedConfidenceKind, GraphEdge, RouteNode } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  confidenceForExtracted,
  isPageRoute,
  passesExtractedFloor,
  serviceId,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { isTestPath, makeEdgeId, type DiscoveredService } from '../shared.js'
import { recordExtractionError, noteExtractedDropped } from '../errors.js'
import { normalizePathTemplate } from '../routes.js'
import {
  buildServiceHostIndex,
  ensureFileNode,
  loadSourceFiles,
  toPosix,
} from './shared.js'
import { declared } from '../declare.js'
import { clientCallSite, type ClientCallSite } from './client-site.js'
import { makeGoParser } from './go-ast.js'
import { goClientCallSitesFromSource } from './go-http.js'
import { makePythonParser, pythonClientCallSitesFromSource } from './python-http.js'

export type { ClientCallSite } from './client-site.js'

// Cross-service contract matching (ADR-119). This is the bridge between the two
// static islands: a client call site names a URL (host + method + path); a
// server RouteNode (extracted by routes.ts) declares (method, path-template).
// When a client call's (host→service, method, normalised path) resolves to a
// server route, this producer mints a route-grained EXTRACTED CALLS edge from
// the client's FileNode to the server's RouteNode. It reuses the host→service
// resolution the HTTP producers share (buildServiceHostIndex / urlMatchesHost),
// adding path-template matching for the route half.
//
// The edge pairs with the OBSERVED server-span edge landing on the same
// RouteNode (#576), giving get_divergences a file-precise, two-sided comparison
// at route grain instead of only at service grain.
//
// Mainstream clients only. JS/TS: `fetch`, `axios` (default instance + method calls),
// and node `http`/`https` `.request`/`.get`. Go: `net/http` and resty (go-http.ts). The host and path must sit in the
// same URL literal (or template literal) for a match — split base-URL + path
// across variables is out of scope for this slice.

const PARSE_CHUNK = 16384

function parseSource(parser: Parser, source: string): Parser.Tree {
  return parser.parse((index: number) =>
    index >= source.length ? '' : source.slice(index, index + PARSE_CHUNK),
  )
}

function makeJsParser(): Parser {
  const p = new Parser()
  p.setLanguage(JavaScript)
  return p
}

const JS_CLIENT_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])
const AXIOS_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request'])

// ── AST helpers ─────────────────────────────────────────────────────────────

function walk(node: Parser.SyntaxNode, visit: (n: Parser.SyntaxNode) => void): void {
  visit(node)
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) walk(child, visit)
  }
}

// Resolve an expression node to a static string when the file alone determines
// it: a string / no-substitution template literal, an identifier bound to one
// earlier in the file, or the literal side of a `||` / `??` default (the
// `process.env.X || 'http://localhost'` shape). Returns null for anything
// computed at runtime. This is what turns an interpolated base URL held in a
// `const` back into a real host instead of a `:param` (ADR-219).
function resolveStaticString(
  node: Parser.SyntaxNode | null,
  constMap: Map<string, string>,
  depth = 0,
): string | null {
  if (!node || depth > 4) return null
  if (node.type === 'string') return stringText(node)
  if (node.type === 'template_string') {
    let out = ''
    let sawSub = false
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i)
      if (!child) continue
      if (child.type === 'string_fragment') out += child.text
      else if (child.type === 'template_substitution') sawSub = true
    }
    return sawSub ? null : out
  }
  if (node.type === 'identifier') return constMap.get(node.text) ?? null
  if (node.type === 'binary_expression') {
    const op = node.childForFieldName('operator')?.text
    // `a + b`: a value only when both sides are (`BASE + '/v1'`), as Go's constant concatenation (#2739). It used to
    // take the left side alone, so `const API = BASE + '/v1'` read as BASE.
    if (op === '+') {
      const left = resolveStaticString(node.childForFieldName('left'), constMap, depth + 1)
      const right = left === null ? null : resolveStaticString(node.childForFieldName('right'), constMap, depth + 1)
      return left !== null && right !== null ? left + right : null
    }
    if (op !== '||' && op !== '??') return null
    // `a || b` / `a ?? b` — take whichever side resolves. Covers an env read
    // with a literal dev default, where the literal is the statically-known value.
    const left = resolveStaticString(node.childForFieldName('left'), constMap, depth + 1)
    if (left !== null) return left
    return resolveStaticString(node.childForFieldName('right'), constMap, depth + 1)
  }
  if (node.type === 'parenthesized_expression') {
    return resolveStaticString(node.namedChild(0), constMap, depth + 1)
  }
  return null
}

// Build identifier → static-string bindings from the file's declarations, so an
// interpolated base URL held in a variable (`const API_BASE = 'http://api'`) can
// be substituted back into the URL. Document-order pass; later writes win. This
// deliberately doesn't model block scope or reassignment — the target is the
// common module-level base-URL const, not a general dataflow.
function collectStaticStringBindings(root: Parser.SyntaxNode): Map<string, string> {
  const map = new Map<string, string>()
  walk(root, (node) => {
    if (node.type !== 'variable_declarator') return
    const name = node.childForFieldName('name')
    if (!name || name.type !== 'identifier') return
    const resolved = resolveStaticString(node.childForFieldName('value'), map)
    if (resolved !== null) map.set(name.text, resolved)
  })
  return map
}

// Reconstruct the URL text a string / template-string argument names, resolving
// interpolations back to their static values where the file determines them (a
// base URL held in a const, ADR-219). A substitution that stays unresolvable
// becomes `:param` and marks the result approximate: `/users/${id}` →
// `/users/:param` (approximate), `${API_BASE}/x` with `API_BASE` a const → the
// real base + `/x` (exact). Returns null for anything that isn't a string-ish
// literal.
function reconstructUrl(
  node: Parser.SyntaxNode,
  constMap: Map<string, string>,
): { url: string; approximate: boolean } | null {
  if (node.type === 'string') {
    const s = stringText(node)
    return s === null ? null : { url: s, approximate: false }
  }
  if (node.type === 'template_string') {
    let out = ''
    let approximate = false
    let sawPart = false
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i)
      if (!child) continue
      if (child.type === 'string_fragment') {
        out += child.text
        sawPart = true
      } else if (child.type === 'template_substitution') {
        sawPart = true
        const resolved = resolveStaticString(child.namedChild(0), constMap)
        if (resolved !== null) out += resolved
        else {
          out += ':param'
          approximate = true
        }
      }
    }
    // A template with no fragments/subs (empty) — fall back to stripped text.
    if (!sawPart) {
      const raw = node.text
      return { url: raw.length >= 2 ? raw.slice(1, -1) : '', approximate: false }
    }
    return { url: out, approximate }
  }
  // `BASE + '/users/' + id` (#2739): each part as a template's would be, a constant base resolved, anything else
  // `:param`. Only when some part is a string, so `a + b` over numbers or objects is no URL.
  if (node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+') {
    const parts: Parser.SyntaxNode[] = []
    const flatten = (n: Parser.SyntaxNode | null): void => {
      if (!n) return
      if (n.type === 'parenthesized_expression' && n.namedChild(0)) return flatten(n.namedChild(0))
      if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '+') {
        flatten(n.childForFieldName('left'))
        flatten(n.childForFieldName('right'))
      } else parts.push(n)
    }
    flatten(node)
    if (parts.length > 16 || !parts.some((p) => p.type === 'string' || p.type === 'template_string')) return null
    let url = ''
    let approximate = false
    for (const part of parts) {
      const literal = part.type === 'string' || part.type === 'template_string' ? reconstructUrl(part, constMap) : null
      const resolved = literal ? literal.url : resolveStaticString(part, constMap)
      if (literal?.approximate) approximate = true
      if (resolved !== null) url += resolved
      else {
        url += ':param'
        approximate = true
      }
    }
    return { url, approximate }
  }
  return null
}

// The values an object literal gives `key`, quoted or bare, in source order.
function valuesOfKey(objNode: Parser.SyntaxNode, key: string): Array<Parser.SyntaxNode | null> {
  const out: Array<Parser.SyntaxNode | null> = []
  for (let i = 0; i < objNode.namedChildCount; i++) {
    const pair = objNode.namedChild(i)
    if (!pair || pair.type !== 'pair') continue
    const k = pair.childForFieldName('key')
    const kText = k ? (k.type === 'string' ? stringText(k) : k.text) : null
    if (kText === key) out.push(pair.childForFieldName('value'))
  }
  return out
}

// Read the `method` string off an options / config object (`{ method: 'POST' }`).
function methodFromOptions(objNode: Parser.SyntaxNode): string | undefined {
  for (const v of valuesOfKey(objNode, 'method')) {
    if (v && (v.type === 'string' || v.type === 'template_string')) {
      const s = stringText(v)
      return s ? s.toUpperCase() : undefined
    }
  }
  return undefined
}

function stringText(node: Parser.SyntaxNode): string | null {
  if (node.type === 'string') {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i)
      if (child?.type === 'string_fragment') return child.text
    }
    return ''
  }
  return null
}

// The URL string a config object names (`axios({ url: '…', method })`).
function urlNodeFromConfig(objNode: Parser.SyntaxNode): Parser.SyntaxNode | null {
  return valuesOfKey(objNode, 'url')[0] ?? null
}

// Whether a reconstructed path carries at least one literal segment to anchor
// which route it names. A path that is entirely dynamic once normalised — a lone
// `/:param` from a computed first segment — matches any same-arity `/:id` route
// with no literal evidence, so it must not mint a confident edge (ADR-219). A
// literal segment (`/charges/:param`) pins the match to a specific route family.
function pathHasLiteralAnchor(pathTemplate: string): boolean {
  const segs = normalizePathTemplate(pathTemplate)
    .split('/')
    .filter((s) => s.length > 0)
  if (segs.length === 0) return false
  return segs.some((s) => s !== ':param')
}

// ── client call-site recognition ────────────────────────────────────────────

// Extract every recognised HTTP client call site whose URL literal names a
// known host. Each site carries the method (when statically determinable) and
// the path-template, ready to be matched against the server route table.
const JS_FUNCTIONS = new Set(['function_declaration', 'function_expression', 'function', 'arrow_function', 'method_definition', 'generator_function_declaration', 'generator_function'])

// The names the functions around `node` bind to runtime values: their parameters, and locals whose value isn't a
// static string. Those shadow a file-level constant of the same name.
function runtimeBoundInFunctions(node: Parser.SyntaxNode): Set<string> {
  const out = new Set<string>()
  for (let f: Parser.SyntaxNode | null = node.parent; f; f = f.parent) {
    if (!JS_FUNCTIONS.has(f.type)) continue
    const params = f.childForFieldName('parameters') ?? f.childForFieldName('parameter')
    if (params) walk(params, (n) => { if (n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') out.add(n.text) })
    const body = f.childForFieldName('body')
    if (!body) continue
    walk(body, (n) => {
      if (n.type !== 'variable_declarator') return
      const name = n.childForFieldName('name')
      if (name?.type !== 'identifier') return
      const value = n.childForFieldName('value')
      if (!value || (value.type !== 'string' && !(value.type === 'template_string' && !value.text.includes('${')))) out.add(name.text)
    })
  }
  return out
}

export function clientCallSitesFromSource(
  source: string,
  parser: Parser,
  knownHosts: Set<string>,
): ClientCallSite[] {
  const tree = parseSource(parser, source)
  const out: ClientCallSite[] = []
  // File-level static bindings, so an interpolated base URL held in a const
  // resolves back to its real host instead of collapsing to `:param` (ADR-219).
  const constMap = collectStaticStringBindings(tree.rootNode)

  const push = (
    urlNode: Parser.SyntaxNode,
    method: string | undefined,
    callNode: Parser.SyntaxNode,
  ): void => {
    // A name the enclosing function binds to a value known only at runtime (a parameter, or a local that isn't a
    // string) is that value, not a file-level constant of the same name (#2739, as go-http.ts scopes names).
    const shadowed = runtimeBoundInFunctions(callNode)
    const scoped = shadowed.size === 0 ? constMap : new Map([...constMap].filter(([k]) => !shadowed.has(k)))
    const rec = reconstructUrl(urlNode, scoped)
    if (!rec) return
    const site = clientCallSite(rec, method, callNode.startPosition.row + 1, source, knownHosts)
    if (site) out.push(site)
  }

  walk(tree.rootNode, (node) => {
    if (node.type !== 'call_expression') return
    const fn = node.childForFieldName('function')
    if (!fn) return
    const args = node.childForFieldName('arguments')
    const first = args?.namedChild(0)
    if (!first) return

    // fetch(url, opts?) — global or member (globalThis.fetch).
    const fnName =
      fn.type === 'identifier'
        ? fn.text
        : fn.type === 'member_expression'
          ? (fn.childForFieldName('property')?.text ?? '')
          : ''

    if (fn.type === 'identifier' && fnName === 'fetch') {
      const opts = args?.namedChild(1)
      const method = opts && opts.type === 'object' ? (methodFromOptions(opts) ?? 'GET') : 'GET'
      push(first, method, node)
      return
    }

    // axios(url | config) — default instance called directly.
    if (fn.type === 'identifier' && fnName === 'axios') {
      if (first.type === 'object') {
        const urlNode = urlNodeFromConfig(first)
        if (urlNode) push(urlNode, methodFromOptions(first) ?? 'GET', node)
      } else {
        const opts = args?.namedChild(1)
        const method = opts && opts.type === 'object' ? (methodFromOptions(opts) ?? 'GET') : 'GET'
        push(first, method, node)
      }
      return
    }

    if (fn.type === 'member_expression') {
      const obj = fn.childForFieldName('object')
      const objName = obj?.text ?? ''

      // axios.get('/x') / axios.post('/x', body) / axios.request({ url, method }).
      if (objName === 'axios' && AXIOS_METHODS.has(fnName)) {
        if (fnName === 'request' && first.type === 'object') {
          const urlNode = urlNodeFromConfig(first)
          if (urlNode) push(urlNode, methodFromOptions(first) ?? 'GET', node)
        } else {
          push(first, fnName.toUpperCase(), node)
        }
        return
      }

      // node http/https .request(url, …) / .get(url, …).
      if ((objName === 'http' || objName === 'https') && (fnName === 'request' || fnName === 'get')) {
        const opts = args?.namedChild(1)
        const method =
          opts && opts.type === 'object'
            ? (methodFromOptions(opts) ?? (fnName === 'get' ? 'GET' : 'GET'))
            : 'GET'
        push(first, method, node)
        return
      }
    }
  })

  return out
}

// ── route index + matching ──────────────────────────────────────────────────

interface RouteEntry {
  method: string // upper, or 'ALL'
  normalizedPath: string
  routeNodeId: string
}

// Group every RouteNode in the graph by its owning ServiceNode id, keyed for
// (method, normalised-path) lookup. Built once per pass so client matching is a
// map read, not a graph scan per call site.
function buildRouteIndex(graph: NeatGraph): Map<string, RouteEntry[]> {
  const index = new Map<string, RouteEntry[]>()
  graph.forEachNode((_id, attrs) => {
    const node = attrs as unknown as { type?: string }
    // A declared page is no API client's target (static-extraction.md, neat#2452).
    if (node.type !== NodeType.RouteNode || isPageRoute(attrs)) return
    const route = attrs as unknown as RouteNode
    const owner = serviceId(route.service)
    const entry: RouteEntry = {
      method: route.method.toUpperCase(),
      normalizedPath: normalizePathTemplate(route.pathTemplate),
      routeNodeId: route.id,
    }
    const list = index.get(owner)
    if (list) list.push(entry)
    else index.set(owner, [entry])
  })
  return index
}

// A client call matches a route when the normalised paths agree and the methods
// are compatible: exact, or the route is method-agnostic (`ALL`), or the client
// method couldn't be read statically.
function findRoute(
  entries: RouteEntry[],
  method: string | undefined,
  normalizedPath: string,
): RouteEntry | undefined {
  return entries.find(
    (e) =>
      e.normalizedPath === normalizedPath &&
      (e.method === 'ALL' || method === undefined || e.method === method),
  )
}

export async function addRouteCallEdges(
  graph: NeatGraph,
  services: DiscoveredService[],
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  const jsParser = makeJsParser()
  const goParser = makeGoParser()
  const pyParser = makePythonParser()
  const { knownHosts, hostToNodeId } = buildServiceHostIndex(services)
  const routeIndex = buildRouteIndex(graph)
  if (routeIndex.size === 0) return { nodesAdded: 0, edgesAdded: 0 }

  let nodesAdded = 0
  let edgesAdded = 0

  for (const service of services) {
    const files = await loadSourceFiles(service.dir, service.excludeDirs)
    // One edge per (client file, route) pair even if a file calls the route on
    // several lines (function grain is deferred, matching http.ts).
    const seen = new Set<string>()
    for (const file of files) {
      // ADR-065 #1 — test-scope exclusion.
      if (isTestPath(file.path)) continue
      const ext = path.extname(file.path)
      const isGo = ext === '.go'
      const isPy = ext === '.py'
      if (!isGo && !isPy && !JS_CLIENT_EXTENSIONS.has(ext)) continue

      let sites: ClientCallSite[]
      try {
        sites = isGo
          ? goClientCallSitesFromSource(file.content, goParser, knownHosts)
          : isPy
            ? pythonClientCallSitesFromSource(file.content, pyParser, knownHosts)
            : clientCallSitesFromSource(file.content, jsParser, knownHosts)
      } catch (err) {
        recordExtractionError('route-match call extraction', file.path, err)
        continue
      }
      if (sites.length === 0) continue

      const relFile = toPosix(path.relative(service.dir, file.path))
      for (const site of sites) {
        // An unresolved base URL has no host to attribute the call to. It is
        // still a recognised call site (file-awareness §1), so materialise the
        // file and record an approximate drop — visible under the rejected log /
        // diagnostic floor, never a silent miss (ADR-219).
        if (site.host === null) {
          const dedupKey = `${relFile}|unresolved-host`
          if (seen.has(dedupKey)) continue
          seen.add(dedupKey)
          const { fileNodeId, nodesAdded: n, edgesAdded: e } = ensureFileNode(
            graph,
            service.pkg.name,
            service.node.id,
            relFile,
          )
          nodesAdded += n
          edgesAdded += e
          noteExtractedDropped({
            source: fileNodeId,
            target: 'route:unresolved',
            type: EdgeType.CALLS,
            confidence: confidenceForExtracted('reconstructed-approximate'),
            confidenceKind: 'reconstructed-approximate',
            evidence: {
              file: relFile,
              line: site.line,
              snippet: site.snippet,
              method: site.method,
              approximate: true,
              reason: site.reason,
            },
          })
          continue
        }

        const serverServiceId = hostToNodeId.get(site.host)
        // Skip a self-call (intra-service — no cross-service contract to match,
        // mirroring http.ts).
        if (!serverServiceId || serverServiceId === service.node.id) continue
        const entries = routeIndex.get(serverServiceId)
        if (!entries) continue
        const normalizedPath = normalizePathTemplate(site.pathTemplate)
        const match = findRoute(entries, site.method, normalizedPath)
        if (!match) continue

        const dedupKey = `${relFile}|${match.routeNodeId}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)

        // The matched call site is a parsed fact — the client FileNode and its
        // service ──CONTAINS──▶ file edge materialise regardless (file-awareness
        // §1). Only the file→route edge is gated by the precision floor.
        const { fileNodeId, nodesAdded: n, edgesAdded: e } = ensureFileNode(
          graph,
          service.pkg.name,
          service.node.id,
          relFile,
        )
        nodesAdded += n
        edgesAdded += e

        // Reconstruction-fidelity grade (ADR-219). A fully-resolved URL — literal,
        // or with every interpolation resolved from scope — grades
        // verified-call-site (0.85): both endpoints are recognised and the client
        // URL is faithful. A URL that stayed approximate keeps that grade only
        // when a literal path segment anchors which route it names
        // (`/charges/:param`); an all-dynamic path (`/:param` from a computed
        // segment) has no literal evidence of the target and grades
        // reconstructed-approximate, below the precision floor — refused under the
        // default floor, visible with its reason when the floor is lowered.
        const anchored = pathHasLiteralAnchor(site.pathTemplate)
        const confidenceKind: ExtractedConfidenceKind =
          site.approximate && !anchored ? 'reconstructed-approximate' : 'verified-call-site'
        const confidence = confidenceForExtracted(confidenceKind)
        const ev = {
          file: relFile,
          line: site.line,
          snippet: site.snippet,
          method: site.method ?? match.method,
          pathTemplate: site.pathTemplate,
          ...(confidenceKind === 'reconstructed-approximate'
            ? { approximate: true, reason: site.reason }
            : {}),
        }
        if (!passesExtractedFloor(confidence)) {
          noteExtractedDropped({
            source: fileNodeId,
            target: match.routeNodeId,
            type: EdgeType.CALLS,
            confidence,
            confidenceKind,
            evidence: ev,
          })
          continue
        }
        const edgeId = makeEdgeId(fileNodeId, match.routeNodeId, EdgeType.CALLS)
        declared(graph, 'edge', edgeId)
        if (!graph.hasEdge(edgeId)) {
          const edge: GraphEdge = {
            id: edgeId,
            source: fileNodeId,
            target: match.routeNodeId,
            type: EdgeType.CALLS,
            provenance: Provenance.EXTRACTED,
            confidence,
            evidence: ev,
          }
          graph.addEdgeWithKey(edgeId, fileNodeId, match.routeNodeId, edge)
          edgesAdded++
        }
      }
    }
  }

  return { nodesAdded, edgesAdded }
}
