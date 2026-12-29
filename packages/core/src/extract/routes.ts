import path from 'node:path'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import Python from 'tree-sitter-python'
import Go from 'tree-sitter-go'
import Ruby from 'tree-sitter-ruby'
import Php from 'tree-sitter-php'
import Rust from 'tree-sitter-rust'
import type { GraphEdge, RouteNode } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  confidenceForExtracted,
  extractedEdgeId,
  routeId,
} from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { isTestOrFixturePath, type DiscoveredService } from './shared.js'
import { noteUnresolvedRoutePrefix, recordExtractionError } from './errors.js'
import { djangoMounts, type DjangoMount } from './django-mounts.js'
import { pyStaticStringText, pythonMountPrefixes, type MountedPrefix, type UnresolvedRoutePrefix } from './python-mounts.js'
import { loadSourceFiles, snippet, toPosix, type SourceFile } from './calls/shared.js'
import { resolveJsImport, loadTsPathConfig, type TsPathConfig } from './imports.js'
import { nextSegment, readNextPages } from './next-pages.js'
import { retireUndeclaredRoutes, upsertRouteNode } from './route-node.js'
import { canonicalizeTemplate } from '../identity/route.js'
import { GRAMMAR_BY_EXT } from './symbols.js'
import { declared } from './declare.js'

// Server-route extraction (ADR-119). Reads a mainstream router's route table —
// Express (`app.get`/`router.post`/…), Fastify (`fastify.get`, `fastify.route`),
// Next.js (app-router `route.*` handlers, pages `api/` handlers) — and
// materialises each route as a RouteNode at (method, path-template) grain, owned
// by its service through a `service ──CONTAINS──▶ route` edge. This is the
// server half of the static contract-matching in calls/route-match.ts: a
// client call site is matched to the route it names, bridging the two static
// islands into a route-grained cross-service CALLS edge.
//
// Scope is mainstream routers only, gated by manifest dependency (the extensible
// registry pattern — coverage grows one router at a time, not by exhaustive
// heuristics). A service with none of these deps is skipped.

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

// A JS-family file is parsed with the grammar its extension names (`GRAMMAR_BY_EXT`, the one symbols.ts and
// actions.ts use): `.ts` / `.tsx` through tree-sitter-typescript. Under the JavaScript grammar, TypeScript syntax is
// a parse error, and tree-sitter's recovery can swallow a whole exported handler into an ERROR node (neat#2368).
function jsFamilyParsers(): (file: string) => Parser {
  const byGrammar = new Map<unknown, Parser>()
  const fallback = makeJsParser()
  return (file) => {
    const grammar = GRAMMAR_BY_EXT[path.extname(file)]
    if (!grammar) return fallback
    let p = byGrammar.get(grammar)
    if (!p) {
      p = new Parser()
      p.setLanguage(grammar)
      byGrammar.set(grammar, p)
    }
    return p
  }
}

function makePyParser(): Parser {
  const p = new Parser()
  p.setLanguage(Python)
  return p
}

function makeGoParser(): Parser {
  const p = new Parser()
  p.setLanguage(Go)
  return p
}

function makeRubyParser(): Parser {
  const p = new Parser()
  p.setLanguage(Ruby)
  return p
}

// Laravel's route files are pure PHP (a controller + route definitions, no HTML
// islands), so the grammar's `php_only` variant is the right parser — `.php`
// would accept `?>`-delimited HTML the route files never carry (ADR-177).
function makePhpParser(): Parser {
  const p = new Parser()
  p.setLanguage(Php.php_only)
  return p
}

function makeRustParser(): Parser {
  const p = new Parser()
  p.setLanguage(Rust)
  return p
}

// The HTTP verbs an Express / Fastify router registers a route under. `all`
// registers a method-agnostic route; it normalises to the `ALL` method token.
const ROUTER_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
  'all',
])

// The exported handler names a Next.js app-router `route.*` file uses, one per
// HTTP method it serves.
const NEXT_APP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

// The HTTP methods a Go 1.22 `net/http` ServeMux pattern may lead with
// (`"GET /orders/{id}"`). This precise set is half the structural gate: the
// leading token must be one of these AND the remainder must start with `/`,
// which is what keeps a generic `HandleFunc("literal", h)` — or a pre-1.22
// bare-prefix registration — from minting a route (ADR-182).
const NET_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

const JS_ROUTE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])

export interface ExtractedRoute {
  method: string // upper-cased HTTP method, or 'ALL' for a method-agnostic route
  pathTemplate: string // canonicalised declared template, e.g. '/users/:id'
  line: number // 1-indexed line the route is declared on
  framework: string // Router registry label; NestJS joins the existing JS/Python set in ADR-155.
  // The route's `controller#action` handler, when the recogniser knows it —
  // Rails' resourceful expansion derives it (ADR-173). RouteNode carries no
  // handler field today, so `addRoutes` keeps this off the graph; it exists so
  // the recogniser tests can assert the module/pluralisation logic the path
  // template alone can't show (a `scope module:` route differs only here).
  controller?: string
  // The pydantic settings defaults (`Settings.API_V1_STR`) the route's mount
  // prefix read, when it read any: an assumed prefix (python-mounts.ts).
  prefixSettings?: string[]
  // The prefix this route's file is mounted under can't be read (django-mounts.ts).
  prefixUnresolved?: true
  // The local the route is declared on (`router` in `router.get('/x')`), which the
  // Express mount pass places. Kept off the graph.
  receiver?: string
}

// Gin, Echo, and Fiber all declare their route table the same way — a router
// value carries an HTTP-verb method (`r.GET(...)`, `e.GET(...)`, `app.Get(...)`)
// whose first argument is the path, and `<router>.Group("/prefix")` returns a
// sub-router that composes a prefix onto everything registered on it. At the Go
// AST that is one grammar: a `call_expression` on a `selector_expression`, the
// verb differing only in casing (Gin/Echo upper-case `GET`, Fiber title-case
// `Get`) which the lower-cased method check already absorbs. So one walker reads
// all three; they differ only in the framework label and the manifest dependency
// that gates them (`addRoutes`). A group variable is tracked the way the receiver
// var is: `admin := r.Group("/admin")` records `admin → /admin`, and a group
// opened off another group (`v1 := admin.Group("/v1")`) composes onto its
// parent's prefix, so nested groups reach `/admin/v1`. Both `:=` and `var x = …`
// forms are read. Route-param constraints and middleware-only / `Static` mounts
// are deferred.
function goRouterRoutesFromSource(
  source: string,
  parser: Parser,
  framework: string,
): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const prefixes = new Map<string, string>()
  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    if (node.type === 'short_var_declaration' || node.type === 'var_spec') {
      const name =
        node.childForFieldName('left')?.namedChild(0)?.text ?? node.childForFieldName('name')?.text
      const value =
        node.childForFieldName('right')?.namedChild(0) ?? node.childForFieldName('value')
      if (name && value?.type === 'call_expression') {
        const fn = value.childForFieldName('function')
        if (fn?.childForFieldName('field')?.text === 'Group') {
          const leaf = goStringLiteral(value.childForFieldName('arguments')?.namedChild(0))
          if (leaf !== null) {
            const parent = fn.childForFieldName('operand')?.text ?? ''
            prefixes.set(name, (prefixes.get(parent) ?? '') + leaf)
          }
        }
      }
      return
    }
    if (node.type !== 'call_expression') return
    const fn = node.childForFieldName('function')
    if (fn?.type !== 'selector_expression') return
    const method = fn.childForFieldName('field')?.text?.toUpperCase()
    if (!method || !ROUTER_METHODS.has(method.toLowerCase())) return
    const receiver = fn.childForFieldName('operand')?.text ?? ''
    const leaf = goStringLiteral(node.childForFieldName('arguments')?.namedChild(0))
    if (leaf === null) return
    out.push({
      method,
      pathTemplate: canonicalizeTemplate((prefixes.get(receiver) ?? '') + leaf),
      line: node.startPosition.row + 1,
      framework,
    })
  })
  return out
}

// Read a Go string literal's inner text. Both the double-quoted
// (`interpreted_string_literal`) and back-quoted (`raw_string_literal`) forms
// carry their delimiters in `.text`, so slicing one char off each end yields the
// path; a non-literal argument (a computed path) returns null and is skipped.
function goStringLiteral(node: Parser.SyntaxNode | null | undefined): string | null {
  if (node?.type === 'interpreted_string_literal' || node?.type === 'raw_string_literal') {
    return node.text.slice(1, -1)
  }
  return null
}

// Gin (`github.com/gin-gonic/gin`).
export function ginRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  return goRouterRoutesFromSource(source, parser, 'gin')
}

// Echo (`github.com/labstack/echo/v4`, also plain `.../echo`). `otelecho` sets
// `http.route` from `c.Path()` — the group-composed template — so the extracted
// node fuses through `normalizePathTemplate` with no ingest change.
export function echoRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  return goRouterRoutesFromSource(source, parser, 'echo')
}

// Fiber (`github.com/gofiber/fiber/v2`, also `/v3`). Both the v2 `otelfiber` and
// the v3 middleware set `http.route` from `c.Route().Path` — the group-composed
// template — so the node fuses with no ingest change. Fiber's optional-param
// `:id?` reduces to `:param` like `:id`; a bare `*` / `+` wildcard stays literal
// on both the extracted template and `c.Route().Path`, so it still matches.
export function fiberRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  return goRouterRoutesFromSource(source, parser, 'fiber')
}

// ── Chi (`github.com/go-chi/chi/v5`, also pre-modules `.../chi`) ─────────────
//
// Chi declares verbs the Fiber way — title-cased `r.Get/Post/Put/Patch/Delete`
// on a router value, first argument the path — so the verb read is the same one
// the Gin/Echo/Fiber walker does. What Chi does differently is prefix
// composition. Gin/Echo/Fiber name a sub-router (`admin := r.Group("/admin")`)
// and the prefix follows that variable; Chi's `Route("/articles", func(r
// chi.Router){ … })` has no assignment — the prefix is lexically scoped to the
// closure body and the inner `r` shadows the outer. So a variable Map can't
// track it; a prefix STACK can. This walker recurses the tree carrying the
// accumulated prefix: a `Route(strLit, funcLit)` pushes the literal and recurses
// into the `func_literal` body, nested `Route`s compose (`/articles` +
// `/{articleID}`), and the prefix pops on return (the recursion frame). A
// `Group(funcLit)` — first argument a closure, not a string — is middleware
// grouping: it contributes no prefix, just recurses. A `Mount("/admin", h)` is
// deferred: the mounted sub-router is usually built in another func or file, the
// same cross-func/cross-file resolution Express `app.use` needed before ADR-160,
// so it's skipped here (costing one fused edge, since otelchi emits the full
// composed path).
//
// Inline regex constraints (`{id:[0-9]+}`) are stripped to `{id}` so the stored
// template stays clean and `canonicalizeTemplate` can't read a `?` inside the
// regex as a query delimiter; either way `normalizePathTemplate` collapses a
// `{…}` segment to `:param`, so fusion is unaffected.
//
// FUSION CAVEAT (ADR-182): Chi fuses only under `otelchi`
// (`github.com/riandyrn/otelchi`), which reads `chi.RouteContext(r).RoutePattern()`
// — the composed template — and sets `http.route` to it (path-only), the same
// shape echo's `c.Path()` / fiber's `c.Route().Path` produce. Under bare
// `otelhttp` a Chi app sets NO `http.route` (Chi never populates `r.Pattern`),
// so these RouteNodes stay EXTRACTED-only with nothing to fuse onto.
export function chiRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const out: ExtractedRoute[] = []
  chiWalk(tree.rootNode, '', out)
  return out
}

// Strip a Chi inline-regex constraint from each param segment: `{id:[0-9]+}` →
// `{id}`. Handles the common single-level case (a regex with no nested braces);
// a regex carrying its own `{n,m}` quantifier is left as-is, and still collapses
// to `:param` at match time.
function stripChiRegex(path: string): string {
  return path.replace(/\{([^{}:]+):[^{}]*\}/g, '{$1}')
}

// Recurse the tree carrying the accumulated route prefix. A `Route`/`Group` call
// is handled specially (its closure body is recursed with the pushed/unchanged
// prefix and the generic descent stops there); a verb call emits; everything
// else descends with the same prefix.
function chiWalk(node: Parser.SyntaxNode, prefix: string, out: ExtractedRoute[]): void {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) chiHandle(child, prefix, out)
  }
}

function chiHandle(node: Parser.SyntaxNode, prefix: string, out: ExtractedRoute[]): void {
  if (node.type === 'call_expression') {
    const fn = node.childForFieldName('function')
    if (fn?.type === 'selector_expression') {
      const field = fn.childForFieldName('field')?.text
      const args = node.childForFieldName('arguments')
      if (field === 'Route') {
        const leaf = goStringLiteral(args?.namedChild(0))
        const closure = args?.namedChild(1)
        if (leaf !== null && closure?.type === 'func_literal') {
          const body = closure.childForFieldName('body')
          if (body) chiWalk(body, prefix + leaf, out)
        }
        return // handled — the string arg and closure carry no other routes
      }
      if (field === 'Group') {
        // Chi's `Group(func(r chi.Router){ … })` is middleware grouping: the
        // first argument is a closure, not a path, so it adds no prefix.
        const closure = args?.namedChild(0)
        if (closure?.type === 'func_literal') {
          const body = closure.childForFieldName('body')
          if (body) chiWalk(body, prefix, out)
        }
        return
      }
      if (field === 'Mount') {
        return // deferred (ADR-182) — the mounted router is resolved elsewhere
      }
      if (field && ROUTER_METHODS.has(field.toLowerCase())) {
        const leaf = goStringLiteral(args?.namedChild(0))
        if (leaf !== null) {
          out.push({
            method: field.toUpperCase(),
            pathTemplate: canonicalizeTemplate(stripChiRegex(prefix + leaf)),
            line: node.startPosition.row + 1,
            framework: 'chi',
          })
        }
        return
      }
    }
  }
  // Not a Chi routing call — descend into its children at the same prefix.
  chiWalk(node, prefix, out)
}

// ── gorilla/mux (`github.com/gorilla/mux`) ──────────────────────────────────
//
// gorilla declares the path and the methods in two calls on one chain:
//
//   r.HandleFunc("/orders/{id}", h).Methods("GET", "PUT")
//   r.Handle("/health", h)                               // no Methods: every method
//   r.Methods("POST").Path("/orders").HandlerFunc(h)     // matcher-first form
//   api := r.PathPrefix("/api").Subrouter()              // prefix for everything on `api`
//
// The walker finds each route chain from its outermost call and reads the path
// (`HandleFunc` / `Handle` / `Path`) and the methods (`Methods`) off the links. One route
// per method, or one `ALL` route when the chain names none. A subrouter variable carries
// its prefix the way a Gin group does, and a subrouter opened off another composes. A
// chain that hangs directly off `PathPrefix(…).Subrouter()` takes that prefix too.
//
// Gated three ways: the service requires `github.com/gorilla/mux` (addRoutes), the file
// imports it, and the chain starts from a name the file shows is a gorilla router. An inline regex (`{id:[0-9]+}`) is stripped to `{id}` like Chi's. otelmux
// sets `http.route` from the route's path template, so the node fuses with no ingest
// change. A route with only a host, scheme, header or query matcher has no path and is
// skipped, and a path that is not a literal is skipped.
const GORILLA_IMPORT = 'github.com/gorilla/mux'

interface GorillaChain {
  path: string | null
  methods: string[]
  // A `PathPrefix("/x")` link, and whether a `Subrouter()` link follows it.
  prefix: string | null
  subrouter: boolean
  // The identifier the chain starts from, if it starts from one.
  root: string | null
  ok: boolean
}

// Read a call chain link by link, outermost first. `ok` turns false when a link's
// argument is not a literal, so a computed path never mints a route.
function gorillaChain(call: Parser.SyntaxNode): GorillaChain {
  const chain: GorillaChain = { path: null, methods: [], prefix: null, subrouter: false, root: null, ok: true }
  let cursor: Parser.SyntaxNode | null = call
  for (let depth = 0; cursor && depth < 32; depth++) {
    if (cursor.type === 'identifier') {
      chain.root = cursor.text
      break
    }
    if (cursor.type !== 'call_expression') break
    const fn = cursor.childForFieldName('function')
    if (fn?.type !== 'selector_expression') break
    const field = fn.childForFieldName('field')?.text
    const args = cursor.childForFieldName('arguments')
    if (field === 'HandleFunc' || field === 'Handle' || field === 'Path') {
      const leaf = goStringLiteral(args?.namedChild(0))
      if (leaf === null) chain.ok = false
      else chain.path = leaf
    } else if (field === 'Methods') {
      for (let i = 0; i < (args?.namedChildCount ?? 0); i++) {
        const arg = args!.namedChild(i)
        const literal = goStringLiteral(arg)
        // `http.MethodGet` reads as its method too.
        const constant = arg?.type === 'selector_expression' ? arg.childForFieldName('field')?.text.match(/^Method([A-Z][a-z]+)$/)?.[1] : undefined
        const method = (literal ?? constant)?.toUpperCase()
        if (method && NET_HTTP_METHODS.has(method)) chain.methods.push(method)
        else chain.ok = false
      }
    } else if (field === 'PathPrefix') {
      const leaf = goStringLiteral(args?.namedChild(0))
      if (leaf === null) chain.ok = false
      else chain.prefix = leaf
    } else if (field === 'Subrouter') {
      chain.subrouter = true
    }
    cursor = fn.childForFieldName('operand')
  }
  return chain
}

// What a file's gorilla routers are: the names the file shows to be a `*mux.Router`.
// A route chain counts only when it starts from one of them, so `http.HandleFunc(…)` on the
// default ServeMux in the same file is never read as a gorilla route.
interface GorillaRead {
  routes: ExtractedRoute[]
  // The lines of every chain rooted at a gorilla router, read or skipped. The net/http
  // reader leaves these lines alone, so a gorilla registration is never counted twice.
  routerLines: Set<number>
}

export function gorillaRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  return readGorilla(source, parser).routes
}

