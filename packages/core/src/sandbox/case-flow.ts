import type { GateUnknownReason } from '@neat.is/types'
import { NodeType, parseFileId, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { getTransitiveDependencies } from '../traverse.js'
import { declaredOrObservedView } from '../runtime-view.js'

// A Recon case's flow (sandbox-qa.md §7, neat#1987): the compose services a case depends on. Its
// own service (the root app when it names none), plus every compose service the head graph says
// that service reaches by DEPENDS_ON or by EXTRACTED or OBSERVED outbound edges, through the
// existing getTransitiveDependencies. Only a service on a case's flow that doesn't become ready
// makes that case unknown; a service off every flow is only noted. Pure: reads the graph.

export interface ComposeServiceNames {
  /** The compose service name. */
  name: string
  /** Its network aliases (extract/aliases.ts): container_name, hostname, k8s DNS names. */
  aliases?: readonly string[]
}

export interface CaseFlowInput {
  /** The case's `service`, a compose service name. Absent means the root app. */
  service?: string
  /** The compose service that is the root app, for a case that names none. */
  rootService: string
  /** Every compose service the run boots. */
  composeServices: readonly ComposeServiceNames[]
}

// On a failure, `reason` is the line said and `gateReason` whose it is (neat#2238, neat-c7's review).
export type CaseFlowResult = { ok: true; services: string[] } | { ok: false; reason: string; gateReason: GateUnknownReason }

// The names a graph node can be known by: its name and its aliases. A file is known by its owning
// service's, since the file id carries the service's manifest name, which the compose name may
// differ from (only the service's aliases join the two).
function namesOf(graph: NeatGraph, nodeId: string, serviceNames: Map<string, string[]>): string[] {
  const a = graph.getNodeAttributes(nodeId) as GraphNode & { name?: string; aliases?: string[] }
  const names = [a.name, ...(a.aliases ?? [])].filter((n): n is string => typeof n === 'string')
  if (a.type === NodeType.FileNode) {
    const file = parseFileId(nodeId)
    if (file) names.push(file.service, ...(serviceNames.get(file.service.toLowerCase()) ?? []))
  }
  return names.map((n) => n.toLowerCase())
}

/** The compose services a case depends on, or why they can't be worked out (the case is then unknown). */
export function caseFlow(graph: NeatGraph, input: CaseFlowInput): CaseFlowResult {
  const composeOf = new Map<string, string>()
  for (const s of input.composeServices) {
    for (const n of [s.name, ...(s.aliases ?? [])]) composeOf.set(n.toLowerCase(), s.name)
  }
  const start = input.service ?? input.rootService
  if (!input.composeServices.some((s) => s.name === start)) {
    return { ok: false, gateReason: 'no-runtime-plan', reason: `the case's service ${start} is not a compose service the run boots` }
  }

  // Every ServiceNode's names, by service name, so a file can be matched through its owner.
  const serviceNames = new Map<string, string[]>()
  graph.forEachNode((_id, attrs) => {
    if (attrs.type !== NodeType.ServiceNode) return
    const a = attrs as GraphNode & { name?: string; aliases?: string[] }
    if (typeof a.name === 'string') serviceNames.set(a.name.toLowerCase(), [a.name, ...(a.aliases ?? [])])
  })

  const composeFor = (nodeId: string): string | undefined => {
    for (const n of namesOf(graph, nodeId, serviceNames)) {
      const c = composeOf.get(n)
      if (c) return c
    }
    return undefined
  }

  // The head graph's node for the case's service: a ServiceNode first, then any node known by
  // that compose name (a compose database or broker), the lowest id breaking a tie.
  const candidates: string[] = []
  graph.forEachNode((id) => {
    if (composeFor(id) === start) candidates.push(id)
  })
  const isService = (id: string): number => (graph.getNodeAttributes(id).type === NodeType.ServiceNode ? 0 : 1)
  const origin = candidates.sort((a, b) => isService(a) - isService(b) || a.localeCompare(b))[0]
  // Not in the head graph is an extraction gap: NEAT's side.
  if (origin === undefined) return { ok: false, gateReason: 'graph-uncovered', reason: `the case's service ${start} is not in the head graph` }

  // The walk runs on EXTRACTED and OBSERVED edges only (section 7), so every node it returns is
  // on the flow. A depth of the graph's size reaches every node the walk can reach.
  const view = declaredOrObservedView(graph)
  const deps = getTransitiveDependencies(view, origin, Math.max(1, view.order))
  const services = new Set<string>([start])
  for (const d of deps.dependencies) {
    const c = composeFor(d.nodeId)
    if (c) services.add(c)
  }
  return { ok: true, services: [...services].sort() }
}
