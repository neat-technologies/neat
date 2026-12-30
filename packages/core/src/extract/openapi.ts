import path from 'node:path'
import type { NeatGraph } from '../graph.js'
import { mayBeSpecFile, readDiscoveredSpec, type OpenApiSpecError } from '../openapi.js'
import { TextLimitError } from '../safe-parse.js'
import { setDiscoveredSpecs, type DiscoveredSpec } from '../spec-sources.js'
import { isComposeFileName, isTestOrFixturePath, type DiscoveredService } from './shared.js'
import { toPosix, walkSourceFiles } from './calls/shared.js'
import { recordExtractionError } from './errors.js'

// OpenAPI spec discovery (ADR-297 decision 1, static-extraction.md "OpenAPI spec
// discovery", policy-schema.md "Discovery"). Reads the repo's OpenAPI 3.0 and 3.1
// files as data, the way proto.ts reads `.proto` files, and writes nothing to the
// graph: a spec is a policy source, not a node. The parsed specs go into the
// project's policy-source state (spec-sources.ts), keyed by this pass's source.
//
// One walk of the scan root by the source walker, so `.gitignore` and
// IGNORED_DIRS (node_modules, vendor, dist, ...) apply, over YAML and JSON files.
// Test material, manifests, lockfiles, tool configs and compose files are
// skipped by path or name. A file named `openapi.*` is a spec by its name; any
// other file is decided from its first 16 KiB (openapi.ts readDiscoveredSpec),
// read in full only when that prefix looks like a spec with its `openapi` key
// further down. A swagger file, an
// `openapi.*` file that can't be read as 3.0 or 3.1, and each remote or
// root-escaping `$ref` are extraction errors (ADR-065).

const SPEC_EXTENSIONS: ReadonlySet<string> = new Set(['.yaml', '.yml', '.json'])

export interface OpenApiDiscoveryResult {
  nodesAdded: 0
  edgesAdded: 0
  /** Files read as specs this pass, errored ones included. */
  specs: number
}

// The file and error to record for one spec error: a file past the reading limit is named itself.
function openApiFailure(root: string, abs: string, e: OpenApiSpecError): [string, Error] {
  if (e.refusedFile === undefined) return [abs, new Error(e.message)]
  const err = new TextLimitError('')
  err.message = e.message
  return [path.resolve(root, e.refusedFile), err]
}

// The deepest discovered service whose directory contains the file (ADR-200).
function nearestService(services: readonly DiscoveredService[], abs: string): DiscoveredService | undefined {
  let best: DiscoveredService | undefined
  let bestDepth = -1
  for (const s of services) {
    const rel = path.relative(s.dir, abs)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const depth = path.resolve(s.dir).length
    if (depth > bestDepth) {
      best = s
      bestDepth = depth
    }
  }
  return best
}

/**
 * Discover the OpenAPI specs under `scanPath` and replace this source's set in
 * `graph`'s policy-source state. `graph` must be the live project graph (not a
 * pass's declaring handle): the state is keyed on it. Adds no node and no edge,
 * so it is not an `addX` graph producer (static-extraction.md, Producer
 * interface) and takes the pass's source as a fourth argument.
 */
export async function discoverOpenApiSpecs(
  graph: NeatGraph,
  services: readonly DiscoveredService[],
  scanPath: string,
  opts: { source?: string } = {},
): Promise<OpenApiDiscoveryResult> {
  const root = path.resolve(scanPath)
  const specs: DiscoveredSpec[] = []
  for (const abs of await walkSourceFiles(root, [], SPEC_EXTENSIONS)) {
    const base = path.basename(abs)
    if (!mayBeSpecFile(base) || isComposeFileName(base.toLowerCase())) continue
    const owner = nearestService(services, abs)
    // Test material is read relative to its owner, so a scan rooted inside a
    // fixtures directory still reads what it holds (static-extraction.md).
    if (isTestOrFixturePath(toPosix(path.relative(owner?.dir ?? root, abs)))) continue
    const rel = toPosix(path.relative(root, abs))
    let read: Awaited<ReturnType<typeof readDiscoveredSpec>>
    try {
      read = await readDiscoveredSpec(root, rel)
    } catch (err) {
      recordExtractionError('openapi', abs, err)
      continue
    }
    if (read === null) continue
    for (const e of read.errors) recordExtractionError('openapi', ...openApiFailure(root, abs, e))
    specs.push({ file: rel, ...(owner ? { service: owner.node.name } : {}), spec: read.spec, errors: read.errors })
  }
  setDiscoveredSpecs(graph, { root, ...(opts.source !== undefined ? { source: opts.source } : {}), specs })
  return { nodesAdded: 0, edgesAdded: 0, specs: specs.length }
}
