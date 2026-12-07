import type { NeatGraph } from '../graph.js'
import type { AdvisoryMatch, AdvisorySnapshot } from './match.js'

/**
 * The stdlib functions the matched Go advisories name (OSV imports[].symbols), as
 * `<import path>.<symbol>`. Only calls to these become edges (ADR-290 decision 6).
 */
export function goStdlibCallees(graph: NeatGraph, matches: readonly AdvisoryMatch[], snapshot: AdvisorySnapshot): Set<string> {
  const out = new Set<string>()
  for (const m of matches) {
    if (!graph.hasNode(m.dependencyId)) continue
    const dep = graph.getNodeAttributes(m.dependencyId) as { ecosystem?: string; name?: string }
    if (dep.ecosystem !== 'Go' || dep.name !== 'stdlib') continue
    const adv = snapshot.advisories.find((a) => a.id === m.advisoryId)
    for (const a of adv?.affected ?? []) {
      if (a.ecosystem === 'Go' && a.name === 'stdlib') for (const sym of a.symbols ?? []) out.add(sym)
    }
  }
  return out
}
