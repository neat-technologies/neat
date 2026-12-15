import {
  EdgeType,
  NodeType,
  RESERVED_UI_PLATFORMS,
  UI_PLATFORMS,
  type DependencyEdgeFacts,
  type ReservedUiPlatform,
  type ServiceNode,
  type UiPlatform,
  type UiPlatformPick,
  type UiPlatformPlan,
} from '@neat.is/types'
import type { NeatGraph } from '../graph.js'

// Which client platforms a Recon UI run drives (recon-ui.md section 1, Recon J4). Pure and
// deterministic. Reads each service's framework label (detectJsFramework, which knows expo,
// react-native and electron since #2071), its manifest `dependencies`, and its direct
// DependencyNodes from the lockfile. A lockfile is a second source, never the only one: an
// app with no lockfile still has a manifest.

const WEB_FRAMEWORKS = ['next', 'remix', 'sveltekit', 'nuxt', 'astro'] as const
const WEB_PACKAGES = ['react-dom', 'vue', 'svelte', '@angular/core', 'vite'] as const
const MOBILE_PACKAGES = ['expo', 'react-native', '@capacitor/core'] as const
const MOBILE_SCOPES = ['@ionic/'] as const

/** The names a service shows: its manifest's dependencies, its direct lockfile dependencies and its framework label. */
function serviceMarkers(graph: NeatGraph, id: string, svc: ServiceNode): Set<string> {
  const names = new Set<string>(Object.keys(svc.dependencies ?? {}))
  if (svc.framework) names.add(svc.framework)
  graph.forEachOutEdge(id, (_e, attrs, _s, _t, _sa, targetAttrs) => {
    if ((attrs as { type?: string }).type !== EdgeType.DEPENDS_ON) return
    if ((targetAttrs as { type?: string }).type !== NodeType.DependencyNode) return
    const facts = (attrs as { dependency?: DependencyEdgeFacts }).dependency
    if (facts?.scope !== 'direct') return
    const name = (targetAttrs as { name?: unknown }).name
    if (typeof name === 'string') names.add(name)
  })
  return names
}

/** The platforms one service's markers pick, with the marker for each. Fixed precedence. */
export function pickPlatforms(markers: ReadonlySet<string>): Array<{ platform: UiPlatform; marker: string }> {
  // Electron's renderer isn't served as a website, so electron is the only pick.
  if (markers.has('electron')) return [{ platform: 'electron', marker: 'electron' }]
  const mobile =
    MOBILE_PACKAGES.find((m) => markers.has(m)) ??
    [...markers].sort().find((m) => MOBILE_SCOPES.some((scope) => m.startsWith(scope)))
  if (mobile !== undefined) {
    const out: Array<{ platform: UiPlatform; marker: string }> = [{ platform: 'mobile-web', marker: mobile }]
    if (markers.has('react-native-web')) out.push({ platform: 'web', marker: 'react-native-web' })
    return out
  }
  const web = WEB_FRAMEWORKS.find((f) => markers.has(f)) ?? WEB_PACKAGES.find((p) => markers.has(p))
  return web === undefined ? [] : [{ platform: 'web', marker: web }]
}

/**
 * The run's UI platforms: the code's picks per service, unioned with the suite's `platforms`.
 * The suite can add a platform and never removes one. A reserved name is noted, and a name
 * the run doesn't know is returned for the caller to make the plan unknown (recon-suite.md
 * section 3).
 */
export function planUiPlatforms(graph: NeatGraph, suitePlatforms: readonly string[] = []): UiPlatformPlan {
  const services: Array<[string, ServiceNode]> = []
  graph.forEachNode((id, attrs) => {
    if ((attrs as { type?: string }).type === NodeType.ServiceNode) services.push([id, attrs as ServiceNode])
  })
  services.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const picks: UiPlatformPick[] = []
  const platforms = new Set<UiPlatform>()
  for (const [id, svc] of services) {
    for (const p of pickPlatforms(serviceMarkers(graph, id, svc))) {
      picks.push({ platform: p.platform, service: id, marker: p.marker })
      platforms.add(p.platform)
    }
  }

  const reserved = new Set<ReservedUiPlatform>()
  const unknownNames = new Set<string>()
  for (const name of suitePlatforms) {
    if ((UI_PLATFORMS as readonly string[]).includes(name)) platforms.add(name as UiPlatform)
    else if ((RESERVED_UI_PLATFORMS as readonly string[]).includes(name)) reserved.add(name as ReservedUiPlatform)
    else unknownNames.add(name)
  }

  return {
    platforms: UI_PLATFORMS.filter((p) => platforms.has(p)),
    picks,
    reserved: RESERVED_UI_PLATFORMS.filter((r) => reserved.has(r)),
    unknownNames: [...unknownNames].sort(),
  }
}
