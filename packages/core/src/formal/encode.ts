import { isAgentSessionNodeId, isDependencyNodeId, NodeType, policyNodeType, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'

// Turns NEAT graphs into Lean data (ADR-281). Node ids, node types, edge types,
// provenances and field names are interned into numbers shared by every graph in
// one instance, so base and head agree on what node 7 is. Node sets are bitmasks.

export class Interner {
  private readonly ids = new Map<string, number>()
  readonly names: string[] = []
  of(name: string): number {
    let n = this.ids.get(name)
    if (n === undefined) {
      n = this.names.length
      this.ids.set(name, n)
      this.names.push(name)
    }
    return n
  }
  has(name: string): boolean {
    return this.ids.has(name)
  }
  get size(): number {
    return this.names.length
  }
}

export interface Tables {
  nodes: Interner
  types: Interner
  kinds: Interner
  provs: Interner
  fields: Interner
}

export function newTables(): Tables {
  return { nodes: new Interner(), types: new Interner(), kinds: new Interner(), provs: new Interner(), fields: new Interner() }
}

export interface EncodedEdge {
  src: number
  dst: number
  kind: number
  prov: number
}

export interface EncodeOptions {
  /** Keep only edges of these types. Every predicate the caller decides ignores the rest. */
  edgeTypes?: ReadonlySet<string>
  /** Fields to carry as `(field, mask of nodes with it non-empty)`, for ownership rules. */
  fields?: readonly string[]
}

export function maskOf(nodes: Iterable<number>): bigint {
  let m = 0n
  for (const n of nodes) m |= 1n << BigInt(n)
  return m
}

/** Every node of every graph, interned first so all the instance's numbering is settled. */
export function internNodes(t: Tables, graphs: NeatGraph[]): void {
  for (const g of graphs) g.forEachNode((id) => void t.nodes.of(id))
}

export function edgesOf(t: Tables, g: NeatGraph, opts: EncodeOptions = {}): EncodedEdge[] {
  const out: EncodedEdge[] = []
  g.forEachEdge((_id, attrs, source, target) => {
    const e = attrs as GraphEdge
    if (opts.edgeTypes && !opts.edgeTypes.has(e.type)) return
    out.push({ src: t.nodes.of(source), dst: t.nodes.of(target), kind: t.kinds.of(e.type), prov: t.provs.of(String(e.provenance)) })
  })
  return out
}

/** The body of a `def x : G where` declaration for one graph. */
export function leanGraph(t: Tables, g: NeatGraph, opts: EncodeOptions = {}): string {
  const byType = new Map<number, number[]>()
  const frontier: number[] = []
  const dep: number[] = []
  const session: number[] = []
  const fieldMembers = new Map<number, number[]>((opts.fields ?? []).map((f) => [t.fields.of(f), []]))
  g.forEachNode((id, attrs) => {
    const a = attrs as GraphNode & Record<string, unknown>
    const n = t.nodes.of(id)
    const ty = t.types.of(policyNodeType(a))
    if (!byType.has(ty)) byType.set(ty, [])
    byType.get(ty)!.push(n)
    if (a.type === NodeType.FrontierNode) frontier.push(n)
    if (isDependencyNodeId(id)) dep.push(n)
    if (isAgentSessionNodeId(id)) session.push(n)
    for (const f of opts.fields ?? []) {
      const v = a[f]
      if (typeof v === 'string' && v.length > 0) fieldMembers.get(t.fields.of(f))!.push(n)
    }
  })
  const types = [...byType].map(([ty, ns]) => `(${ty}, ${maskOf(ns)})`).join(', ')
  const fields = [...fieldMembers].map(([f, ns]) => `(${f}, ${maskOf(ns)})`).join(', ')
  const edges = edgesOf(t, g, opts)
    .map((e) => `⟨${e.src}, ${e.dst}, ${e.kind}, ${e.prov}⟩`)
    .join(',\n    ')
  // `where` syntax: one field per line, which Lean parses at any size.
  return `\n  types := [${types}]\n  frontier := ${maskOf(frontier)}\n  dep := ${maskOf(dep)}\n  session := ${maskOf(session)}\n  fields := [${fields}]\n  edges := [\n    ${edges}]`
}

export const LEAN_PRELUDE = 'import NeatProofs\nset_option maxRecDepth 1000000\nset_option maxHeartbeats 0\n'

/** A Lean string literal. Names never reach Lean except through this. */
export function leanString(s: string): string {
  return JSON.stringify(s)
}
