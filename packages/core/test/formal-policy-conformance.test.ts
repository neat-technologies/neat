import { describe, expect, it } from 'vitest'
import { EdgeType, NodeType, Provenance, type GraphEdge, type Policy } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { evaluateAllPolicies } from '../src/policy.js'
import { LEAN_PRELUDE, internNodes, leanGraph, newTables } from '../src/formal/encode.js'
import { ruleLiteral, type Encodable } from '../src/formal/proofs.js'
import { checkLean, ensureLean } from '../src/formal/lean.js'

// formal-proofs.md section 7 (ADR-297): Policy.lean's `spec*` is the plain statement the
// gate's policy proof is about, and evaluateAllPolicies is what check_policies and the
// daemon report. This binds the two: on generated graphs holding every kind of node the
// evaluators treat specially (frontier, dependency, agent session), the violations each
// encoded rule has in TypeScript are exactly the ones Lean's spec gives.
// Runs where the pinned toolchain is available (CI's lean job sets NEAT_LEAN_ELAN_HOME).

const lean = process.env.NEAT_LEAN_ELAN_HOME ? describe : describe.skip

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

const TYPES = [NodeType.ServiceNode, NodeType.DatabaseNode, NodeType.FrontierNode]
const KINDS = [EdgeType.CALLS, EdgeType.CONNECTS_TO, EdgeType.DEPENDS_ON]
const PROVS = [Provenance.EXTRACTED, Provenance.OBSERVED, Provenance.INFERRED, Provenance.STALE]

/** A small graph with services, databases, frontier peers, dependency and session nodes. */
function generate(seed: number): NeatGraph {
  const r = rng(seed)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const g = makeGraph()
  const ids: string[] = []
  const n = 3 + Math.floor(r() * 8)
  for (let i = 0; i < n; i++) {
    const roll = r()
    // Session and dependency nodes are told apart by id, as the code tells them apart.
    const [id, type] =
      roll < 0.12 ? [`session:s${i}`, NodeType.ServiceNode] : roll < 0.24 ? [`dep:npm:p${i}@1.0.0`, NodeType.ServiceNode] : [`n:${i}`, pick(TYPES)]
    const owner = pick([undefined, '', 'team'])
    g.addNode(id, { id, type, name: id, ...(owner === undefined ? {} : { owner }) } as never)
    ids.push(id)
  }
  const m = Math.floor(r() * n * 2)
  for (let i = 0; i < m; i++) {
    const source = pick(ids)
    const target = pick(ids)
    // The graph refuses self-loops.
    if (source === target) continue
    const type = pick(KINDS)
    const provenance = pick(PROVS)
    const id = `e${i}`
    g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance } as unknown as GraphEdge)
  }
  return g
}

const policy = (id: string, rule: Encodable): Policy => ({ id, name: id, severity: 'error', rule })

function rulesFor(seed: number, g: NeatGraph): Policy[] {
  const r = rng(seed * 104729)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const nodes = g.nodes()
  return [
    policy('structural', { type: 'structural', fromNodeType: pick(TYPES), edgeType: pick(KINDS), toNodeType: pick(TYPES) }),
    policy('ownership', { type: 'ownership', nodeType: pick(TYPES), field: 'owner' }),
    policy('provenance', { type: 'provenance', edgeType: pick(KINDS), required: pick([pick(PROVS), [pick(PROVS), pick(PROVS)]]) }),
    policy('provenance-to', {
      type: 'provenance',
      edgeType: pick(KINDS),
      required: pick(PROVS),
      ...(nodes.length ? { targetNodeId: pick(nodes) } : {}),
    }),
  ]
}

/** Each violation as `<policyId> node <id>` or `<policyId> edge <src> <dst> <type> <prov>`. */
function typescriptSide(g: NeatGraph, policies: Policy[]): string[] {
  const out = evaluateAllPolicies(g, policies, { now: () => 0 }).map((v) => {
    if (v.subject.edgeId) {
      const e = g.getEdgeAttributes(v.subject.edgeId) as GraphEdge
      return `${v.policyId} edge ${e.source} ${e.target} ${e.type} ${e.provenance}`
    }
    return `${v.policyId} node ${v.subject.nodeId}`
  })
  return [...new Set(out)].sort()
}

const REPORT = `
def report (c : Nat) (g : G) (bound : Nat) (rules : List Rule) : IO Unit := do
  for (r, i) in rules.zipIdx do
    for n in List.range bound do
      if specNode g r n then IO.println s!"C {c} {i} node {n}"
    for e in g.edges do
      if specEdge g r e then IO.println s!"C {c} {i} edge {e.src} {e.dst} {e.kind} {e.prov}"
`

lean('the policy spec agrees with evaluateAllPolicies (formal-proofs.md section 7)', () => {
  it('on 300 generated graphs with frontier, dependency and agent-session nodes', async () => {
    const cases = Array.from({ length: 300 }, (_, i) => {
      const g = generate(i + 1)
      const policies = rulesFor(i + 1, g)
      const t = newTables()
      internNodes(t, [g])
      const rules = policies.map((p) => ruleLiteral(t, p.rule as Encodable))
      const body = leanGraph(t, g, { fields: ['owner'] })
      return { g, policies, t, rules, body }
    })
    const source =
      `${LEAN_PRELUDE}open NeatProofs.Policy\n${REPORT}\n` +
      cases
        .map((c, i) => `def g${i} : G where${c.body}\n\n#eval report ${i} g${i} ${c.t.nodes.size} [${c.rules.join(', ')}]\n`)
        .join('\n')
    const check = await checkLean(await ensureLean(), source, 600_000)
    expect(check.output).not.toMatch(/error/)

    const lines = [...check.output.matchAll(/^C (\d+) (\d+) (node|edge) (\d+(?: \d+)*)$/gm)]
    const leanSide = cases.map(() => new Set<string>())
    for (const m of lines) {
      const c = cases[Number(m[1])]!
      const pid = c.policies[Number(m[2])]!.id
      const nums = m[4]!.split(' ').map(Number)
      leanSide[Number(m[1])]!.add(
        m[3] === 'node'
          ? `${pid} node ${c.t.nodes.names[nums[0]!]}`
          : `${pid} edge ${c.t.nodes.names[nums[0]!]} ${c.t.nodes.names[nums[1]!]} ${c.t.kinds.names[nums[2]!]} ${c.t.provs.names[nums[3]!]}`,
      )
    }

    let sessionEdges = 0
    let violations = 0
    cases.forEach((c, i) => {
      const ts = typescriptSide(c.g, c.policies)
      expect([...leanSide[i]!].sort(), `case ${i}`).toEqual(ts)
      violations += ts.length
      c.g.forEachEdge((_e, _a, s, t) => {
        if (s.startsWith('session:') || t.startsWith('session:')) sessionEdges++
      })
    })
    // The generated graphs exercise what the test is for.
    expect(violations).toBeGreaterThan(300)
    expect(sessionEdges).toBeGreaterThan(100)
  }, 900_000)
})
