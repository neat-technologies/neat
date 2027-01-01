import path from 'node:path'
import { EdgeType, NodeType, Provenance, fileId, serviceId, type GraphEdge, type RouteNode } from '@neat.is/types'
import { SERVICE_FILE_EXTENSIONS, isConfigFile } from './extract/shared.js'
import { composeView } from './extract/ref-view.js'
import type { NeatGraph } from './graph.js'
import { findRouteNodeByRequestPath } from './ingest/route.js'
import { mapChangedPaths, unlinkedWorkspaceImports } from './pr-verdict.js'
import { environmentFor, isRuntimeEdgeIn } from './runtime-env.js'
import { getBlastRadius } from './traverse.js'

// Which flows a Recon run on a pull request walks (recon-selection.md, neat#1985). A pure
// function over the change, the extracted graphs, the live graph and the suite's flows:
// the existing traversals and lookups, no new walker.

/** A flow with its steps resolved by the caller (a qa.json step, or a mined flow's steps). */
export interface SelectionFlow {
  ref: string
  steps: ReadonlyArray<{ method: string; path: string }>
}

export type ReconTrigger = 'pr' | 'merge' | 'publish' | 'deploy'

export interface SelectionInput {
  trigger: ReconTrigger
  /** Repo-relative paths the change touches, forward slashes. */
  changedPaths: readonly string[]
  baseGraph: NeatGraph
  headGraph: NeatGraph
  baseDir: string
  headDir: string
  /** The project's own graph, for its production OBSERVED edges. Absent on a local run. */
  liveGraph?: NeatGraph
  /** The repository the head checkout is (a ref view's `repository`, ADR-278). */
  repository: string
  flows: readonly SelectionFlow[]
}

export type SkipReason = 'no step route in the change radius'
export type SelectReason =
  | 'route handler in the change radius'
  | 'route service in the change radius'
  | 'changed file has no inbound edge in the graph'
  | 'no footprint in the graph'

export interface Selection {
  mode: 'full' | 'selected'
  /** Why every flow runs: the trigger, or the change NEAT couldn't map. */
  fullBecause?: string
  selected: Array<{ ref: string; reason: SelectReason | 'full suite' }>
  skipped: Array<{ ref: string; reason: SkipReason }>
  /** Nodes in the radius, so a reviewer sees when it covers most of the graph. */
  radiusSize: number
  /** The radius left out runtime evidence: no single production environment. */
  extractedOnly?: true
}

function full(input: SelectionInput, because: string): Selection {
  return { mode: 'full', fullBecause: because, selected: input.flows.map((f) => ({ ref: f.ref, reason: 'full suite' })), skipped: [], radiusSize: 0 }
}

// Config and migrations written in a source language. Extraction classifies config by
// extension and a curated JSON list (isConfigFile), and has no list for these, so they are
// named here: a `*.config.*` file (next.config.js, vite.config.ts) and anything under a
// migrations directory (Rails db/migrate, Django, Prisma, Knex, Laravel). A shared-table
// migration can break another service's flows, so either runs the full suite.
const SOURCE_LANGUAGE_CONFIG = /\.config\.[a-z]+$/i
const MIGRATION_DIRS = new Set(['migrations', 'migrate'])

/**
 * A changed path that isn't source NEAT maps (recon-selection.md section 2): configuration,
 * a lockfile, a Dockerfile, compose, a migration, policy, .neat/, CI, documentation. Any of
 * them runs the full suite, the safe direction.
 */
function isNonSource(p: string): boolean {
  const base = path.basename(p)
  if (!SERVICE_FILE_EXTENSIONS.has(path.extname(p).toLowerCase())) return true
  if (isConfigFile(base).match || SOURCE_LANGUAGE_CONFIG.test(base)) return true
  return p.split('/').slice(0, -1).some((seg) => MIGRATION_DIRS.has(seg.toLowerCase()))
}

// Only production OBSERVED runtime edges count (recon-selection.md section 1): a
// staging-only edge never widens or narrows a selection.
function productionObserved(env: string): (id: string, e: GraphEdge) => boolean {
  return (_id, e) => e.provenance === Provenance.OBSERVED && isRuntimeEdgeIn(e, env)
}

