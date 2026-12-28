import { createHash } from 'node:crypto'
import type { GraphEdge, Policy, PolicyRule } from '@neat.is/types'
import { EdgeType, NodeType, policyNodeType } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { resolveOnViolation } from '../policy.js'
import { edgesOf, internNodes, leanGraph, LEAN_PRELUDE, maskOf, newTables, type EncodedEdge, type Tables } from './encode.js'
import {
  describeOpenApiWitness,
  isOpenApiPolicy,
  openApiClaim,
  openApiFix,
  openApiPlan,
  openApiSubject,
  sandboxHolds,
  unheldChecks,
  type GateSpecs,
  type SandboxHolds,
  type OpenApiWitness,
} from './openapi-encode.js'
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
  /** `block` `openapi` policies whose `violated` the run's sandbox holds: its condition decides that check, not the proof. */
  sandbox: Policy[]
  /** `block` policies nothing holds: the result is unproven and the gate fails closed. */
  failClosed: Policy[]
  /** Every other unencoded policy: listed, and doesn't change the result. */
  outside: Policy[]
}

export function holdingOf(policies: readonly Policy[], sandbox: SandboxHolds = {}): PolicyHolding {
  const holding: PolicyHolding = { heuristic: [], sandbox: [], failClosed: [], outside: [] }
  for (const p of policies) {
    // Standing conditions are proved alongside the encoded rules (section 7), and so are the
    // `unimplemented` and `undeclared` checks of an `openapi` rule. An `openapi` rule with a
    // check nothing holds (`violated`, without the sandbox) is held on the rest and sorted
    // here for that one. With the sandbox `openapi` check in the run it holds `violated`.
    if (isEncodable(p.rule) || isStandingCondition(p)) continue
    if (isOpenApiPolicy(p) && resolveOnViolation(p) === 'block' && sandboxHolds(p.rule, sandbox)) holding.sandbox.push(p)
    if (isOpenApiPolicy(p) && unheldChecks(p.rule, sandbox).length === 0) continue
    if (resolveOnViolation(p) !== 'block') holding.outside.push(p)
    else if (HEURISTIC_RULE_TYPES.has(p.rule.type)) holding.heuristic.push(p)
    else holding.failClosed.push(p)
  }
  return holding
}

const label = (p: Policy, sandbox: SandboxHolds = {}): string =>
  isOpenApiPolicy(p) ? `${p.id} (openapi: ${unheldChecks(p.rule, sandbox).join(', ')})` : `${p.id} (${p.rule.type})`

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
  /** The violating node, or the violating edge as [source, target]. For a `condition` rule, the witness's path, edge or first node. */
  path: string[]
  edgeType?: string
  provenance?: string
  /** For a `condition` rule: the witness section 6 gives the condition, confirmed by the kernel, and what to change. */
  witness?: ConditionWitness
  /** For an `openapi` rule: the operation (`unimplemented`) or route (`undeclared`) Lean named, confirmed by the kernel. */
  openapi?: OpenApiWitness
  fix?: string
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
  /** `block` `openapi` policies whose `violated` the run's sandbox `openapi` check holds; the proof says nothing about that check. */
  sandbox: string[]
  /** `block` policies nothing can hold. Any here makes the result unproven. */
  failClosed: string[]
  counterexamples?: PolicyCounterexample[]
}

