import path from 'node:path'
import Parser from 'tree-sitter'
import { fileId, type FileNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { isTestPath, type DiscoveredService } from './shared.js'
import { recordExtractionError } from './errors.js'
import { budgetSpent } from './scan-guard.js'
import { loadSourceFiles, toPosix, walkSourceFiles } from './calls/shared.js'
import { GRAMMAR_BY_EXT, parseSource } from './symbols.js'
import { loadTsPathConfig, resolveJsImport, type TsPathConfig } from './imports.js'

// A mobile app's screens, stamped on the FileNode that holds each one
// (static-extraction.md, neat#2337). A mobile error lands on that file. Not a
// RouteNode: every reader of one takes it for an HTTP endpoint.

type Screen = NonNullable<FileNode['screens']>[number]
type ScreensByFile = Map<string, Screen[]>

const JS_FILE = /\.(?:[jt]sx?|[mc]js)$/i
const PLATFORM_SUFFIX = /\.(?:ios|android|native|web)$/i
const RE_EXPORT_DEPTH = 5

/** The Expo Router template a file under the app root serves as a screen, or null when it isn't one. */
export function expoRouterScreen(relToAppRoot: string): string | null {
  if (!JS_FILE.test(relToAppRoot) || isTestPath(relToAppRoot)) return null
  const segments = relToAppRoot.replace(JS_FILE, '').replace(PLATFORM_SUFFIX, '').split('/')
  const base = segments[segments.length - 1]!
  if (base === '_layout' || segments.some((s) => s.startsWith('+')) || base.includes('+')) return null
  const kept = segments.filter((s) => !(s.startsWith('(') && s.endsWith(')')))
  if (kept[kept.length - 1] === 'index') kept.pop()
  return `/${kept.join('/')}`
}

function expoRouterScreens(relPaths: string[]): ScreensByFile {
  const out: ScreensByFile = new Map()
  const root = ['app/', 'src/app/'].find((r) => relPaths.some((p) => p.startsWith(r)))
  if (!root) return out
  for (const relPath of relPaths) {
    if (!relPath.startsWith(root)) continue
    const name = expoRouterScreen(relPath.slice(root.length))
    if (name) out.set(relPath, [{ name, router: 'expo-router' }])
  }
  return out
}

// ── React Navigation ───────────────────────────────────────────────────────

/** Where a local name comes from: another module's export. */
interface ImportBinding {
  specifier: string
  exportName: string
}

/** One registration: the screen's name and the identifier of its component. */
interface Registration {
  name: string
  component: string
}

function stringText(node: Parser.SyntaxNode | null | undefined): string | null {
  if (!node) return null
  // `name={"Orders"}` wraps the literal; `name={ROUTES.Orders}` is not one.
  if (node.type === 'jsx_expression') return node.namedChildCount === 1 ? stringText(node.namedChild(0)) : null
  if (node.type !== 'string') return null
  const text = node.namedChildren.filter((c) => c.type === 'string_fragment').map((c) => c.text).join('')
  return text.length > 0 ? text : null
}

function identifierText(node: Parser.SyntaxNode | null | undefined): string | null {
  if (!node) return null
  if (node.type === 'jsx_expression') return node.namedChildCount === 1 ? identifierText(node.namedChild(0)) : null
  return node.type === 'identifier' ? node.text : null
}

function importBindings(root: Parser.SyntaxNode): Map<string, ImportBinding> {
  const out = new Map<string, ImportBinding>()
  for (const stmt of root.namedChildren) {
    if (stmt.type !== 'import_statement') continue
    const specifier = stringText(stmt.childForFieldName('source'))
    const clause = stmt.namedChildren.find((c) => c.type === 'import_clause')
    if (!specifier || !clause) continue
    for (const part of clause.namedChildren) {
      if (part.type === 'identifier') out.set(part.text, { specifier, exportName: 'default' })
      if (part.type !== 'named_imports') continue
      for (const spec of part.namedChildren) {
        const name = spec.childForFieldName('name')?.text
        if (name) out.set(spec.childForFieldName('alias')?.text ?? name, { specifier, exportName: name })
      }
    }
  }
  return out
}

// `<Stack.Screen name="Orders" component={Orders} />`
function jsxRegistration(node: Parser.SyntaxNode): Registration | null {
  if (!/\.Screen$/.test(node.childForFieldName('name')?.text ?? '')) return null
  let name: string | null = null
  let component: string | null = null
  for (const attr of node.namedChildren) {
    if (attr.type !== 'jsx_attribute') continue
    const key = attr.namedChild(0)?.text
    if (key === 'name') name = stringText(attr.namedChild(1))
    if (key === 'component') component = identifierText(attr.namedChild(1))
  }
  return name && component ? { name, component } : null
}

function objectEntries(node: Parser.SyntaxNode): { key: string; value: Parser.SyntaxNode | null }[] {
  const out: { key: string; value: Parser.SyntaxNode | null }[] = []
  for (const child of node.namedChildren) {
    if (child.type === 'shorthand_property_identifier') out.push({ key: child.text, value: null })
    if (child.type !== 'pair') continue
    const key = child.childForFieldName('key')
    const text = key?.type === 'property_identifier' ? key.text : stringText(key)
    if (text) out.push({ key: text, value: child.childForFieldName('value') })
  }
  return out
}

// `createNativeStackNavigator({ screens: { Orders, Detail: { screen: Detail } } })`
function staticRegistrations(call: Parser.SyntaxNode): Registration[] {
  if (!/^create\w*Navigator$/.test(call.childForFieldName('function')?.text ?? '')) return []
  const config = call.childForFieldName('arguments')?.namedChild(0)
  if (config?.type !== 'object') return []
  const screens = objectEntries(config).find((e) => e.key === 'screens')?.value
  if (screens?.type !== 'object') return []
  const out: Registration[] = []
  for (const { key, value } of objectEntries(screens)) {
    if (!value) {
      out.push({ name: key, component: key })
      continue
    }
    const entry = value.type === 'object' ? objectEntries(value).find((e) => e.key === 'screen') : undefined
    const component = entry ? (entry.value ? identifierText(entry.value) : entry.key) : identifierText(value)
    if (component) out.push({ name: key, component })
  }
  return out
}

function registrations(root: Parser.SyntaxNode): Registration[] {
  const out: Registration[] = []
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'jsx_self_closing_element' || node.type === 'jsx_opening_element') {
      const r = jsxRegistration(node)
      if (r) out.push(r)
    } else if (node.type === 'call_expression') {
      out.push(...staticRegistrations(node))
    }
    for (const child of node.namedChildren) visit(child)
  }
  visit(root)
  return out
}