function routesFor(graph: NeatGraph, step: { method: string; path: string }): string[] {
  const services = new Set<string>()
  graph.forEachNode((_id, a) => {
    if ((a as RouteNode).type === NodeType.RouteNode) services.add((a as RouteNode).service)
  })
  const out: string[] = []
  for (const svc of services) {
    const route = findRouteNodeByRequestPath(graph, svc, step.method, step.path)
    if (route) out.push(route)
  }
  return out
}

export function selectFlows(input: SelectionInput): Selection {
  if (input.trigger !== 'pr') return full(input, `${input.trigger} runs the full suite`)

  const nonSource = input.changedPaths.filter(isNonSource)
  if (nonSource.length > 0) return full(input, `a non-source path changed (${nonSource.length})`)
  const { changedFiles: changed, uncoveredPaths: uncovered } = mapChangedPaths(input)
  if (uncovered.length > 0) return full(input, `a changed path NEAT couldn't map (${uncovered.length})`)
  const unlinked = unlinkedWorkspaceImports(input.headGraph, changed)
  if (unlinked.length > 0) return full(input, `a workspace import NEAT couldn't link (${unlinked.length})`)

  // The project graph: head's extracted graph with the live production OBSERVED edges.
  let project = input.headGraph
  let extractedOnly = false
  if (input.liveGraph) {
    try {
      const env = environmentFor(input.liveGraph)
      project = composeView(input.headGraph, input.liveGraph, input.repository, productionObserved(env)).graph
    } catch {
      extractedOnly = true
    }
  }

  // The radius, to a fixed point: getBlastRadius's own `enqueued` set ends the walk.
  const radius = new Set<string>(changed)
  for (const id of changed) {
    for (const n of getBlastRadius(project, id, Number.POSITIVE_INFINITY).affectedNodes) radius.add(n.nodeId)
  }

  // A file the change deletes has no node in head, so its dependents are base's.
  const deleted = mapChangedPaths({ ...input, headGraph: input.baseGraph }).changedFiles.filter((id) => !input.headGraph.hasNode(id))
  for (const id of deleted) {
    radius.add(id)
    for (const n of getBlastRadius(input.baseGraph, id, Number.POSITIVE_INFINITY).affectedNodes) radius.add(n.nodeId)
  }

  // A changed file nothing points at but its service's CONTAINS selects that service's flows.
  const orphanServices = new Set<string>()
  for (const [graph, ids] of [[project, changed], [input.baseGraph, deleted]] as const) {
    for (const id of ids) {
      if (!graph.hasNode(id)) continue
      const inbound = graph.inboundEdges(id).map((e) => graph.getEdgeAttributes(e) as GraphEdge)
      if (inbound.every((e) => e.type === EdgeType.CONTAINS)) {
        const owner = inbound.find((e) => graph.getNodeAttributes(e.source).type === NodeType.ServiceNode)
        if (owner) orphanServices.add(owner.source)
      }
    }
  }

  const selection: Selection = { mode: 'selected', selected: [], skipped: [], radiusSize: radius.size, ...(extractedOnly ? { extractedOnly: true as const } : {}) }
  for (const flow of input.flows) {
    const routes = flow.steps.flatMap((s) => routesFor(project, s))
    if (routes.length === 0) {
      selection.selected.push({ ref: flow.ref, reason: 'no footprint in the graph' })
      continue
    }
    let reason: SelectReason | undefined
    for (const r of routes) {
      const route = project.getNodeAttributes(r) as RouteNode
      const svc = serviceId(route.service)
      if (route.path) {
        if (radius.has(fileId(route.service, route.path))) reason = 'route handler in the change radius'
      } else if (radius.has(svc)) reason = reason ?? 'route service in the change radius'
      if (!reason && orphanServices.has(svc)) reason = 'changed file has no inbound edge in the graph'
      if (reason) break
    }
    if (reason) selection.selected.push({ ref: flow.ref, reason })
    else selection.skipped.push({ ref: flow.ref, reason: 'no step route in the change radius' })
  }
  return selection
}