function readGorilla(source: string, parser: Parser): GorillaRead {
  const none: GorillaRead = { routes: [], routerLines: new Set() }
  if (!source.includes(GORILLA_IMPORT)) return none
  const tree = parseSource(parser, source)
  // The name the file imports gorilla under.
  let mux: string | null = null
  walk(tree.rootNode, (node) => {
    if (mux !== null || node.type !== 'import_spec') return
    if (goStringLiteral(node.childForFieldName('path')) !== GORILLA_IMPORT) return
    const alias = node.childForFieldName('name')?.text
    if (alias !== '_' && alias !== '.') mux = alias ?? 'mux'
  })
  if (mux === null) return none
  const muxName: string = mux

  const isRouterType = (type: Parser.SyntaxNode | null): boolean => {
    const inner = type?.type === 'pointer_type' ? type.namedChild(0) : type
    return inner?.type === 'qualified_type' && inner.childForFieldName('package')?.text === muxName && inner.childForFieldName('name')?.text === 'Router'
  }
  // Whether a chain bottoms out in `mux.NewRouter()`.
  const fromNewRouter = (call: Parser.SyntaxNode): boolean => {
    let cursor: Parser.SyntaxNode | null = call
    for (let depth = 0; cursor && depth < 32; depth++) {
      if (cursor.type !== 'call_expression') return false
      const fn = cursor.childForFieldName('function')
      if (fn?.type !== 'selector_expression') return false
      const operand = fn.childForFieldName('operand')
      if (fn.childForFieldName('field')?.text === 'NewRouter' && operand?.type === 'identifier' && operand.text === muxName) return true
      cursor = operand
    }
    return false
  }
  // The identifier or field name a chain starts from: `r` for `r.X()`, `router` for `s.router.X()`.
  const rootName = (call: Parser.SyntaxNode): string | null => {
    let cursor: Parser.SyntaxNode | null = call
    for (let depth = 0; cursor && depth < 32; depth++) {
      if (cursor.type === 'identifier') return cursor.text
      if (cursor.type === 'selector_expression') return cursor.childForFieldName('field')?.text ?? null
      if (cursor.type !== 'call_expression') return null
      const fn = cursor.childForFieldName('function')
      if (fn?.type !== 'selector_expression') return null
      cursor = fn.childForFieldName('operand')
    }
    return null
  }

  // Router names and the prefix each carries, in document order: a variable bound to
  // `mux.NewRouter()` or to a subrouter of a known router, and a variable, parameter or
  // struct field declared `*mux.Router`.
  const routers = new Map<string, string>()
  walk(tree.rootNode, (node) => {
    if (node.type === 'parameter_declaration' || node.type === 'field_declaration' || node.type === 'var_spec') {
      if (isRouterType(node.childForFieldName('type'))) {
        for (const name of node.childrenForFieldName('name')) if (!routers.has(name.text)) routers.set(name.text, '')
      }
    }
    if (node.type !== 'short_var_declaration' && node.type !== 'var_spec' && node.type !== 'assignment_statement') return
    const name = node.childForFieldName('left')?.namedChild(0)?.text ?? node.childForFieldName('name')?.text
    const right = node.childForFieldName('right') ?? node.childForFieldName('value')
    const value = right?.type === 'expression_list' ? right.namedChild(0) : right
    if (!name || value?.type !== 'call_expression') return
    if (fromNewRouter(value)) {
      const chain = gorillaChain(value)
      if (chain.ok) routers.set(name, chain.subrouter ? (chain.prefix ?? '') : '')
      return
    }
    const chain = gorillaChain(value)
    const parent = rootName(value)
    if (!chain.subrouter || !chain.ok || parent === null || !routers.has(parent)) return
    routers.set(name, routers.get(parent)! + (chain.prefix ?? ''))
  })

  const out: GorillaRead = { routes: [], routerLines: new Set() }
  walk(tree.rootNode, (node) => {
    if (node.type !== 'call_expression') return
    // Only the outermost call of a chain: a call that is the operand of another link is
    // read as part of that one.
    const parent = node.parent
    if (parent?.type === 'selector_expression' && parent.parent?.type === 'call_expression') return
    const root = rootName(node)
    const inline = fromNewRouter(node)
    if (!inline && (root === null || !routers.has(root))) return
    const chain = gorillaChain(node)
    const line = node.startPosition.row + 1
    out.routerLines.add(line)
    if (!chain.ok || chain.path === null) return
    // `PathPrefix("/x").HandlerFunc(h)` with no Subrouter is a subtree match, not a route.
    if (chain.prefix !== null && !chain.subrouter) return
    const base = (inline ? '' : routers.get(root!)!) + (chain.prefix ?? '')
    const pathTemplate = canonicalizeTemplate(stripChiRegex(base + chain.path))
    for (const method of chain.methods.length > 0 ? [...new Set(chain.methods)] : ['ALL']) {
      out.routes.push({ method, pathTemplate, line, framework: 'gorilla/mux' })
    }
  })
  return out
}

// ── net/http (Go 1.22+ ServeMux method patterns) ────────────────────────────
//
// Go 1.22's `ServeMux` carries the method and the path template in ONE string
// literal: `mux.HandleFunc("GET /orders/{id}", h)`, `http.HandleFunc(…)`,
// `mux.Handle(…)`, `http.Handle(…)`. Read the first string-literal argument and
// split on the first space; emit a RouteNode ONLY when the leading token is an
// HTTP method AND the remainder starts with `/`. That precision is the whole
// gate: net/http is stdlib, so there's no go.mod dependency to key on the way
// Gin/Echo/Fiber/Chi are. Instead this recogniser self-gates STRUCTURALLY — the
// file must `import "net/http"`, and only the method-prefixed pattern shape
// mints a route, which is what keeps a generic `HandleFunc("literal", h)` or a
// pre-1.22 bare-prefix `HandleFunc("/orders/", h)` (no method, coarse subtree —
// the biggest false-positive source) from being read (ADR-182). A pre-1.22 exact
// path (`HandleFunc("/hotels", h)`, no trailing slash) is read as method ALL
// (ADR-254): ServeMux matches it exactly, so it is as precise as a template.
//
// `{id}` (single segment), `{path...}` (multi-segment wildcard), and `{$}` (the
// end-of-path anchor) all sit under `normalizePathTemplate` unchanged — each is a
// `{…}` segment that collapses to `:param` — so fusion needs no special casing.
//
// Fusion is automatic on a modern stack (ADR-182): Go 1.23's `Request.Pattern` +
// otelhttp ≥ v1.36 set `http.route` to the path-only template (method stripped),
// exactly the template stored here. On an older stack `http.route` is absent and
// the node stays EXTRACTED-only — an honest version gate, documented not guessed.
export function netHttpRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  if (!goImportsNetHttp(tree.rootNode)) return []
  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    if (node.type !== 'call_expression') return
    const fn = node.childForFieldName('function')
    if (fn?.type !== 'selector_expression') return
    const field = fn.childForFieldName('field')?.text
    if (field !== 'HandleFunc' && field !== 'Handle') return
    const leaf = goStringLiteral(node.childForFieldName('arguments')?.namedChild(0))
    if (leaf === null) return
    const sp = leaf.indexOf(' ')
    if (sp < 0) {
      // No method token (ADR-254). ServeMux matches a pattern with no trailing
      // slash exactly, so `"/hotels"` is one route serving every method; a
      // trailing-slash pattern (`"/orders/"`) is a subtree and `"/"` matches
      // everything, so both stay skipped (ADR-182).
      if (!leaf.startsWith('/') || leaf === '/' || leaf.endsWith('/')) return
      out.push({
        method: 'ALL',
        pathTemplate: canonicalizeTemplate(leaf),
        line: node.startPosition.row + 1,
        framework: 'net/http',
      })
      return
    }
    const method = leaf.slice(0, sp)
    const rest = leaf.slice(sp + 1)
    if (!NET_HTTP_METHODS.has(method)) return
    if (!rest.startsWith('/')) return // a host-prefixed pattern isn't composed
    out.push({
      method,
      pathTemplate: canonicalizeTemplate(rest),
      line: node.startPosition.row + 1,
      framework: 'net/http',
    })
  })
  return out
}

// Whether the file imports the `net/http` package — the structural half of the
// net/http gate. Reads both the grouped `import ( … )` and the single
// `import "net/http"` forms (each yields an `import_spec` with a string path).
function goImportsNetHttp(root: Parser.SyntaxNode): boolean {
  let found = false
  walk(root, (node) => {
    if (found || node.type !== 'import_spec') return
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i)
      if (goStringLiteral(child) === 'net/http') found = true
    }
  })
  return found
}

// The HTTP verbs FastAPI/Starlette register a route decorator under
// (`@router.get(...)`, `@app.post(...)`, …). `api_route` is handled separately —
// it carries its methods in a `methods=[…]` keyword argument.
const FASTAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace'])

const NESTJS_METHODS = new Map([
  ['Get', 'GET'],
  ['Post', 'POST'],
  ['Put', 'PUT'],
  ['Patch', 'PATCH'],
  ['Delete', 'DELETE'],
  ['Options', 'OPTIONS'],
  ['Head', 'HEAD'],
  ['All', 'ALL'],
])

// ── path-template canonicalisation ──────────────────────────────────────────

// Route template canonicalisation moved to identity/route.ts (#1641 option B), so
// the static and observed sides share one home. Re-exported here, since the
// per-framework route extractors, the call matchers and the connectors import it
// from this module; ingest imports it from identity/route.ts directly.
export { canonicalizeTemplate, normalizePathTemplate } from '../identity/route.js'

// ── AST helpers ─────────────────────────────────────────────────────────────

function walk(node: Parser.SyntaxNode, visit: (n: Parser.SyntaxNode) => void): void {
  visit(node)
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) walk(child, visit)
  }
}

// The value under TypeScript's type-only wrappers: `'GET' as const`, `{ … } satisfies RouteOptions`,
// `<RouteOptions>{ … }`, `x!` and any parentheses around them all read as the expression inside (neat#2368). Every literal,
// options-object and handler read in the JS-family route readers goes through this one helper, so a
// `.ts` file reads the same routes the JavaScript grammar read before.
const TS_WRAPPERS = new Set(['as_expression', 'satisfies_expression', 'non_null_expression', 'type_assertion', 'parenthesized_expression'])
function tsValue(node: Parser.SyntaxNode): Parser.SyntaxNode
function tsValue(node: Parser.SyntaxNode | null | undefined): Parser.SyntaxNode | null
function tsValue(node: Parser.SyntaxNode | null | undefined): Parser.SyntaxNode | null {
  let cur = node ?? null
  while (cur && TS_WRAPPERS.has(cur.type)) {
    const inner: Parser.SyntaxNode | null =
      cur.type === 'type_assertion' ? cur.namedChild(cur.namedChildCount - 1) : cur.namedChild(0)
    if (!inner) break
    cur = inner
  }
  return cur
}

// The interior text of a string literal, stripped of quotes. Returns null for a
// template string carrying interpolation (a route path is a static literal).
function staticStringText(raw: Parser.SyntaxNode): string | null {
  const node = tsValue(raw)
  if (node.type === 'string') {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i)
      if (child?.type === 'string_fragment') return child.text
    }
    // Empty string literal ('' — no fragment child).
    return ''
  }
  if (node.type === 'template_string') {
    // Only a template with no substitution is a usable static path.
    for (let i = 0; i < node.namedChildCount; i++) {
      if (node.namedChild(i)?.type === 'template_substitution') return null
    }
    const raw = node.text
    return raw.length >= 2 ? raw.slice(1, -1) : ''
  }
  return null
}

// Read a string-valued property off an object-expression node (`{ url: '/x' }`).
function objectStringProp(objNode: Parser.SyntaxNode, key: string): string | null {
  for (let i = 0; i < objNode.namedChildCount; i++) {
    const pair = objNode.namedChild(i)
    if (!pair || pair.type !== 'pair') continue
    const k = pair.childForFieldName('key')
    if (!k) continue
    const kText = k.type === 'string' ? staticStringText(k) : k.text
    if (kText !== key) continue
    const v = pair.childForFieldName('value')
    if (v) return staticStringText(v)
  }
  return null
}

// Read the `method` property off a Fastify route-options object. Accepts a
// single string (`method: 'GET'`) or an array (`method: ['GET','POST']`).
function fastifyRouteMethods(objNode: Parser.SyntaxNode): string[] {
  for (let i = 0; i < objNode.namedChildCount; i++) {
    const pair = objNode.namedChild(i)
    if (!pair || pair.type !== 'pair') continue
    const k = pair.childForFieldName('key')
    const kText = k ? (k.type === 'string' ? staticStringText(k) : k.text) : null
    if (kText !== 'method') continue
    const v = tsValue(pair.childForFieldName('value'))
    if (!v) return []
    if (v.type === 'string' || v.type === 'template_string') {
      const s = staticStringText(v)
      return s ? [s.toUpperCase()] : []
    }
    if (v.type === 'array') {
      const out: string[] = []
      for (let j = 0; j < v.namedChildCount; j++) {
        const el = tsValue(v.namedChild(j))
        if (el && (el.type === 'string' || el.type === 'template_string')) {
          const s = staticStringText(el)
          if (s) out.push(s.toUpperCase())
        }
      }
      return out
    }
  }
  return []
}

// ── NestJS decorator routes ────────────────────────────────────────────────

// Collect only route decorators imported by name from `@nestjs/common`.
// The local name is the key, so `Get as Read` remains deterministic without
// admitting an unrelated decorator that happens to be named `Get`.
function nestDecoratorImports(root: Parser.SyntaxNode): Map<string, string> {
  const imports = new Map<string, string>()
  walk(root, (node) => {
    if (node.type !== 'import_statement') return
    const source = node.childForFieldName('source')
    if (!source || staticStringText(source) !== '@nestjs/common') return
    walk(node, (child) => {
      if (child.type !== 'import_specifier') return
      const imported = child.childForFieldName('name')?.text
      const local = child.childForFieldName('alias')?.text ?? imported
      if (!imported || !local) return
      if (imported === 'Controller' || NESTJS_METHODS.has(imported)) {
        imports.set(local, imported)
      }
    })
  })
  return imports
}

function decoratorCall(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  if (node.type !== 'decorator') return null
  const expression = node.namedChild(0)
  return expression?.type === 'call_expression' ? expression : null
}

function decoratorCanonicalName(
  decorator: Parser.SyntaxNode,
  imports: Map<string, string>,
): string | null {
  const call = decoratorCall(decorator)
  const fn = call?.childForFieldName('function')
  if (!fn || fn.type !== 'identifier') return null
  return imports.get(fn.text) ?? null
}

// Nest accepts one path or an array of paths on both Controller and method
// decorators. Keep only static alternatives; a computed member contributes no
// guessed route. No argument is the empty path segment.
function nestStaticPaths(call: Parser.SyntaxNode): string[] {
  const args = call.childForFieldName('arguments')
  const first = args?.namedChild(0)
  if (!first) return ['']
  const single = staticStringText(first)
  if (single !== null) return [single]
  const list = tsValue(first)
  if (list.type !== 'array') return []
  const paths: string[] = []
  for (let i = 0; i < list.namedChildCount; i++) {
    const item = list.namedChild(i)
    if (!item) continue
    const value = staticStringText(item)
    if (value !== null) paths.push(value)
  }
  return paths
}

function nestJoinedPath(prefix: string, leaf: string): string {
  const segments = [prefix, leaf]
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .filter((part) => part.length > 0)
  return canonicalizeTemplate(segments.join('/'))
}

// Nest composes class-level `@Controller()` metadata with method-level HTTP
// decorators. The method decorator is the definition site, so its line is the
// evidence line and matches where a maintainer edits the route.
export function nestjsRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const imports = nestDecoratorImports(tree.rootNode)
  if (![...imports.values()].includes('Controller')) return []

  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    // An `abstract class` is its own node type under the TypeScript grammar; the JavaScript grammar read it as a class.
    if (node.type !== 'class_declaration' && node.type !== 'abstract_class_declaration') return
    const decoratorOwner = node.parent?.type === 'export_statement' ? node.parent : node
    const classDecorators: Parser.SyntaxNode[] = []
    for (let i = 0; i < decoratorOwner.namedChildCount; i++) {
      const child = decoratorOwner.namedChild(i)
      if (child?.type === 'decorator') classDecorators.push(child)
    }
    const controller = classDecorators.find(
      (decorator) => decoratorCanonicalName(decorator, imports) === 'Controller',
    )
    const controllerCall = controller ? decoratorCall(controller) : null
    if (!controllerCall) return
    const prefixes = nestStaticPaths(controllerCall)
    if (prefixes.length === 0) return

    const body = node.childForFieldName('body')
    if (!body) return
    // A method's decorators sit inside its `method_definition` under the JavaScript grammar, and just
    // before it in the class body under the TypeScript one (neat#2368); both are read.
    let preceding: Parser.SyntaxNode[] = []
    for (let i = 0; i < body.namedChildCount; i++) {
      const methodNode = body.namedChild(i)
      if (methodNode?.type === 'decorator') {
        preceding.push(methodNode)
        continue
      }
      // A comment between a decorator and its method is still the method's.
      if (methodNode?.type === 'comment') continue
      const before = preceding
      preceding = []
      if (methodNode?.type !== 'method_definition') continue
      const own = methodNode.namedChildren.filter((child) => child.type === 'decorator')
      for (const decorator of [...before, ...own]) {
        const canonical = decoratorCanonicalName(decorator, imports)
        const method = canonical ? NESTJS_METHODS.get(canonical) : undefined
        const call = decoratorCall(decorator)
        if (!method || !call) continue
        const leaves = nestStaticPaths(call)
        for (const prefix of prefixes) {
          for (const leaf of leaves) {
            out.push({
              method,
              pathTemplate: nestJoinedPath(prefix, leaf),
              line: decorator.startPosition.row + 1,
              framework: 'nestjs',
            })
          }
        }
      }
    }
  })
  return out
}

// ── Express / Fastify / Hono call-expression routes ─────────────────────────

