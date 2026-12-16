import { createHash } from 'node:crypto'
import type { GraphEdge, Policy, PolicyRule } from '@neat.is/types'
import { EdgeType, NodeType } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { resolveOnViolation } from '../policy.js'
import { edgesOf, internNodes, leanGraph, LEAN_PRELUDE, maskOf, newTables, type EncodedEdge, type Tables } from './encode.js'
import { checkLean, ensureLean, LeanUnavailableError, STANDARD_AXIOMS, type LeanCheck, type LeanEnv } from './lean.js'

// The three graph proofs (ADR-281): a change creates no new policy violation, a
// no-call-path claim, and the conditions an agent states about its own change.
// NEAT writes each as a Lean file over its encoded graph and Lean's kernel decides
// it. Every result is a property of NEAT's extracted graph, not of the code: a
// call made through dynamic dispatch, reflection or eval that extraction didn't
// see is outside it. Anything Lean didn't prove is `unproven`, which fails closed.

/** The wording every proof result carries. Never "proven safe". */
export const PROOF_SCOPE = "proven over NEAT's graph"

export type ProofStatus = 'proven' | 'refuted' | 'unproven'

export interface ProofResult {
  property: 'no-new-policy-violation' | 'no-call-path' | 'stated-conditions'
  status: ProofStatus
  /** One line. Starts with PROOF_SCOPE only when status is `proven`. */
  claim: string
  detail: string
  /** sha256 of the Lean file Lean checked, so a result can be tied to its proof. */
  leanSha256: string
  /** The generated Lean file, when the caller asked to keep it. */
  leanSource?: string
  /** Why Lean could not run, when it could not: a missing toolchain, not a claim it rejected. */
  leanUnavailable?: string
  /** Set when Lean's check was stopped at its time limit, so a caller that set the limit can say so. */
  leanTimedOut?: true
}

export interface ProveOptions {
  /** Injected for tests; defaults to the pinned toolchain under NEAT_HOME. */
  lean?: () => Promise<LeanEnv>
  check?: (env: LeanEnv, source: string, timeoutMs?: number) => Promise<LeanCheck>
  timeoutMs?: number
  keepSource?: boolean
  /** NEAT's own proof term for stated conditions. Tests replace it to exercise the agent's route. */
  automation?: string
}

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

async function runLean(source: string, opts: ProveOptions): Promise<LeanCheck | { unavailable: string }> {
  let env: LeanEnv
  try {
    env = await (opts.lean ?? ensureLean)()
  } catch (err) {
    return { unavailable: err instanceof LeanUnavailableError ? err.message : 'Lean could not be installed or built' }
  }
  return (opts.check ?? checkLean)(env, source, opts.timeoutMs)
}

/**
 * True when Lean added `name` and printed its axioms, all of them standard. A theorem
 * whose proof failed is added resting on `sorryAx`, so it never counts; one theorem
 * failing in a file says nothing about another.
 */
function theoremProven(check: LeanCheck, name: string): boolean {
  if (new RegExp(`'${name}' does not depend on any axioms`).test(check.output)) return true
  const m = new RegExp(`'${name}' depends on axioms: \\[([^\\]]*)\\]`).exec(check.output)
  if (!m) return false
  return m[1]!.split(',').map((a) => a.trim()).filter(Boolean).every((a) => STANDARD_AXIOMS.has(a))
}

function theoremLine(name: string, statement: string, proof = 'by decide +kernel'): string {
  return `theorem ${name} : ${statement} := ${proof}\n#print axioms ${name}\n`
}

function finish(
  base: Omit<ProofResult, 'leanSha256' | 'leanSource' | 'leanUnavailable' | 'leanTimedOut'>,
  source: string,
  opts: ProveOptions,
  check?: LeanCheck | { unavailable: string },
): ProofResult {
  return {
    ...base,
    leanSha256: sha(source),
    ...(opts.keepSource ? { leanSource: source } : {}),
    ...(check && 'unavailable' in check ? { leanUnavailable: check.unavailable } : {}),
    ...(check && !('unavailable' in check) && check.timedOut ? { leanTimedOut: true as const } : {}),
  }
}

function unprovenReason(check: LeanCheck | { unavailable: string }): string {
  if ('unavailable' in check) return `Lean toolchain unavailable: ${check.unavailable}`
  if (check.timedOut) return 'Lean timed out'
  if (check.nonStandardAxioms.length > 0) return `proof rests on ${check.nonStandardAxioms.join(', ')}`
  return 'Lean did not accept the proof'
}

// ── reachability over the call graph ──────────────────────────────────────────

