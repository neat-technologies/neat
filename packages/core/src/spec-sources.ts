// The OpenAPI specs extraction discovered, held beside the loaded policies
// (ADR-297 decision 1, policy-schema.md "Discovery").
//
// A spec is a policy source, never graph data, so the set lives here in memory,
// keyed by the project graph it was discovered for and by the extraction source
// that found it (the pass's `source`, or none). Each full extraction pass
// replaces its own source's set whole; the policy loop re-reads a single entry
// when its file changes. Anything that holds the graph reads it: the daemon slot
// and `neat watch` through their policy loop, and the REST routes. It is never
// serialised, so nothing from a spec reaches the snapshot.
//
// Only the specs an `openapi` rule names are evaluated (policy.ts); nothing here
// is handed to an evaluator.

import path from 'node:path'
import type { NeatGraph } from './graph.js'
import { normalizeSpecPath, readDiscoveredSpec, type OpenApiSpec, type OpenApiSpecError } from './openapi.js'

export interface DiscoveredSpec {
  /** The file, relative to the set's root, posix separators. */
  file: string
  /** The nearest discovered service containing the file (ADR-200); absent when none does. */
  service?: string
  /** The parsed spec, or null when the read stopped at an error. */
  spec: OpenApiSpec | null
  /** What stopped the read, or each part a bad `$ref` made it skip. */
  errors: OpenApiSpecError[]
}

export interface DiscoveredSpecSet {
  /** The absolute scan root the pass read. */
  root: string
  /** The pass's extraction source (ADR-233), when it named one. */
  source?: string
  specs: DiscoveredSpec[]
}

const setsByGraph = new WeakMap<NeatGraph, Map<string, DiscoveredSpecSet>>()
const versionByGraph = new WeakMap<NeatGraph, number>()

const bump = (graph: NeatGraph): void => {
  versionByGraph.set(graph, (versionByGraph.get(graph) ?? 0) + 1)
}

/** Replace the set one extraction source discovered. */
export function setDiscoveredSpecs(graph: NeatGraph, set: DiscoveredSpecSet): void {
  let sets = setsByGraph.get(graph)
  if (!sets) {
    sets = new Map()
    setsByGraph.set(graph, sets)
  }
  const specs = [...set.specs].sort((a, b) => a.file.localeCompare(b.file))
  sets.set(set.source ?? '', { root: path.resolve(set.root), ...(set.source !== undefined ? { source: set.source } : {}), specs })
  bump(graph)
}

/** Every discovered set this graph holds, one per extraction source. */
export function discoveredSpecSets(graph: NeatGraph): DiscoveredSpecSet[] {
  return [...(setsByGraph.get(graph)?.values() ?? [])]
}

/** The specs discovered under one scan root, whichever source found them. */
export function discoveredSpecsUnder(graph: NeatGraph, root: string): DiscoveredSpec[] {
  const abs = path.resolve(root)
  return discoveredSpecSets(graph)
    .filter((s) => s.root === abs)
    .flatMap((s) => s.specs)
}

/** Bumped on every change to the graph's discovered sets, so a reader can tell when to look again. */
export function discoveredSpecsVersion(graph: NeatGraph): number {
  return versionByGraph.get(graph) ?? 0
}

/**
 * Re-read one discovered spec after its file changed. An entry whose file is gone,
 * or is no longer a spec, drops out of the set. Resolves whether anything held
 * that file under `root`.
 */
export async function refreshDiscoveredSpec(graph: NeatGraph, root: string, file: string): Promise<boolean> {
  const abs = path.resolve(root)
  const rel = normalizeSpecPath(file)
  const holding = discoveredSpecSets(graph).filter((s) => s.root === abs && s.specs.some((d) => d.file === rel))
  if (holding.length === 0) return false
  const read = await readDiscoveredSpec(abs, rel)
  for (const set of holding) {
    const i = set.specs.findIndex((d) => d.file === rel)
    if (i === -1) continue
    if (read === null) set.specs.splice(i, 1)
    else set.specs[i] = { ...set.specs[i]!, spec: read.spec, errors: read.errors }
  }
  bump(graph)
  return true
}