// Recognise route registrations of the shape `<router>.<method>('/path', …)`
// — Express, Fastify, and Hono (`hono.get('/path', handler)` etc.) all share
// this exact call shape (ADR-133 §5: same registry pattern, Cloudflare
// Worker's route-grain fast-follow) — and Fastify's own generic
// `<fastify>.route({ method, url })` form. The guard that keeps this off
// `db.get('key')` / `_.get(obj, path)` is a string first argument that starts
// with '/', combined with the caller-side dep gate in addRoutes (only
// services that depend on express / fastify / hono reach here). This per-file
// scan captures the leaf path as declared; the Express mount prefix
// (`app.use('/api', router)`) is composed onto it afterwards by
// `expressMountPrefixes` (ADR-160), the whole-program pass that resolves the
// mounted router across files. `.route().get()` chaining and Hono's own
// `app.on([...methods], '/path', handler)` form remain out of scope for this
// slice. Coverage grows one router at a time, same discipline as the registry.
export function serverRoutesFromSource(
  source: string,
  parser: Parser,
  hasExpress: boolean,
  hasFastify: boolean,
  hasHono = false,
): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const out: ExtractedRoute[] = []
  const framework = hasExpress ? 'express' : hasFastify ? 'fastify' : hasHono ? 'hono' : 'unknown'
  walk(tree.rootNode, (node) => {
    if (node.type !== 'call_expression') return
    const fn = tsValue(node.childForFieldName('function'))
    if (!fn || fn.type !== 'member_expression') return
    const prop = fn.childForFieldName('property')
    if (!prop) return
    const method = prop.text.toLowerCase()
    const args = node.childForFieldName('arguments')
    const first = tsValue(args?.namedChild(0))
    if (!first) return
    const line = node.startPosition.row + 1

    if (ROUTER_METHODS.has(method)) {
      const p = staticStringText(first)
      if (p && p.startsWith('/')) {
        out.push({
          method: method === 'all' ? 'ALL' : method.toUpperCase(),
          pathTemplate: canonicalizeTemplate(p),
          line,
          framework,
          ...(framework === 'express' ? { receiver: receiverOf(fn) } : {}),
        })
      }
      return
    }

    // Fastify's generic form: fastify.route({ method, url }).
    if (method === 'route' && hasFastify && first.type === 'object') {
      const url = objectStringProp(first, 'url')
      if (!url || !url.startsWith('/')) return
      const methods = fastifyRouteMethods(first)
      const list = methods.length > 0 ? methods : ['ALL']
      for (const m of list) {
        out.push({
          method: m === 'ALL' ? 'ALL' : m.toUpperCase(),
          pathTemplate: canonicalizeTemplate(url),
          line,
          framework: 'fastify',
        })
      }
    }
  })
  return out
}

/** The local a chained call starts from: `router` for `router.get('/a', h).get('/b', h)`. */
function receiverOf(member: Parser.SyntaxNode): string | undefined {
  let at = tsValue(member.childForFieldName('object'))
  while (at?.type === 'call_expression') at = tsValue(tsValue(at.childForFieldName('function'))?.childForFieldName('object'))
  return at?.type === 'identifier' ? at.text : undefined
}

// ── Next.js file-convention routes ──────────────────────────────────────────

function segmentsOf(relFile: string): string[] {
  return toPosix(relFile).split('/').filter((s) => s.length > 0)
}

// An app-router route handler file: `<…>/app/**/route.{js,ts,jsx,tsx,…}` (also
// `src/app`). Route handlers live only in a file literally named `route`.
export function isNextAppRouteFile(relFile: string): boolean {
  const segs = segmentsOf(relFile)
  if (!segs.includes('app')) return false
  const base = segs[segs.length - 1] ?? ''
  return /^route\.(?:js|jsx|mjs|cjs|ts|tsx)$/.test(base)
}

// A pages-router API file: `<…>/pages/api/**/*.{js,ts,…}`. Skips Next's special
// `_app` / `_document` / `_middleware` files, which aren't routes.
export function isNextPagesApiFile(relFile: string): boolean {
  const segs = segmentsOf(relFile)
  const pagesIdx = segs.indexOf('pages')
  if (pagesIdx === -1 || segs[pagesIdx + 1] !== 'api') return false
  const base = segs[segs.length - 1] ?? ''
  if (/^_(app|document|middleware)\./.test(base)) return false
  return JS_ROUTE_EXTENSIONS.has(path.extname(base))
}

// Derive the URL path-template from an app-router `route.*` file's directory:
// `app/users/[id]/route.ts` → `/users/:id`.
function nextAppPathTemplate(relFile: string): string {
  const segs = segmentsOf(relFile)
  const appIdx = segs.lastIndexOf('app')
  const between = segs.slice(appIdx + 1, segs.length - 1) // dirs between app/ and route.*
  const parts: string[] = []
  for (const seg of between) {
    const mapped = nextSegment(seg)
    if (mapped !== null) parts.push(mapped)
  }
  return '/' + parts.join('/')
}

// Derive the URL path-template from a pages `api/` file:
// `pages/api/users/[id].ts` → `/api/users/:id`, `pages/api/index.ts` → `/api`.
function nextPagesApiPathTemplate(relFile: string): string {
  const segs = segmentsOf(relFile)
  const pagesIdx = segs.indexOf('pages')
  const rest = segs.slice(pagesIdx + 1) // api/...
  const parts: string[] = []
  for (let i = 0; i < rest.length; i++) {
    let seg = rest[i]!
    if (i === rest.length - 1) {
      seg = seg.replace(/\.(?:js|jsx|mjs|cjs|ts|tsx)$/, '')
      if (seg === 'index') continue
    }
    const mapped = nextSegment(seg)
    if (mapped !== null) parts.push(mapped)
  }
  return '/' + parts.join('/')
}

// The exported HTTP-method handler names in an app-router `route.*` file:
// `export async function GET() {}` / `export const POST = …`, and a handler
// exported under method names, `export { handler as GET, handler as POST }`
// (an exported name, alias or not, is what Next reads). Each is one route.
// A re-export from another module (`export { GET } from './x'`) counts too:
// the route is this file's. A type-only export is never a route.
function nextAppMethods(root: Parser.SyntaxNode): { method: string; line: number }[] {
  const out: { method: string; line: number }[] = []
  walk(root, (node) => {
    if (node.type !== 'export_statement') return
    const line = node.startPosition.row + 1
    const clause = node.namedChildren.find((c) => c.type === 'export_clause')
    if (clause) {
      // A type-only export (`export type { GET }`, `export { type GET }`) is erased at build and serves nothing.
      if (node.children.some((c) => c.type === 'type')) return
      for (const spec of clause.namedChildren) {
        if (spec.type !== 'export_specifier') continue
        if (spec.children.some((c) => c.type === 'type')) continue
        const exported = (spec.childForFieldName('alias') ?? spec.childForFieldName('name'))?.text
        if (exported && NEXT_APP_METHODS.has(exported)) out.push({ method: exported, line })
      }
      return
    }
    const decl = node.childForFieldName('declaration')
    if (!decl) return
    if (decl.type === 'function_declaration') {
      const name = decl.childForFieldName('name')?.text
      if (name && NEXT_APP_METHODS.has(name)) out.push({ method: name, line })
      return
    }
    if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
      for (let i = 0; i < decl.namedChildCount; i++) {
        const d = decl.namedChild(i)
        if (d?.type !== 'variable_declarator') continue
        const name = d.childForFieldName('name')?.text
        if (name && NEXT_APP_METHODS.has(name)) out.push({ method: name, line })
      }
    }
  })
  return out
}

export function nextRoutesFromFile(
  source: string,
  relFile: string,
  parser: Parser,
): ExtractedRoute[] {
  if (isNextAppRouteFile(relFile)) {
    const tree = parseSource(parser, source)
    const template = nextAppPathTemplate(relFile)
    return nextAppMethods(tree.rootNode).map(({ method, line }) => ({
      method,
      pathTemplate: canonicalizeTemplate(template),
      line,
      framework: 'next',
    }))
  }
  if (isNextPagesApiFile(relFile)) {
    // A pages API handler is the module's default export and serves every
    // method — recorded as a single method-agnostic route.
    return [
      {
        method: 'ALL',
        pathTemplate: canonicalizeTemplate(nextPagesApiPathTemplate(relFile)),
        line: 1,
        framework: 'next',
      },
    ]
  }
  return []
}

// ── Python / FastAPI decorator routes ───────────────────────────────────────

// Read a keyword argument whose value is a list of string literals:
// `methods=['GET','POST']` → ['GET','POST']. Anything else → [].
function keywordArrayStrings(argsNode: Parser.SyntaxNode, key: string): string[] {
  for (let i = 0; i < argsNode.namedChildCount; i++) {
    const arg = argsNode.namedChild(i)
    if (arg?.type !== 'keyword_argument') continue
    if (arg.childForFieldName('name')?.text !== key) continue
    const val = arg.childForFieldName('value')
    if (!val || val.type !== 'list') return []
    const out: string[] = []
    for (let j = 0; j < val.namedChildCount; j++) {
      const el = val.namedChild(j)
      if (el?.type === 'string') {
        const s = pyStaticStringText(el)
        if (s) out.push(s)
      }
    }
    return out
  }
  return []
}

// Map an in-file router/blueprint variable to its declared literal prefix:
// FastAPI `router = APIRouter(prefix='/items')` → { router: '/items' }, Flask
// `bp = Blueprint('x', __name__, url_prefix='/api')` → { bp: '/api' }. Handles
// bare and dotted constructors (`fastapi.APIRouter(...)`), the prefix kwarg in
// any position. A prefix built from a config symbol or an f-string
// (`prefix=settings.API_V1_STR`) stays unmapped — the router contributes no
// prefix rather than a guessed one, and the leaf-relative path is kept honestly.
function collectPythonRouterPrefixes(root: Parser.SyntaxNode): Map<string, string> {
  const prefixes = new Map<string, string>()
  walk(root, (node) => {
    if (node.type !== 'assignment') return
    const right = node.childForFieldName('right')
    if (!right || right.type !== 'call') return
    const fn = right.childForFieldName('function')
    if (!fn) return
    const ctor = fn.type === 'attribute' ? fn.childForFieldName('attribute')?.text : fn.text
    // FastAPI's APIRouter names its mount `prefix`; Flask's Blueprint names it
    // `url_prefix`. Any other constructor contributes no prefix.
    const prefixKey = ctor === 'APIRouter' ? 'prefix' : ctor === 'Blueprint' ? 'url_prefix' : null
    if (!prefixKey) return
    const left = node.childForFieldName('left')
    if (!left || left.type !== 'identifier') return
    const args = right.childForFieldName('arguments')
    if (!args) return
    for (let i = 0; i < args.namedChildCount; i++) {
      const arg = args.namedChild(i)
      if (arg?.type !== 'keyword_argument') continue
      if (arg.childForFieldName('name')?.text !== prefixKey) continue
      const val = arg.childForFieldName('value')
      const p = val ? pyStaticStringText(val) : null
      if (p !== null) prefixes.set(left.text, p)
    }
  })
  return prefixes
}

// Module-level string constants, for resolving a mount prefix given as a symbol
// (`prefix=API_V1_STR` or `prefix=settings.API_V1_STR`) rather than a literal.
function collectStringConstants(root: Parser.SyntaxNode): Map<string, string> {
  const consts = new Map<string, string>()
  walk(root, (node) => {
    if (node.type !== 'assignment') return
    const left = node.childForFieldName('left')
    const right = node.childForFieldName('right')
    if (left?.type !== 'identifier' || right?.type !== 'string') return
    const v = pyStaticStringText(right)
    if (v !== null) consts.set(left.text, v)
  })
  return consts
}

// Resolve a mount-prefix argument: a literal string, a bare constant
// (`API_V1_STR`), or an attribute (`settings.API_V1_STR`) whose trailing name is
// a known in-file constant. Anything else → null (unmapped, kept honest).
function resolvePrefixArg(node: Parser.SyntaxNode | null, consts: Map<string, string>): string | null {
  if (!node) return null
  if (node.type === 'string') return pyStaticStringText(node)
  if (node.type === 'identifier') return consts.get(node.text) ?? null
  if (node.type === 'attribute') {
    const attr = node.childForFieldName('attribute')?.text
    return attr ? (consts.get(attr) ?? null) : null
  }
  return null
}

// In-file mounts — `app.include_router(<router>, prefix=<p>)` (FastAPI) and
// `app.register_blueprint(<bp>, url_prefix=<p>)` (Flask). Maps the mounted
// router/blueprint variable to its resolved mount prefix, so a route on that
// router carries the mounted path. A cross-file mount (the router imported from
// another module) and nested `include_router` chains are a follow-on — the
// one-level prefix is composed, honestly.
function collectMountPrefixes(
  root: Parser.SyntaxNode,
  consts: Map<string, string>,
): Map<string, string> {
  const mounts = new Map<string, string>()
  walk(root, (node) => {
    if (node.type !== 'call') return
    const fn = node.childForFieldName('function')
    if (fn?.type !== 'attribute') return
    const method = fn.childForFieldName('attribute')?.text
    const prefixKey =
      method === 'include_router' ? 'prefix' : method === 'register_blueprint' ? 'url_prefix' : null
    if (!prefixKey) return
    const args = node.childForFieldName('arguments')
    const first = args?.namedChild(0)
    if (first?.type !== 'identifier') return // only a bare in-file router var
    let prefix: string | null = null
    for (let i = 0; i < (args?.namedChildCount ?? 0); i++) {
      const a = args!.namedChild(i)
      if (a?.type !== 'keyword_argument') continue
      if (a.childForFieldName('name')?.text !== prefixKey) continue
      prefix = resolvePrefixArg(a.childForFieldName('value'), consts)
    }
    if (prefix !== null && prefix.length > 0) mounts.set(first.text, prefix)
  })
  return mounts
}

// The decorator forms `<router>.<verb>('/path')` (FastAPI + Flask 2.0 shortcuts),
// FastAPI's `<router>.api_route('/path', methods=[…])`, and Flask's
// `<router>.route('/path', methods=[…])` (default GET). `<router>` is the app, an
// APIRouter, or a Blueprint; the path is the first positional string, read off
// the call's argument list (so a multi-line decorator still lands). A route's
// full path composes the in-file mount prefix (`app.include_router(r,
// prefix='/api/v1')`, resolving a config constant) + the router's own
// `APIRouter(prefix='/x')` / `Blueprint(url_prefix='/x')` + the decorator path.
// The declared template keeps its `{id}` params verbatim so an OBSERVED server
// span's `http.route` lands on the same node.
//
// Cross-file and nested mounting is composed by `pythonMountPrefixes`
// (python-mounts.ts): `mounted` maps a router variable in this file to the full
// prefix an app serves it under, and wins over the in-file composition.
export function pythonRoutesFromSource(
  source: string,
  parser: Parser,
  framework: string,
  mounted?: ReadonlyMap<string, MountedPrefix>,
): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const prefixes = collectPythonRouterPrefixes(tree.rootNode)
  const consts = collectStringConstants(tree.rootNode)
  const mounts = collectMountPrefixes(tree.rootNode, consts)
  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    if (node.type !== 'decorator') return
    const call = node.namedChild(0)
    if (!call || call.type !== 'call') return
    const fn = call.childForFieldName('function')
    if (!fn || fn.type !== 'attribute') return
    const method = fn.childForFieldName('attribute')?.text?.toLowerCase()
    if (!method) return
    const isVerb = FASTAPI_METHODS.has(method)
    const isFlaskRoute = method === 'route' // Flask `.route(...)`, defaults to GET
    const isApiRoute = method === 'api_route' // FastAPI multi-method
    if (!isVerb && !isFlaskRoute && !isApiRoute) return

    const args = call.childForFieldName('arguments')
    const first = args?.namedChild(0)
    if (!first || first.type !== 'string') return
    const rawPath = pyStaticStringText(first)
    if (rawPath === null || !rawPath.startsWith('/')) return

    const obj = fn.childForFieldName('object')?.text
    const composed = obj ? mounted?.get(obj) : undefined
    const routerPrefix = obj ? (prefixes.get(obj) ?? '') : ''
    const mountPrefix = obj ? (mounts.get(obj) ?? '') : ''
    const pathTemplate = canonicalizeTemplate(
      composed !== undefined ? composed.prefix.replace(/\/+$/, '') + rawPath : mountPrefix + routerPrefix + rawPath,
    )
    const line = node.startPosition.row + 1
    const assumed = composed?.settings?.length ? { prefixSettings: composed.settings } : {}

    if (isVerb) {
      out.push({ method: method.toUpperCase(), pathTemplate, line, framework, ...assumed })
      return
    }
    // `.route` (Flask, default GET) / `.api_route` (FastAPI) — one route per method.
    const methods = keywordArrayStrings(args!, 'methods')
    const list = methods.length > 0 ? methods : isFlaskRoute ? ['GET'] : ['ALL']
    for (const m of list) {
      out.push({ method: m === 'ALL' ? 'ALL' : m.toUpperCase(), pathTemplate, line, framework, ...assumed })
    }
  })
  return out
}

// Back-compat alias — FastAPI is the framework-labelled specialisation.
export function fastapiRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  return pythonRoutesFromSource(source, parser, 'fastapi')
}

// Django URLconf routes — `urlpatterns = [path('orders/<int:pk>/', view), …]`.
// Django dispatches HTTP methods inside the view, not at the URLconf, so a route
// is method-agnostic (`ALL`). Only the modern `path()` converter form is
// recognised; legacy `re_path` regex patterns are a follow-on. The `<int:pk>`
// converter param is kept verbatim and collapses to `:param` at match time.
// `mount` is where the project's `include(...)` chain serves this file
// (django-mounts.ts); without one the file's own paths are the full paths.
export function djangoRoutesFromSource(source: string, parser: Parser, mount?: DjangoMount): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    if (node.type !== 'assignment') return
    if (node.childForFieldName('left')?.text !== 'urlpatterns') return
    const list = node.childForFieldName('right')
    if (!list || list.type !== 'list') return
    for (let i = 0; i < list.namedChildCount; i++) {
      const el = list.namedChild(i)
      if (el?.type !== 'call') continue
      if (el.childForFieldName('function')?.text !== 'path') continue // path() only
      const args = el.childForFieldName('arguments')
      const first = args?.namedChild(0)
      if (first?.type !== 'string') continue
      const raw = pyStaticStringText(first)
      if (raw === null) continue
      // An `include(...)` is a mount, whose prefix django-mounts.ts puts on the file it names.
      const second = args?.namedChild(1)
      if (second?.type === 'call' && second.childForFieldName('function')?.text === 'include') continue
      for (const prefix of mount?.prefixes.length ? mount.prefixes : ['']) {
        out.push({
          method: 'ALL',
          pathTemplate: canonicalizeTemplate(prefix + raw),
          line: el.startPosition.row + 1,
          framework: 'django',
          ...(mount && mount.prefixes.length === 0 ? { prefixUnresolved: true as const } : {}),
        })
      }
    }
  })
  return out
}