/** The local or re-exported source of one export, or null when the file doesn't plainly export it. */
function exportSource(root: Parser.SyntaxNode, exportName: string): { local: string } | ImportBinding | null {
  for (const stmt of root.namedChildren) {
    if (stmt.type !== 'export_statement') continue
    const specifier = stringText(stmt.childForFieldName('source'))
    const clause = stmt.namedChildren.find((c) => c.type === 'export_clause')
    if (clause) {
      for (const spec of clause.namedChildren) {
        const name = spec.childForFieldName('name')?.text
        if (!name || (spec.childForFieldName('alias')?.text ?? name) !== exportName) continue
        return specifier ? { specifier, exportName: name } : { local: name }
      }
      continue
    }
    if (stmt.children.some((c) => c.type === 'default')) {
      if (exportName === 'default') return { local: identifierText(stmt.childForFieldName('value')) ?? 'default' }
      continue
    }
    const decl = stmt.childForFieldName('declaration')
    const names = decl?.childForFieldName('name')
      ? [decl.childForFieldName('name')!.text]
      : (decl?.namedChildren ?? []).map((d) => d.childForFieldName('name')?.text)
    if (names.includes(exportName)) return { local: exportName }
  }
  return null
}

async function reactNavigationScreens(
  service: DiscoveredService,
  parse: (relPath: string) => Parser.SyntaxNode | null,
  relPaths: string[],
): Promise<ScreensByFile> {
  const out: ScreensByFile = new Map()
  const tsPaths: TsPathConfig | null = await loadTsPathConfig(service.dir)

  // The one file that declares `local`, followed through imports and named re-exports.
  const declaringFile = async (relPath: string, local: string, depth: number): Promise<string | null> => {
    const root = parse(relPath)
    if (!root || depth > RE_EXPORT_DEPTH) return null
    const binding = importBindings(root).get(local)
    return binding ? followImport(relPath, binding, depth + 1) : relPath
  }
  const followImport = async (from: string, binding: ImportBinding, depth: number): Promise<string | null> => {
    const target = await resolveJsImport(
      binding.specifier,
      path.dirname(path.join(service.dir, from)),
      service.dir,
      tsPaths,
    )
    const root = target ? parse(target) : null
    if (!target || !root || depth > RE_EXPORT_DEPTH) return null
    const source = exportSource(root, binding.exportName)
    if (!source) return null
    return 'local' in source ? declaringFile(target, source.local, depth) : followImport(target, source, depth + 1)
  }

  for (const relPath of relPaths) {
    if (isTestPath(relPath)) continue
    const root = parse(relPath)
    if (!root) continue
    for (const { name, component } of registrations(root)) {
      const file = await declaringFile(relPath, component, 0)
      if (!file) continue
      const screens = out.get(file) ?? []
      if (!screens.some((s) => s.name === name)) screens.push({ name, router: 'react-navigation' })
      out.set(file, screens)
    }
  }
  return out
}