export async function proveNoNewPolicyViolation(
  input: {
    base: NeatGraph
    head: NeatGraph
    policies: Policy[]
    /** The specs each checkout read for the `openapi` rules. Without them no `openapi` check is encoded. */
    specs?: GateSpecs
    /** What the run's sandbox holds: with the `openapi` check in the run, every rule's `violated`. */
    sandbox?: SandboxHolds
  },
  opts: ProveOptions = {},
): Promise<PolicyProofResult> {
  const encodable = input.policies.filter((p) => isEncodable(p.rule))
  const standing = input.policies.filter(isStandingCondition)
  const spec = openApiPlan(input)
  // A rule this run can't encode at all is sorted once, by why; one held but for `violated` by holdingOf.
  const unencoded = new Set<Policy>(spec.unencoded.map((u) => u.policy))
  const holds = input.sandbox ?? {}
  const holding = holdingOf(input.policies.filter((p) => !unencoded.has(p)), holds)
  const outside = holding.outside.map((p) => label(p, holds))
  const failClosed = holding.failClosed.map((p) => label(p, holds))
  const sandbox = holding.sandbox.map((p) => `${p.id} (openapi: violated)`)
  for (const u of spec.unencoded) (resolveOnViolation(u.policy) === 'block' ? failClosed : outside).push(`${u.policy.id} (openapi: ${u.why})`)
  const heuristic = holding.heuristic.map((p) => label(p, holds))
  const t = newTables()
  internNodes(t, [input.base, input.head])
  const rules = encodable.map((p) => ruleLiteral(t, p.rule as Encodable))
  const fields = [...new Set(encodable.flatMap((p) => (p.rule.type === 'ownership' ? [p.rule.field ?? 'owner'] : [])))]
  const kinds = new Set(encodable.flatMap((p) => {
    const r = p.rule as Encodable
    return r.type === 'ownership' ? [] : [r.edgeType as string]
  }))
  const standingKinds = conditionEdgeTypes(standing.map((p) => p.rule.condition))
  for (const k of standingKinds ?? []) kinds.add(k)
  const encOpts = { ...(standingKinds === null ? {} : { edgeTypes: kinds }), fields }
  const base = leanGraph(t, input.base, encOpts)
  const head = leanGraph(t, input.head, encOpts)
  const bound = t.nodes.size

  const data =
    `${LEAN_PRELUDE}open NeatProofs.Policy\n\ndef base : G where${base}\n\ndef head : G where${head}\n\n` +
    `def rules : List Rule := [${rules.join(', ')}]\n\n` +
    spec.source
  const conditions = standingPlan(t, input, standing)
  const specSource = spec.rules.length
    ? `#eval do\n  for l in NeatProofs.OpenApi.newDivergences specRules do\n    IO.println s!"NEAT-SX {l}"\n\n` +
      theoremLine('okspec', 'NeatProofs.OpenApi.checkAll specRules = true')
    : ''
  const source =
    data +
    `#eval do\n  for v in newViolations base head ${bound} rules do\n    IO.println s!"NEAT-CX {v.render}"\n\n` +
    theoremLine('ok', `check base head ${bound} rules = true`) +
    specSource +
    conditions.source
  const heldIds = [...encodable, ...standing, ...spec.rules].map((p) => p.id)
  const scope = `${heldIds.length} encoded polic${heldIds.length === 1 ? 'y' : 'ies'}`
  const check = await runLean(source, opts)
  const result = (status: ProofStatus, claim: string, detail: string, src = source, ran: LeanCheck | { unavailable: string } = check): PolicyProofResult => ({
    ...(finish({ property: 'no-new-policy-violation', status, claim, detail }, src, opts, ran) as PolicyProofResult),
    outside,
    // Standing conditions are held by the same proof, so a status read covers them too.
    encoded: heldIds,
    heuristic,
    sandbox,
    failClosed,
  })
  const held = 'unavailable' in check ? [] : conditions.read(check)
  const specProven = spec.rules.length === 0 || (!('unavailable' in check) && theoremProven(check, 'okspec'))
  if (!('unavailable' in check) && theoremProven(check, 'ok') && specProven && held.every((h) => h.status === 'held')) {
    // A block policy nothing holds fails closed, whatever Lean proved about the rest.
    if (failClosed.length > 0) {
      const n = failClosed.length
      return result('unproven', `unproven: ${n} block polic${n === 1 ? 'y' : 'ies'} Lean can't encode, so the gate fails closed`, `block, not encoded: ${failClosed.join(', ')}`)
    }
    const notes = [
      ...spec.notes,
      ...(heuristic.length ? [`held heuristically, not proven: ${heuristic.join(', ')}`] : []),
      ...(sandbox.length ? [`held by the sandbox openapi check, not proven: ${sandbox.join(', ')}`] : []),
      ...(outside.length ? [`not encoded: ${outside.join(', ')}`] : []),
    ]
    return result('proven', `${PROOF_SCOPE}: the change creates no new violation of ${scope}`, notes.length ? notes.join('; ') : 'every policy encoded')
  }
  if ('unavailable' in check) return result('unproven', `unproven: no new violation of ${scope}`, unprovenReason(check))

  // The check failed. Read Lean's own counterexamples, then have the kernel confirm each.
  const okProven = theoremProven(check, 'ok')
  const lines = okProven ? [] : [...check.output.matchAll(/^NEAT-CX (node|edge) (\d+(?: \d+)*)$/gm)]
  const specLines = specProven ? [] : [...check.output.matchAll(/^NEAT-SX (unimplemented|undeclared) (\d+) (\d+)$/gm)]
  const refutedConditions = held.flatMap((h, i) => (h.status === 'refuted' ? [i] : []))
  if (lines.length === 0 && specLines.length === 0 && refutedConditions.length === 0) {
    const why = okProven && specProven ? held.flatMap((h, i) => (h.status === 'unproven' ? [`${standing[i]!.id}: ${h.why}`] : [])).join('; ') : unprovenReason(check)
    return result('unproven', `unproven: no new violation of ${scope}`, why)
  }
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
  const confirmNames = cxs.map((_, i) => `cx${i}`)
  // A new `unimplemented` or `undeclared` divergence: the operation or route, and the kernel's word for it.
  for (const [i, m] of specLines.slice(0, 50).entries()) {
    const check = m[1] as 'unimplemented' | 'undeclared'
    const r = Number(m[2])
    const key = Number(m[3])
    const w = spec.witness(r, check, key)
    if (!w) return result('unproven', `unproven: no new violation of ${scope}`, `${spec.rules[r]?.id ?? 'an openapi rule'}: Lean named a divergence NEAT could not map back`)
    const claim = openApiClaim(r, check, key)
    confirm += theoremLine(`sx${i}`, claim.statement, claim.proof)
    confirmNames.push(`sx${i}`)
    cxs.push({ policyId: spec.rules[r]!.id, ruleType: 'openapi', path: [openApiSubject(w)], openapi: w, fix: openApiFix(w) })
  }
  // A standing condition base met and head doesn't: its head witness, and base meeting it.
  for (const i of refutedConditions) {
    const w = conditions.refutation(i)
    if (!w) return result('unproven', `unproven: no new violation of ${scope}`, `${standing[i]!.id}: NEAT found the condition false but could not build a witness`)
    w.claims.forEach((claim, j) => {
      confirm += theoremLine(`pcx${i}_${j}`, claim)
      confirmNames.push(`pcx${i}_${j}`)
    })
    cxs.push(standingCounterexample(standing[i]!, w.witness))
  }
  const confirmed = await runLean(confirm, opts)
  if ('unavailable' in confirmed || !confirmNames.every((n) => theoremProven(confirmed, n))) {
    return 'unavailable' in confirmed
      ? result('unproven', `unproven: no new violation of ${scope}`, unprovenReason(confirmed), source, confirmed)
      : result('unproven', `unproven: no new violation of ${scope}`, 'Lean found violations but did not confirm them')
  }
  return {
    ...result(
      'refuted',
      `refuted over NEAT's graph: the change creates ${lines.length + specLines.length + refutedConditions.length} new policy violation(s)`,
      cxs.map((c) => `${c.policyId}: ${c.openapi ? describeOpenApiWitness(c.openapi) : c.path.join(' -> ')}`).join('; '),
      confirm,
    ),
    counterexamples: cxs,
  }
}