function bfs(edges: EncodedEdge[], from: number): Map<number, EncodedEdge | null> {
  const out = new Map<number, EncodedEdge[]>()
  for (const e of edges) {
    if (!out.has(e.src)) out.set(e.src, [])
    out.get(e.src)!.push(e)
  }
  const parent = new Map<number, EncodedEdge | null>([[from, null]])
  const queue = [from]
  while (queue.length > 0) {
    const n = queue.shift()!
    for (const e of out.get(n) ?? []) {
      if (parent.has(e.dst)) continue
      parent.set(e.dst, e)
      queue.push(e.dst)
    }
  }
  return parent
}

function pathTo(parent: Map<number, EncodedEdge | null>, to: number): EncodedEdge[] {
  const path: EncodedEdge[] = []
  let cur = parent.get(to)
  while (cur) {
    path.unshift(cur)
    cur = parent.get(cur.src)
  }
  return path
}

export interface NoPathInput {
  graph: NeatGraph
  from: string
  to: string
  /** Edge types the path may use. Defaults to CALLS. */
  edgeTypes?: string[]
}

export interface NoPathResult extends ProofResult {
  property: 'no-call-path'
  /** When proven: the closed node set Lean checked, as node ids. */
  certificate?: { from: string; to: string; edgeTypes: string[]; closedSet: string[] }
  /** When refuted: the path Lean checked, as node ids with each hop's edge type. */
  counterexample?: { path: string[]; edgeTypes: string[] }
}

export async function proveNoPath(input: NoPathInput, opts: ProveOptions = {}): Promise<NoPathResult> {
  const edgeTypes = input.edgeTypes && input.edgeTypes.length > 0 ? input.edgeTypes : ['CALLS']
  const t = newTables()
  internNodes(t, [input.graph])
  const from = t.nodes.of(input.from)
  const to = t.nodes.of(input.to)
  const kinds = edgeTypes.map((k) => t.kinds.of(k))
  // Edges of other types are dropped here; `follow` would reject every one of them.
  const edges = edgesOf(t, input.graph, { edgeTypes: new Set(edgeTypes) })
  const parent = bfs(edges, from)
  const reached = parent.has(to)

  const lit = edges.map((e) => `⟨${e.src}, ${e.dst}, ${e.kind}⟩`).join(',\n  ')
  let source = `${LEAN_PRELUDE}open NeatProofs.Graph\n\ndef es : List Edge := [\n  ${lit}]\ndef follow (k : Nat) : Bool := [${kinds.join(', ')}].contains k\n\n`
  const subject = `${edgeTypes.join('|')} path from ${input.from} to ${input.to}`
  if (!reached) {
    const cert = maskOf(parent.keys())
    source += theoremLine('ok', `noPathCert es follow ${from} [${to}] ${cert} = true`)
    const check = await runLean(source, opts)
    if ('unavailable' in check || !theoremProven(check, 'ok')) {
      return finish({ property: 'no-call-path', status: 'unproven', claim: `unproven: no ${subject}`, detail: unprovenReason(check) }, source, opts, check) as NoPathResult
    }
    return {
      ...(finish({ property: 'no-call-path', status: 'proven', claim: `${PROOF_SCOPE}: no ${subject}`, detail: `closed set of ${parent.size} node(s) holds ${input.from} and not ${input.to}` }, source, opts) as NoPathResult),
      certificate: { from: input.from, to: input.to, edgeTypes, closedSet: [...parent.keys()].map((n) => t.nodes.names[n]!) },
    }
  }
  const path = pathTo(parent, to)
  const pathLit = path.map((e) => `⟨${e.src}, ${e.dst}, ${e.kind}⟩`).join(', ')
  source += theoremLine('ok', `isPath es follow ${from} ${to} [${pathLit}] = true`)
  const check = await runLean(source, opts)
  const names = [input.from, ...path.map((e) => t.nodes.names[e.dst]!)]
  if ('unavailable' in check || !theoremProven(check, 'ok')) {
    return finish({ property: 'no-call-path', status: 'unproven', claim: `unproven: no ${subject}`, detail: `NEAT found a path but ${unprovenReason(check)}` }, source, opts, check) as NoPathResult
  }
  return {
    ...(finish({ property: 'no-call-path', status: 'refuted', claim: `refuted over NEAT's graph: a ${subject} exists`, detail: `${path.length} hop(s): ${names.join(' -> ')}` }, source, opts) as NoPathResult),
    counterexample: { path: names, edgeTypes: path.map((e) => t.kinds.names[e.kind]!) },
  }
}

// ── no new policy violation ─────────────────────────────────────────────────

export type Encodable = Extract<PolicyRule, { type: 'structural' | 'provenance' | 'ownership' }>

function isEncodable(rule: PolicyRule): rule is Encodable {
  return rule.type === 'structural' || rule.type === 'provenance' || rule.type === 'ownership'
}

