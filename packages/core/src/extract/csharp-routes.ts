import path from 'node:path'
import Parser from 'tree-sitter'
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
import { recordExtractionError } from './errors.js'
import { loadSourceFiles, snippet, toPosix } from './calls/shared.js'
import { canonicalizeTemplate, type ExtractedRoute } from './routes.js'
import { SYMBOL_GRAMMAR_BY_EXT, parseSource } from './symbols.js'
import { upsertRouteNode } from './route-node.js'
import { declared } from './declare.js'

// ASP.NET Core route extraction: the C# rung of the route producer family beside
// java-routes.ts (Spring) and routes.ts (the JS/Python/Go/… routers). A C# HTTP
// surface is declared two ways, both read here:
//
//   - Attribute controllers: a class carries `[Route("api/[controller]")]`, each
//     action an `[HttpGet]` / `[HttpPost]` / `[HttpPut]` / `[HttpDelete]` /
//     `[HttpPatch]` (optionally with a template `[HttpGet("{id}")]`), or a bare
//     `[Route("x")]` on the method (any verb → `ALL`). The class prefix composes
//     with the method template, `[controller]` expands to the class name without its
//     `Controller` suffix and `[action]` to the method name, ASP.NET's own tokens.
//   - Minimal API: `app.MapGet("/path", …)` / `MapPost` / `MapPut` / `MapDelete` /
//     `MapPatch` with a literal path, under the prefixes of any `MapGroup` it hangs off.
//
// Each (method, path) pair becomes a RouteNode owned by its service through
// `service ──CONTAINS──▶ route`, the same shape every other router mints (ADR-119),
// so an ASP.NET SERVER span's `http.route` fuses onto it.
//
// Precision, never a guess: a method template that is interpolated (`$"…"`) or built
// at runtime yields no literal and is skipped; a minimal-API path that isn't a
// literal starting with `/` is skipped (so a non-ASP.NET `.MapGet("key")` can't mint
// a phantom route); a `[controller]`-less class with no `[Route]` and an attributeless
// action has only a convention-derived route NEAT can't know, and is left unclaimed.

