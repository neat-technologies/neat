import path from 'node:path'
import {
  StatedConditionSchema,
  policyNodeType,
  type ConditionCandidate,
  type ConditionPreview,
  type ConditionProblem,
  type ConditionWitnessEdge,
  type GraphEdge,
  type GraphNode,
  type StatedConditionInput,
} from '@neat.is/types'
import type { NeatGraph } from '../graph.js'

// The daemon half of `check_conditions` (ADR-281 target 4, mcp-tools.md, formal-proofs.md
// section 6): parse what an agent states, resolve node names to ids, and preview each
// condition over the current graph without Lean, so the agent gets an answer in one
// round trip. `neat gate` decides; this only informs. Pure over the graph.

const CANDIDATE_LIMIT = 5

/** The file a candidate node lives in, when it carries one. */
function fileOf(attrs: GraphNode): string | undefined {
  const a = attrs as { file?: unknown; path?: unknown }
  if (typeof a.file === 'string' && a.file) return a.file
  if (typeof a.path === 'string' && a.path) return a.path
  return undefined
}

function candidate(id: string, attrs: GraphNode): ConditionCandidate {
  const file = fileOf(attrs)
  return { id, type: String((attrs as { type?: unknown }).type ?? ''), ...(file ? { file } : {}) }
}

type Resolution = { id: string } | { problem: string; candidates: ConditionCandidate[] }

/**
 * A node reference resolved to an id: an id resolves to itself; a name resolves only when
 * exactly one node has it. None or several is a problem, with up to five candidates. It
 * never guesses.
 */
export function resolveNodeRef(graph: NeatGraph, ref: string): Resolution {
  if (graph.hasNode(ref)) return { id: ref }
  const exact: ConditionCandidate[] = []
  const near: ConditionCandidate[] = []
  const lower = ref.toLowerCase()
  graph.forEachNode((id, attrs) => {
    const name = (attrs as { name?: unknown }).name
    if (typeof name !== 'string') return
    if (name === ref) exact.push(candidate(id, attrs as GraphNode))
    else if (near.length < CANDIDATE_LIMIT && (name.toLowerCase().includes(lower) || id.toLowerCase().includes(lower))) {
      near.push(candidate(id, attrs as GraphNode))
    }
  })
  if (exact.length === 1) return { id: exact[0]!.id }
  if (exact.length > 1) {
    return { problem: `${JSON.stringify(ref)} names ${exact.length} nodes; use one of their ids`, candidates: exact.slice(0, CANDIDATE_LIMIT) }
  }
  return { problem: `${JSON.stringify(ref)} is not a node id or the name of any node`, candidates: near }
}

function edgeOf(graph: NeatGraph, key: string): ConditionWitnessEdge {
  const e = graph.getEdgeAttributes(key) as GraphEdge
  const file = e.evidence?.file
  const line = e.evidence?.line
  return {
    from: graph.source(key),
    to: graph.target(key),
    edgeType: e.type,
    ...(file ? { file } : {}),
    ...(typeof line === 'number' ? { line } : {}),
  }
}

/**
 * The shortest directed path from `from` to `to` over edges of `types` that visits no node
 * in `avoid`, as edge keys, or null. A path can't start or end at an avoided node, and a
 * node the graph doesn't have has no path to or from it.
 */
function shortestPath(
  graph: NeatGraph,
  from: string,
  to: string,
  types: ReadonlySet<string>,
  avoid: ReadonlySet<string> = new Set(),
): string[] | null {
  if (avoid.has(from) || avoid.has(to)) return null
  if (from === to) return []
  if (!graph.hasNode(from) || !graph.hasNode(to)) return null
  const via = new Map<string, string>()
  const seen = new Set<string>([from])
  let frontier = [from]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const node of frontier) {
      for (const key of graph.outboundEdges(node).slice().sort()) {
        if (!types.has((graph.getEdgeAttributes(key) as GraphEdge).type)) continue
        const target = graph.target(key)
        if (seen.has(target) || avoid.has(target)) continue
        seen.add(target)
        via.set(target, key)
        if (target === to) {
          const keys: string[] = []
          for (let at = to; at !== from; at = graph.source(via.get(at)!)) keys.unshift(via.get(at)!)
          return keys
        }
        next.push(target)
      }
    }
    frontier = next
  }
  return null
}

/**
 * One condition decided over one graph, without Lean: `check_conditions`' preview, and the
 * `condition` policy evaluator on daemon reads (policy-evaluation.md). The state kinds hold
 * or fail, with the witness `neat gate` would show; the base-relative kinds are `gate`.
 */