export async function addScreens(graph: NeatGraph, services: DiscoveredService[]): Promise<void> {
  for (const service of services) {
    const deps = Object.keys({ ...service.pkg.dependencies, ...service.pkg.devDependencies })
    const found: ScreensByFile = new Map()
    // What was read last time stands unless this pass read the whole service.
    let complete = !budgetSpent()

    if (deps.includes('expo-router')) {
      const relPaths = (await walkSourceFiles(service.dir, service.excludeDirs)).map((p) =>
        toPosix(path.relative(service.dir, p)),
      )
      for (const [file, screens] of expoRouterScreens(relPaths)) found.set(file, screens)
    }

    if (deps.some((d) => d.startsWith('@react-navigation/'))) {
      const files = new Map(
        (await loadSourceFiles(service.dir, service.excludeDirs)).map((f) => [toPosix(path.relative(service.dir, f.path)), f]),
      )
      complete &&= !budgetSpent()
      const parsers = new Map<string, Parser>()
      const trees = new Map<string, Parser.SyntaxNode | null>()
      const parse = (relPath: string): Parser.SyntaxNode | null => {
        const known = trees.get(relPath)
        if (known !== undefined) return known
        const file = files.get(relPath)
        const ext = path.extname(relPath)
        const grammar = JS_FILE.test(relPath) ? GRAMMAR_BY_EXT[ext] : undefined
        let root: Parser.SyntaxNode | null = null
        if (file && grammar) {
          try {
            let parser = parsers.get(ext)
            if (!parser) {
              parser = new Parser()
              parser.setLanguage(grammar)
              parsers.set(ext, parser)
            }
            root = parseSource(parser, file.content).rootNode
          } catch (err) {
            complete = false
            recordExtractionError('screen extraction', file.path, err)
          }
        }
        trees.set(relPath, root)
        return root
      }
      for (const [file, screens] of await reactNavigationScreens(service, parse, [...files.keys()])) {
        found.set(file, [...(found.get(file) ?? []), ...screens])
      }
    }

    stampScreens(graph, service, found, complete)
  }
}

function stampScreens(graph: NeatGraph, service: DiscoveredService, found: ScreensByFile, complete: boolean): void {
  const wanted = new Map([...found].map(([relPath, screens]) => [fileId(service.pkg.name, relPath), screens]))
  graph.forEachNode((id, attrs) => {
    if (attrs.type !== 'FileNode' || attrs.service !== service.pkg.name) return
    const screens = wanted.get(id)
    if (screens) {
      if (JSON.stringify(attrs.screens) !== JSON.stringify(screens)) {
        graph.replaceNodeAttributes(id, { ...attrs, screens })
      }
    } else if (attrs.screens && complete) {
      const { screens: _gone, ...rest } = attrs
      graph.replaceNodeAttributes(id, rest)
    }
  })
}