// ── standing conditions (ADR-297 decision 7, formal-proofs.md section 7) ─────

type StandingPolicy = Policy & { rule: Extract<PolicyRule, { type: 'condition' }> }

function isStandingCondition(p: Policy): p is StandingPolicy {
  return p.rule.type === 'condition'
}

/** The edge types the conditions read, or null when one reads every type (a no-new-edge with no edgeType). */
function conditionEdgeTypes(cs: StatedCondition[]): Set<string> | null {
  const out = new Set<string>()
  for (const c of cs) {
    if (c.kind === 'no-path' || c.kind === 'no-path-avoiding') for (const k of c.edgeTypes ?? ['CALLS']) out.add(k)
    else if (c.kind === 'keeps-edge') out.add(c.edgeType)
    else if (c.kind === 'no-new-edge') {
      if (c.edgeType === undefined) return null
      out.add(c.edgeType)
    }
  }
  return out
}

type StandingOutcome = { status: 'held' } | { status: 'refuted' } | { status: 'unproven'; why: string }

/**
 * The Lean for each standing condition at the gate, and how to read Lean's answer. A
 * condition fails when base meets it and head doesn't, and for no-new-edge and
 * no-new-node-of-type, whose meaning already relates base and head, the condition itself.
 * Conditions.lean's `holds` decides both sides. A condition is held when the kernel proves
 * head meets it, or confirms the witness that base already failed it. It is refuted when
 * Lean decides head fails it and base meets it, and the refutation is confirmed with
 * section 6's witness, read from head, beside the kernel's proof that base meets it.
 */
