import type { NeatGraph } from './graph.js'
import { advisoryDisclosureFor, goStdlibCallees, inventoryFromGraph, loadAdvisorySnapshot, matchAdvisories } from './advisories/index.js'
import { discoverServices } from './extract/services.js'
import { cpuHold } from './cpu-hold.js'
import { markDependencyCodeReading } from './dependency-code-state.js'
import { dropDependencyCode, extractDependencyCode, type DependencySymbolsResult } from './extract/dependency-symbols/index.js'
import { isImportedDependency } from './security-card.js'
import { isDependencyNodeId, isDependencySymbolId } from '@neat.is/types'

// The dependency-code loop (ADR-274, dependency-inventory.md §5): keeps the
// graph holding the code of exactly the dependency versions that match a known
// advisory, so a security card can walk into the package. It runs on its own
// cadence under the daemon, like the connector and flag-store loops, because it
// needs the advisory match and so the network (through the advisory cache,
// refreshed at most daily). The extraction pass stays offline, and the security
// queries over the daemon's graph only read what this loop left in it. The
// one-shot `neat security` verbs own a scratch graph and run the same extraction
// step themselves (loadMatchedDependencyCode below).
//
// Each tick: match the graph's inventory against the advisory snapshot, extract
// the code of every matched version, and drop the code of any version that no
// longer matches. NEAT_ADVISORIES=off turns it into a no-op.

/** Every hour. The advisory cache refreshes daily, so most ticks are cache hits. */
export const DEFAULT_DEPENDENCY_CODE_INTERVAL_MS = 60 * 60 * 1000
/** First tick after bootstrap, once the initial extraction has settled. */
export const DEFAULT_DEPENDENCY_CODE_DELAY_MS = 30 * 1000

export interface DependencyCodeTickResult {
  advisories: 'mirror' | 'osv' | 'disabled'
  matched: number
  extracted: number
  dropped: number
  notLocated: number
  errors: string[]
}

export interface DependencyCodeLoopInput {
  project: string
  graph: NeatGraph
  /** The project's checkout, where its lockfiles and installed packages are. */
  projectDir: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  intervalMs?: number
  initialDelayMs?: number
  onTick?: (r: DependencyCodeTickResult) => void
}

/** One pass of the loop. Exposed for tests and a manual refresh. */
export async function runDependencyCodeTick(
  input: Pick<DependencyCodeLoopInput, 'graph' | 'projectDir' | 'env' | 'fetchImpl'>,
  // True once the loop is stopped: a pass still waiting on the advisory feed then
  // leaves the graph alone, since its slot may already be torn down.
  stopped: () => boolean = () => false,
): Promise<DependencyCodeTickResult> {
  const inventory = inventoryFromGraph(input.graph)
  const loaded = await loadAdvisorySnapshot(inventory, {
    fixDiffFor: (i) => isImportedDependency(input.graph, i.dependencyId),
    ...(input.env ? { env: input.env } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })
  const result: DependencyCodeTickResult = {
    advisories: loaded.source,
    matched: 0,
    extracted: 0,
    dropped: 0,
    notLocated: 0,
    errors: loaded.errors,
  }
  // Disabled, or no snapshot at all: change nothing. Dropping code because the
  // feed is unreachable would erase reachability the last good snapshot found.
  if (!loaded.snapshot || stopped()) return result
  const matches = matchAdvisories(inventory, loaded.snapshot)
  const matched = new Set(matches.map((m) => m.dependencyId))
  result.matched = matched.size

  // Versions whose code is in the graph but that no longer match. Only on a clean
  // refresh: a failed one hands back an empty or partial snapshot, and reading
  // that as "nothing matches" would drop code because the feed was down.
  if (loaded.errors.length === 0) {
    const withCode = new Set<string>()
    input.graph.forEachNode((id) => {
      if (!isDependencySymbolId(id)) return
      for (const owner of input.graph.inNeighbors(id)) {
        if (isDependencyNodeId(owner) && !isDependencySymbolId(owner)) withCode.add(owner)
      }
    })
    for (const depId of [...withCode].sort()) {
      if (matched.has(depId)) continue
      result.dropped += dropDependencyCode(input.graph, depId)
    }
  }

  if (matched.size > 0 && !stopped()) {
    const callees = goStdlibCallees(input.graph, matches, loaded.snapshot)
    const r = await loadMatchedDependencyCode(input.graph, input.projectDir, [...matched], input.env, callees)
    result.extracted = r.nodesAdded
    result.notLocated = r.notLocated.length
  }
  return result
}

/**
 * Extract the code of the given (advisory-matched) dependency versions from
 * their installed copies under `projectDir`. The loop's extraction step, and the
 * one the one-shot `neat security` verbs run on their scratch graph between the
 * advisory match and the card build (dependency-inventory.md §5), so both grade
 * the same checkout the same way. `notLocated` lists the versions with no
 * installed copy at the matched version.
 */
export async function loadMatchedDependencyCode(
  graph: NeatGraph,
  projectDir: string,
  dependencyIds: readonly string[],
  env?: NodeJS.ProcessEnv,
  goStdlibCallees?: ReadonlySet<string>,
): Promise<DependencySymbolsResult> {
  const services = await discoverServices(projectDir)
  return extractDependencyCode(graph, services, projectDir, [...new Set(dependencyIds)].sort(), env, goStdlibCallees)
}

// Said once per process, not once per project slot (advisory-cache.md §2).
let disclosed = false

/** Start the loop for one project slot. Returns its stop function. */
export function startDependencyCodeLoop(input: DependencyCodeLoopInput): () => void {
  // This loop sends the inventory out for advisories, so say where when that is
  // a third party (OSV queried directly). Once per process; a mirror or off says
  // nothing here.
  const disclosure = advisoryDisclosureFor(input.env ?? process.env)
  if (disclosure.sendsInventory && !disclosed) {
    disclosed = true
    console.log(`neatd: ${disclosure.line}`)
  }
  let running = false
  let stopped = false
  markDependencyCodeReading(input.project, true)
  const tick = async (): Promise<void> => {
    // One pass at a time: a slow pass is skipped over, never stacked.
    if (running || stopped) return
    running = true
    try {
      // Runs on a timer, between requests (cpu-hold.ts).
      const r = await cpuHold.run('dependency-code', () => runDependencyCodeTick(input, () => stopped))
      if (!stopped) input.onTick?.(r)
    } catch (err) {
      console.warn(`neatd: dependency code for project "${input.project}" failed: ${(err as Error).message}`)
    } finally {
      running = false
      // A pass finished, read or failed: what the graph holds is what it will hold.
      markDependencyCodeReading(input.project, false)
    }
  }
  const first = setTimeout(() => void tick(), input.initialDelayMs ?? DEFAULT_DEPENDENCY_CODE_DELAY_MS)
  first.unref?.()
  const timer = setInterval(() => void tick(), input.intervalMs ?? DEFAULT_DEPENDENCY_CODE_INTERVAL_MS)
  timer.unref?.()
  return () => {
    stopped = true
    markDependencyCodeReading(input.project, false)
    clearTimeout(first)
    clearInterval(timer)
  }
}