/**
 * Rule types a `block` policy of is held by the TypeScript evaluator until their Lean
 * encoding lands (formal-proofs.md section 7, the grace period). When one lands, it moves
 * to `isEncodable` and out of this list, and an unproven result fails closed from then.
 */
export const HEURISTIC_RULE_TYPES: ReadonlySet<string> = new Set(['compatibility', 'blast-radius', 'field-guard'])

/** How the gate holds each policy that Lean doesn't encode (formal-proofs.md section 7). */
export interface PolicyHolding {
  /** `block` policies of a grace-period type: the gate runs the TypeScript evaluator on them. */
  heuristic: Policy[]
  /** `block` policies nothing holds: the result is unproven and the gate fails closed. */
  failClosed: Policy[]
  /** Every other unencoded policy: listed, and doesn't change the result. */
  outside: Policy[]
}

export function holdingOf(policies: readonly Policy[]): PolicyHolding {
  const holding: PolicyHolding = { heuristic: [], failClosed: [], outside: [] }
  for (const p of policies) {
    if (isEncodable(p.rule)) continue
    if (resolveOnViolation(p) !== 'block') holding.outside.push(p)
    else if (HEURISTIC_RULE_TYPES.has(p.rule.type)) holding.heuristic.push(p)
    else holding.failClosed.push(p)
  }
  return holding
}

const label = (p: Policy): string => `${p.id} (${p.rule.type})`

export function ruleLiteral(t: Tables, rule: Encodable): string {
  switch (rule.type) {
    case 'structural':
      return `.structural ${t.types.of(rule.fromNodeType)} ${t.kinds.of(rule.edgeType)} ${t.types.of(rule.toNodeType)}`
    case 'provenance': {
      const req = (Array.isArray(rule.required) ? rule.required : [rule.required]).map((p) => t.provs.of(p))
      const target = rule.targetNodeId === undefined ? 'none' : `(some ${t.nodes.of(rule.targetNodeId)})`
      return `.provenance ${t.kinds.of(rule.edgeType)} ${target} [${req.join(', ')}]`
    }
    case 'ownership':
      return `.ownership ${t.types.of(rule.nodeType)} ${t.fields.of(rule.field ?? 'owner')}`
  }
}

export interface PolicyCounterexample {
  policyId: string
  ruleType: string
  /** The violating node, or the violating edge as [source, target]. */
  path: string[]
  edgeType?: string
  provenance?: string
}

export interface PolicyProofResult extends ProofResult {
  property: 'no-new-policy-violation'
  /** Policies that aren't encoded and aren't `block`; the proof says nothing about them. */
  outside: string[]
  /** The ids of the policies the proof held, so a read can tell which policy a stored proof covers. */
  encoded: string[]
  /**
   * `block` policies the gate holds with the TypeScript evaluator instead of a proof
   * (the grace period). The proof says nothing about them either; the gate provider
   * runs the evaluator on base and head and marks the condition as held heuristically.
   */
  heuristic: string[]
  /** `block` policies nothing can hold. Any here makes the result unproven. */
  failClosed: string[]
  counterexamples?: PolicyCounterexample[]
}