// ── Rails config/routes.rb routes (ADR-173) ─────────────────────────────────
//
// Reads a Rails router table out of `config/routes.rb` and emits a RouteNode per
// (HTTP method, path template). Explicit verb routes and `root` are read from
// the source directly; `resources`/`resource` fan out through Rails' resourceful
// expansion, `namespace`/`scope` contribute a path and/or a controller-module
// prefix, `member`/`collection` add routes to the enclosing resource, and one
// level of nesting stamps the parent's `:<singular>_id` param onto the child.
//
// The declared template keeps Rails' `:id` form verbatim: the action_pack OTel
// instrumentation (Rails ≥ 7.1) sets `http.route` to exactly that string with
// the trailing `(.:format)` stripped, and `normalizePathTemplate` already
// collapses every `:word` segment to `:param`, so a route-grain server span
// fuses onto this node with no normalisation. What can't be resolved statically
// — routes.rb metaprogramming, `draw(:file)` split files, mounted engines,
// `constraints`, nesting past one level — is left out rather than guessed; those
// routes still appear at runtime, as an honest observed-but-not-declared
// divergence rather than a wrong RouteNode.

const RAILS_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head'])

// The member routes a `resources` (plural) declaration fans out to. `update`
// lands on both PATCH and PUT — Rails registers both and a runtime request can
// carry either. `new`/`edit` are the form-rendering GETs.
interface ResourceRow {
  action: string
  methods: string[]
  suffix: string
}
const RAILS_PLURAL_ROWS: ResourceRow[] = [
  { action: 'index', methods: ['GET'], suffix: '' },
  { action: 'new', methods: ['GET'], suffix: '/new' },
  { action: 'create', methods: ['POST'], suffix: '' },
  { action: 'show', methods: ['GET'], suffix: '/:id' },
  { action: 'edit', methods: ['GET'], suffix: '/:id/edit' },
  { action: 'update', methods: ['PATCH', 'PUT'], suffix: '/:id' },
  { action: 'destroy', methods: ['DELETE'], suffix: '/:id' },
]
// The singular `resource` set — no index and no `:id` segment (there is only ever
// one), and the controller is pluralised (`resource :profile` → `profiles`).
const RAILS_SINGULAR_ROWS: ResourceRow[] = [
  { action: 'new', methods: ['GET'], suffix: '/new' },
  { action: 'create', methods: ['POST'], suffix: '' },
  { action: 'show', methods: ['GET'], suffix: '' },
  { action: 'edit', methods: ['GET'], suffix: '/edit' },
  { action: 'update', methods: ['PATCH', 'PUT'], suffix: '' },
  { action: 'destroy', methods: ['DELETE'], suffix: '' },
]

// Minimal English inflection — enough for the common resource names. Rails uses
// ActiveSupport's fuller irregular table; a resource's own path segments are the
// literal symbol it declares, so only the derived controller name and the nested
// `:<singular>_id` param depend on this — and the param name never affects fusion
// (`normalizePathTemplate` collapses any `:word` to `:param`). Irregular plurals
// (person/people) are a later refinement, not a fusion risk.
function railsPluralize(word: string): string {
  if (/[^aeiou]y$/i.test(word)) return word.slice(0, -1) + 'ies'
  if (/(s|x|z|ch|sh)$/i.test(word)) return word + 'es'
  return word + 's'
}
function railsSingularize(word: string): string {
  if (/ies$/i.test(word)) return word.slice(0, -3) + 'y'
  if (/(x|z|ch|sh)es$/i.test(word)) return word.slice(0, -2)
  if (/s$/i.test(word) && !/ss$/i.test(word)) return word.slice(0, -1)
  return word
}

// The interior text of a Ruby string literal, or a symbol's name without its
// leading colon (`:orders` → 'orders'). Returns null for an interpolated string
// (it carries a child that isn't `string_content`) — a route path or handler is
// a static literal.
function rubyLiteral(node: Parser.SyntaxNode | null | undefined): string | null {
  if (!node) return null
  if (node.type === 'simple_symbol') return node.text.replace(/^:/, '')
  if (node.type === 'string') {
    let text = ''
    let sawContent = false
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i)
      if (!child) continue
      if (child.type === 'string_content' || child.type === 'escape_sequence') {
        text += child.text
        sawContent = true
      } else {
        return null // interpolation or anything non-literal
      }
    }
    return sawContent ? text : '' // an empty string literal has no content child
  }
  return null
}

function rubyArgs(call: Parser.SyntaxNode): Parser.SyntaxNode | null {
  return call.childForFieldName('arguments')
}

// The positional (non-`pair`) arguments of a call, in order.
function rubyPositional(args: Parser.SyntaxNode | null): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = []
  if (!args) return out
  for (let i = 0; i < args.namedChildCount; i++) {
    const c = args.namedChild(i)
    if (c && c.type !== 'pair') out.push(c)
  }
  return out
}

// The value node of a keyword argument `key: …` — a `pair` whose key is a
// `hash_key_symbol` with the given name.
function rubyKwarg(args: Parser.SyntaxNode | null, key: string): Parser.SyntaxNode | null {
  if (!args) return null
  for (let i = 0; i < args.namedChildCount; i++) {
    const pair = args.namedChild(i)
    if (!pair || pair.type !== 'pair') continue
    const k = pair.childForFieldName('key')
    if (k?.type === 'hash_key_symbol' && k.text === key) return pair.childForFieldName('value')
  }
  return null
}

function rubyKwargText(args: Parser.SyntaxNode | null, key: string): string | null {
  return rubyLiteral(rubyKwarg(args, key))
}

// The hash-rocket verb shorthand `get 'path' => 'controller#action'` — a `pair`
// whose key is a string literal. Returns the path and the handler target.
function rubyRocketRoute(
  args: Parser.SyntaxNode | null,
): { path: string; target: string | null } | null {
  if (!args) return null
  for (let i = 0; i < args.namedChildCount; i++) {
    const pair = args.namedChild(i)
    if (!pair || pair.type !== 'pair') continue
    const k = pair.childForFieldName('key')
    if (k?.type !== 'string') continue
    const path = rubyLiteral(k)
    if (path === null) continue
    return { path, target: rubyLiteral(pair.childForFieldName('value')) }
  }
  return null
}

// The statement `call` nodes directly inside a `do … end` block. tree-sitter-ruby
// wraps multiple statements in a `body_statement`; fall back to the block's own
// direct children for the single-statement shape.
function rubyBlockCalls(block: Parser.SyntaxNode | null): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = []
  if (!block) return out
  const pushCalls = (n: Parser.SyntaxNode): void => {
    for (let i = 0; i < n.namedChildCount; i++) {
      const c = n.namedChild(i)
      if (c?.type === 'call') out.push(c)
    }
  }
  let sawBody = false
  for (let i = 0; i < block.namedChildCount; i++) {
    const c = block.namedChild(i)
    if (c?.type === 'body_statement') {
      pushCalls(c)
      sawBody = true
    }
  }
  if (!sawBody) pushCalls(block)
  return out
}

// Join an accumulated prefix with a leaf path, tolerating a leading slash on the
// leaf. `canonicalizeTemplate` finishes the job (leading slash, no trailing).
function railsJoin(prefix: string, leaf: string): string {
  return prefix + '/' + leaf.replace(/^\/+/, '')
}

function railsEmit(
  out: ExtractedRoute[],
  method: string,
  rawPath: string,
  controller: string | null,
  line: number,
): void {
  out.push({
    method,
    pathTemplate: canonicalizeTemplate(rawPath === '' ? '/' : rawPath),
    line,
    framework: 'rails',
    ...(controller ? { controller } : {}),
  })
}

// `only:` / `except:` restrict a resource's emitted action set. A value is a
// single symbol (`except: :destroy`) or an array (`only: [:index, :show]`).
function railsActionFilter(args: Parser.SyntaxNode | null): (action: string) => boolean {
  const collect = (key: string): Set<string> | null => {
    const val = rubyKwarg(args, key)
    if (!val) return null
    const set = new Set<string>()
    if (val.type === 'array') {
      for (let i = 0; i < val.namedChildCount; i++) {
        const name = rubyLiteral(val.namedChild(i))
        if (name) set.add(name)
      }
    } else {
      const name = rubyLiteral(val)
      if (name) set.add(name)
    }
    return set
  }
  const only = collect('only')
  const except = collect('except')
  return (action: string) =>
    (only ? only.has(action) : true) && (except ? !except.has(action) : true)
}

// A bare `get :recent` verb inside a resource block — emits one route relative to
// `pathBase` (a member path carries `:id`, a collection path does not).
function railsSingleVerb(
  verb: Parser.SyntaxNode,
  pathBase: string,
  controller: string,
  out: ExtractedRoute[],
): void {
  const vm = verb.childForFieldName('method')?.text
  if (!vm || !RAILS_VERBS.has(vm)) return
  const action = rubyLiteral(rubyPositional(rubyArgs(verb))[0])
  if (action === null) return
  railsEmit(out, vm.toUpperCase(), railsJoin(pathBase, action), `${controller}#${action}`, verb.startPosition.row + 1)
}

// The `member do … end` / `collection do … end` verb lists inside a resource.
function railsBlockVerbs(
  call: Parser.SyntaxNode,
  pathBase: string,
  controller: string,
  out: ExtractedRoute[],
): void {
  for (const verb of rubyBlockCalls(call.childForFieldName('block'))) {
    railsSingleVerb(verb, pathBase, controller, out)
  }
}

interface RailsCtx {
  path: string // accumulated path prefix, '' at the draw root, no trailing slash
  module: string // accumulated controller-module prefix, '' or e.g. 'admin/'
  depth: number // resource-nesting depth; 0 at the top level
}

// An explicit verb route: `get '/x', to: 'c#a'`, the hash-rocket `get 'x' => 'c#a'`,
// or a bare `get 'about'` (handler inferred `about#index`-style).
function railsVerbRoute(
  call: Parser.SyntaxNode,
  method: string,
  ctx: RailsCtx,
  out: ExtractedRoute[],
  line: number,
): void {
  const args = rubyArgs(call)
  let rawPath: string | null
  let target: string | null
  const rocket = rubyRocketRoute(args)
  if (rocket) {
    rawPath = rocket.path
    target = rocket.target
  } else {
    rawPath = rubyLiteral(rubyPositional(args)[0])
    target = rubyKwargText(args, 'to')
  }
  if (rawPath === null) return
  if (target === null) target = railsInferHandler(rawPath)
  railsEmit(out, method, railsJoin(ctx.path, rawPath), target ? ctx.module + target : null, line)
}

// Infer a `controller#action` for a bare verb route with no `to:`: a single
// segment maps to `<segment>#index`, a multi-segment path splits the last off as
// the action. Handler metadata only — the path template is what fuses.
function railsInferHandler(rawPath: string): string {
  const segs = rawPath
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((s) => s.length > 0 && !s.startsWith(':'))
  if (segs.length === 0) return 'index'
  if (segs.length === 1) return `${segs[0]}#index`
  return `${segs.slice(0, -1).join('/')}#${segs[segs.length - 1]}`
}

// `resources :orders` (plural) / `resource :profile` (singular) — Rails'
// resourceful expansion, plus the resource's own `member`/`collection`/nested
// block. One level of nesting is composed; deeper nesting is deferred.
function railsResource(
  call: Parser.SyntaxNode,
  ctx: RailsCtx,
  out: ExtractedRoute[],
  plural: boolean,
): void {
  if (ctx.depth >= 2) return // one level of nesting only (ADR-173)
  const args = rubyArgs(call)
  const name = rubyLiteral(rubyPositional(args)[0])
  if (!name) return
  const base = `${ctx.path}/${name}`
  const controller = ctx.module + (plural ? name : railsPluralize(name))
  const allow = railsActionFilter(args)
  const line = call.startPosition.row + 1

  for (const row of plural ? RAILS_PLURAL_ROWS : RAILS_SINGULAR_ROWS) {
    if (!allow(row.action)) continue
    for (const m of row.methods) railsEmit(out, m, base + row.suffix, `${controller}#${row.action}`, line)
  }

  const block = call.childForFieldName('block')
  if (!block) return
  const memberBase = plural ? `${base}/:id` : base // a singular member has no :id
  const nestedPath = plural ? `${base}/:${railsSingularize(name)}_id` : base
  for (const child of rubyBlockCalls(block)) {
    const cm = child.childForFieldName('method')?.text
    if (cm === 'member') railsBlockVerbs(child, memberBase, controller, out)
    else if (cm === 'collection') railsBlockVerbs(child, base, controller, out)
    else if (cm && RAILS_VERBS.has(cm)) railsSingleVerb(child, base, controller, out)
    else if (cm === 'resources' || cm === 'resource' || cm === 'namespace' || cm === 'scope') {
      railsProcess([child], { path: nestedPath, module: ctx.module, depth: ctx.depth + 1 }, out)
    }
    // concerns, member-less helpers, etc. — deferred
  }
}

// Walk a list of routes.rb statements in a routing context, dispatching each
// `call` on its method name.
function railsProcess(statements: Parser.SyntaxNode[], ctx: RailsCtx, out: ExtractedRoute[]): void {
  for (const call of statements) {
    const method = call.childForFieldName('method')?.text
    if (!method) continue
    const args = rubyArgs(call)
    const line = call.startPosition.row + 1

    if (method === 'root') {
      const target = rubyKwargText(args, 'to') ?? rubyLiteral(rubyPositional(args)[0])
      railsEmit(out, 'GET', ctx.path || '/', target ? ctx.module + target : null, line)
      continue
    }
    if (RAILS_VERBS.has(method)) {
      railsVerbRoute(call, method.toUpperCase(), ctx, out, line)
      continue
    }
    if (method === 'resources' || method === 'resource') {
      railsResource(call, ctx, out, method === 'resources')
      continue
    }
    if (method === 'namespace') {
      const name = rubyLiteral(rubyPositional(args)[0])
      if (!name) continue
      railsProcess(rubyBlockCalls(call.childForFieldName('block')), {
        path: `${ctx.path}/${name}`,
        module: `${ctx.module}${name}/`,
        depth: ctx.depth,
      }, out)
      continue
    }
    if (method === 'scope') {
      // A positional string/symbol scopes the path; `path:`/`module:` scope each
      // axis explicitly. A `scope module: 'admin'` shifts only the controller
      // module, leaving the URL unchanged — the case only the handler shows.
      const scopePath = rubyKwargText(args, 'path') ?? rubyLiteral(rubyPositional(args)[0])
      const scopeModule = rubyKwargText(args, 'module')
      railsProcess(rubyBlockCalls(call.childForFieldName('block')), {
        path: scopePath ? railsJoin(ctx.path, scopePath) : ctx.path,
        module: scopeModule ? `${ctx.module}${scopeModule}/` : ctx.module,
        depth: ctx.depth,
      }, out)
      continue
    }
    // mount, constraints, `%i[…].each { resources … }`, concerns — deferred.
  }
}

// Read `config/routes.rb`: find the `Rails.application.routes.draw do … end`
// block and expand its body. `draw(:file)` split-route files carry no block and
// are deferred.
export function railsRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    if (node.type !== 'call') return
    if (node.childForFieldName('method')?.text !== 'draw') return
    const block = node.childForFieldName('block')
    if (!block) return
    railsProcess(rubyBlockCalls(block), { path: '', module: '', depth: 0 }, out)
  })
  return out
}

// ── Ruby Sinatra routes (ADR-206) ───────────────────────────────────────────
//
// Sinatra declares a route with a bare verb DSL call carrying a string pattern
// and a block — `post '/send_order_confirmation' do … end`, `get '/health' do …
// end`. The call has no receiver (it sends to the app `self`), the verb is the
// HTTP method, and the first argument is the path. Unlike Rails' single
// conventional `config/routes.rb`, a Sinatra app declares routes throughout its
// source, so this reads every `.rb` file and self-gates two ways: the file must
// itself reference Sinatra (a `require 'sinatra'` or a `Sinatra::Base`
// superclass), AND each call must be the receiver-less verb-with-string-path-and-
// block shape. That is the precision that keeps a bare `get` / `post` method call
// in unrelated Ruby (an HTTP client, a config setting) from minting a route.
//
// The declared template keeps Sinatra's `:id` param form verbatim: the Rack /
// Sinatra OTel instrumentation sets `http.route` to the matched pattern, and
// `normalizePathTemplate` collapses every `:word` segment to `:param`, so a
// route-grain server span fuses onto this node with no ingest change. Gated per
// service on the `sinatra` gem (extract/ruby.ts's Gemfile reader). Regex routes,
// `Sinatra::Namespace` prefix composition, and routes in files that don't
// themselves reference Sinatra are deferred — those surface as an honest
// observed-but-not-declared divergence rather than a fabricated node.

const SINATRA_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head'])

export function sinatraRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  if (!fileReferencesSinatra(tree.rootNode)) return []
  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    if (node.type !== 'call') return
    if (node.childForFieldName('receiver')) return // a receiver'd call is not the bare DSL
    const method = node.childForFieldName('method')?.text
    if (!method || !SINATRA_VERBS.has(method)) return
    if (!node.childForFieldName('block')) return // a Sinatra route always takes a block
    const first = node.childForFieldName('arguments')?.namedChild(0)
    if (first?.type !== 'string') return // a regex / symbol pattern is not read
    const p = rubyLiteral(first)
    if (p === null || !p.startsWith('/')) return
    out.push({
      method: method.toUpperCase(),
      pathTemplate: canonicalizeTemplate(p),
      line: node.startPosition.row + 1,
      framework: 'sinatra',
    })
  })
  return out
}

// Whether the file references Sinatra — a `require` / `require_relative` of a
// `sinatra…` path, or a `Sinatra`(`::Base`) constant (the modular-app
// superclass). The file-level precision gate: a `.rb` file in a Sinatra service
// that names no route surface (a model, an initializer) reads no routes.
function fileReferencesSinatra(root: Parser.SyntaxNode): boolean {
  let found = false
  walk(root, (node) => {
    if (found) return
    if (node.type === 'call') {
      const m = node.childForFieldName('method')?.text
      if (m === 'require' || m === 'require_relative') {
        const s = rubyLiteral(node.childForFieldName('arguments')?.namedChild(0))
        if (s !== null && /^sinatra\b/.test(s)) found = true
      }
      return
    }
    if (
      (node.type === 'constant' && node.text === 'Sinatra') ||
      (node.type === 'scope_resolution' && node.text.startsWith('Sinatra'))
    ) {
      found = true
    }
  })
  return found
}

