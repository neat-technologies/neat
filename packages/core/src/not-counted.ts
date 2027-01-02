import { EdgeType, NodeType, type GraphEdge, type GraphNode } from '@neat.is/types'
import { withUnlabelled } from './env-view.js'
import type { NeatGraph } from './graph.js'
import { isObservedStructure, isRuntimeEdge } from './runtime-env.js'

// What an answer for one environment couldn't count because nothing says which environment it is in
// (env-dimension.md §7). Written here once, so an agent and a person read the same words.

const unlabelled = (e: GraphEdge): boolean => isRuntimeEdge(e) && e.env === undefined && !isObservedStructure(e)

/** The sentence for the parts `ids`, or undefined when there are none. */
export function unlabelledSentence(whole: NeatGraph, ids: ReadonlySet<string>): string | undefined {
  return say(whole, ids)
}

function say(whole: NeatGraph, ids: ReadonlySet<string>): string | undefined {
  const edgesOf = (id: string) => whole.edges(id).map((e) => whole.getEdgeAttributes(e) as GraphEdge)
  // An owner comes along with the part it owns.
  const parts = [...ids].filter((id) => whole.hasNode(id) && !edgesOf(id).some((e) => e.type === EdgeType.CONTAINS && e.source === id && ids.has(e.target)))
  if (parts.length === 0) return undefined
  const workflows = parts.filter((id) => (whole.getNodeAttributes(id) as GraphNode).type === NodeType.WorkflowNode).length
  const others = parts.length - workflows
  const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
  const what = [...(workflows ? [counted(workflows, 'workflow')] : []), ...(others ? [counted(others, workflows ? 'other part' : 'part')] : [])].join(' and ')
  const one = parts.length === 1
  const via = new Set(parts.flatMap((id) => edgesOf(id).filter(unlabelled).flatMap((e) => e.observedVia ?? ['otel'])))
  const connected = [...via].filter((v) => v.startsWith('connector:')).length
  const why =
    connected === 0
      ? `the traffic that shows ${one ? 'it' : 'them'} doesn't say which environment ${one ? 'it belongs' : 'they belong'} to. Set \`deployment.environment.name\` where that code runs.`
      : connected === via.size
        ? `${one ? 'its' : 'their'} connection doesn't say which environment ${one ? 'it belongs' : 'they belong'} to. For a hosted project, give that connection's environment a runtime label in Settings.`
        : `nothing says which environment ${one ? 'it belongs' : 'they belong'} to.`
  return `${what} ${one ? "isn't" : "aren't"} counted here, because ${why}`
}

/** What `ask` would also have found in `narrowed`, an environment's view of `whole`, with the links that name no environment in it. */
export function notCounted(whole: NeatGraph, narrowed: NeatGraph, ask: (graph: NeatGraph) => Iterable<string>): string | undefined {
  const counted = new Set(ask(narrowed))
  return say(whole, new Set(withUnlabelled(whole, narrowed, (g) => [...ask(g)]).filter((id) => !counted.has(id))))
}

/** The parts of the whole graph, or of `node`'s own links, that only links naming no environment reach. */
export function onlyUnlabelled(whole: NeatGraph, narrowed: NeatGraph, node?: string): string | undefined {
  const ids = new Set<string>()
  whole.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (!unlabelled(e) || (node !== undefined && e.source !== node && e.target !== node)) return
    for (const id of [e.source, e.target]) {
      if (!narrowed.edges(id).some((x) => { const a = narrowed.getEdgeAttributes(x) as GraphEdge; return isRuntimeEdge(a) && !isObservedStructure(a) })) ids.add(id)
    }
  })
  return say(whole, ids)
}