export async function proveNoNewPolicyViolation(
  input: { base: NeatGraph; head: NeatGraph; policies: Policy[] },
  opts: ProveOptions = {},
): Promise<PolicyProofResult> {
  const encodable = input.policies.filter((p) => isEncodable(p.rule))
  const holding = holdingOf(input.policies)
  const outside = holding.outside.map(label)
  const heuristic = holding.heuristic.map(label)
  const failClosed = holding.failClosed.map(label)
  const t = newTables()
  internNodes(t, [input.base, input.head])
  const rules = encodable.map((p) => ruleLiteral(t, p.rule as Encodable))
  const fields = [...new Set(encodable.flatMap((p) => (p.rule.type === 'ownership' ? [p.rule.field ?? 'owner'] : [])))]
  const kinds = new Set(encodable.flatMap((p) => {
    const r = p.rule as Encodable
    return r.type === 'ownership' ? [] : [r.edgeType as string]
  }))
  const encOpts = { edgeTypes: kinds, fields }
  const base = leanGraph(t, input.base, encOpts)
  const head = leanGraph(t, input.head, encOpts)
  const bound = t.nodes.size

  const data =
    `${LEAN_PRELUDE}open NeatProofs.Policy\n\ndef base : G where${base}\n\ndef head : G where${head}\n\n` +
    `def rules : List Rule := [${rules.join(', ')}]\n\n`
  const source =
    data +
    `#eval do\n  for v in newViolations base head ${bound} rules do\n    IO.println s!"NEAT-CX {v.render}"\n\n` +
    theoremLine('ok', `check base head ${bound} rules = true`)
  const scope = `${encodable.length} encoded polic${encodable.length === 1 ? 'y' : 'ies'}`
  const check = await runLean(source, opts)
  const result = (status: ProofStatus, claim: string, detail: string, src = source, ran: LeanCheck | { unavailable: string } = check): PolicyProofResult => ({
    ...(finish({ property: 'no-new-policy-violation', status, claim, detail }, src, opts, ran) as PolicyProofResult),
    outside,
    encoded: encodable.map((p) => p.id),
    heuristic,
    failClosed,
  })
  if (!('unavailable' in check) && theoremProven(check, 'ok')) {
    // A block policy nothing holds fails closed, whatever Lean proved about the rest.
    if (failClosed.length > 0) {
      const n = failClosed.length
      return result('unproven', `unproven: ${n} block polic${n === 1 ? 'y' : 'ies'} Lean can't encode, so the gate fails closed`, `block, not encoded: ${failClosed.join(', ')}`)
    }
    const notes = [
      ...(heuristic.length ? [`held heuristically, not proven: ${heuristic.join(', ')}`] : []),
      ...(outside.length ? [`not encoded: ${outside.join(', ')}`] : []),
    ]
    return result('proven', `${PROOF_SCOPE}: the change creates no new violation of ${scope}`, notes.length ? notes.join('; ') : 'every policy encoded')
  }
  if ('unavailable' in check) return result('unproven', `unproven: no new violation of ${scope}`, unprovenReason(check))

  // The check failed. Read Lean's own counterexamples, then have the kernel confirm each.
  const lines = [...check.output.matchAll(/^NEAT-CX (node|edge) (\d+(?: \d+)*)$/gm)]
  if (lines.length === 0) return result('unproven', `unproven: no new violation of ${scope}`, unprovenReason(check))
  let confirm = data
  const cxs: PolicyCounterexample[] = []
  lines.slice(0, 50).forEach((m, i) => {
    const nums = m[2]!.split(' ').map(Number)
    const r = nums[0]!
    const policy = encodable[r]!
    if (m[1] === 'node') {
      confirm += theoremLine(`cx${i}`, `(specNode head (${rules[r]}) ${nums[1]} && !specNode base (${rules[r]}) ${nums[1]}) = true`)
      cxs.push({ policyId: policy.id, ruleType: policy.rule.type, path: [t.nodes.names[nums[1]!]!] })
    } else {
      const [, s, d, k, p] = nums
      const e = `⟨${s}, ${d}, ${k}, ${p}⟩`
      confirm += theoremLine(`cx${i}`, `(specEdge head (${rules[r]}) ${e} && !specEdge base (${rules[r]}) ${e}) = true`)
      cxs.push({
        policyId: policy.id,
        ruleType: policy.rule.type,
        path: [t.nodes.names[s!]!, t.nodes.names[d!]!],
        edgeType: t.kinds.names[k!]!,
        provenance: t.provs.names[p!]!,
      })
    }
  })
  const confirmed = await runLean(confirm, opts)
  if ('unavailable' in confirmed || !cxs.every((_, i) => theoremProven(confirmed, `cx${i}`))) {
    return 'unavailable' in confirmed
      ? result('unproven', `unproven: no new violation of ${scope}`, unprovenReason(confirmed), source, confirmed)
      : result('unproven', `unproven: no new violation of ${scope}`, 'Lean found violations but did not confirm them')
  }
  return {
    ...result('refuted', `refuted over NEAT's graph: the change creates ${lines.length} new policy violation(s)`, cxs.map((c) => `${c.policyId}: ${c.path.join(' -> ')}`).join('; '), confirm),
    counterexamples: cxs,
  }
}

// ── conditions the agent states ─────────────────────────────────────────────

export type StatedCondition =
  | { kind: 'no-path'; from: string; to: string; edgeTypes?: string[] }
  | { kind: 'no-new-edge'; from?: string; to?: string; edgeType?: string }
  | { kind: 'keeps-edge'; from: string; to: string; edgeType: string }
  | { kind: 'no-new-node-of-type'; nodeType: string }

export const STATED_CONDITION_KINDS = ['no-path', 'no-new-edge', 'keeps-edge', 'no-new-node-of-type'] as const

export function describeCondition(c: StatedCondition): string {
  switch (c.kind) {
    case 'no-path':
      return `no ${(c.edgeTypes ?? ['CALLS']).join('|')} path from ${c.from} to ${c.to}`
    case 'no-new-edge':
      return `no new ${c.edgeType ?? 'any-type'} edge from ${c.from ?? 'anywhere'} to ${c.to ?? 'anywhere'}`
    case 'keeps-edge':
      return `keeps the ${c.edgeType} edge ${c.from} -> ${c.to}`
    case 'no-new-node-of-type':
      return `no new ${c.nodeType} node`
  }
}