// ── Laravel routes/web.php + routes/api.php (ADR-177) ───────────────────────
//
// Reads a Laravel router table out of `routes/web.php` and `routes/api.php` and
// emits a RouteNode per (HTTP method, path template). Explicit verb routes
// (`Route::get('/orders/{id}', …)`) are read from the source directly;
// `Route::resource`/`apiResource` fan out through Laravel's resourceful
// convention; `Route::prefix('admin')->group(…)` (and the `middleware`,
// `controller`, `name` group forms) compose a path prefix across nesting; and
// every route in `routes/api.php` gets the automatic `/api` prefix the framework
// adds (it isn't in the source), passed in as the base prefix.
//
// The declared template keeps Laravel's `{id}` form verbatim: Laravel's
// OpenTelemetry auto-instrumentation sets `http.route` to exactly the templated
// URI (`orders/{id}` for a request to `/orders/42`), and `normalizePathTemplate`
// already drops the leading slash and collapses every `{…}` segment to `:param`,
// so a route-grain server span fuses onto this node with no ingest change.
//
// Deferred (ADR-177): Symfony entirely — its OTel emits the route NAME, not the
// path, so it needs a distinct extractor + ingest name-join; `config/routes.yaml`;
// controller-array handler resolution beyond the template; `match`, `redirect`,
// `view`, `fallback`, singleton and domain routing; and resource `->only`/`->except`
// filtering. Those routes surface as observed-but-not-declared divergence rather
// than a fabricated node.

const LARAVEL_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options'])

// The rows a `Route::resource` fans out to — Laravel's convention, reimplemented
// (it isn't in the source text). `{param}` is the singularized resource name;
// `update` lands on both PUT and PATCH, since Laravel registers both and a
// runtime request can carry either. `apiResource` drops the two form-rendering
// GETs (`create`, `edit`).
interface LaravelResourceRow {
  action: string
  methods: string[]
  suffix: string
}
const LARAVEL_RESOURCE_ROWS: LaravelResourceRow[] = [
  { action: 'index', methods: ['GET'], suffix: '' },
  { action: 'create', methods: ['GET'], suffix: '/create' },
  { action: 'store', methods: ['POST'], suffix: '' },
  { action: 'show', methods: ['GET'], suffix: '/{param}' },
  { action: 'edit', methods: ['GET'], suffix: '/{param}/edit' },
  { action: 'update', methods: ['PUT', 'PATCH'], suffix: '/{param}' },
  { action: 'destroy', methods: ['DELETE'], suffix: '/{param}' },
]
const LARAVEL_API_RESOURCE_SKIP = new Set(['create', 'edit'])

// A deliberately simple singularizer — strip one trailing `s`. The resource param
// is DISPLAY ONLY: `normalizePathTemplate` collapses every `{…}` segment to
// `:param` before fusion, so `{photo}` vs `{photos}` never changes the matching
// key (ADR-177). Reproducing Laravel's fuller inflection isn't a fusion
// requirement, so the cheap rule stands.
function laravelSingularize(word: string): string {
  return word.endsWith('s') ? word.slice(0, -1) : word
}

// The interior text of a PHP single-quoted `string` or double-quoted
// `encapsed_string`, or null when it carries interpolation (a route path is a
// static literal). An empty literal returns ''.
function phpStaticString(node: Parser.SyntaxNode | null | undefined): string | null {
  if (!node) return null
  if (node.type !== 'string' && node.type !== 'encapsed_string') return null
  let text = ''
  let sawContent = false
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (!child) continue
    if (child.type === 'string_content') {
      text += child.text
      sawContent = true
    } else {
      return null // interpolation / escape / anything non-literal
    }
  }
  return sawContent ? text : ''
}

// The value nodes of a call's positional arguments. tree-sitter-php wraps each in
// an `argument`; the value is its last named child (a PHP-8 named argument
// `name: value` carries a `name` field that precedes the value).
function phpArgumentValues(argsNode: Parser.SyntaxNode | null | undefined): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = []
  if (!argsNode) return out
  for (let i = 0; i < argsNode.namedChildCount; i++) {
    const arg = argsNode.namedChild(i)
    if (!arg || arg.type !== 'argument') continue
    const val = arg.namedChild(arg.namedChildCount - 1)
    if (val) out.push(val)
  }
  return out
}

// The first positional argument as a static string (the route path / resource
// name), or null.
function phpFirstString(argsNode: Parser.SyntaxNode | null | undefined): string | null {
  const vals = phpArgumentValues(argsNode)
  return vals.length > 0 ? phpStaticString(vals[0]) : null
}

// Join path parts into a canonical `/`-leading, no-trailing-slash template,
// trimming any embedded leading/trailing slashes on each part (Laravel's own
// prefix-composition discipline). An empty set of parts is the root, `/`.
function laravelJoinPath(...parts: string[]): string {
  const segs: string[] = []
  for (const part of parts) {
    for (const s of part.split('/')) {
      if (s.length > 0) segs.push(s)
    }
  }
  return '/' + segs.join('/')
}

interface LaravelSeg {
  method: string
  args: Parser.SyntaxNode | null
  node: Parser.SyntaxNode
}

// Flatten a `Route::…->…->…` fluent chain into its ordered (method, args)
// segments, innermost first. `Route::prefix('admin')->group(fn)` →
// [prefix, group]; a bare `Route::get('/x')` → [get]. Returns null when the chain
// doesn't root at the `Route` facade (bare, leading-backslash, or the
// fully-qualified `Illuminate\Support\Facades\Route`).
function laravelUnrollChain(node: Parser.SyntaxNode): LaravelSeg[] | null {
  const segs: LaravelSeg[] = []
  let cur: Parser.SyntaxNode | null = node
  while (cur && cur.type === 'member_call_expression') {
    const name = cur.childForFieldName('name')?.text
    if (!name) return null
    segs.unshift({ method: name, args: cur.childForFieldName('arguments'), node: cur })
    cur = cur.childForFieldName('object')
  }
  if (!cur || cur.type !== 'scoped_call_expression') return null
  const method = cur.childForFieldName('name')?.text
  if (!method) return null
  segs.unshift({ method, args: cur.childForFieldName('arguments'), node: cur })
  const scopeText = cur.childForFieldName('scope')?.text ?? ''
  const rooted = scopeText === 'Route' || scopeText.endsWith('\\Route')
  return rooted ? segs : null
}

// The closure a `->group(…)` call carries — a `function () { … }`
// (`anonymous_function_creation_expression`) or a `fn () => …` (`arrow_function`).
function laravelGroupClosure(argsNode: Parser.SyntaxNode | null): Parser.SyntaxNode | null {
  for (const v of phpArgumentValues(argsNode)) {
    if (v.type === 'anonymous_function_creation_expression' || v.type === 'arrow_function') return v
  }
  return null
}

// The route-call statements inside a group closure body — a `{ … }` block of
// `expression_statement`s, or a single-expression arrow body.
function laravelClosureCalls(closure: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = []
  const push = (n: Parser.SyntaxNode | null): void => {
    if (n && (n.type === 'member_call_expression' || n.type === 'scoped_call_expression')) out.push(n)
  }
  const body = closure.childForFieldName('body')
  if (!body) return out
  if (closure.type === 'arrow_function') {
    push(body)
    return out
  }
  for (let i = 0; i < body.namedChildCount; i++) {
    const stmt = body.namedChild(i)
    if (stmt?.type === 'expression_statement') push(stmt.namedChild(0))
  }
  return out
}

function laravelEmit(out: ExtractedRoute[], method: string, rawPath: string, line: number): void {
  // An optional param `{id?}` drops its `?` so the stored template stays clean —
  // `canonicalizeTemplate` reads a literal `?` as a query-string delimiter and
  // would truncate `/users/{id?}` to `/users/{id`. Fusion is unaffected either
  // way (`normalizePathTemplate` collapses every `{…}` segment to `:param`); this
  // only keeps the declared template readable and honest.
  const cleaned = rawPath.replace(/\{([^}?]+)\?\}/g, '{$1}')
  out.push({
    method,
    pathTemplate: canonicalizeTemplate(cleaned === '' ? '/' : cleaned),
    line,
    framework: 'laravel',
  })
}

// `Route::resource('photos', …)` / `apiResource` — Laravel's resourceful
// expansion. A dotted name (`photos.comments`) composes into a nested path with
// the parent param stamped on (`/photos/{photo}/comments/{comment}`), best-effort.
function laravelResource(
  seg: LaravelSeg,
  prefix: string,
  out: ExtractedRoute[],
  api: boolean,
): void {
  const name = phpFirstString(seg.args)
  if (name === null || name.length === 0) return
  const line = seg.node.startPosition.row + 1
  const parts = name.split('.')
  const leaf = parts[parts.length - 1]!
  let base = prefix
  for (let i = 0; i < parts.length - 1; i++) {
    base = laravelJoinPath(base, parts[i]!, `{${laravelSingularize(parts[i]!)}}`)
  }
  base = laravelJoinPath(base, leaf)
  const param = laravelSingularize(leaf)
  for (const row of LARAVEL_RESOURCE_ROWS) {
    if (api && LARAVEL_API_RESOURCE_SKIP.has(row.action)) continue
    const suffix = row.suffix.replace('{param}', `{${param}}`)
    const template = laravelJoinPath(base, suffix)
    for (const m of row.methods) laravelEmit(out, m, template, line)
  }
}

// Process one `Route::…` statement in a routing context (the accumulated path
// prefix). A `->group(…)` composes its `prefix('x')` contributions onto the
// prefix and recurses into the closure; a verb emits a route; `any` is a
// method-agnostic `ALL`; `resource`/`apiResource` fan out. Per-route modifiers
// chained after a verb (`->name(…)`, `->where(…)`, `->middleware(…)`) don't
// change the template, so they fall out — the verb sits at the base of the chain.
function laravelProcessCall(callNode: Parser.SyntaxNode, prefix: string, out: ExtractedRoute[]): void {
  const segs = laravelUnrollChain(callNode)
  if (!segs) return

  const groupSeg = segs.find((s) => s.method === 'group')
  if (groupSeg) {
    let composed = prefix
    for (const s of segs) {
      if (s === groupSeg) break
      if (s.method === 'prefix') {
        const p = phpFirstString(s.args)
        if (p !== null) composed = laravelJoinPath(composed, p)
      }
    }
    const closure = laravelGroupClosure(groupSeg.args)
    if (!closure) return
    for (const child of laravelClosureCalls(closure)) {
      laravelProcessCall(child, composed, out)
    }
    return
  }

  const base = segs[0]!
  const line = base.node.startPosition.row + 1
  if (LARAVEL_VERBS.has(base.method)) {
    const p = phpFirstString(base.args)
    if (p === null) return
    laravelEmit(out, base.method.toUpperCase(), laravelJoinPath(prefix, p), line)
    return
  }
  if (base.method === 'any') {
    const p = phpFirstString(base.args)
    if (p === null) return
    laravelEmit(out, 'ALL', laravelJoinPath(prefix, p), line)
    return
  }
  if (base.method === 'resource' || base.method === 'apiResource') {
    laravelResource(base, prefix, out, base.method === 'apiResource')
  }
}

// Read `routes/web.php` (no prefix) or `routes/api.php` (`basePrefix` = '/api',
// the framework's automatic prefix, not in the source). Walk the top-level route
// statements; groups nest and are recursed into explicitly.
export function laravelRoutesFromSource(
  source: string,
  parser: Parser,
  basePrefix = '',
): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const out: ExtractedRoute[] = []
  const root = tree.rootNode
  for (let i = 0; i < root.namedChildCount; i++) {
    const stmt = root.namedChild(i)
    if (stmt?.type !== 'expression_statement') continue
    const call = stmt.namedChild(0)
    if (call && (call.type === 'member_call_expression' || call.type === 'scoped_call_expression')) {
      laravelProcessCall(call, basePrefix, out)
    }
  }
  return out
}

// ── PHP Slim routes (ADR-206) ───────────────────────────────────────────────
//
// Slim declares routes on its `App` value — `$app->post('/getquote', …)`,
// `$app->get(…)`, the multi-method `$app->map(['GET','POST'], '/x', …)`, the
// method-agnostic `$app->any('/x', …)`, and route groups `$app->group('/prefix',
// function ($group) { $group->get('/y', …) })` whose prefix composes across
// nesting. Unlike Laravel's two conventional files, a Slim app has no fixed route
// location, so this reads every `.php` file and self-gates on finding a Slim App
// value in the file: a variable assigned from `AppFactory::create()` (Slim 4) or
// `new …App` (Slim 3), OR a function/closure parameter typed `Slim\App` — the Slim
// skeleton (which the otel-demo `quote` service uses) builds the app in
// `public/index.php` and registers its routes in a separate `app/routes.php` that
// returns `function (App $app) { $app->post('/getquote', …) }`, so the route file
// never constructs the app and the `App` type hint is the local gate. Either way a
// `$x->get('key')` on some other, untyped object never mints a route. Inside a group
// closure the proxy parameter (and `$this`, which Slim binds to the app in the
// closure form) joins the app-var set for that scope only, so a nested
// `$group->get(…)` composes the group prefix.
//
// The declared template keeps Slim's `{id}` param form verbatim: the Slim OTel
// instrumentation sets `http.route` to the matched pattern (`/getquote`), and
// `normalizePathTemplate` collapses every `{…}` segment to `:param`, so a
// route-grain server span fuses onto this node with no ingest change. Gated per
// service on the `slim/slim` dependency (extract/php.ts's composer.json reader).
// Cross-file route registration where the route file gives no local Slim signal
// (the app is neither constructed nor `App`-typed in it) and controller-array
// handlers are deferred — those routes surface as an honest observed-but-not-declared
// divergence rather than a fabricated node.

const SLIM_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head'])

// Whether a PHP expression constructs a Slim `App` — `AppFactory::create()` (the
// Slim 4 idiom) or `new \Slim\App(...)` / `new App(...)` (Slim 3). Keys the app-var
// set the route reader scopes to; gated on slim/slim already, so a bare `App` in a
// Slim service is the framework app.
function isSlimAppCtor(node: Parser.SyntaxNode | null | undefined): boolean {
  if (!node) return false
  if (node.type === 'scoped_call_expression') {
    const scope = node.childForFieldName('scope')?.text ?? ''
    const name = node.childForFieldName('name')?.text
    return name === 'create' && (scope === 'AppFactory' || scope.endsWith('\\AppFactory'))
  }
  if (node.type === 'object_creation_expression') {
    const cls = node.namedChild(0)?.text ?? ''
    return cls === 'App' || cls.endsWith('\\App') || cls.includes('Slim')
  }
  return false
}

// Whether a parameter type hint names the Slim `App` — `App` (imported via `use
// Slim\App`), the qualified `Slim\App`, or the fully-qualified `\Slim\App`. Same
// precision bar as the object-creation branch of `isSlimAppCtor` (`=== 'App'` or a
// trailing `\App`): a bare `App` in a slim/slim-gated service is the framework app.
function isSlimAppType(node: Parser.SyntaxNode | null | undefined): boolean {
  if (!node || node.type !== 'named_type') return false
  const text = node.text
  return text === 'App' || text.endsWith('\\App')
}

// The Slim app variables a file declares — a `$app = AppFactory::create()` style
// assignment, OR a function/closure parameter typed `Slim\App`. The second form is
// the Slim skeleton (the shape the otel-demo `quote` service uses): `public/index.php`
// builds the app and `app/routes.php` returns `function (App $app) { $app->post(…) }`,
// so the route file never constructs the app — the `App` type hint on the passed-in
// `$app` is the only local Slim signal, and an authoritative one. The route reader
// treats only these vars (plus a group closure's proxy param) as routers, which is
// the file-level precision gate.
function collectSlimAppVars(root: Parser.SyntaxNode): Set<string> {
  const vars = new Set<string>()
  walk(root, (node) => {
    if (node.type === 'assignment_expression') {
      const left = node.childForFieldName('left')
      if (left?.type === 'variable_name' && isSlimAppCtor(node.childForFieldName('right'))) {
        vars.add(left.text)
      }
      return
    }
    if (node.type === 'simple_parameter' && isSlimAppType(node.childForFieldName('type'))) {
      const name = node.childForFieldName('name')
      if (name?.type === 'variable_name') vars.add(name.text)
    }
  })
  return vars
}

// The variable names a group closure binds as its router proxy — the closure's
// formal parameters, plus `$this` (Slim binds the closure to the app). Scoped to
// that closure only.
function slimClosureParamVars(closure: Parser.SyntaxNode): string[] {
  const out: string[] = ['$this']
  for (let i = 0; i < closure.namedChildCount; i++) {
    const params = closure.namedChild(i)
    if (params?.type !== 'formal_parameters') continue
    for (let j = 0; j < params.namedChildCount; j++) {
      const param = params.namedChild(j)
      if (param?.type !== 'simple_parameter') continue
      for (let k = 0; k < param.namedChildCount; k++) {
        const v = param.namedChild(k)
        if (v?.type === 'variable_name') {
          out.push(v.text)
          break
        }
      }
    }
  }
  return out
}

// The string literals in a PHP array literal `['GET','POST']` — the methods a
// Slim `->map([...], …)` names. A non-string / interpolated element is skipped.
function phpStringArray(node: Parser.SyntaxNode | null | undefined): string[] {
  const out: string[] = []
  if (node?.type !== 'array_creation_expression') return out
  for (let i = 0; i < node.namedChildCount; i++) {
    const el = node.namedChild(i)
    if (el?.type !== 'array_element_initializer') continue
    const s = phpStaticString(el.namedChild(0))
    if (s !== null) out.push(s)
  }
  return out
}

export function slimRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const appVars = collectSlimAppVars(tree.rootNode)
  if (appVars.size === 0) return [] // no Slim app in this file — nothing to read
  const out: ExtractedRoute[] = []
  slimWalk(tree.rootNode, '', appVars, out)
  return out
}

function slimWalk(
  node: Parser.SyntaxNode,
  prefix: string,
  appVars: Set<string>,
  out: ExtractedRoute[],
): void {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) slimHandle(child, prefix, appVars, out)
  }
}