function standingPlan(t: Tables, input: { base: NeatGraph; head: NeatGraph }, policies: StandingPolicy[]) {
  if (policies.length === 0) return { source: '', read: (): StandingOutcome[] => [], refutation: (): BuiltWitness | null => null }
  const build = witnessBuilder(t, input)
  const edges = { base: edgesOf(t, input.base), head: edgesOf(t, input.head) }
  const plan = policies.map((p) => {
    const c = p.rule.condition as StatedCondition
    const unknown = unknownRefOf(c, input.base, input.head)
    if (unknown) return { c, unknown }
    const head = conditionLiteral(t, c, edges.head)
    const base = isStateCondition(c) ? conditionLiteral(t, c, edges.base) : undefined
    return { c, head, base, baseWitness: base ? build(c, 'base') : null }
  })
  let source = ''
  plan.forEach((s, i) => {
    if (s.unknown !== undefined) return
    const baseMeets = s.base ? `{${Q.holds} base base (${s.base})}` : 'true'
    source += `#eval IO.println s!"NEAT-PC ${i} {${Q.holds} base head (${s.head})} ${baseMeets}"\n`
    source += theoremLine(`pc${i}`, `${Q.holds} base head (${s.head}) = true`)
    s.baseWitness?.claims.forEach((claim, j) => (source += theoremLine(`pb${i}_${j}`, claim)))
  })
  return {
    source,
    read(check: LeanCheck): StandingOutcome[] {
      return plan.map((s, i): StandingOutcome => {
        if (s.unknown !== undefined) return { status: 'unproven', why: s.unknown }
        if (theoremProven(check, `pc${i}`)) return { status: 'held' }
        const pb = s.baseWitness?.claims.map((_, j) => `pb${i}_${j}`) ?? []
        if (pb.length > 0 && pb.every((n) => theoremProven(check, n))) return { status: 'held' }
        const m = new RegExp(`^NEAT-PC ${i} (true|false) (true|false)$`, 'm').exec(check.output)
        if (m?.[1] === 'false' && m[2] === 'true') return { status: 'refuted' }
        return { status: 'unproven', why: unprovenReason(check) }
      })
    },
    refutation(i: number): BuiltWitness | null {
      const s = plan[i]!
      if (s.unknown !== undefined) return null
      const w = build(s.c, 'head')
      if (!w) return null
      return s.base ? { witness: w.witness, claims: [...w.claims, `${Q.holds} base base (${s.base}) = true`] } : w
    },
  }
}

