import type { FileNode, IncidentScreen, IncidentScreenUnknownReason, ServiceNode } from '@neat.is/types'
import { NodeType, fileId } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { ParsedSpan } from '../otel.js'
import { applicationFrames } from '../stacktrace.js'
import { relPathForRuntimeFile } from './call-site.js'
import { screenIndex } from './screen-index.js'
import { resolveFusedServiceId } from './service.js'

// Which screen a mobile error happened on (otel-ingest.md §Mobile errors land on
// their screen, neat#2337). Read-only over the graph. An error it can't place is
// an unknown with a reason, never a guess.

interface ScreenFile {
  node: string
  path: string
  names: { name: string; router: 'expo-router' | 'react-navigation' }[]
}

export interface ScreenPlacement {
  screen: IncidentScreen
  /** The app's service as the graph names it, when the graph has one. */
  service?: string
}

export function placeOnScreen(span: ParsedSpan, graph: NeatGraph, scanPath?: string): ScreenPlacement | null {
  const reported = span.reportedScreens
  if (!span.exception && !(reported && span.statusCode === 2)) return null

  // An ordinary backend error leaves here. No app with a screen goes by its service
  // name, and asking that costs two lookups whatever the size of the graph.
  const mobile = span.mobileOs || reported
  const { screenFiles, storeIds } = screenIndex(graph)
  if (!mobile && !screenFiles.has(span.service.toLowerCase()) && !storeIds.has(span.service)) return null

  const app = appService(span, graph)
  const screens = app ? screensOf(graph, app.name) : []
  if (!mobile && screens.length === 0) return null

  return { screen: decide(span, graph, screens, app, scanPath), ...(app ? { service: app.name } : {}) }
}

function decide(
  span: ParsedSpan,
  graph: NeatGraph,
  screens: ScreenFile[],
  app: ServiceNode | undefined,
  scanPath: string | undefined,
): IncidentScreen {
  if (screens.length === 0) {
    return unknown(
      span.reportedScreens
        ? 'screen-not-in-graph'
        : !span.exception?.stacktrace
          ? 'no-screen-reported'
          : onlyBundleFrames(span)
            ? 'stack-not-symbolicated'
            : 'screen-not-in-graph',
    )
  }
  const onStack = screensOnStack(span, graph, screens, app, scanPath)

  if (span.reportedScreens) {
    const matches = matchReported(span.reportedScreens, screens, span.mobileOs)
    if (matches.length === 0) return unknown('screen-not-in-graph')
    const one = matches.length === 1 ? matches : matches.filter((m) => onStack.some((s) => s.node === m.node))
    if (one.length !== 1) return unknown('screen-ambiguous')
    return { status: 'placed', node: one[0]!.node, name: one[0]!.name, by: 'screen-attribute' }
  }

  if (onStack.length === 1) {
    const { node, names } = onStack[0]!
    return { status: 'placed', node, ...(names.length === 1 ? { name: names[0]!.name } : {}), by: 'stack-frame' }
  }
  if (onStack.length > 1) return unknown('screen-ambiguous')
  if (!span.exception?.stacktrace) return unknown('no-screen-reported')
  return unknown(onlyBundleFrames(span) ? 'stack-not-symbolicated' : 'stack-not-on-a-screen')
}

function unknown(reason: IncidentScreenUnknownReason): IncidentScreen {
  return { status: 'unknown', reason }
}

// The service the span fuses onto, else the only app whose store identifier is the
// span's service.name: expo-observe 58.1.2 sends the app identifier there.
function appService(span: ParsedSpan, graph: NeatGraph): ServiceNode | undefined {
  const sid = resolveFusedServiceId(graph, span.service, span.env)
  const fused = graph.hasNode(sid) ? (graph.getNodeAttributes(sid) as ServiceNode) : undefined
  if (fused && fused.discoveredVia !== 'otel') return fused
  const byStoreId = [...(screenIndex(graph).storeIds.get(span.service) ?? [])]
  return byStoreId.length === 1 ? (graph.getNodeAttributes(byStoreId[0]!) as ServiceNode) : fused
}

function screensOf(graph: NeatGraph, service: string): ScreenFile[] {
  return [...(screenIndex(graph).screenFiles.get(service.toLowerCase()) ?? [])].flatMap((id) => {
    const file = graph.getNodeAttributes(id) as FileNode
    return file.service === service ? [{ node: id, path: file.path, names: file.screens ?? [] }] : []
  })
}

// ── The stack ──────────────────────────────────────────────────────────────

// A frame that names a bundle, not a source file: a Metro or release bundle, or
// Hermes's `address at index.android.bundle`.
const BUNDLE_FRAME = /^address at |\.(?:jsbundle|bundle|hbc)(?:[/?&]|$)/i

function onlyBundleFrames(span: ParsedSpan): boolean {
  const frames = applicationFrames(span.exception?.stacktrace)
  return frames.length > 0 && frames.every((f) => BUNDLE_FRAME.test(f.file))
}