function slimHandle(
  node: Parser.SyntaxNode,
  prefix: string,
  appVars: Set<string>,
  out: ExtractedRoute[],
): void {
  if (node.type === 'member_call_expression') {
    const obj = node.childForFieldName('object')
    const method = node.childForFieldName('name')?.text
    const args = node.childForFieldName('arguments')
    if (obj?.type === 'variable_name' && method && appVars.has(obj.text)) {
      const line = node.startPosition.row + 1

      if (method === 'group') {
        const groupPrefix = phpFirstString(args)
        const closure = laravelGroupClosure(args)
        if (groupPrefix !== null && closure) {
          const inner = new Set(appVars)
          for (const v of slimClosureParamVars(closure)) inner.add(v)
          const body = closure.childForFieldName('body')
          if (body) slimWalk(body, laravelJoinPath(prefix, groupPrefix), inner, out)
        }
        return
      }
      if (SLIM_VERBS.has(method)) {
        const p = phpFirstString(args)
        if (p !== null) {
          out.push({
            method: method.toUpperCase(),
            pathTemplate: laravelJoinPath(prefix, p),
            line,
            framework: 'slim',
          })
        }
        return
      }
      if (method === 'any') {
        const p = phpFirstString(args)
        if (p !== null) {
          out.push({ method: 'ALL', pathTemplate: laravelJoinPath(prefix, p), line, framework: 'slim' })
        }
        return
      }
      if (method === 'map') {
        const vals = phpArgumentValues(args)
        const methods = phpStringArray(vals[0])
        const p = vals.length > 1 ? phpStaticString(vals[1]) : null
        if (p !== null) {
          for (const m of methods) {
            out.push({
              method: m.toUpperCase(),
              pathTemplate: laravelJoinPath(prefix, p),
              line,
              framework: 'slim',
            })
          }
        }
        return
      }
      // Any other method on the app var (`->run()`, `->add()`,
      // `->addErrorMiddleware()`) carries no route — fall through and descend, so a
      // route call chained onto it (`$app->get(…)->setName(…)`) is still reached.
    }
  }
  slimWalk(node, prefix, appVars, out)
}

// ── Rust Actix-Web routes (ADR-206) ─────────────────────────────────────────
//
// Actix-Web declares a route two ways, and this reads both. The idiomatic form is
// an attribute macro on the handler fn — `#[post("/ship-order")]`,
// `#[get("/get-quote")]`, or the multi-method `#[route("/x", method = "GET",
// method = "POST")]` — where the macro NAME is the HTTP method and its first
// string literal is the path; the handler is then wired in with
// `.service(handler)`, which carries no path of its own (the macro already did),
// so `.service` needs no separate read. The second form is the builder
// `App::new().route("/health", web::get().to(handler))`, where the path is the
// first argument and the method is the `web::<verb>()` in the second — a bare
// `web::route()` (method-agnostic) or a `.route(...)` whose method doesn't resolve
// to a known verb mints nothing, so a generic `.route` in unrelated code can't
// manufacture a route.
//
// The declared template keeps Actix's `{id}` param form verbatim: the actix-web
// OTel instrumentation sets `http.route` to the matched pattern, and
// `normalizePathTemplate` collapses every `{…}` segment to `:param`, so a
// route-grain server span fuses onto this node with no ingest change. Gated per
// service on the `actix-web` dependency (extract/rust.ts's Cargo reader), the same
// manifest gate Gin/Echo/Fiber use; an attribute / `.route` idiom in a non-Actix
// Rust service never reaches here. Scope-, resource-, and `web::scope("/prefix")`
// prefix composition is deferred — those routes surface as an honest
// observed-but-not-declared divergence rather than a fabricated node.

const ACTIX_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'])

// The inner text of a Rust string literal (`"…"`), quotes stripped, via its
// `string_content` child. An empty `""` literal (no content child) returns '';
// a non-string node returns null.
function rustStringContent(node: Parser.SyntaxNode | null | undefined): string | null {
  if (!node || node.type !== 'string_literal') return null
  for (let i = 0; i < node.namedChildCount; i++) {
    if (node.namedChild(i)?.type === 'string_content') return node.namedChild(i)!.text
  }
  return ''
}

export function actixRoutesFromSource(source: string, parser: Parser): ExtractedRoute[] {
  const tree = parseSource(parser, source)
  const out: ExtractedRoute[] = []
  walk(tree.rootNode, (node) => {
    if (node.type === 'attribute_item') {
      actixAttributeRoute(node, out)
      return
    }
    if (node.type === 'call_expression') {
      actixBuilderRoute(node, out)
    }
  })
  return out
}

// An attribute-macro route `#[post("/x")]` / `#[route("/x", method = "GET", …)]`.
// The macro name is the HTTP method (a verb macro) or the multi-method `route`;
// the first string literal in the macro's token tree is the path.
function actixAttributeRoute(attrItem: Parser.SyntaxNode, out: ExtractedRoute[]): void {
  const attr = attrItem.namedChild(0)
  if (!attr || attr.type !== 'attribute') return
  const nameNode = attr.namedChild(0)
  if (!nameNode) return
  // The macro name — `post` (a bare identifier) or `actix_web::post` (scoped, its
  // trailing segment the verb).
  const macro =
    nameNode.type === 'identifier'
      ? nameNode.text
      : nameNode.type === 'scoped_identifier'
        ? (nameNode.childForFieldName('name')?.text ?? null)
        : null
  if (!macro) return
  const tokens = attr.childForFieldName('arguments')
  if (!tokens || tokens.type !== 'token_tree') return

  const strings: string[] = []
  for (let i = 0; i < tokens.namedChildCount; i++) {
    const s = rustStringContent(tokens.namedChild(i))
    if (s !== null) strings.push(s)
  }
  const pathStr = strings[0]
  if (pathStr === undefined || !pathStr.startsWith('/')) return
  const line = attrItem.startPosition.row + 1
  const template = canonicalizeTemplate(pathStr)

  if (ACTIX_METHODS.has(macro)) {
    out.push({ method: macro.toUpperCase(), pathTemplate: template, line, framework: 'actix-web' })
    return
  }
  if (macro === 'route') {
    // `#[route("/x", method = "GET", method = "POST")]` — the method values are
    // the `"GET"`/`"POST"` string literals after the path; a `guard = "…"` string
    // that isn't a known verb is filtered out. No method resolved → method-agnostic.
    const methods = strings.slice(1).filter((m) => ACTIX_METHODS.has(m.toLowerCase()))
    const list = methods.length > 0 ? methods.map((m) => m.toUpperCase()) : ['ALL']
    for (const m of list) {
      out.push({ method: m, pathTemplate: template, line, framework: 'actix-web' })
    }
  }
}

// A builder route `<App>.route("/x", web::get().to(h))`. The path is the first
// argument; the method is the `web::<verb>()` named in the second. Mints only when
// a known verb resolves, so a bare `web::route()` or a non-Actix `.route(...)` is
// left alone.
function actixBuilderRoute(call: Parser.SyntaxNode, out: ExtractedRoute[]): void {
  const fn = call.childForFieldName('function')
  if (fn?.type !== 'field_expression') return
  if (fn.childForFieldName('field')?.text !== 'route') return
  const args = call.childForFieldName('arguments')
  const pathStr = rustStringContent(args?.namedChild(0))
  if (pathStr === null || !pathStr.startsWith('/')) return
  const second = args?.namedChild(1)
  if (!second) return
  const method = actixBuilderMethod(second)
  if (!method) return
  out.push({
    method,
    pathTemplate: canonicalizeTemplate(pathStr),
    line: call.startPosition.row + 1,
    framework: 'actix-web',
  })
}

// Resolve the HTTP method a `.route(...)` second argument declares by finding the
// `web::<verb>()` call in it (`web::post().to(h)` → POST). Returns null when no
// known verb is named (a bare `web::route()` or a non-builder expression), so the
// caller mints nothing rather than guessing.
function actixBuilderMethod(node: Parser.SyntaxNode): string | null {
  let method: string | null = null
  walk(node, (n) => {
    if (method || n.type !== 'scoped_identifier') return
    const verb = n.childForFieldName('name')?.text
    const scopeLeaf = n.childForFieldName('path')?.text?.split('::').pop()
    if (scopeLeaf === 'web' && verb && ACTIX_METHODS.has(verb)) method = verb.toUpperCase()
  })
  return method
}

// ── Express cross-file mount-prefix composition (ADR-160) ───────────────────

// Real Express apps mount a router under a prefix — `app.use('/api', router)` —
// with the router and its routes defined in other files. The per-file scan above
// captures each leaf path (`/tags`) without the prefix, so a production span for
// `/api/tags` never fuses onto the static route. This whole-program pass composes
// the prefix onto the routes it mounts, resolving the mounted router across files
// through the same import graph `imports.ts` walks (the ADR-149 mechanism the
// Mongoose cross-file pass established).
//
// The discipline is the ADR-149 discipline: a prefix that isn't a `/`-leading
// string literal (a config symbol or computed expression), or a mounted router
// that resolves to no file, leaves the leaf path un-prefixed rather than guessing.
// A route at the wrong grain is an honest partial; a fabricated one is not.

// One `<router>.use(<prefix>, ...handlers)` mount. `prefixes` are the paths that can be
// read, [''] when the router is mounted at root (`app.use(router)`). `targets` are the handlers that may be a
// router, each as the local name `resolveTarget` reads: Express mounts every handler
// after the path at that path, so each one is a candidate, and the walk composes onto
// those that resolve to a router. A middleware (`requireAuth`) resolves to none and
// takes nothing.
interface Mount {
  prefixes: string[]
  targets: string[]
  // Handlers built by a call (`users(db)`), as the local name called: a router built
  // in a function isn't read, so its routes are marked, never placed.
  built: string[]
  // What stands before the handlers when it's no literal path: certainly a path (or a
  // list with one that can't be read), or a value named by `lead` that may be a path or a middleware.
  unread?: 'path' | { lead: string | null; called: boolean }
  line: number
  expression: string
}

interface RouterVarInfo {
  declares: boolean // has a direct `<var>.get('/…')` route call
  mounts: Mount[] // the routers this var mounts, via `.use()`
  aliasOf?: string // `const r2 = r1` — r2 is r1 under another name
  made: number // how many times the file builds a router or an app under this name
}

// A router mounted where no name is given to it, `app.use('/x', require('./x'))`, is
// bound to this local, which no source identifier can spell.
interface RawBinding {
  local: string
  specifier: string
  sel: string // 'default' | 'namespace' | an export name
}

interface FileRouterInfo {
  dir: string // absolute directory of the file, for import resolution
  routerVars: Map<string, RouterVarInfo>
  appVars: Set<string> // vars bound to `express()` — the recursion roots
  exportDefaultName: string | null // routerVars key the default export resolves to
  exportNamed: Map<string, string> // export name → routerVars key
  rawBindings: RawBinding[] // imports, before cross-file resolution
  importedRouters: Map<string, { file: string; sel: string }> // local → target file + export
  pathLocals: Set<string> // consts bound to a string the mount can't use as written
  functionLocals: Set<string> // functions this file defines
  expressLocals: Set<string> // names of the express module
  packageLocals: Set<string> // names a package gives
  calledLocals: Map<string, string> // `const limit = rateLimit()` → the local called
}

/** Where a router's routes are served. */
export interface ExpressPlace {
  prefixes: string[] // every one that can be read, '' the root. None: the routes stay as declared
  unread: boolean // served under a path that can't be read, and none that can
}

/** The Express mount pass's result: see `expressMountPrefixes`. */
export interface ExpressMounts {
  // Every file the pass read → its routers by name, and the place of a route on none of them.
  files: Map<string, { routers: Map<string, ExpressPlace>; other: ExpressPlace }>
  unresolved: UnresolvedRoutePrefix[]
}

const AS_DECLARED: ExpressPlace = { prefixes: [], unread: false }

/** Where the routes of `file` declared on `receiver` are served. */
export function expressPlaceOf(mounts: ExpressMounts, file: string, receiver?: string): ExpressPlace {
  const at = mounts.files.get(file)
  return (receiver !== undefined ? at?.routers.get(receiver) : undefined) ?? at?.other ?? AS_DECLARED
}

// Routers mounted many times over multiply below each other. Past a limit the known paths
// stand and a gap says there are more (django-mounts.ts holds the same two numbers).
const MAX_MOUNT_PREFIXES = 32
const MAX_EXTRA_MOUNT_PREFIXES = 1000
// How many mounts below an app a path is still composed.
const MAX_MOUNT_DEPTH = 24

// The named arguments of a call, comments skipped.
function namedArgs(argsNode: Parser.SyntaxNode | null | undefined): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = []
  if (!argsNode) return out
  for (let i = 0; i < argsNode.namedChildCount; i++) {
    const c = argsNode.namedChild(i)
    if (c && c.type !== 'comment') out.push(c)
  }
  return out
}

// A module named in place: `require('./x')`, `require('./x').router`,
// `(await import('./x')).default`. `sel` is the export it reads, 'default' for a
// whole `require` (module.exports).
function moduleRef(raw: Parser.SyntaxNode | null | undefined): { specifier: string; sel: string } | null {
  const node = tsValue(raw)
  if (!node) return null
  if (node.type === 'member_expression') {
    // One property at most: `require('./x').a.b` names no export.
    const object = tsValue(node.childForFieldName('object'))
    const whole = object?.type === 'member_expression' ? null : moduleRef(object)
    const prop = node.childForFieldName('property')?.text
    return whole && prop && (whole.sel === 'default' || whole.sel === 'namespace') ? { specifier: whole.specifier, sel: prop } : null
  }
  const awaited = node.type === 'await_expression'
  const call = awaited ? tsValue(node.namedChild(0)) : node
  if (call?.type !== 'call_expression') return null
  const fn = tsValue(call.childForFieldName('function'))
  if (awaited ? fn?.type !== 'import' : fn?.type !== 'identifier' || fn.text !== 'require') return null
  const arg = namedArgs(call.childForFieldName('arguments'))[0]
  const specifier = arg ? staticStringText(arg) : null
  return specifier ? { specifier, sel: awaited ? 'namespace' : 'default' } : null
}

const inlineLocal = (ref: { specifier: string; sel: string }): string => `require:${ref.specifier}#${ref.sel}`

// The local name a value is read through: an identifier, an inline module, or
// `routes.users` on either. null for anything else.
function localOf(raw: Parser.SyntaxNode | null | undefined): string | null {
  const node = tsValue(raw)
  if (!node) return null
  if (node.type === 'identifier') return node.text
  const ref = moduleRef(node)
  if (ref) return inlineLocal(ref)
  if (node.type !== 'member_expression') return null
  const obj = tsValue(node.childForFieldName('object'))
  const prop = node.childForFieldName('property')?.text
  return obj?.type === 'identifier' && prop ? `${obj.text}.${prop}` : null
}

const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'generator_function', 'function'])
const PATH_VALUES = new Set(['string', 'template_string', 'binary_expression', 'regex', 'array'])

// Parse a `.use(...)` call into a Mount, or null when it mounts nothing that could be
// a router. `.use('/api', router)` → prefix '/api'; `.use(router)` → prefix '';
// `.use(['/a', '/b'], router)` → both;
// `.use('/api', requireAuth, router)` / `.use('/v2', [cors(), limit], router)` /
// `.use('/api', router, notFound)` → prefix over every handler; `.use(PREFIX, router)`
// and `.use(auth, router)` → `unread`, for the walk to settle: a computed prefix is
// reported, never composed.
function parseUseMount(callNode: Parser.SyntaxNode): Mount | null {
  const args = namedArgs(callNode.childForFieldName('arguments')).map((a) => tsValue(a))
  const first = args[0]
  if (!first) return null
  // A list first is several paths when it holds one, and a list of handlers otherwise.
  const isPath = PATH_VALUES.has(first.type) && (first.type !== 'array' || namedArgs(first).some((a) => PATH_VALUES.has(tsValue(a).type)))
  const middlewareFirst = !isPath && args.length > 1 && !FUNCTION_VALUES.has(first.type) && first.type !== 'array'
  const targets: string[] = []
  const built: string[] = []
  const handler = (raw: Parser.SyntaxNode): void => {
    const node = tsValue(raw)
    if (node.type === 'array') return namedArgs(node).forEach(handler)
    const local = localOf(node)
    if (local) targets.push(local)
    else if (node.type === 'call_expression') {
      const called = localOf(node.childForFieldName('function'))
      if (called) built.push(called)
    }
  }
  args.slice(isPath ? 1 : 0).forEach(handler)
  if (targets.length === 0 && built.length === 0) return null
  const paths = (!isPath ? [] : first.type === 'array' ? namedArgs(first) : [first]).map((a) => staticStringText(tsValue(a)))
  const read = paths.filter((p): p is string => p?.startsWith('/') === true).map((p) => canonicalizeTemplate(p))
  const called = first.type === 'call_expression'
  return {
    prefixes: isPath ? [...new Set(read.map((p) => (p === '/' ? '' : p)))] : [''],
    targets,
    built,
    ...(isPath && read.length < paths.length ? { unread: 'path' as const } : middlewareFirst ? { unread: { lead: localOf(called ? first.childForFieldName('function') : first), called } } : {}),
    line: callNode.startPosition.row + 1,
    expression: first.text.slice(0, 80),
  }
}

// Unwrap a router expression to its base and the `.use()` mounts chained onto it.
// `Router().use(a).use('/x', b)` → base 'newRouter', mounts [a, /x→b]; `express()`
// → base 'app'; a bare `router` identifier → base { alias: 'router' }. Returns
// null when the expression isn't a router value.
function unwrapRouterExpr(
  raw: Parser.SyntaxNode,
  expressLocals: Set<string>,
  routerCtors: Set<string>,
): { base: 'app' | 'newRouter' | { alias: string }; mounts: Mount[] } | null {
  const node = tsValue(raw)
  if (node.type === 'identifier') return { base: { alias: node.text }, mounts: [] }
  if (node.type !== 'call_expression') return null
  const fn = tsValue(node.childForFieldName('function'))
  if (!fn) return null

  if (fn.type === 'member_expression') {
    const prop = fn.childForFieldName('property')?.text
    const obj = tsValue(fn.childForFieldName('object'))
    if (!prop || !obj) return null
    if (prop === 'use') {
      const inner = unwrapRouterExpr(obj, expressLocals, routerCtors)
      if (!inner) return null
      const mount = parseUseMount(node)
      return { base: inner.base, mounts: mount ? [...inner.mounts, mount] : inner.mounts }
    }
    // `express.Router()`, `require('express').Router()`
    if (prop === 'Router' && (moduleRef(obj)?.specifier === 'express' || (obj.type === 'identifier' && expressLocals.has(obj.text)))) {
      return { base: 'newRouter', mounts: [] }
    }
    return null
  }

  if (fn.type === 'identifier') {
    if (expressLocals.has(fn.text)) return { base: 'app', mounts: [] } // express()
    if (routerCtors.has(fn.text)) return { base: 'newRouter', mounts: [] } // Router()
  }
  const ref = moduleRef(fn)
  if (ref?.specifier === 'express' && ref.sel === 'default') return { base: 'app', mounts: [] } // require('express')()
  return null
}