const VERB_ATTR: Record<string, string> = {
  httpget: 'GET',
  httppost: 'POST',
  httpput: 'PUT',
  httpdelete: 'DELETE',
  httppatch: 'PATCH',
  httphead: 'HEAD',
  httpoptions: 'OPTIONS',
}
const MAP_VERB: Record<string, string> = {
  MapGet: 'GET',
  MapPost: 'POST',
  MapPut: 'PUT',
  MapDelete: 'DELETE',
  MapPatch: 'PATCH',
}
// Cheap pre-check: a file with none of these can't declare an ASP.NET route.
const ASPNET_MARKER =
  /Microsoft\.AspNetCore|\[Http|\[ApiController|ControllerBase|\[Route|\.Map(Get|Post|Put|Delete|Patch)\b/

// A plain string literal's value. The interpolated-string node type isn't
// `string_literal`, so an interpolated template is not one.
function stringLiteralValue(node: Parser.SyntaxNode | undefined): string | undefined {
  if (node?.type !== 'string_literal') return undefined
  const content = node.namedChildren.find((c) => c.type === 'string_literal_content')
  return content ? content.text : node.text.replace(/^[@$]*"/, '').replace(/"$/, '')
}

// An attribute's route template: its first positional argument, read only when that
// argument is one plain string literal. Named arguments (`Name = "GetOrder"`,
// `Order = 1`) are never a template. Returns `none` when the attribute has no
// positional argument, `unknown` when the positional one is anything else (a constant,
// a concatenation, an interpolation), so the route is skipped rather than guessed.
function attributeTemplate(attr: Parser.SyntaxNode): string | 'none' | 'unknown' {
  const list = attr.namedChildren.find((c) => c.type === 'attribute_argument_list')
  const positional = (list?.namedChildren ?? []).filter(
    (a) => a.type === 'attribute_argument' && !a.namedChildren.some((c) => c.type === 'assignment_expression' || c.type === 'name_equals' || c.type === 'name_colon'),
  )
  const first = positional[0]
  if (!first) return 'none'
  const kids = first.namedChildren
  const value = kids.length === 1 ? stringLiteralValue(kids[0]) : undefined
  return value ?? 'unknown'
}

// A call's route-pattern argument: the first argument, when it is one plain string
// literal, positional or named `pattern:`.
function patternArgument(call: Parser.SyntaxNode): string | undefined {
  const first = call.childForFieldName('arguments')?.namedChildren.find((c) => c.type === 'argument')
  if (!first) return undefined
  const kids = first.namedChildren
  if (kids.length === 1) return stringLiteralValue(kids[0])
  if (kids.length === 2 && kids[0]!.text === 'pattern') return stringLiteralValue(kids[1])
  return undefined
}

// The attribute's name, last dotted segment (`[Microsoft.AspNetCore.Mvc.HttpGet]` → `HttpGet`).
function attrName(attr: Parser.SyntaxNode): string {
  const n = attr.childForFieldName('name')?.text ?? ''
  return n.slice(n.lastIndexOf('.') + 1)
}

// Compose a class prefix and a method template. A method template that is absolute
// (`/x` or `~/x`) overrides the class prefix, as ASP.NET routing does.
function joinRoute(prefix: string | undefined, leaf: string | undefined): string | undefined {
  if (leaf !== undefined && (leaf.startsWith('/') || leaf.startsWith('~/'))) {
    return leaf.replace(/^~/, '')
  }
  if (prefix !== undefined && leaf !== undefined) return `${prefix}/${leaf}`
  return leaf ?? prefix
}

function expandTokens(tpl: string, controller: string, action: string): string {
  return tpl.replace(/\[controller\]/gi, controller).replace(/\[action\]/gi, action)
}

function classLevelRoute(cls: Parser.SyntaxNode): string | undefined {
  for (const al of cls.namedChildren) {
    if (al.type !== 'attribute_list') continue
    for (const a of al.namedChildren) {
      if (a.type === 'attribute' && attrName(a).toLowerCase() === 'route') {
        const t = attributeTemplate(a)
        return t === 'none' || t === 'unknown' ? undefined : t
      }
    }
  }
  return undefined
}

export function aspnetRoutesFromSource(content: string, root: Parser.SyntaxNode): ExtractedRoute[] {
  const out: ExtractedRoute[] = []

  // 1) Attribute controllers.
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'class_declaration') {
      const className = node.childForFieldName('name')?.text ?? ''
      const controller = className.replace(/Controller$/, '')
      const classPrefix = classLevelRoute(node)
      for (const m of node.childForFieldName('body')?.namedChildren ?? []) {
        if (m.type !== 'method_declaration') continue
        let verb: string | undefined
        let leaf: string | undefined
        let skip = false
        for (const al of m.namedChildren) {
          if (al.type !== 'attribute_list') continue
          for (const a of al.namedChildren) {
            if (a.type !== 'attribute') continue
            const name = attrName(a).toLowerCase()
            const isVerb = VERB_ATTR[name] !== undefined
            if (!isVerb && name !== 'route') continue
            if (isVerb) verb = VERB_ATTR[name]
            else if (!verb) verb = 'ALL' // a `[Route]` with no verb attribute serves every method
            // Resolve this attribute's template, when it carries one: the first
            // positional argument, a plain string literal. Any other positional
            // argument is a computed template, unresolvable, so the whole route is
            // skipped rather than minting a misleading prefix-only path. Named
            // arguments only are no template.
            const t = attributeTemplate(a)
            if (t === 'unknown') skip = true
            else if (t !== 'none') leaf = t
          }
        }
        if (!verb || skip) continue
        const composed = joinRoute(classPrefix, leaf)
        if (composed === undefined) continue // convention-only route: unknown, unclaimed
        const tpl = expandTokens(composed, controller, m.childForFieldName('name')?.text ?? '')
        out.push({
          method: verb,
          pathTemplate: canonicalizeTemplate(tpl),
          line: m.startPosition.row + 1,
          framework: 'aspnetcore',
        })
      }
    }
    for (const c of node.namedChildren) visit(c)
  }
  visit(root)

  // 2) Minimal API: `app.MapGet("/x", …)` and siblings, under any `MapGroup` prefixes.
  // A receiver's prefix is read through `X.MapGroup("/p")` calls, other fluent calls on
  // a group (`.WithTags(...)`), and a local bound once in the file to such an
  // expression. A group whose prefix isn't a plain literal, a local bound more than
  // once (a declaration or an assignment), or a parameter or field typed as a group
  // (`RouteGroupBuilder`, `IEndpointRouteBuilder`, which a caller can hand a group, as
  // in `app.MapGroup("/todos").MapTodosApi()`) makes the route unknown, and it is
  // skipped rather than minted without its prefix.
  const bindings = new Map<string, Parser.SyntaxNode[]>()
  const collect = (node: Parser.SyntaxNode): void => {
    if (node.type === 'variable_declarator') {
      const name = node.childForFieldName('name')?.text
      const init = node.namedChildren[1]
      if (name && init) bindings.set(name, [...(bindings.get(name) ?? []), init])
    }
    if (node.type === 'assignment_expression') {
      const left = node.childForFieldName('left')
      const right = node.childForFieldName('right')
      if (left?.type === 'identifier' && right) bindings.set(left.text, [...(bindings.get(left.text) ?? []), right])
    }
    for (const c of node.namedChildren) collect(c)
  }
  collect(root)
  const prefixOf = (expr: Parser.SyntaxNode | null | undefined, depth = 0): string | undefined => {
    if (!expr || depth > 16) return undefined
    if (expr.type === 'invocation_expression') {
      const fn = expr.childForFieldName('function')
      if (fn?.type !== 'member_access_expression') return undefined
      const inner = prefixOf(fn.childForFieldName('expression'), depth + 1)
      if (inner === undefined) return undefined
      if (fn.childForFieldName('name')?.text !== 'MapGroup') return inner
      const seg = patternArgument(expr)
      return seg === undefined ? undefined : `${inner.replace(/\/$/, '')}/${seg.replace(/^\//, '')}`
    }
    if (expr.type === 'identifier') {
      // A parameter of an enclosing method, local function or lambda is the nearest
      // binding, ahead of any same-named local elsewhere in the file: an extension
      // method's `this RouteGroupBuilder group` is the caller's group, whatever a
      // `var group = app.MapGroup(...)` in another method says.
      const param = enclosingParameterType(expr)
      if (param !== undefined) return GROUP_TYPE.test(param) ? undefined : ''
      const bound = bindings.get(expr.text)
      if (!bound) return groupTyped(expr) ? undefined : '' // `app`: not a group; a group-typed field: unknown
      if (bound.length > 1) return undefined
      return prefixOf(bound[0], depth + 1)
    }
    return expr.type === 'member_access_expression' || expr.type === 'this_expression' ? '' : undefined
  }
  // Whether a name with no binding in the file is a parameter or field whose declared
  // type can carry a group, so its prefix is the caller's and unknown here.
  const GROUP_TYPE = /(^|\.)(RouteGroupBuilder|IEndpointRouteBuilder)$/
  // The declared type text of the nearest enclosing parameter named like `id`, '' when it
  // is untyped (an implicit lambda parameter), undefined when no parameter has the name.
  const enclosingParameterType = (id: Parser.SyntaxNode): string | undefined => {
    for (let n: Parser.SyntaxNode | null = id.parent; n; n = n.parent) {
      const params = n.childForFieldName('parameters')
      if (!params) continue
      if ((params.type === 'implicit_parameter' || params.type === 'identifier') && params.text === id.text) return ''
      for (const p of params.namedChildren) {
        if (p.type === 'parameter' && p.childForFieldName('name')?.text === id.text) return p.childForFieldName('type')?.text ?? ''
      }
    }
    return undefined
  }
  const groupTyped = (id: Parser.SyntaxNode): boolean => {
    for (let n: Parser.SyntaxNode | null = id.parent; n; n = n.parent) {
      for (const p of n.childForFieldName('parameters')?.namedChildren ?? []) {
        if (p.type === 'parameter' && p.childForFieldName('name')?.text === id.text) {
          return GROUP_TYPE.test(p.childForFieldName('type')?.text ?? '')
        }
      }
      if (n.type === 'class_declaration' || n.type === 'struct_declaration' || n.type === 'record_declaration') {
        for (const m of n.childForFieldName('body')?.namedChildren ?? []) {
          if (m.type !== 'field_declaration' && m.type !== 'property_declaration') continue
          const decl = m.type === 'field_declaration' ? m.namedChildren.find((c) => c.type === 'variable_declaration') : m
          const names = m.type === 'field_declaration'
            ? (decl?.namedChildren ?? []).filter((d) => d.type === 'variable_declarator').map((d) => d.childForFieldName('name')?.text)
            : [m.childForFieldName('name')?.text]
          if (names.includes(id.text)) return GROUP_TYPE.test(decl?.childForFieldName('type')?.text ?? '')
        }
      }
    }
    return false
  }
  const visitMinimal = (node: Parser.SyntaxNode): void => {
    if (node.type === 'invocation_expression') {
      const fn = node.childForFieldName('function')
      if (fn?.type === 'member_access_expression') {
        const verb = MAP_VERB[fn.childForFieldName('name')?.text ?? '']
        const literal = verb ? patternArgument(node) : undefined
        const prefix = verb && literal !== undefined ? prefixOf(fn.childForFieldName('expression')) : undefined
        if (verb && literal !== undefined && prefix !== undefined && (literal.startsWith('/') || prefix !== '')) {
          const full = prefix === '' ? literal : `${prefix.replace(/\/$/, '')}/${literal.replace(/^\//, '')}`
          out.push({
            method: verb,
            pathTemplate: canonicalizeTemplate(full.startsWith('/') ? full : `/${full}`),
            line: node.startPosition.row + 1,
            framework: 'aspnetcore',
          })
        }
      }
    }
    for (const c of node.namedChildren) visitMinimal(c)
  }
  visitMinimal(root)

  return out
}

/** Mint ASP.NET Core RouteNodes for every C# service. */
export async function addCsharpRoutes(
  graph: NeatGraph,
  services: DiscoveredService[],
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  const grammar = SYMBOL_GRAMMAR_BY_EXT['.cs']
  if (!grammar) return { nodesAdded: 0, edgesAdded: 0 }
  const parser = new Parser()
  parser.setLanguage(grammar)
  let nodesAdded = 0
  let edgesAdded = 0

  for (const service of services) {
    if (service.node.language !== 'csharp') continue
    const files = await loadSourceFiles(service.dir, service.excludeDirs)
    for (const file of files) {
      if (path.extname(file.path) !== '.cs' || isTestOrFixturePath(path.relative(service.dir, file.path))) continue
      if (!ASPNET_MARKER.test(file.content)) continue
      let routes: ExtractedRoute[]
      try {
        routes = aspnetRoutesFromSource(file.content, parseSource(parser, file.content).rootNode)
      } catch (err) {
        recordExtractionError('csharp route extraction', file.path, err)
        continue
      }
      const relFile = toPosix(path.relative(service.dir, file.path))
      for (const route of routes) {
        const rid = routeId(service.pkg.name, route.method, route.pathTemplate)
        const node: RouteNode = {
          id: rid,
          type: NodeType.RouteNode,
          name: `${route.method} ${route.pathTemplate}`,
          service: service.pkg.name,
          method: route.method,
          pathTemplate: route.pathTemplate,
          path: relFile,
          line: route.line,
          framework: route.framework,
          discoveredVia: 'static',
        }
        // Through upsertRouteNode like every route producer, so a route an OBSERVED
        // server span minted first (ADR-275) takes the declared fields and merges.
        if (upsertRouteNode(graph, node)) nodesAdded++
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
            evidence: { file: relFile, line: route.line, snippet: snippet(file.content, route.line) },
          }
          graph.addEdgeWithKey(containsId, service.node.id, rid, edge)
          edgesAdded++
        }
      }
    }
  }

  return { nodesAdded, edgesAdded }
}