function standingCounterexample(p: StandingPolicy, witness: ConditionWitness): PolicyCounterexample {
  const c = p.rule.condition as StatedCondition
  const at = (() => {
    switch (witness.kind) {
      case 'path':
        return { path: [witness.edges[0]?.from ?? (c as { from: string }).from, ...witness.edges.map((e) => e.to)] }
      case 'missing-edge':
        return { path: [witness.edge.from, witness.edge.to], edgeType: witness.edge.edgeType }
      case 'new-edges':
        return { path: [witness.edges[0]!.from, witness.edges[0]!.to], edgeType: witness.edges[0]!.edgeType }
      case 'new-nodes':
        return { path: [witness.nodes[0]!.id] }
    }
  })()
  return { policyId: p.id, ruleType: p.rule.type, ...at, witness, fix: conditionFix(c, witness) }
}

// ── conditions the agent states ─────────────────────────────────────────────

export type StatedCondition =
  | { kind: 'no-path'; from: string; to: string; edgeTypes?: string[] }
  | { kind: 'no-new-edge'; from?: string; to?: string; edgeType?: string }
  | { kind: 'keeps-edge'; from: string; to: string; edgeType: string }
  | { kind: 'no-new-node-of-type'; nodeType: string }
  | { kind: 'no-path-avoiding'; from: string; to: string; through: string[]; edgeTypes?: string[] }