// Import bindings + which locals name express() / the Router ctor. Both ESM
// (`import express, { Router } from 'express'`) and CJS (`const { Router } =
// require('express')`) forms.
function collectExpressImports(root: Parser.SyntaxNode): {
  expressLocals: Set<string>
  routerCtors: Set<string>
  bindings: RawBinding[]
} {
  const expressLocals = new Set<string>()
  const routerCtors = new Set<string>()
  const bindings: RawBinding[] = []

  const addFromExpress = (local: string, sel: string, exported: string): void => {
    if (sel === 'default' || sel === 'namespace') expressLocals.add(local)
    else if (exported === 'Router') routerCtors.add(local)
  }

  walk(root, (node) => {
    if (node.type === 'import_statement') {
      const source = node.childForFieldName('source')
      const spec = source ? staticStringText(source) : null
      if (!spec) return
      let clause: Parser.SyntaxNode | null = null
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i)
        if (c?.type === 'import_clause') clause = c
      }
      if (!clause) return
      for (let i = 0; i < clause.namedChildCount; i++) {
        const c = clause.namedChild(i)
        if (!c) continue
        if (c.type === 'identifier') {
          if (spec === 'express') addFromExpress(c.text, 'default', 'default')
          else bindings.push({ local: c.text, specifier: spec, sel: 'default' })
        } else if (c.type === 'namespace_import') {
          const id = c.namedChild(0)
          if (id?.type === 'identifier') {
            if (spec === 'express') addFromExpress(id.text, 'namespace', 'namespace')
            else bindings.push({ local: id.text, specifier: spec, sel: 'namespace' })
          }
        } else if (c.type === 'named_imports') {
          for (let j = 0; j < c.namedChildCount; j++) {
            const s = c.namedChild(j)
            if (s?.type !== 'import_specifier') continue
            const name = s.childForFieldName('name')?.text
            if (!name) continue
            const local = s.childForFieldName('alias')?.text ?? name
            if (spec === 'express') addFromExpress(local, name, name)
            else bindings.push({ local, specifier: spec, sel: name })
          }
        }
      }
      return
    }

    if (node.type === 'variable_declarator') {
      const ref = moduleRef(node.childForFieldName('value'))
      if (!ref) return
      const spec = ref.specifier
      const name = node.childForFieldName('name')
      if (name?.type === 'identifier') {
        if (spec === 'express') addFromExpress(name.text, ref.sel, ref.sel)
        else bindings.push({ local: name.text, specifier: spec, sel: ref.sel }) // require = module.exports
      } else if (name?.type === 'object_pattern' && (ref.sel === 'default' || ref.sel === 'namespace')) {
        for (let i = 0; i < name.namedChildCount; i++) {
          const el = name.namedChild(i)
          if (!el) continue
          let local: string | undefined
          let exported: string | undefined
          if (el.type === 'shorthand_property_identifier_pattern') {
            local = el.text
            exported = el.text
          } else if (el.type === 'pair_pattern') {
            exported = el.childForFieldName('key')?.text
            local = el.childForFieldName('value')?.text ?? exported
          }
          if (!local || !exported) continue
          if (spec === 'express') addFromExpress(local, exported, exported)
          else bindings.push({ local, specifier: spec, sel: exported })
        }
      }
    }

    // A module named in place, wherever it stands: the mounts and exports that read it use this local.
    const inline = node.type === 'call_expression' || node.type === 'member_expression' || node.type === 'await_expression' ? moduleRef(node) : null
    if (inline) bindings.push({ local: inlineLocal(inline), specifier: inline.specifier, sel: inline.sel })
  })

  return { expressLocals, routerCtors, bindings }
}

// Analyse one file's router topology: which vars are routers, what each mounts,
// which declare routes, and what the file exports.
function analyzeExpressFile(root: Parser.SyntaxNode, dir: string): FileRouterInfo {
  const { expressLocals, routerCtors, bindings } = collectExpressImports(root)
  const routerVars = new Map<string, RouterVarInfo>()
  const appVars = new Set<string>()
  const exportNamed = new Map<string, string>()
  let exportDefaultName: string | null = null
  const pathLocals = new Set<string>()
  const functionLocals = new Set<string>()
  const calledLocals = new Map<string, string>()

  const getVar = (name: string): RouterVarInfo => {
    let rv = routerVars.get(name)
    if (!rv) {
      rv = { declares: false, mounts: [], made: 0 }
      routerVars.set(name, rv)
    }
    return rv
  }

  // Resolve an exported expression to a routerVars key. A bare identifier names
  // a var directly; a `Router().use(...)` chain becomes a synthetic entry keyed
  // `key`, so every export is expressible as a var reference.
  const refFromExpr = (raw: Parser.SyntaxNode, key: string): string | null => {
    const expr = tsValue(raw)
    if (expr.type === 'identifier') return expr.text
    const ref = moduleRef(expr) // `module.exports = require('./orders')`
    if (ref) return inlineLocal(ref)
    const u = unwrapRouterExpr(expr, expressLocals, routerCtors)
    if (!u) return null
    const rv = getVar(key)
    for (const m of u.mounts) rv.mounts.push(m)
    if (typeof u.base === 'object') rv.aliasOf = u.base.alias
    return key
  }

  const isExported = (declarator: Parser.SyntaxNode): boolean => {
    const decl = declarator.parent // lexical_declaration / variable_declaration
    return decl?.parent?.type === 'export_statement'
  }

  walk(root, (node) => {
    if (node.type === 'variable_declarator') {
      const value = tsValue(node.childForFieldName('value'))
      const name = node.childForFieldName('name')
      if (name?.type !== 'identifier' || !value) return
      if (moduleRef(value)) return // an import, handled above
      if (FUNCTION_VALUES.has(value.type)) functionLocals.add(name.text)
      else if (PATH_VALUES.has(value.type)) pathLocals.add(name.text)
      const u = unwrapRouterExpr(value, expressLocals, routerCtors)
      if (!u) {
        const called = value.type === 'call_expression' ? localOf(value.childForFieldName('function')) : null
        if (called) calledLocals.set(name.text, called)
        return
      }
      const rv = getVar(name.text)
      for (const m of u.mounts) rv.mounts.push(m)
      if (typeof u.base === 'string') rv.made++
      if (u.base === 'app') appVars.add(name.text)
      else if (typeof u.base === 'object') rv.aliasOf = u.base.alias
      if (isExported(node)) exportNamed.set(name.text, name.text)
      return
    }

    if (node.type === 'function_declaration') {
      const name = node.childForFieldName('name')?.text
      if (name) functionLocals.add(name)
      return
    }

    if (node.type === 'call_expression') {
      const fn = tsValue(node.childForFieldName('function'))
      if (fn?.type !== 'member_expression') return
      const obj = tsValue(fn.childForFieldName('object'))
      const prop = fn.childForFieldName('property')?.text
      if (obj?.type !== 'identifier' || !prop) return
      if (prop === 'use') {
        const m = parseUseMount(node)
        if (m) getVar(obj.text).mounts.push(m)
      } else if (ROUTER_METHODS.has(prop.toLowerCase())) {
        const first = namedArgs(node.childForFieldName('arguments'))[0]
        const p = first ? staticStringText(first) : null
        if (p !== null && p.startsWith('/')) getVar(obj.text).declares = true
      }
      return
    }

    if (node.type === 'export_statement') {
      // Named clause: `export { router, r as default }`.
      let clause: Parser.SyntaxNode | null = null
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i)
        if (c?.type === 'export_clause') clause = c
      }
      if (clause) {
        // `export { default as orders } from './orders'` names another module's export.
        const source = node.childForFieldName('source')
        const from = source ? staticStringText(source) : null
        for (let i = 0; i < clause.namedChildCount; i++) {
          const spec = clause.namedChild(i)
          if (spec?.type !== 'export_specifier') continue
          const named = spec.childForFieldName('name')?.text
          if (!named) continue
          const ref = from ? { specifier: from, sel: named } : null
          const local = ref ? inlineLocal(ref) : named
          if (ref) bindings.push({ local, ...ref })
          const exportedAs = spec.childForFieldName('alias')?.text ?? named
          if (exportedAs === 'default') exportDefaultName = local
          else exportNamed.set(exportedAs, local)
        }
        return
      }
      // `export const NAME = …` — the declarator handler registers it.
      if (node.childForFieldName('declaration')) return
      // `export default <expr>`.
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i)
        if (c && c.type !== 'export_clause') {
          exportDefaultName = refFromExpr(c, '#default')
          break
        }
      }
      return
    }

    if (node.type === 'assignment_expression') {
      const left = tsValue(node.childForFieldName('left'))
      const right = node.childForFieldName('right')
      if (left?.type === 'identifier' && right && typeof unwrapRouterExpr(right, expressLocals, routerCtors)?.base === 'string') getVar(left.text).made++
      if (left?.type !== 'member_expression' || !right) return
      const lobj = left.childForFieldName('object')?.text
      const lprop = left.childForFieldName('property')?.text
      const value = tsValue(right)
      if (lobj === 'module' && lprop === 'exports' && value.type === 'object') {
        // `module.exports = { router, users: require('./users') }`
        for (const el of namedArgs(value)) {
          if (el.type === 'shorthand_property_identifier') exportNamed.set(el.text, el.text)
          const key = el.type === 'pair' ? el.childForFieldName('key')?.text : undefined
          const named = key ? refFromExpr(el.childForFieldName('value')!, `#exp:${key}`) : null
          if (key && named) exportNamed.set(key, named)
        }
      } else if (lobj === 'module' && lprop === 'exports') exportDefaultName = refFromExpr(right, '#default')
      else if ((lobj === 'exports' || lobj === 'module.exports') && lprop) {
        const key = refFromExpr(right, `#exp:${lprop}`)
        if (key) exportNamed.set(lprop, key)
      }
    }
  })

  return {
    dir,
    routerVars,
    appVars,
    exportDefaultName,
    exportNamed,
    rawBindings: bindings,
    importedRouters: new Map(),
    pathLocals,
    functionLocals,
    expressLocals,
    packageLocals: new Set(),
    calledLocals,
  }
}

/**
 * Whole-program pass (ADR-160): compose Express cross-file mount prefixes onto
 * the routes they mount. Each router gets every prefix its routes serve under:
 * a controller mounted through `app.use(routes)` → `Router().use('/api', api)` →
 * `.use(ctrl)` lands `'/api'`. A mount path that can't be read is reported in
 * `unresolved`. `files` should be the service's source files; only Express
 * `.js`/`.ts` files are analysed.
 */
export async function expressMountPrefixes(
  files: SourceFile[],
  serviceDir: string,
  tsPaths: TsPathConfig | null,
  // The parser for each file; the grammar its extension names unless a test pins one.
  jsParserFor: (file: string) => Parser = jsFamilyParsers(),
): Promise<ExpressMounts> {
  const out: ExpressMounts = { files: new Map(), unresolved: [] }
  const fileInfo = new Map<string, FileRouterInfo>()

  for (const f of files) {
    if (!JS_ROUTE_EXTENSIONS.has(path.extname(f.path))) continue
    // Test material, read relative to the service (static-extraction.md, neat#2220): a fixture's routes aren't the service's.
    if (isTestOrFixturePath(path.relative(serviceDir, f.path))) continue
    const rel = toPosix(path.relative(serviceDir, f.path))
    try {
      const tree = parseSource(jsParserFor(f.path), f.content)
      fileInfo.set(rel, analyzeExpressFile(tree.rootNode, path.dirname(f.path)))
    } catch {
      // A file that won't parse contributes no mounts; leave its routes bare.
    }
  }
  if (fileInfo.size === 0) return out

  // Resolve each import binding to its defining file through the import graph —
  // the same specifier→file resolution imports.ts uses (ADR-149). A specifier
  // that leaves the service (node_modules, a Node builtin) resolves to null and
  // is dropped, so it can never carry a prefix.
  for (const info of fileInfo.values()) {
    for (const b of info.rawBindings) {
      const resolved = await resolveJsImport(b.specifier, info.dir, serviceDir, tsPaths)
      if (!resolved && !b.specifier.startsWith('.')) info.packageLocals.add(b.local)
      if (!resolved || !fileInfo.has(resolved)) continue
      info.importedRouters.set(b.local, { file: resolved, sel: b.sel === 'namespace' ? 'default' : b.sel })
    }
  }

  // Resolve a mounted identifier to (file, routerVars-key) — a local router var,
  // or a cross-file import's selected export. null when it names no router we can
  // reach, which leaves the leaf un-prefixed.
  const resolveTarget = (from: string, fromFile: string): { file: string; name: string } | null => {
    let [name, file] = [from, fromFile]
    for (const seen = new Set<string>(); !seen.has(`${file}|${name}`); ) {
      seen.add(`${file}|${name}`)
      const info = fileInfo.get(file)
      if (!info) return null
      if (info.routerVars.has(name)) return { file, name }
      let imp = info.importedRouters.get(name)
      if (!imp && name.includes('.')) {
        // `routes.users`, on a module bound whole.
        const dot = name.indexOf('.')
        const whole = info.importedRouters.get(name.slice(0, dot))
        if (whole?.sel === 'default') imp = { file: whole.file, sel: name.slice(dot + 1) }
      }
      const target = imp && fileInfo.get(imp.file)
      if (!imp || !target) return null
      const key = imp.sel === 'default' ? target.exportDefaultName : target.exportNamed.get(imp.sel)
      if (!key) return null
      // An index file exports what it imported itself, so the name is followed on from there.
      ;[name, file] = [key, imp.file]
    }
    return null
  }

  // Certainly a middleware: a function defined here, `express.json()`, or a package called by name
  // (`cors()`). `config.get('prefix')` and `apiPath('v1')` may each be a path, so they aren't.
  const isMiddleware = (info: FileRouterInfo, lead: { lead: string | null; called: boolean }): boolean => {
    if (lead.lead === null) return false
    const made = info.calledLocals.get(lead.lead)
    const name = made ?? lead.lead
    if (info.expressLocals.has(name.split('.')[0]!)) return true
    return made !== undefined || lead.called ? info.packageLocals.has(name) : info.functionLocals.has(name)
  }

  const idOf = (file: string, name: string): string => `${file}|${name}`
  const reached = new Map<string, Set<string>>() // router → every prefix it is mounted at
  const gaps = new Set<string>() // routers under a mount that couldn't be read
  let extra = 0
  const noted = new Set<string>()
  const note = (gap: UnresolvedRoutePrefix): void => {
    const key = JSON.stringify([gap.file, gap.line, gap.reason])
    if (!noted.has(key)) out.unresolved.push(gap)
    noted.add(key)
  }

  type At = { file: string; name: string }
  // What one router mounts: `known` for each path it can be read under, `lost` for one that can't be.
  // `gap` is the unread mount above, when there is one: nothing below it has a known path.
  const mountsOf = (
    { file, name }: At,
    prefix: string,
    gap: UnresolvedRoutePrefix | null,
    known: (at: At, prefix: string) => void,
    lose: (at: At, gap: UnresolvedRoutePrefix) => void,
  ): void => {
    const info = fileInfo.get(file)!
    const rv = info.routerVars.get(name)!
    for (const m of rv.mounts) {
      const at = { file, line: m.line, expression: m.expression }
      const first = typeof m.unread === 'object' ? m.unread : null
      const lead = first && !first.called ? first.lead : null
      const isPath = m.unread === 'path' || (lead !== null && info.pathLocals.has(lead))
      const unsure = first !== null && !isPath && !isMiddleware(info, first)
      const lost = gap ?? (isPath ? { ...at, reason: 'the mount path is not a plain string' } : null)
      const prefixes = lead !== null && isPath ? [] : m.prefixes
      for (const target of m.targets) {
        const t = resolveTarget(target, file)
        if (!t) continue
        // `app.use(x, router)`: x may be a path or a middleware, so the router is left as its file declares it.
        if (unsure && target !== lead) note({ ...at, reason: 'the first value may be a path or a middleware' })
        else {
          if (!gap) for (const p of prefixes) known(t, prefix + p)
          if (lost) lose(t, lost)
        }
      }
      for (const called of m.built) {
        const root = info.importedRouters.get(called) ?? info.importedRouters.get(called.split('.')[0]!)
        const target = root && fileInfo.get(root.file)
        if (!root || !target || target.appVars.size > 0 || !(lost || prefixes.some((p) => prefix + p))) continue
        for (const [local, v] of target.routerVars) {
          if (!v.declares || gaps.has(idOf(root.file, local))) continue
          gaps.add(idOf(root.file, local))
          note(lost ?? { ...at, reason: 'the router is built by a call' })
        }
      }
    }
    const t = rv.aliasOf ? resolveTarget(rv.aliasOf, file) : null
    if (t) gap ? lose(t, gap) : known(t, prefix)
  }

  // Everything below a mount that couldn't be read, however deep, visited once.
  const lose = (from: At, why: UnresolvedRoutePrefix, above: ReadonlySet<string>): void => {
    const left: Array<[At, UnresolvedRoutePrefix]> = [[from, why]]
    for (let next = left.pop(); next; next = left.pop()) {
      const [at, gap] = next
      const id = idOf(at.file, at.name)
      if (above.has(id) || gaps.has(id)) continue
      gaps.add(id)
      if (fileInfo.get(at.file)!.routerVars.get(at.name)!.declares) note(gap)
      mountsOf(at, '', gap, () => {}, (t, g) => left.push([t, g]))
    }
  }

  // `above` is the routers this walk came through: one that mounts itself, or two that mount
  // each other, are followed for one lap.
  const collect = (at: At, prefix: string, above: ReadonlySet<string>): void => {
    const id = idOf(at.file, at.name)
    if (above.has(id)) return
    const under = reached.get(id) ?? new Set<string>()
    if (under.has(prefix)) return
    const past =
      above.size > MAX_MOUNT_DEPTH
        ? 'mounted deeper than NEAT follows'
        : under.size >= MAX_MOUNT_PREFIXES || (under.size > 0 && extra >= MAX_EXTRA_MOUNT_PREFIXES)
          ? 'mounted at more paths than NEAT follows'
          : null
    if (past) return lose(at, { file: at.file, line: 1, expression: at.file, reason: past }, above)
    if (under.size > 0) extra++
    reached.set(id, under.add(prefix))
    const through = new Set(above).add(id)
    mountsOf(at, prefix, null, (t, p) => collect(t, p, through), (t, gap) => lose(t, gap, through))
  }

  // Root the walk at each express() app. What the app mounts is what the server
  // actually serves, so the prefix path from the app down is the real one. An app
  // another one mounts is served there, so it is reached from its parent; one the
  // walk then never reached (two that mount each other) is a root after all.
  const apps = [...fileInfo].flatMap(([file, info]) => [...info.appVars].map((name) => ({ file, name })))
  const mounted = new Set<string>()
  for (const [file, info] of fileInfo) {
    for (const [name, rv] of info.routerVars) {
      for (const m of rv.mounts) {
        for (const target of m.targets) {
          const t = resolveTarget(target, file)
          if (t && (t.file !== file || t.name !== name)) mounted.add(idOf(t.file, t.name))
        }
      }
    }
  }
  const isReached = (id: string): boolean => reached.has(id) || gaps.has(id)
  for (const app of apps) if (!mounted.has(idOf(app.file, app.name))) collect(app, '', new Set())
  for (const app of apps) if (!isReached(idOf(app.file, app.name))) collect(app, '', new Set())

  for (const [file, info] of fileInfo) {
    const routers = new Map<string, ExpressPlace>()
    for (const [name, rv] of info.routerVars) {
      if (!rv.declares) continue
      // `const r2 = r1`, with r1 mounted and the routes on r2.
      let local = name
      for (const seen = new Set<string>(); !isReached(idOf(file, local)) && !seen.has(local); ) {
        seen.add(local)
        local = info.routerVars.get(local)?.aliasOf ?? local
      }
      const id = idOf(file, local)
      if (!isReached(id)) continue
      const prefixes = [...(reached.get(id) ?? [])].sort()
      // Two routers under one name: which routes are on which isn't known, so several paths, or a file
      // where an app serves its own routes too, give them none.
      if (rv.made > 1 && prefixes.some((p) => p !== '') && (prefixes.length > 1 || info.appVars.size > 0)) {
        note({ file, line: 1, expression: name, reason: `more than one router is named ${name}` })
        routers.set(name, { prefixes: [], unread: !prefixes.includes('') })
      } else routers.set(name, { prefixes, unread: prefixes.length === 0 })
    }
    // A route on a receiver this pass can't place (a parameter, a router never mounted) goes where the
    // file's routers all go. In an app's own file it stays as declared.
    const places = new Map([...routers.values()].map((p) => [JSON.stringify(p), p]))
    const [only] = places.values()
    const other = info.appVars.size > 0 || !only ? AS_DECLARED : places.size === 1 ? only : { prefixes: [], unread: true }
    out.files.set(file, { routers, other })
  }
  return out
}