export function previewCondition(graph: NeatGraph, c: StatedConditionInput, index: number): ConditionPreview {
  switch (c.kind) {
    case 'no-path': {
      const types = c.edgeTypes ?? ['CALLS']
      const keys = shortestPath(graph, c.from, c.to, new Set(types))
      if (!keys) return { index, condition: c, status: 'holds', detail: `no ${types.join('|')} path from ${c.from} to ${c.to} in the graph now` }
      return {
        index,
        condition: c,
        status: 'fails',
        detail: `a ${types.join('|')} path runs from ${c.from} to ${c.to} (${keys.length} hop${keys.length === 1 ? '' : 's'}). Break it by removing or rerouting one of these calls.`,
        witness: { kind: 'path', edges: keys.map((k) => edgeOf(graph, k)) },
      }
    }
    case 'no-path-avoiding': {
      const types = c.edgeTypes ?? ['CALLS']
      const through = c.through.join(', ')
      const keys = shortestPath(graph, c.from, c.to, new Set(types), new Set(c.through))
      if (!keys) {
        return { index, condition: c, status: 'holds', detail: `every ${types.join('|')} path from ${c.from} to ${c.to} visits one of ${through} in the graph now` }
      }
      return {
        index,
        condition: c,
        status: 'fails',
        detail: `a ${types.join('|')} path runs from ${c.from} to ${c.to} avoiding ${through} (${keys.length} hop${keys.length === 1 ? '' : 's'}). Route this path through one of the named nodes, or remove a call on it.`,
        witness: { kind: 'path', edges: keys.map((k) => edgeOf(graph, k)) },
      }
    }
    case 'keeps-edge': {
      const found = graph.hasNode(c.from) && graph.hasNode(c.to)
        ? graph.edges(c.from, c.to).find((k) => (graph.getEdgeAttributes(k) as GraphEdge).type === c.edgeType)
        : undefined
      if (found) return { index, condition: c, status: 'holds', detail: `the ${c.edgeType} edge ${c.from} -> ${c.to} is in the graph now` }
      return {
        index,
        condition: c,
        status: 'fails',
        detail: `the graph has no ${c.edgeType} edge ${c.from} -> ${c.to} now. Restore the call, or check the ids and the edge type.`,
        witness: { kind: 'missing-edge', edge: { from: c.from, to: c.to, edgeType: c.edgeType } },
      }
    }
    case 'no-new-edge': {
      let n = 0
      graph.forEachEdge((_k, attrs, source, target) => {
        const e = attrs as GraphEdge
        if (c.edgeType && e.type !== c.edgeType) return
        if (c.from && source !== c.from) return
        if (c.to && target !== c.to) return
        n++
      })
      return { index, condition: c, status: 'gate', detail: `checked by \`neat gate\` against the base; the graph has ${n} matching edge(s) now`, matchingNow: n }
    }
    case 'no-new-node-of-type': {
      let n = 0
      graph.forEachNode((_id, attrs) => {
        if (policyNodeType(attrs as { type?: unknown; page?: unknown }) === c.nodeType) n++
      })
      return { index, condition: c, status: 'gate', detail: `checked by \`neat gate\` against the base; the graph has ${n} ${c.nodeType} node(s) now`, matchingNow: n }
    }
  }
}

export interface ConditionsCheck {
  resolved?: StatedConditionInput[]
  previews: ConditionPreview[]
  problems: ConditionProblem[]
}

/**
 * Parse, resolve and preview stated conditions. Every problem is reported with its
 * 0-based index and field. `resolved` is set only when every condition parsed and
 * resolved, the one case in which the caller may write them.
 */
export function checkConditions(graph: NeatGraph, raw: unknown[]): ConditionsCheck {
  const problems: ConditionProblem[] = []
  const previews: ConditionPreview[] = []
  const resolved: StatedConditionInput[] = []
  raw.forEach((entry, index) => {
    const parsed = StatedConditionSchema.safeParse(entry)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        problems.push({ index, field: issue.path.length > 0 ? issue.path.join('.') : 'kind', message: issue.message })
      }
      return
    }
    const c = { ...parsed.data } as Record<string, unknown>
    let ok = true
    const resolve = (ref: string, field: string): string => {
      const r = resolveNodeRef(graph, ref)
      if ('id' in r) return r.id
      ok = false
      problems.push({ index, field, message: r.problem, ...(r.candidates.length > 0 ? { candidates: r.candidates } : {}) })
      return ref
    }
    for (const field of ['from', 'to'] as const) {
      const ref = c[field]
      if (typeof ref === 'string') c[field] = resolve(ref, field)
    }
    if (Array.isArray(c.through)) c.through = (c.through as string[]).map((ref, k) => resolve(ref, `through.${k}`))
    if (!ok) return
    const condition = c as StatedConditionInput
    resolved.push(condition)
    previews.push(previewCondition(graph, condition, index))
  })
  return { ...(problems.length === 0 ? { resolved } : {}), previews, problems }
}

/** Whether `dir` lies inside the project directory, or null when there is none to compare against. */
export function dirInProject(dir: string, projectDir: string | undefined): boolean | null {
  if (!projectDir) return null
  if (!path.isAbsolute(dir)) return false
  const rel = path.relative(path.resolve(projectDir), path.resolve(dir))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