const EDGE_TYPES: ReadonlySet<string> = new Set(Object.values(EdgeType))
const NODE_TYPES: ReadonlySet<string> = new Set(Object.values(NodeType))

/**
 * Parse untrusted JSON into conditions, or say what's wrong. Node ids are opaque strings;
 * node and edge types must be ones NEAT's schema has (formal-proofs.md section 6).
 */
export function parseConditions(raw: unknown): StatedCondition[] {
  if (!Array.isArray(raw)) throw new Error('conditions must be a JSON array')
  // An empty list states nothing, and would pass vacuously.
  if (raw.length === 0) throw new Error('no conditions stated; list at least one')
  const str = (v: unknown, what: string): string => {
    if (typeof v !== 'string' || v.length === 0) throw new Error(`${what} must be a non-empty string`)
    return v
  }
  const opt = (v: unknown, what: string): string | undefined => (v === undefined ? undefined : str(v, what))
  // A type the schema doesn't have would hold or fail vacuously, so it is malformed.
  const edgeTypeOf = (v: string, what: string): string => {
    if (!EDGE_TYPES.has(v)) throw new Error(`${what}: ${v} is not an edge type`)
    return v
  }
  const nodeTypeOf = (v: string, what: string): string => {
    if (!NODE_TYPES.has(v)) throw new Error(`${what}: ${v} is not a node type`)
    return v
  }
  return raw.map((c, i): StatedCondition => {
    const o = (c ?? {}) as Record<string, unknown>
    switch (o.kind) {
      case 'no-path': {
        const types = o.edgeTypes
        if (types !== undefined && (!Array.isArray(types) || types.some((x) => typeof x !== 'string' || !x))) {
          throw new Error(`condition ${i}: edgeTypes must be an array of edge types`)
        }
        for (const ty of (types as string[] | undefined) ?? []) edgeTypeOf(ty, `condition ${i}: edgeTypes`)
        return { kind: 'no-path', from: str(o.from, `condition ${i}: from`), to: str(o.to, `condition ${i}: to`), ...(types ? { edgeTypes: types as string[] } : {}) }
      }
      case 'no-new-edge': {
        const from = opt(o.from, `condition ${i}: from`)
        const to = opt(o.to, `condition ${i}: to`)
        const edgeType = opt(o.edgeType, `condition ${i}: edgeType`)
        if (edgeType) edgeTypeOf(edgeType, `condition ${i}: edgeType`)
        return { kind: 'no-new-edge', ...(from ? { from } : {}), ...(to ? { to } : {}), ...(edgeType ? { edgeType } : {}) }
      }
      case 'keeps-edge':
        return { kind: 'keeps-edge', from: str(o.from, `condition ${i}: from`), to: str(o.to, `condition ${i}: to`), edgeType: edgeTypeOf(str(o.edgeType, `condition ${i}: edgeType`), `condition ${i}: edgeType`) }
      case 'no-new-node-of-type':
        return { kind: 'no-new-node-of-type', nodeType: nodeTypeOf(str(o.nodeType, `condition ${i}: nodeType`), `condition ${i}: nodeType`) }
      default:
        throw new Error(`condition ${i}: kind must be one of ${STATED_CONDITION_KINDS.join(', ')}`)
    }
  })
}