export const STATED_CONDITION_KINDS = ['no-path', 'no-new-edge', 'keeps-edge', 'no-new-node-of-type', 'no-path-avoiding'] as const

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
    case 'no-path-avoiding':
      return `every ${(c.edgeTypes ?? ['CALLS']).join('|')} path from ${c.from} to ${c.to} visits one of ${c.through.join(', ')}`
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
  const edgeTypesOf = (types: unknown, i: number): string[] | undefined => {
    if (types !== undefined && (!Array.isArray(types) || types.some((x) => typeof x !== 'string' || !x))) {
      throw new Error(`condition ${i}: edgeTypes must be an array of edge types`)
    }
    for (const ty of (types as string[] | undefined) ?? []) edgeTypeOf(ty, `condition ${i}: edgeTypes`)
    return types as string[] | undefined
  }
  return raw.map((c, i): StatedCondition => {
    const o = (c ?? {}) as Record<string, unknown>
    switch (o.kind) {
      case 'no-path': {
        const types = edgeTypesOf(o.edgeTypes, i)
        return { kind: 'no-path', from: str(o.from, `condition ${i}: from`), to: str(o.to, `condition ${i}: to`), ...(types ? { edgeTypes: types } : {}) }
      }
      case 'no-path-avoiding': {
        const types = edgeTypesOf(o.edgeTypes, i)
        const through = o.through
        if (!Array.isArray(through) || through.length === 0) throw new Error(`condition ${i}: through must be a non-empty array of node ids`)
        const ids = through.map((id, k) => str(id, `condition ${i}: through.${k}`))
        return { kind: 'no-path-avoiding', from: str(o.from, `condition ${i}: from`), to: str(o.to, `condition ${i}: to`), through: ids, ...(types ? { edgeTypes: types } : {}) }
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
    case 'no-path-avoiding':
      return 'Route this path through one of the named nodes, or remove a call on it.'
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

const Q = { isPath: 'NeatProofs.Graph.isPath', mem: 'NeatProofs.Graph.mem', plain: 'NeatProofs.Conditions.plain', avoiding: 'NeatProofs.Conditions.avoiding', sameEdge: 'NeatProofs.Conditions.sameEdge', Pattern: 'NeatProofs.Conditions.Pattern', holds: 'NeatProofs.Conditions.holds', maskOf: 'NeatProofs.Policy.maskOf' }

/** The kinds whose meaning is about one graph, which the daemon decides and a standing condition compares across base and head. */
function isStateCondition(c: StatedCondition): c is Extract<StatedCondition, { kind: 'no-path' | 'no-path-avoiding' | 'keeps-edge' }> {
  return c.kind === 'no-path' || c.kind === 'no-path-avoiding' || c.kind === 'keeps-edge'
}

/**
 * A condition as a Lean `Cond`. A path condition's closed-set certificate is computed over
 * `edges`, the encoded edges of the graph it is decided on (head, or base for a standing
 * condition at the gate).
 */
function conditionLiteral(t: Tables, c: StatedCondition, edges: EncodedEdge[]): string {
  const opt = (v: number | undefined) => (v === undefined ? 'none' : `(some ${v})`)
  switch (c.kind) {
    case 'no-path': {
      const kinds = (c.edgeTypes ?? ['CALLS']).map((k) => t.kinds.of(k))
      const from = t.nodes.of(c.from)
      const reached = bfs(edges.filter((e) => kinds.includes(e.kind)), from)
      return `.noPath ${from} ${t.nodes.of(c.to)} [${kinds.join(', ')}] ${maskOf(reached.keys())}`
    }
    case 'no-path-avoiding': {
      const kinds = (c.edgeTypes ?? ['CALLS']).map((k) => t.kinds.of(k))
      const through = new Set(c.through.map((id) => t.nodes.of(id)))
      const from = t.nodes.of(c.from)
      // The closed set over the edges with neither end in `through`, as Lean's `avoiding` keeps.
      const reached = bfs(edges.filter((e) => kinds.includes(e.kind) && !through.has(e.src) && !through.has(e.dst)), from)
      return `.noPathAvoiding ${from} ${t.nodes.of(c.to)} [${kinds.join(', ')}] ${maskOf(through)} ${maskOf(reached.keys())}`
    }
    case 'no-new-edge':
      return `.noNewEdge ⟨${opt(c.from === undefined ? undefined : t.nodes.of(c.from))}, ${opt(c.to === undefined ? undefined : t.nodes.of(c.to))}, ${opt(c.edgeType === undefined ? undefined : t.kinds.of(c.edgeType))}⟩`
    case 'keeps-edge':
      return `.keepsEdge ${t.nodes.of(c.from)} ${t.nodes.of(c.to)} ${t.kinds.of(c.edgeType)}`
    case 'no-new-node-of-type':
      return `.noNewNodeOfType ${t.types.of(c.nodeType)}`
  }
}

/**
 * A node id the condition names that neither graph has, as `<field> <id>`, or null. Such a
 * condition would hold or fail vacuously (a mistyped no-path target holds), so it is
 * unproven and says which field to fix (formal-proofs.md section 6).
 */
function unknownRefOf(c: StatedCondition, base: NeatGraph, head: NeatGraph): string | null {
  const refs: Array<[string, string | undefined]> = c.kind === 'no-new-node-of-type' ? [] : [['from', c.from], ['to', c.to]]
  if (c.kind === 'no-path-avoiding') for (const id of c.through) refs.push(['through', id])
  for (const [field, id] of refs) {
    if (id !== undefined && !head.hasNode(id) && !base.hasNode(id)) return `${field} ${id} is in neither base nor head`
  }
  return null
}

/** What shows a condition false, and the Lean claims a kernel run must confirm before it is shown. */
interface BuiltWitness {
  witness: ConditionWitness
  claims: string[]
}

/**
 * The one witness builder for stated and standing conditions (formal-proofs.md sections 6
 * and 7). It reads the graph `on` names, head for what a change broke, or base for a state
 * condition base already failed, and writes each claim over the Lean definitions `base` and
 * `head`. Null when NEAT finds nothing that shows the condition false there.
 */
function witnessBuilder(t: Tables, input: { base: NeatGraph; head: NeatGraph }) {
  const encoded = { base: edgesOf(t, input.base), head: edgesOf(t, input.head) }
  // Where each edge's evidence is, preferring one that names a file.
  const lociOf = (g: NeatGraph) => {
    const loci = new Map<string, { file?: string; line?: number }>()
    g.forEachEdge((_id, attrs, source, target) => {
      const e = attrs as GraphEdge
      const key = `${source}\u0000${target}\u0000${e.type}`
      if (loci.get(key)?.file) return
      const file = e.evidence?.file
      const line = e.evidence?.line
      loci.set(key, { ...(file ? { file } : {}), ...(typeof line === 'number' ? { line } : {}) })
    })
    return loci
  }
  const loci: Partial<Record<'base' | 'head', ReturnType<typeof lociOf>>> = {}
  const wEdge = (on: 'base' | 'head', s: number, d: number, k: number): WitnessEdge => {
    const from = t.nodes.names[s]!
    const to = t.nodes.names[d]!
    const edgeType = t.kinds.names[k]!
    const at = (loci[on] ??= lociOf(input[on]))
    return { from, to, edgeType, ...(at.get(`${from}\u0000${to}\u0000${edgeType}`) ?? {}) }
  }
  const inBase = (s: number, d: number, k: number) => encoded.base.some((e) => e.src === s && e.dst === d && e.kind === k)
  const opt = (v: number | undefined) => (v === undefined ? 'none' : `(some ${v})`)
  const lit = (e: EncodedEdge) => `⟨${e.src}, ${e.dst}, ${e.kind}⟩`

  return (c: StatedCondition, on: 'base' | 'head'): BuiltWitness | null => {
    const edges = encoded[on]
    switch (c.kind) {
      case 'no-path': {
        const kinds = (c.edgeTypes ?? ['CALLS']).map((k) => t.kinds.of(k))
        const from = t.nodes.of(c.from)
        const to = t.nodes.of(c.to)
        // Breadth-first, so the path is a shortest one.
        const parent = bfs(edges.filter((e) => kinds.includes(e.kind)), from)
        if (!parent.has(to)) return null
        const path = pathTo(parent, to)
        return {
          witness: { kind: 'path', edges: path.map((e) => wEdge(on, e.src, e.dst, e.kind)) },
          claims: [`${Q.isPath} (${Q.plain} ${on}) (fun k => [${kinds.join(', ')}].contains k) ${from} ${to} [${path.map(lit).join(', ')}] = true`],
        }
      }
      case 'no-path-avoiding': {
        const kinds = (c.edgeTypes ?? ['CALLS']).map((k) => t.kinds.of(k))
        const through = new Set(c.through.map((id) => t.nodes.of(id)))
        const mask = maskOf(through)
        const from = t.nodes.of(c.from)
        const to = t.nodes.of(c.to)
        if (through.has(from) || through.has(to)) return null
        // A shortest path over the edges with neither end in `through`.
        const parent = bfs(edges.filter((e) => kinds.includes(e.kind) && !through.has(e.src) && !through.has(e.dst)), from)
        if (!parent.has(to)) return null
        const path = pathTo(parent, to)
        return {
          witness: { kind: 'path', edges: path.map((e) => wEdge(on, e.src, e.dst, e.kind)) },
          claims: [
            `(${Q.mem} ${mask} ${from} || ${Q.mem} ${mask} ${to}) = false`,
            `${Q.isPath} (${Q.avoiding} (${Q.plain} ${on}) ${mask}) (fun k => [${kinds.join(', ')}].contains k) ${from} ${to} [${path.map(lit).join(', ')}] = true`,
          ],
        }
      }
      case 'keeps-edge': {
        const [s, d, k] = [t.nodes.of(c.from), t.nodes.of(c.to), t.kinds.of(c.edgeType)]
        const edge = { from: c.from, to: c.to, edgeType: c.edgeType }
        if (on === 'base') {
          if (inBase(s, d, k)) return null
          return { witness: { kind: 'missing-edge', edge, inBase: false }, claims: [`${Q.holds} base base (.keepsEdge ${s} ${d} ${k}) = false`] }
        }
        if (edges.some((e) => e.src === s && e.dst === d && e.kind === k)) return null
        const was = inBase(s, d, k)
        return {
          witness: { kind: 'missing-edge', edge, inBase: was },
          claims: [
            `${Q.holds} base head (.keepsEdge ${s} ${d} ${k}) = false`,
            `(base.edges.any fun e => e.src == ${s} && e.dst == ${d} && e.kind == ${k}) = ${was}`,
          ],
        }
      }
      case 'no-new-edge': {
        // Relates base and head, so it is only ever shown false on head.
        if (on === 'base') return null
        const p = {
          src: c.from === undefined ? undefined : t.nodes.of(c.from),
          dst: c.to === undefined ? undefined : t.nodes.of(c.to),
          kind: c.edgeType === undefined ? undefined : t.kinds.of(c.edgeType),
        }
        const seen = new Set<string>()
        const fresh = edges.filter((e) => {
          const key = `${e.src} ${e.dst} ${e.kind}`
          if (seen.has(key)) return false
          seen.add(key)
          return (p.src === undefined || p.src === e.src) && (p.dst === undefined || p.dst === e.dst) && (p.kind === undefined || p.kind === e.kind) && !inBase(e.src, e.dst, e.kind)
        })
        if (fresh.length === 0) return null
        const shown = fresh.slice(0, WITNESS_LIMIT)
        return {
          witness: { kind: 'new-edges', edges: shown.map((e) => wEdge(on, e.src, e.dst, e.kind)), more: fresh.length - shown.length },
          claims: shown.map((e) => {
            const pe = `⟨${e.src}, ${e.dst}, ${e.kind}, 0⟩`
            return `(head.edges.any (${Q.sameEdge} ${pe}) && (⟨${opt(p.src)}, ${opt(p.dst)}, ${opt(p.kind)}⟩ : ${Q.Pattern}).matches ${pe} && !(base.edges.any (${Q.sameEdge} ${pe}))) = true`
          }),
        }
      }
      case 'no-new-node-of-type': {
        if (on === 'base') return null
        const ty = t.types.of(c.nodeType)
        const fresh: string[] = []
        input.head.forEachNode((id, attrs) => {
          if (policyNodeType(attrs as { type?: string }) !== c.nodeType) return
          const b = input.base.hasNode(id) ? policyNodeType(input.base.getNodeAttributes(id) as { type?: string }) : null
          if (b !== c.nodeType) fresh.push(id)
        })
        if (fresh.length === 0) return null
        const shown = fresh.slice(0, WITNESS_LIMIT)
        const fileOf = (id: string) => {
          const f = (input.head.getNodeAttributes(id) as { file?: unknown }).file
          return typeof f === 'string' ? { file: f } : {}
        }
        return {
          witness: { kind: 'new-nodes', nodes: shown.map((id) => ({ id, ...fileOf(id) })), more: fresh.length - shown.length },
          claims: shown.map((id) => {
            const n = t.nodes.of(id)
            return `(${Q.mem} (${Q.maskOf} head.types ${ty}) ${n} && !${Q.mem} (${Q.maskOf} base.types ${ty}) ${n}) = true`
          }),
        }
      }
    }
  }
}

/**
 * Give each refuted condition its witness from the head graph, and have a second kernel
 * run confirm every claim the witness makes. A witness Lean doesn't confirm, or one NEAT
 * can't build, leaves the condition unproven (formal-proofs.md section 6).
 */
async function attachWitnesses(
  t: Tables,
  input: { base: NeatGraph; head: NeatGraph },
  data: string,
  outcomes: ConditionOutcome[],
  opts: ProveOptions,
): Promise<void> {
  if (!outcomes.some((o) => o.status === 'refuted')) return
  const build = witnessBuilder(t, input)
  let source = data
  const pending = new Map<number, { witness: ConditionWitness; names: string[] }>()
  outcomes.forEach((o, i) => {
    if (o.status !== 'refuted') return
    const w = build(o.condition, 'head')
    if (!w) return
    const names = w.claims.map((claim, j) => {
      source += theoremLine(`w${i}_${j}`, claim)
      return `w${i}_${j}`
    })
    pending.set(i, { witness: w.witness, names })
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
  const unknownRef = input.conditions.map((c, i) => {
    const bad = unknownRefOf(c, input.base, input.head)
    return bad ? `condition ${i}: ${bad}` : null
  })
  const base = leanGraph(t, input.base)
  const head = leanGraph(t, input.head)
  const headEdges = edgesOf(t, input.head)
  const literals = input.conditions.map((c) => conditionLiteral(t, c, headEdges))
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

  await attachWitnesses(t, input, data, outcomes, opts)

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