function screensOnStack(
  span: ParsedSpan,
  graph: NeatGraph,
  screens: ScreenFile[],
  app: ServiceNode | undefined,
  scanPath: string | undefined,
): ScreenFile[] {
  if (!app) return []
  const nodes = new Set<string>()
  for (const frame of applicationFrames(span.exception?.stacktrace)) {
    if (BUNDLE_FRAME.test(frame.file)) continue
    const node = joinFile(graph, app.name, relPathForRuntimeFile(frame.file, app, scanPath))
    if (node) nodes.add(node)
  }
  return screens.filter((s) => nodes.has(s.node))
}

// The longest suffix of the runtime path that is an extracted file, the same join
// `reconcileObservedRelPath` makes, by id so a frame costs no walk.
function joinFile(graph: NeatGraph, service: string, relPath: string | null): string | undefined {
  for (let p = relPath; p; p = p.includes('/') ? p.slice(p.indexOf('/') + 1) : null) {
    const node = fileId(service, p)
    if (graph.hasNode(node) && (graph.getNodeAttributes(node) as FileNode).discoveredVia !== 'otel') return node
  }
  return undefined
}

// ── The reported name ──────────────────────────────────────────────────────

interface Match {
  node: string
  path: string
  name: string
}

function matchReported(reported: string[], screens: ScreenFile[], os: string | undefined): Match[] {
  const all = screens.flatMap((s) => s.names.map(({ name, router }) => ({ node: s.node, path: s.path, name, router })))
  const routes = all.filter((s) => s.router === 'expo-router')
  for (const name of reported) {
    const segments = routeSegments(name)
    const key = segments?.join('/')
    const tiers: (() => Match[])[] = [
      () => all.filter((s) => s.name === name || (s.router === 'expo-router' && routeSegments(s.name)?.join('/') === key)),
      () => (segments && name.startsWith('/') ? byTemplate(segments, routes) : []),
      () => (key ? routes.filter((s) => s.name.endsWith(`/${key}`)) : []),
    ]
    for (const tier of tiers) {
      const found = forPlatform(tier(), os)
      if (found.length > 0) return found
    }
  }
  return []
}

// `/(tabs)/orders/index?tab=1` → ['orders']. Undefined for a name that ends on a
// group: that is a layout, and no screen is named by it.
function routeSegments(name: string): string[] | undefined {
  const segments = name.replace(/[?#].*$/, '').split('/').filter(Boolean)
  const isGroup = (s: string): boolean => s.startsWith('(') && s.endsWith(')')
  if (segments.length > 0 && isGroup(segments[segments.length - 1]!)) return undefined
  const kept = segments.filter((s) => !isGroup(s)).map((s) => (s.startsWith(':') ? `[${s.slice(1)}]` : s))
  if (kept[kept.length - 1] === 'index') kept.pop()
  return kept
}

function byTemplate(path: string[], routes: Match[]): Match[] {
  let best = -1
  let out: Match[] = []
  for (const route of routes) {
    const score = templateScore(path, routeSegments(route.name) ?? [])
    if (score < 0 || score < best) continue
    if (score > best) out = []
    best = score
    out.push(route)
  }
  return out
}

/** How closely a template fits a concrete path: more literals first, a catch-all last; -1 when it doesn't. */
function templateScore(path: string[], template: string[]): number {
  let literals = 0
  for (let i = 0; i < template.length; i++) {
    const segment = template[i]!
    if (segment.startsWith('[...')) return i === template.length - 1 && path.length > i ? literals * 2 : -1
    if (path[i] === undefined) return -1
    if (segment.startsWith('[') && segment.endsWith(']')) continue
    if (segment !== path[i]) return -1
    literals++
  }
  return path.length === template.length ? literals * 2 + 1 : -1
}

// One screen can have a file per platform (`orders.ios.tsx`, `orders.tsx`). The
// OS picks the one Metro would bundle; with no OS they stay several.
function forPlatform(matches: Match[], os: string | undefined): Match[] {
  if (matches.length < 2 || !os) return matches
  const suffix = (m: Match): string => /\.(ios|android|native|web)\.\w+$/i.exec(m.path)?.[1]?.toLowerCase() ?? ''
  for (const want of [os === 'ipados' ? 'ios' : os, 'native', '']) {
    const hit = matches.filter((m) => suffix(m) === want)
    if (hit.length > 0) return hit
  }
  return []
}

/** Whether a node is the screen's file or a symbol inside it. */
export function isInScreen(node: string, screenNode: string, graph: NeatGraph): boolean {
  if (node === screenNode) return true
  if (!graph.hasNode(node)) return false
  const attrs = graph.getNodeAttributes(node)
  return attrs.type === NodeType.SymbolNode && fileId(attrs.service, attrs.relPath) === screenNode
}