/** Words an agent's proof may not use. Lean's axiom check catches these anyway; this fails faster and plainer. */
const FORBIDDEN_IN_AGENT_PROOF = /\b(sorry|admit|axiom|native_decide|implemented_by|extern|unsafe|opaque|ofReduceBool|ofReduceNat)\b|@\[|#eval|#exit|import|end\s|namespace|set_option|macro|syntax|elab/

/** An edge of a witness, with where its evidence is when it has one. */
export interface WitnessEdge {
  from: string
  to: string
  edgeType: string
  file?: string
  line?: number
}

/** What shows a stated condition false, read from the head graph and confirmed by Lean's kernel. */
export type ConditionWitness =
  | { kind: 'path'; edges: WitnessEdge[] }
  | { kind: 'missing-edge'; edge: WitnessEdge; inBase: boolean }
  | { kind: 'new-edges'; edges: WitnessEdge[]; more: number }
  | { kind: 'new-nodes'; nodes: Array<{ id: string; file?: string }>; more: number }

/** At most this many new edges or nodes are listed in a witness; the rest are counted. */
export const WITNESS_LIMIT = 20

/** What to change for a refuted condition (formal-proofs.md section 6). */
export function conditionFix(c: StatedCondition, w: ConditionWitness): string {
  switch (c.kind) {
    case 'no-path':
      return 'Break the path by removing or rerouting one of these calls.'
    case 'keeps-edge':
      return w.kind === 'missing-edge' && !w.inBase
        ? 'Base had no such edge either; check the ids and the edge type.'
        : 'Restore this call, which the change removed.'
    case 'no-new-edge':
      return 'Remove these calls, or narrow the pattern if they are intended.'
    case 'no-new-node-of-type':
      return 'Remove these, or drop the condition if adding them is intended.'
  }
}

export interface ConditionOutcome {
  condition: StatedCondition
  statement: string
  status: ProofStatus
  /** `neat` when NEAT's automation proved it, `agent` when the agent's proof did. */
  provenBy?: 'neat' | 'agent'
  detail: string
  /** For a refuted condition: what shows it false. */
  witness?: ConditionWitness
  /** For a refuted condition: what to change. */
  fix?: string
}

export interface ConditionsProofResult extends ProofResult {
  property: 'stated-conditions'
  conditions: ConditionOutcome[]
}

const Q = { isPath: 'NeatProofs.Graph.isPath', mem: 'NeatProofs.Graph.mem', plain: 'NeatProofs.Conditions.plain', sameEdge: 'NeatProofs.Conditions.sameEdge', Pattern: 'NeatProofs.Conditions.Pattern', holds: 'NeatProofs.Conditions.holds', maskOf: 'NeatProofs.Policy.maskOf' }

/**
 * Give each refuted condition its witness from the head graph, and have a second kernel
 * run confirm every claim the witness makes. A witness Lean doesn't confirm, or one NEAT
 * can't build, leaves the condition unproven (formal-proofs.md section 6).
 */
async function attachWitnesses(
  t: Tables,
  input: { base: NeatGraph; head: NeatGraph },
  data: string,
  headEdges: EncodedEdge[],
  outcomes: ConditionOutcome[],
  opts: ProveOptions,
): Promise<void> {
  if (!outcomes.some((o) => o.status === 'refuted')) return
  // Where each head edge's evidence is, preferring one that names a file.
  const loci = new Map<string, { file?: string; line?: number }>()
  input.head.forEachEdge((_id, attrs, source, target) => {
    const e = attrs as GraphEdge
    const key = `${source}\u0000${target}\u0000${e.type}`
    if (loci.get(key)?.file) return
    const file = e.evidence?.file
    const line = e.evidence?.line
    loci.set(key, { ...(file ? { file } : {}), ...(typeof line === 'number' ? { line } : {}) })
  })
  const wEdge = (s: number, d: number, k: number): WitnessEdge => {
    const from = t.nodes.names[s]!
    const to = t.nodes.names[d]!
    const edgeType = t.kinds.names[k]!
    return { from, to, edgeType, ...(loci.get(`${from}\u0000${to}\u0000${edgeType}`) ?? {}) }
  }
  const baseEdges = edgesOf(t, input.base)
  const inBase = (s: number, d: number, k: number) => baseEdges.some((e) => e.src === s && e.dst === d && e.kind === k)
  const opt = (v: number | undefined) => (v === undefined ? 'none' : `(some ${v})`)

  let source = data
  const pending = new Map<number, { witness: ConditionWitness; names: string[] }>()
  outcomes.forEach((o, i) => {
    if (o.status !== 'refuted') return
    const c = o.condition
    const names: string[] = []
    const claim = (statement: string) => {
      const name = `w${i}_${names.length}`
      names.push(name)
      source += theoremLine(name, statement)
    }
    switch (c.kind) {
      case 'no-path': {
        const kinds = (c.edgeTypes ?? ['CALLS']).map((k) => t.kinds.of(k))
        const from = t.nodes.of(c.from)
        const to = t.nodes.of(c.to)
        // Breadth-first, so the path is a shortest one.
        const parent = bfs(headEdges.filter((e) => kinds.includes(e.kind)), from)
        if (!parent.has(to)) return
        const path = pathTo(parent, to)
        claim(`${Q.isPath} (${Q.plain} head) (fun k => [${kinds.join(', ')}].contains k) ${from} ${to} [${path.map((e) => `⟨${e.src}, ${e.dst}, ${e.kind}⟩`).join(', ')}] = true`)
        pending.set(i, { witness: { kind: 'path', edges: path.map((e) => wEdge(e.src, e.dst, e.kind)) }, names })
        return
      }
      case 'keeps-edge': {
        const [s, d, k] = [t.nodes.of(c.from), t.nodes.of(c.to), t.kinds.of(c.edgeType)]
        claim(`${Q.holds} base head (.keepsEdge ${s} ${d} ${k}) = false`)
        const was = inBase(s, d, k)
        claim(`(base.edges.any fun e => e.src == ${s} && e.dst == ${d} && e.kind == ${k}) = ${was}`)
        pending.set(i, { witness: { kind: 'missing-edge', edge: { from: c.from, to: c.to, edgeType: c.edgeType }, inBase: was }, names })
        return
      }
      case 'no-new-edge': {
        const p = {
          src: c.from === undefined ? undefined : t.nodes.of(c.from),
          dst: c.to === undefined ? undefined : t.nodes.of(c.to),
          kind: c.edgeType === undefined ? undefined : t.kinds.of(c.edgeType),
        }
        const seen = new Set<string>()
        const fresh = headEdges.filter((e) => {
          const key = `${e.src} ${e.dst} ${e.kind}`
          if (seen.has(key)) return false
          seen.add(key)
          return (p.src === undefined || p.src === e.src) && (p.dst === undefined || p.dst === e.dst) && (p.kind === undefined || p.kind === e.kind) && !inBase(e.src, e.dst, e.kind)
        })
        if (fresh.length === 0) return
        const shown = fresh.slice(0, WITNESS_LIMIT)
        for (const e of shown) {
          const pe = `⟨${e.src}, ${e.dst}, ${e.kind}, 0⟩`
          claim(`(head.edges.any (${Q.sameEdge} ${pe}) && (⟨${opt(p.src)}, ${opt(p.dst)}, ${opt(p.kind)}⟩ : ${Q.Pattern}).matches ${pe} && !(base.edges.any (${Q.sameEdge} ${pe}))) = true`)
        }
        pending.set(i, { witness: { kind: 'new-edges', edges: shown.map((e) => wEdge(e.src, e.dst, e.kind)), more: fresh.length - shown.length }, names })
        return
      }
      case 'no-new-node-of-type': {
        const ty = t.types.of(c.nodeType)
        const fresh: string[] = []
        input.head.forEachNode((id, attrs) => {
          if ((attrs as { type?: string }).type !== c.nodeType) return
          const b = input.base.hasNode(id) ? (input.base.getNodeAttributes(id) as { type?: string }) : null
          if (b?.type !== c.nodeType) fresh.push(id)
        })
        if (fresh.length === 0) return
        const shown = fresh.slice(0, WITNESS_LIMIT)
        for (const id of shown) {
          const n = t.nodes.of(id)
          claim(`(${Q.mem} (${Q.maskOf} head.types ${ty}) ${n} && !${Q.mem} (${Q.maskOf} base.types ${ty}) ${n}) = true`)
        }
        const fileOf = (id: string) => {
          const f = (input.head.getNodeAttributes(id) as { file?: unknown }).file
          return typeof f === 'string' ? { file: f } : {}
        }
        pending.set(i, { witness: { kind: 'new-nodes', nodes: shown.map((id) => ({ id, ...fileOf(id) })), more: fresh.length - shown.length }, names })
        return
      }
    }
  })

  const confirm = pending.size > 0 ? await runLean(source, opts) : null
  outcomes.forEach((o, i) => {
    if (o.status !== 'refuted') return
    const w = pending.get(i)
    const confirmed = w && confirm && !('unavailable' in confirm) && w.names.every((n) => theoremProven(confirm, n))
    if (w && confirmed) {
      o.witness = w.witness
      o.fix = conditionFix(o.condition, w.witness)
      return
    }
    const why = !w
      ? 'NEAT found it false but could not build a witness'
      : confirm && 'unavailable' in confirm
        ? unprovenReason(confirm)
        : 'Lean showed it false but did not confirm the witness'
    o.status = 'unproven'
    o.detail = `unproven: ${describeCondition(o.condition)} (${why})`
  })
}

export async function proveStatedConditions(
  input: {
    base: NeatGraph
    head: NeatGraph
    conditions: StatedCondition[]
    /** Lean proof terms the agent supplies, by condition index, used only where NEAT's own proof fails. */
    agentProofs?: Record<number, string>
  },
  opts: ProveOptions = {},
): Promise<ConditionsProofResult> {
  const t = newTables()
  internNodes(t, [input.base, input.head])
  for (const c of input.conditions) {
    if (c.kind === 'no-path' || c.kind === 'keeps-edge') {
      t.nodes.of(c.from)
      t.nodes.of(c.to)
    }
  }
  // A node id in neither graph would make a condition hold or fail vacuously (a mistyped
  // no-path target holds), so such a condition is unproven and says which field to fix.
  const unknownRef = input.conditions.map((c, i): string | null => {
    const refs: Array<[string, string | undefined]> = c.kind === 'no-new-node-of-type' ? [] : [['from', c.from], ['to', c.to]]
    for (const [field, id] of refs) {
      if (id !== undefined && !input.head.hasNode(id) && !input.base.hasNode(id)) return `condition ${i}: ${field} ${id} is in neither base nor head`
    }
    return null
  })
  const base = leanGraph(t, input.base)
  const head = leanGraph(t, input.head)
  const headEdges = edgesOf(t, input.head)

  const opt = (v: number | undefined) => (v === undefined ? 'none' : `(some ${v})`)
  const literals = input.conditions.map((c) => {
    switch (c.kind) {
      case 'no-path': {
        const kinds = (c.edgeTypes ?? ['CALLS']).map((k) => t.kinds.of(k))
        const from = t.nodes.of(c.from)
        const reached = bfs(headEdges.filter((e) => kinds.includes(e.kind)), from)
        return `.noPath ${from} ${t.nodes.of(c.to)} [${kinds.join(', ')}] ${maskOf(reached.keys())}`
      }
      case 'no-new-edge':
        return `.noNewEdge ⟨${opt(c.from === undefined ? undefined : t.nodes.of(c.from))}, ${opt(c.to === undefined ? undefined : t.nodes.of(c.to))}, ${opt(c.edgeType === undefined ? undefined : t.kinds.of(c.edgeType))}⟩`
      case 'keeps-edge':
        return `.keepsEdge ${t.nodes.of(c.from)} ${t.nodes.of(c.to)} ${t.kinds.of(c.edgeType)}`
      case 'no-new-node-of-type':
        return `.noNewNodeOfType ${t.types.of(c.nodeType)}`
    }
  })
  const data = `${LEAN_PRELUDE}open NeatProofs.Policy NeatProofs.Conditions\n\ndef base : G where${base}\n\ndef head : G where${head}\n\n`
  const statement = (i: number) => `holds base head (${literals[i]}) = true`

  let source = data
  literals.forEach((_, i) => {
    source += `#eval IO.println s!"NEAT-HOLDS ${i} {holds base head (${literals[i]})}"\n`
    source += theoremLine(`c${i}`, statement(i), opts.automation)
  })
  const check = await runLean(source, opts)
  const outcomes: ConditionOutcome[] = input.conditions.map((condition, i) => {
    const bad = unknownRef[i]
    if (bad) return { condition, statement: statement(i), status: 'unproven', detail: `unproven: ${bad}` }
    if (!('unavailable' in check) && theoremProven(check, `c${i}`)) {
      return { condition, statement: statement(i), status: 'proven', provenBy: 'neat', detail: `${PROOF_SCOPE}: ${describeCondition(condition)}` }
    }
    const holds = 'unavailable' in check ? undefined : new RegExp(`^NEAT-HOLDS ${i} (true|false)$`, 'm').exec(check.output)?.[1]
    if (holds === 'false') {
      return { condition, statement: statement(i), status: 'refuted', detail: `refuted over NEAT's graph: ${describeCondition(condition)}` }
    }
    return { condition, statement: statement(i), status: 'unproven', detail: `unproven: ${describeCondition(condition)} (${unprovenReason(check)})` }
  })

  await attachWitnesses(t, input, data, headEdges, outcomes, opts)

  // NEAT's automation first; then the agent's own proof, for what's still unproven.
  let agentSource: string | undefined
  const tries = outcomes.flatMap((o, i) => (o.status === 'unproven' && !unknownRef[i] && input.agentProofs?.[i] !== undefined ? [i] : []))
  if (tries.length > 0) {
    agentSource = data
    for (const i of tries) {
      const proof = input.agentProofs![i]!
      if (FORBIDDEN_IN_AGENT_PROOF.test(proof)) {
        outcomes[i]!.detail = `unproven: ${describeCondition(outcomes[i]!.condition)} (the agent's proof uses a construct NEAT does not accept)`
        continue
      }
      agentSource += theoremLine(`a${i}`, statement(i), `(${proof})`)
    }
    const agent = await runLean(agentSource, opts)
    for (const i of tries) {
      if (!('unavailable' in agent) && theoremProven(agent, `a${i}`)) {
        outcomes[i] = { ...outcomes[i]!, status: 'proven', provenBy: 'agent', detail: `${PROOF_SCOPE} (agent's proof, checked by Lean): ${describeCondition(outcomes[i]!.condition)}` }
      }
    }
  }

  const proven = outcomes.filter((o) => o.status === 'proven').length
  const status: ProofStatus = outcomes.some((o) => o.status === 'refuted')
    ? 'refuted'
    : proven === outcomes.length
      ? 'proven'
      : 'unproven'
  const claim =
    status === 'proven'
      ? `${PROOF_SCOPE}: all ${outcomes.length} stated condition(s) hold`
      : `${status}: ${proven} of ${outcomes.length} stated condition(s) proven over NEAT's graph`
  const full = agentSource ? `${source}\n-- agent proofs\n${agentSource}` : source
  return {
    ...(finish({ property: 'stated-conditions', status, claim, detail: outcomes.map((o) => o.detail).join('; ') }, full, opts, check) as ConditionsProofResult),
    conditions: outcomes,
  }
}