// ── producer ────────────────────────────────────────────────────────────────

export async function addRoutes(
  graph: NeatGraph,
  services: DiscoveredService[],
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  const jsParserFor = jsFamilyParsers()
  const pyParser = makePyParser()
  const goParser = makeGoParser()
  const rubyParser = makeRubyParser()
  const phpParser = makePhpParser()
  const rustParser = makeRustParser()
  let nodesAdded = 0
  let edgesAdded = 0

  // Next.js pages are added after every route, so a `route.*` handler at the same path keeps it.
  const nextServices: DiscoveredService[] = []
  const handlers = new Set<string>()
  // The urls modules this pass read, by service: a Django route one of them no longer declares is retired.
  const djangoRead = new Map<string, Set<string>>()
  // The same for the files the Express mount pass read.
  const expressRead = new Map<string, Set<string>>()

  for (const service of services) {
    const deps = {
      ...(service.pkg.dependencies ?? {}),
      ...(service.pkg.devDependencies ?? {}),
    }
    const hasExpress = deps['express'] !== undefined
    const hasFastify = deps['fastify'] !== undefined
    const hasHono = deps['hono'] !== undefined
    const hasNext = deps['next'] !== undefined
    const hasNestjs = deps['@nestjs/core'] !== undefined
    // FastAPI / Flask are discovered on a Python service the same dependency-gated
    // way: the manifest reader (extract/python.ts) strips the `fastapi[standard]`
    // extra to the bare `fastapi` distribution name.
    const hasFastapi = deps['fastapi'] !== undefined
    const hasFlask = deps['flask'] !== undefined
    const hasDjango = deps['django'] !== undefined
    const hasGin = deps['github.com/gin-gonic/gin'] !== undefined
    // Echo and Fiber join Go's route recognizers (ADR-181): the go.mod require
    // path carries the major-version suffix, so gate on both the versioned module
    // and the pre-modules path. Each declares routes the same shape Gin does.
    const hasEcho =
      deps['github.com/labstack/echo/v4'] !== undefined ||
      deps['github.com/labstack/echo'] !== undefined
    const hasFiber =
      deps['github.com/gofiber/fiber/v2'] !== undefined ||
      deps['github.com/gofiber/fiber/v3'] !== undefined
    // Chi joins the Go recognizers (ADR-182); the go.mod require path carries the
    // major-version suffix, so gate on both the versioned module and the
    // pre-modules path. Its verbs read like Fiber's; its `Route` prefix
    // composition is closure-scoped (a stack, not a var map).
    const hasChi =
      deps['github.com/go-chi/chi/v5'] !== undefined ||
      deps['github.com/go-chi/chi'] !== undefined
    // gorilla/mux joins the Go recognizers (#1828).
    const hasGorilla = deps['github.com/gorilla/mux'] !== undefined
    // net/http is stdlib — there's no dependency to gate on, so a service can't be
    // pre-selected for it the way a framework service is. Any Go service may carry
    // ServeMux routes, so a Go service is admitted on its language alone and the
    // net/http recognizer self-gates per file (import + method-pattern shape).
    const isGoService = service.node.language === 'go'
    // Rails is discovered from the Gemfile (extract/ruby.ts) the same
    // dependency-gated way; its routes live in one conventional file (ADR-173).
    const hasRails = deps['rails'] !== undefined
    // Laravel is discovered from composer.json (extract/php.ts) the same
    // dependency-gated way; its routes live in routes/web.php + api.php (ADR-177).
    const hasLaravel = deps['laravel/framework'] !== undefined
    // Slim is discovered from composer.json alongside Laravel; unlike Laravel it
    // has no conventional route file, so its recognizer reads every .php file and
    // self-gates on finding a Slim App value (ADR-206).
    const hasSlim = deps['slim/slim'] !== undefined
    // Sinatra is discovered from the Gemfile alongside Rails; like Slim it has no
    // conventional route file, so its recognizer reads every .rb file and
    // self-gates on the file referencing Sinatra (ADR-206).
    const hasSinatra = deps['sinatra'] !== undefined
    // Actix-Web is discovered from Cargo.toml (extract/rust.ts) the same
    // dependency-gated way; its routes live in attribute macros / the App builder
    // (ADR-206).
    const hasActix = deps['actix-web'] !== undefined
    if (
      !hasExpress &&
      !hasFastify &&
      !hasHono &&
      !hasNext &&
      !hasNestjs &&
      !hasFastapi &&
      !hasFlask &&
      !hasDjango &&
      !hasGin &&
      !hasEcho &&
      !hasFiber &&
      !hasChi &&
      !isGoService &&
      !hasRails &&
      !hasLaravel &&
      !hasSlim &&
      !hasSinatra &&
      !hasActix
    )
      continue

    if (hasNext) nextServices.push(service)
    const files = await loadSourceFiles(service.dir, service.excludeDirs)
    // Cross-file Express mount-prefix composition (ADR-160). Resolved once per
    // service after the file list is loaded; the per-file scan below prepends the
    // composed prefix so a mounted controller's leaf path (`/tags`) becomes the
    // full path a production span carries (`/api/tags`), and the two fuse.
    const mounts = hasExpress
      ? await expressMountPrefixes(files, service.dir, await loadTsPathConfig(service.dir))
      : null
    for (const gap of mounts?.unresolved ?? []) {
      noteUnresolvedRoutePrefix({ service: service.pkg.name, ...gap })
    }
    // Cross-file FastAPI / Flask mount-prefix composition (#2270): the same
    // whole-program idea for Python, from each app down through include_router /
    // register_blueprint and the imports between them. An unresolvable prefix is
    // recorded, never guessed.
    const pyMounts =
      hasFastapi || hasFlask ? pythonMountPrefixes(files, service.dir) : null
    for (const gap of pyMounts?.unresolved ?? []) {
      noteUnresolvedRoutePrefix({ service: service.pkg.name, ...gap })
    }

    // Django's include() chain, from ROOT_URLCONF down (neat#2527): the same idea.
    const djMounts = hasDjango ? djangoMounts(files, service.dir) : null
    for (const gap of djMounts?.unresolved ?? []) {
      noteUnresolvedRoutePrefix({ service: service.pkg.name, ...gap })
    }

    for (const file of files) {
      // ADR-065 #1 — test-scope exclusion. A test that spins up a router isn't
      // the service's declared route surface.
      // Fixtures under a test or fixture directory too, read relative to the service (neat#2220).
      if (isTestOrFixturePath(path.relative(service.dir, file.path))) continue
      const ext = path.extname(file.path)
      const isPy = ext === '.py'
      const isGo = ext === '.go'
      const isRb = ext === '.rb'
      const isPhp = ext === '.php'
      const isRs = ext === '.rs'
      if (!JS_ROUTE_EXTENSIONS.has(ext) && !isPy && !isGo && !isRb && !isPhp && !isRs) continue
      const relFile = toPosix(path.relative(service.dir, file.path))

      let routes: ExtractedRoute[]
      try {
        if (isPhp) {
          // Laravel declares its HTTP surface in two conventional files; every
          // route in routes/api.php gets the framework's automatic `/api` prefix
          // (not in the source), passed as the base prefix. Other `.php` files
          // carry no Laravel routes (ADR-177).
          routes =
            hasLaravel && (relFile === 'routes/web.php' || relFile === 'routes/api.php')
              ? laravelRoutesFromSource(
                  file.content,
                  phpParser,
                  relFile === 'routes/api.php' ? '/api' : '',
                )
              : []
          // Slim has no conventional route file, so it runs on every .php file and
          // self-gates on finding a Slim App value in the file (ADR-206).
          if (hasSlim) routes = routes.concat(slimRoutesFromSource(file.content, phpParser))
        } else if (isRb) {
          // Rails declares its whole route table in one conventional file; other
          // `.rb` files carry no Rails routes (ADR-173).
          routes =
            hasRails && relFile === 'config/routes.rb'
              ? railsRoutesFromSource(file.content, rubyParser)
              : []
          // Sinatra has no conventional route file, so it runs on every .rb file
          // and self-gates on the file referencing Sinatra (ADR-206).
          if (hasSinatra) routes = routes.concat(sinatraRoutesFromSource(file.content, rubyParser))
        } else if (isRs) {
          // Actix-Web routes live in attribute macros / the App builder, gated on
          // the actix-web crate; a non-Actix Rust service reads no routes (ADR-206).
          routes = hasActix ? actixRoutesFromSource(file.content, rustParser) : []
        } else if (isGo) {
          // One framework recognizer per service — Gin, Echo, Fiber, and Chi are
          // dependency-gated, so a file is read by whichever the manifest names.
          if (hasGin) routes = ginRoutesFromSource(file.content, goParser)
          else if (hasEcho) routes = echoRoutesFromSource(file.content, goParser)
          else if (hasFiber) routes = fiberRoutesFromSource(file.content, goParser)
          else if (hasChi) routes = chiRoutesFromSource(file.content, goParser)
          else routes = []
          // gorilla/mux gates on its own import per file, so it runs beside whichever
          // framework the service also names.
          const gorilla = hasGorilla ? readGorilla(file.content, goParser) : null
          if (gorilla) routes = routes.concat(gorilla.routes)
          // net/http has no dependency to gate on, so it runs additively on every
          // Go file and self-gates on the `net/http` import plus the
          // method-prefixed ServeMux pattern shape (ADR-182). A framework file
          // won't carry that shape, so there's no double count. A gorilla router
          // is the exception: `r.HandleFunc("/orders", h)` on it is also the
          // pre-1.22 exact-path shape, so a line that registers on a gorilla
          // router is left to the gorilla reader. A `http.HandleFunc` on the
          // default mux in the same file is still read here.
          const netHttp = netHttpRoutesFromSource(file.content, goParser)
          routes = routes.concat(gorilla ? netHttp.filter((r) => !gorilla.routerLines.has(r.line)) : netHttp)
        } else if (isPy) {
          routes =
            hasFastapi || hasFlask
              ? pythonRoutesFromSource(
                  file.content,
                  pyParser,
                  hasFastapi ? 'fastapi' : 'flask',
                  pyMounts?.prefixes.get(relFile),
                )
              : []
          // Django's URLconf shape (a urlpatterns list) is independent of the
          // decorator shape, so a Django service's routes come from here too.
          if (hasDjango) routes = routes.concat(djangoRoutesFromSource(file.content, pyParser, djMounts?.mounts.get(relFile)))
        } else if (hasNext && (isNextAppRouteFile(relFile) || isNextPagesApiFile(relFile))) {
          routes = nextRoutesFromFile(file.content, relFile, jsParserFor(relFile))
        } else if (hasNestjs) {
          routes = nestjsRoutesFromSource(file.content, jsParserFor(relFile))
        } else if (hasExpress || hasFastify || hasHono) {
          routes = serverRoutesFromSource(file.content, jsParserFor(relFile), hasExpress, hasFastify, hasHono)
        } else {
          routes = []
        }
      } catch (err) {
        recordExtractionError('route extraction', file.path, err)
        continue
      }
      if (isPy && djMounts?.mounts.has(relFile)) djangoRead.set(service.pkg.name, (djangoRead.get(service.pkg.name) ?? new Set()).add(relFile))
      if (mounts?.files.has(relFile)) expressRead.set(service.pkg.name, (expressRead.get(service.pkg.name) ?? new Set()).add(relFile))
      // Every path an Express mount gives these routes, one route each.
      if (mounts) {
        routes = routes.flatMap(({ receiver, ...route }) => {
          if (route.framework !== 'express') return [route]
          const { prefixes, unread } = expressPlaceOf(mounts, relFile, receiver)
          if (prefixes.length === 0) return [unread ? { ...route, prefixUnresolved: true as const } : route]
          return prefixes.map((prefix) => ({ ...route, pathTemplate: prefix ? canonicalizeTemplate(prefix + route.pathTemplate) : route.pathTemplate }))
        })
      }
      if (routes.length === 0) continue

      for (const route of routes) {
        const { pathTemplate } = route
        const rid = routeId(service.pkg.name, route.method, pathTemplate)
        const node: RouteNode = {
          id: rid,
          type: NodeType.RouteNode,
          name: `${route.method} ${pathTemplate}`,
          service: service.pkg.name,
          method: route.method,
          pathTemplate,
          path: relFile,
          line: route.line,
          framework: route.framework,
          discoveredVia: 'static',
          ...(route.prefixSettings?.length
            ? { prefixSource: 'settings-default' as const, prefixSettings: route.prefixSettings }
            : {}),
          ...(route.prefixUnresolved ? { prefixUnresolved: true as const } : {}),
        }
        if (upsertRouteNode(graph, node)) nodesAdded++
        handlers.add(rid)
        // `service ──CONTAINS──▶ route` — the service owns its routes the same
        // way it owns its files (file-awareness.md §2). Structural ownership,
        // evidence pinned to the defining file:line.
        const containsId = extractedEdgeId(service.node.id, rid, EdgeType.CONTAINS)
        declared(graph, 'edge', containsId)
        if (!graph.hasEdge(containsId)) {
          const edge: GraphEdge = {
            id: containsId,
            source: service.node.id,
            target: rid,
            type: EdgeType.CONTAINS,
            provenance: Provenance.EXTRACTED,
            confidence: confidenceForExtracted('structural'),
            evidence: {
              file: relFile,
              line: route.line,
              snippet: snippet(file.content, route.line),
            },
          }
          graph.addEdgeWithKey(containsId, service.node.id, rid, edge)
          edgesAdded++
        }
      }
    }
  }

  retireUndeclaredRoutes(graph, 'django', djangoRead, handlers)
  retireUndeclaredRoutes(graph, 'express', expressRead, handlers)

  // The pages a Next.js app declares, as GET routes marked `page` (static-extraction.md, neat#2452).
  for (const service of nextServices) {
    for (const page of await readNextPages(service.dir, service.excludeDirs)) {
      const rid = routeId(service.pkg.name, 'GET', page.pathTemplate)
      if (handlers.has(rid)) continue
      const node: RouteNode = {
        id: rid,
        type: NodeType.RouteNode,
        name: `GET ${page.pathTemplate}`,
        service: service.pkg.name,
        method: 'GET',
        pathTemplate: page.pathTemplate,
        path: page.file,
        line: page.line,
        framework: 'next',
        page: true,
        discoveredVia: 'static',
      }
      if (upsertRouteNode(graph, node)) nodesAdded++
      const containsId = extractedEdgeId(service.node.id, rid, EdgeType.CONTAINS)
      declared(graph, 'edge', containsId)
      if (graph.hasEdge(containsId)) continue
      graph.addEdgeWithKey(containsId, service.node.id, rid, {
        id: containsId,
        source: service.node.id,
        target: rid,
        type: EdgeType.CONTAINS,
        provenance: Provenance.EXTRACTED,
        confidence: confidenceForExtracted('structural'),
        evidence: { file: page.file, line: page.line, snippet: page.snippet },
      })
      edgesAdded++
    }
  }

  return { nodesAdded, edgesAdded }
}
