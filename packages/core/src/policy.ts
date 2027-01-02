import { ENV_UNKNOWN } from '@neat.is/types'
import { PoliciesUnreadableError, readPolicySource, readPolicyText } from './policy-text.js'
import { runtimeEnvironments } from './runtime-env.js'
import { staticView, viewForEnvironment } from './runtime-view.js'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  ApplicablePolicy,
  GraphEdge,
  GraphNode,
  Policy,
  PolicyAction,
  PolicyFile,
  PolicyRule,
  PolicySeverity,
  PolicyViolation,
  RouteNode,
  ServiceNode,
} from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  PolicyFileSchema,
  isAgentSessionNodeId,
  isDependencyNodeId,
  policyNodeType,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { DEFAULT_PROJECT } from './graph.js'
import {
  checkCompatibility,
  checkDeprecatedApi,
  checkNodeEngineConstraint,
  checkPackageConflict,
  compatPairs,
  deprecatedApis,
  nodeEngineConstraints,
  packageConflicts,
} from './compat.js'
import { emitNeatEvent } from './events.js'
import { previewCondition } from './formal/conditions-check.js'
import { getBlastRadius, serviceConnectsToEdges } from './traverse.js'
import { normalizePathTemplate } from './identity/route.js'
import { normalizeSpecPath, type OpenApiSpec, type OpenApiSpecError } from './openapi.js'
import { readNamedSpecs } from './policy-sources.js'
import { OPENAPI_CHECKS, specCoverage, specFindings, specOwner } from './spec-divergences.js'

// Policy evaluation engine (ADR-043). The entry point evaluateAllPolicies is
// pure: same graph + same policies → same violations. Per-rule-type dispatch
// via the policyEvaluators table. Adding a new rule type means one new
// evaluator entry plus the schema entry in @neat.is/types/policy.ts.
//
// Deterministic violation ids per ADR-043: ${policy.id}:${context}. The
// context is shape-specific (nodeId, edgeId, or composite). The
// policy-violations.ndjson writer skips on duplicate ids.

export interface EvaluationContext {
  // Wall-clock provider. Tests pin this; production uses Date.now.
  now: () => number
  // The OpenAPI specs the policies name, parsed (loadPolicySources), keyed by
  // their normalised repo-relative path (ADR-297). Data, like the graph, so the
  // evaluation stays pure. Absent, an `openapi` rule raises nothing.
  specs?: ReadonlyMap<string, OpenApiSpec>
}

interface RuleEvaluatorArgs<T extends PolicyRule = PolicyRule> {
  graph: NeatGraph
  policy: Policy
  rule: T
  ctx: EvaluationContext
  // Every policy being evaluated. The `openapi` evaluator reads the other
  // `openapi` rules, since a route is declared when any spec covering its
  // service declares it.
  policies: readonly Policy[]
}

type RuleEvaluator<T extends PolicyRule = PolicyRule> = (
  args: RuleEvaluatorArgs<T>,
) => PolicyViolation[]

// Severity-driven default action per ADR-044.
const DEFAULT_ACTION_BY_SEVERITY: Record<PolicySeverity, PolicyAction> = {
  info: 'log',
  warning: 'alert',
  error: 'alert',
  critical: 'block',
}

export function resolveOnViolation(policy: Policy): PolicyAction {
  return policy.onViolation ?? DEFAULT_ACTION_BY_SEVERITY[policy.severity]
}

function makeViolation(
  policy: Policy,
  rule: PolicyRule,
  contextSuffix: string,
  message: string,
  subject: PolicyViolation['subject'],
  ctx: EvaluationContext,
): PolicyViolation {
  return {
    id: `${policy.id}:${contextSuffix}`,
    policyId: policy.id,
    policyName: policy.name,
    severity: policy.severity,
    onViolation: resolveOnViolation(policy),
    ruleType: rule.type,
    subject,
    message,
    observedAt: new Date(ctx.now()).toISOString(),
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Per-rule-type evaluators
// ──────────────────────────────────────────────────────────────────────────

const evaluateStructural: RuleEvaluator<Extract<PolicyRule, { type: 'structural' }>> = ({
  graph,
  policy,
  rule,
  ctx,
}) => {
  const violations: PolicyViolation[] = []
  graph.forEachNode((id, attrs) => {
    const a = attrs as GraphNode
    if (policyNodeType(a) !== rule.fromNodeType) return
    let satisfied = false
    for (const edgeId of graph.outboundEdges(id)) {
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (e.type !== rule.edgeType) continue
      const target = graph.getNodeAttributes(e.target) as GraphNode
      // FrontierNodes are unresolved peers (ADR-068) — skip; the rule
      // counts edges that resolve to a real typed node only.
      if (target.type === NodeType.FrontierNode) continue
      if (policyNodeType(target) === rule.toNodeType) {
        satisfied = true
        break
      }
    }
    if (!satisfied) {
      violations.push(
        makeViolation(
          policy,
          rule,
          id,
          `${rule.fromNodeType} ${id} has no ${rule.edgeType} edge to a ${rule.toNodeType}`,
          { nodeId: id },
          ctx,
        ),
      )
    }
  })
  return violations
}

const evaluateOwnership: RuleEvaluator<Extract<PolicyRule, { type: 'ownership' }>> = ({
  graph,
  policy,
  rule,
  ctx,
}) => {
  const violations: PolicyViolation[] = []
  graph.forEachNode((id, attrs) => {
    const a = attrs as GraphNode & Record<string, unknown>
    if (policyNodeType(a) !== rule.nodeType) return
    const value = a[rule.field]
    if (typeof value !== 'string' || value.length === 0) {
      violations.push(
        makeViolation(
          policy,
          rule,
          id,
          `${rule.nodeType} ${id} is missing required field "${rule.field}"`,
          { nodeId: id },
          ctx,
        ),
      )
    }
  })
  return violations
}

const evaluateProvenance: RuleEvaluator<Extract<PolicyRule, { type: 'provenance' }>> = ({
  graph,
  policy,
  rule,
  ctx,
}) => {
  const required = Array.isArray(rule.required) ? new Set(rule.required) : new Set([rule.required])
  const violations: PolicyViolation[] = []
  graph.forEachEdge((edgeId, attrs) => {
    const e = attrs as GraphEdge
    if (e.type !== rule.edgeType) return
    // A service's DEPENDS_ON edge to a resolved package (ADR-274) is lockfile
    // inventory, not architecture; a provenance rule about DEPENDS_ON keeps
    // meaning the edges it meant before the dependency layer existed.
    if (isDependencyNodeId(e.source) || isDependencyNodeId(e.target)) return
    // The agent-session layer (ADR-287) is excluded from policy evaluation the
    // same way, so a provenance rule keeps meaning the edges it meant before.
    if (isAgentSessionNodeId(e.source) || isAgentSessionNodeId(e.target)) return
    if (rule.targetNodeId && e.target !== rule.targetNodeId) return
    if (!required.has(e.provenance)) {
      const requiredList = [...required].join(' | ')
      violations.push(
        makeViolation(
          policy,
          rule,
          edgeId,
          `${rule.edgeType} edge ${edgeId} has provenance ${e.provenance}; required ${requiredList}`,
          { edgeId },
          ctx,
        ),
      )
    }
  })
  return violations
}

const evaluateBlastRadius: RuleEvaluator<Extract<PolicyRule, { type: 'blast-radius' }>> = ({
  graph,
  policy,
  rule,
  ctx,
}) => {
  const violations: PolicyViolation[] = []
  const depth = rule.depth
  graph.forEachNode((id, attrs) => {
    const a = attrs as GraphNode
    if (policyNodeType(a) !== rule.nodeType) return
    const result = depth !== undefined ? getBlastRadius(graph, id, depth) : getBlastRadius(graph, id)
    if (result.totalAffected > rule.maxAffected) {
      violations.push(
        makeViolation(
          policy,
          rule,
          id,
          `${rule.nodeType} ${id} has blast radius ${result.totalAffected} > ${rule.maxAffected}`,
          { nodeId: id, path: [id] },
          ctx,
        ),
      )
    }
  })
  return violations
}

const evaluateCompatibility: RuleEvaluator<Extract<PolicyRule, { type: 'compatibility' }>> = ({
  graph,
  policy,
  rule,
  ctx,
}) => {
  const violations: PolicyViolation[] = []
  // Iterate every ServiceNode and re-run the compat shapes the static
  // extractor runs at extract time. Catches OBSERVED-vs-EXTRACTED divergence:
  // a service whose dep manifest changed since the last extract gets re-flagged
  // here on every evaluation cycle.
  const wantsKind = (kind: NonNullable<typeof rule.kind>): boolean =>
    rule.kind === undefined || rule.kind === kind

  graph.forEachNode((svcId, attrs) => {
    const a = attrs as GraphNode
    if (a.type !== NodeType.ServiceNode) return
    const svc = a as ServiceNode
    const deps = svc.dependencies ?? {}

    if (wantsKind('driver-engine')) {
      // Walk every CONNECTS_TO edge from this service, and from each file it
      // CONTAINS (a database edge is usually file-first, divergence-query.md
      // §5l), to a DatabaseNode, then run the driver-engine compat for each
      // (driver, declared, engine, engineVersion) tuple. One violation per tuple.
      const checked = new Set<string>()
      for (const edgeId of serviceConnectsToEdges(graph, svcId)) {
        const e = graph.getEdgeAttributes(edgeId) as GraphEdge
        const dbAttrs = graph.getNodeAttributes(e.target) as GraphNode
        // FrontierNodes are unresolved peers (ADR-068) — skip; compat
        // checking needs a typed DatabaseNode.
        if (dbAttrs.type === NodeType.FrontierNode) continue
        if (dbAttrs.type !== NodeType.DatabaseNode) continue
        const db = dbAttrs as { engine: string; engineVersion: string }
        for (const pair of compatPairs()) {
          if (pair.engine !== db.engine) continue
          const declared = deps[pair.driver]
          if (!declared) continue
          const result = checkCompatibility(pair.driver, declared, db.engine, db.engineVersion)
          const key = `${svcId}:driver-engine:${pair.driver}@${declared}:${db.engine}@${db.engineVersion}`
          if (!result.compatible && result.reason && !checked.has(key)) {
            checked.add(key)
            violations.push(
              makeViolation(
                policy,
                rule,
                key,
                result.reason,
                { nodeId: svcId, edgeId },
                ctx,
              ),
            )
          }
        }
      }
    }

    if (wantsKind('node-engine')) {
      const serviceNodeRange = svc.nodeEngine
      for (const constraint of nodeEngineConstraints()) {
        const declared = deps[constraint.package]
        if (!declared) continue
        const result = checkNodeEngineConstraint(constraint, declared, serviceNodeRange)
        if (!result.compatible && result.reason) {
          violations.push(
            makeViolation(
              policy,
              rule,
              `${svcId}:node-engine:${constraint.package}@${declared}`,
              result.reason,
              { nodeId: svcId },
              ctx,
            ),
          )
        }
      }
    }

    if (wantsKind('package-conflict')) {
      for (const conflict of packageConflicts()) {
        const declared = deps[conflict.package]
        if (!declared) continue
        const requiredDeclared = deps[conflict.requires.name]
        const result = checkPackageConflict(conflict, declared, requiredDeclared)
        if (!result.compatible && result.reason) {
          violations.push(
            makeViolation(
              policy,
              rule,
              `${svcId}:package-conflict:${conflict.package}@${declared}`,
              result.reason,
              { nodeId: svcId },
              ctx,
            ),
          )
        }
      }
    }

    if (wantsKind('deprecated-api')) {
      for (const dep of deprecatedApis()) {
        const declared = deps[dep.package]
        if (!declared) continue
        const result = checkDeprecatedApi(dep, declared)
        if (!result.compatible && result.reason) {
          violations.push(
            makeViolation(
              policy,
              rule,
              `${svcId}:deprecated-api:${dep.package}@${declared}`,
              result.reason,
              { nodeId: svcId },
              ctx,
            ),
          )
        }
      }
    }
  })

  return violations
}

// ADR-169 — the generic declared-set-subset rule. For every node of the rule's
// type (optionally narrowed to an InfraNode `kind`), every member of set A (the
// named `subjectSet`) must appear in set B (the node's `guardSet` string[]
// attribute). A member of A absent from B is one violation. A node whose
// `guardSet` attribute is absent (or not an array) is INDETERMINATE — skipped,
// never a false positive; this is what keeps condition-based / unparseable
// firestore.rules silent. The Firestore instance's set A is client-written
// columns, whose `sdkWrites` tag is F1's (ADR-167) declared interface — read
// defensively (absent ⇒ set A empty ⇒ no violation).
const evaluateFieldGuard: RuleEvaluator<Extract<PolicyRule, { type: 'field-guard' }>> = ({
  graph,
  policy,
  rule,
  ctx,
}) => {
  const violations: PolicyViolation[] = []
  graph.forEachNode((id, attrs) => {
    const a = attrs as GraphNode & Record<string, unknown>
    if (policyNodeType(a) !== rule.nodeType) return
    if (rule.nodeKind !== undefined && a.kind !== rule.nodeKind) return
    // Set B — the covering guard set. Absent / non-array ⇒ indeterminate ⇒ silent.
    const guardRaw = a[rule.guardSet]
    if (!Array.isArray(guardRaw)) return
    const covering = new Set(guardRaw.map((g) => String(g)))
    // Set A — resolved from the named selector.
    for (const field of resolveFieldGuardSubject(rule.subjectSet, a)) {
      if (!covering.has(field)) {
        violations.push(
          makeViolation(
            policy,
            rule,
            `${id}:${field}`,
            `${a.type}${rule.nodeKind !== undefined ? ` (${rule.nodeKind})` : ''} ${id} writes "${field}" but it is absent from ${rule.guardSet}`,
            { nodeId: id },
            ctx,
          ),
        )
      }
    }
  })
  return violations
}

// Resolves a `field-guard` rule's set A off a node. A new named selector is a new
// case here (ADR-043 growth) — the RuleEvaluator interface is untouched.
function resolveFieldGuardSubject(
  selector: Extract<PolicyRule, { type: 'field-guard' }>['subjectSet'],
  node: Record<string, unknown>,
): string[] {
  switch (selector) {
    case 'client-written-columns': {
      const columns = node.columns
      if (!Array.isArray(columns)) return []
      const out: string[] = []
      for (const col of columns) {
        // F1's ColumnAttr.sdkWrites (ADR-167). Read defensively so this compiles
        // and behaves before F1 lands: absent ⇒ not a client write ⇒ the column
        // is not in set A ⇒ no false positive. Admin-only writes bypass the
        // rules and are excluded.
        const sdkWrites = (col as { sdkWrites?: unknown }).sdkWrites
        const name = (col as { name?: unknown }).name
        if (Array.isArray(sdkWrites) && sdkWrites.includes('client') && typeof name === 'string') {
          out.push(name)
        }
      }
      return out
    }
  }
}

// `openapi` (ADR-297, policy-evaluation.md). The OpenAPI divergences of the
// rule's spec and service (divergence-query.md §5k, spec-divergences.ts), one
// violation each for the checks the rule names, id
// `${policyId}:${check}:${service}:${METHOD} ${normalised template}`. The subject
// is the route when there is one, else the service; the message names the spec's
// file and line. `spec-violated` findings on one route share the id, so they are
// one violation naming every undeclared code.
const evaluateOpenApi: RuleEvaluator<Extract<PolicyRule, { type: 'openapi' }>> = ({
  graph,
  policy,
  rule,
  ctx,
  policies,
}) => {
  const specs = ctx.specs
  if (!specs) return []
  const file = normalizeSpecPath(rule.spec)
  const own = specs.get(file)
  if (!own) return []
  const service = rule.service ?? specOwner(graph, file)
  if (service === undefined) return []
  const checks = new Set(rule.checks ?? OPENAPI_CHECKS)
  // Every named spec covering the service decides whether a route is declared;
  // only this rule's checks become its violations.
  const coverage = specCoverage(policies, specs).map((c) => ({ ...c, checks: OPENAPI_CHECKS }))
  const byId = new Map<string, { suffix: string; subject: PolicyViolation['subject']; message: string; codes: string[] }>()
  for (const f of specFindings(graph, coverage)) {
    if (f.service !== service) continue
    const d = f.divergence
    if (d.type !== 'spec-unimplemented' && d.type !== 'spec-undeclared' && d.type !== 'spec-violated') continue
    const check = d.type === 'spec-unimplemented' ? 'unimplemented' : d.type === 'spec-undeclared' ? 'undeclared' : 'violated'
    if (!checks.has(check)) continue
    if (d.type !== 'spec-undeclared' && f.spec !== file) continue
    const what = `${d.operation.method} ${d.operation.template}`
    const suffix = `${check}:${service}:${d.operation.method} ${normalizePathTemplate(d.operation.template)}`
    if (d.type === 'spec-unimplemented') {
      byId.set(suffix, {
        suffix,
        subject: { nodeId: d.source },
        message: `${service} has no route for ${what}, which ${d.specFile}:${d.specLine} declares`,
        codes: [],
      })
    } else if (d.type === 'spec-undeclared') {
      byId.set(suffix, {
        suffix,
        subject: { nodeId: d.target },
        message: `${service} serves ${what}, which ${own.file} does not declare (paths at ${own.file}:${own.pathsLine})`,
        codes: [],
      })
    } else {
      const prev = byId.get(suffix)
      const codes = [...(prev?.codes ?? []), `${d.statusCode} (${d.count}x)`]
      byId.set(suffix, {
        suffix,
        subject: { nodeId: d.target },
        message: `${service} answered ${what} with ${codes.join(', ')}, which ${d.specFile}:${d.specLine} does not declare`,
        codes,
      })
    }
  }
  return [...byId.values()].map((v) => makeViolation(policy, rule, v.suffix, v.message, v.subject, ctx))
}

// A standing condition (ADR-297 decision 7), decided by the same decider as
// check_conditions' preview. A state condition that fails is one violation whose subject
// is the path that exists or the edge that is missing. no-new-edge and
// no-new-node-of-type mean nothing without a base: they raise nothing here, and the gate
// holds them (formal-proofs.md section 7).
const evaluateCondition: RuleEvaluator<Extract<PolicyRule, { type: 'condition' }>> = ({
  graph,
  policy,
  rule,
  ctx,
}) => {
  const c = rule.condition
  if (c.kind === 'no-new-edge' || c.kind === 'no-new-node-of-type') return []
  const p = previewCondition(graph, c, 0)
  if (p.status !== 'fails' || !p.witness) return []
  const subject =
    p.witness.kind === 'path'
      ? { path: [c.from, ...p.witness.edges.map((e) => e.to)] }
      : { path: [c.from, c.to] }
  const context = c.kind === 'keeps-edge' ? `${c.kind}:${c.from} -${c.edgeType}-> ${c.to}` : `${c.kind}:${c.from} -> ${c.to}`
  return [makeViolation(policy, rule, context, p.detail, subject, ctx)]
}

const policyEvaluators: { [K in PolicyRule['type']]: RuleEvaluator<Extract<PolicyRule, { type: K }>> } = {
  structural: evaluateStructural,
  ownership: evaluateOwnership,
  provenance: evaluateProvenance,
  'blast-radius': evaluateBlastRadius,
  compatibility: evaluateCompatibility,
  'field-guard': evaluateFieldGuard,
  openapi: evaluateOpenApi,
  condition: evaluateCondition,
}

// ──────────────────────────────────────────────────────────────────────────
// Public entry point
// ──────────────────────────────────────────────────────────────────────────

// Block-action gating for FrontierNode promotion (ADR-044 §block, MVP scope).
// Runs the policy evaluator and returns the subset of block-action violations
// that mention the candidate FrontierNode. Callers (ingest.ts
// promoteFrontierNodes) check `allowed` before rewiring; when false, the
// promotion is skipped and the violations surface through the standard
// policy-violations.ndjson channel.
//
// Block scope is tightly bounded per the contract: FrontierNode promotion
// only. Other gating points (deploy, codemod, OTel auto-create) need their
// own ADRs before this function expands.
export function canPromoteFrontier(
  graph: NeatGraph,
  frontierId: string,
  policies: Policy[],
  ctx: EvaluationContext,
): { allowed: boolean; violations: PolicyViolation[] } {
  if (policies.length === 0) return { allowed: true, violations: [] }
  const all = evaluateAllPolicies(graph, policies, ctx)
  const blocking = all.filter((v) => {
    if (v.onViolation !== 'block') return false
    return (
      v.subject.nodeId === frontierId ||
      v.subject.path?.includes(frontierId) === true
    )
  })
  return { allowed: blocking.length === 0, violations: blocking }
}

function evaluateOn(graph: NeatGraph, policies: Policy[], ctx: EvaluationContext): PolicyViolation[] {
  const out: PolicyViolation[] = []
  for (const policy of policies) {
    const evaluator = policyEvaluators[policy.rule.type] as RuleEvaluator
    const violations = evaluator({ graph, policy, rule: policy.rule, ctx, policies })
    for (const v of violations) out.push(v)
  }
  return out
}

/**
 * Which environments a policy evaluation covers (ADR-280 decision 7). `all`
 * (the default) evaluates every environment present, as the violations ledger,
 * watch and the graduation gate need. `{ env }` answers for one environment, as
 * a read that resolved its environment does.
 */
export type PolicyEnvironmentScope = 'all' | { env: string }

/**
 * Evaluate every policy. One set of policies, checked against each environment
 * separately (ADR-280 decision 7): a policy is evaluated once on the graph with
 * no runtime edges and once per environment on the graph with only that
 * environment's runtime edges. A violation every environment shares with the
 * static evaluation is static structure and is reported once, with no
 * environment. Any other violation names the environment it came from, and
 * when the graph holds more than one environment its id is qualified with it
 * (`<id>@<env>`) unless it already names it through an edge id, so two
 * environments never share an id in the ledger. A graph whose runtime evidence
 * is all `unknown` (or that has none) is evaluated as it always was.
 */
export function evaluateAllPolicies(
  graph: NeatGraph,
  policies: Policy[],
  ctx: EvaluationContext,
  scope: PolicyEnvironmentScope = 'all',
): PolicyViolation[] {
  if (policies.length === 0) return []
  const present = runtimeEnvironments(graph)
  const named = present.filter((e) => e !== ENV_UNKNOWN)
  if (named.length === 0 && (scope === 'all' || scope.env === ENV_UNKNOWN)) return evaluateOn(graph, policies, ctx)

  const envs = scope === 'all' ? present : [scope.env]
  const several = present.length > 1
  const key = (v: PolicyViolation) => JSON.stringify(v)
  const fromStatic = new Map(evaluateOn(staticView(graph), policies, ctx).map((v) => [v.id, key(v)]))
  const perEnv = envs.map((env) => ({
    env,
    violations: evaluateOn(present.length === 1 && env === present[0] ? graph : viewForEnvironment(graph, env), policies, ctx),
  }))
  // Static: produced identically by the static evaluation and by every environment evaluated.
  const shared = (v: PolicyViolation) =>
    fromStatic.get(v.id) === key(v) && perEnv.every((p) => p.violations.some((w) => w.id === v.id && key(w) === key(v)))

  const out: PolicyViolation[] = []
  const emitted = new Set<string>()
  for (const { env, violations } of perEnv) {
    for (const v of violations) {
      if (shared(v)) {
        if (!emitted.has(v.id)) {
          emitted.add(v.id)
          out.push(v)
        }
        continue
      }
      if (env === ENV_UNKNOWN) {
        out.push(v)
        continue
      }
      const id = several && !v.id.includes(`@${env}:`) ? `${v.id}@${env}` : v.id
      out.push({ ...v, id, env })
    }
  }
  return out
}

// ──────────────────────────────────────────────────────────────────────────
// Soft guardrail — applicable-policy selection (ADR-108)
// ──────────────────────────────────────────────────────────────────────────

// The launch form of "every agent stays inside the lines": policies INFORM,
// they never block. selectApplicablePolicies answers "which policies govern the
// node I'm about to edit?" so the rules can ride into the agent's context.
//
// Matching is a subject/region match:
//   - subject — the node's type is the rule's declared subject (the rule
//     governs every node of that type).
//   - region — for most rule types, the node sits one hop inside the rule's
//     region: the target end of a structural edge, the database a compat rule
//     reaches across a CONNECTS_TO, or a node sitting on an edge a provenance
//     rule governs. For blast-radius rules the region is the subject's real
//     blast radius — its dependents: we walk getBlastRadius (to the rule's
//     declared depth) and surface the rule on every dependent it reaches, so a
//     far-away node that breaks when the subject changes still sees the
//     invariant that governs it.
//
// The general scope×distance injection over the policy overlay (ADR-105 §5),
// which would carry this reachability behaviour to every rule type rather than
// just blast-radius, is still unbuilt; the gap is written up in
// docs/quirks/policies-soft-guardrail.md. selectApplicablePolicies never
// evaluates a violation and never returns a verdict — surfacing a policy is not
// gating it.
export function selectApplicablePolicies(
  graph: NeatGraph,
  policies: Policy[],
  nodeId: string,
): ApplicablePolicy[] {
  // Without the node in the graph there's no type to match against, so we
  // can't decide applicability. A not-yet-created node (a brand-new edit) is
  // exactly the case the unbuilt overlay would handle; here we return empty
  // rather than guess.
  if (!graph.hasNode(nodeId)) return []
  const node = graph.getNodeAttributes(nodeId) as GraphNode
  const out: ApplicablePolicy[] = []
  // A hosted project's merged set passes each variant of an id (policy-union.ts
  // policyVariants): the id applies when any variant's rule matches, and is listed once,
  // from the first that does. A policy.json declares each id once, so locally this skips
  // nothing.
  const listed = new Set<string>()
  for (const policy of policies) {
    if (listed.has(policy.id)) continue
    const m = matchPolicyToNode(graph, policy, nodeId, node)
    if (!m) continue
    listed.add(policy.id)
    out.push({
      policyId: policy.id,
      policyName: policy.name,
      ...(policy.description !== undefined ? { description: policy.description } : {}),
      severity: policy.severity,
      onViolation: resolveOnViolation(policy),
      ruleType: policy.rule.type,
      match: m.match,
      reason: m.reason,
    })
  }
  return out
}

interface PolicyMatch {
  match: ApplicablePolicy['match']
  reason: string
}

function requiredProvenanceList(required: string | readonly string[]): string {
  // required is ProvenanceRule['required'] — a single value or a non-empty
  // array. Normalize to a readable "A | B" string.
  if (Array.isArray(required)) return required.join(' | ')
  return String(required)
}

function nodeTouchesEdgeType(
  graph: NeatGraph,
  nodeId: string,
  edgeType: string,
  requiredOtherEnd?: string,
): boolean {
  const incident = [...graph.outboundEdges(nodeId), ...graph.inboundEdges(nodeId)]
  for (const edgeId of incident) {
    const e = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (e.type !== edgeType) continue
    // A provenance rule with a targetNodeId only governs edges that touch that
    // target. Without one, any edge of the type counts.
    if (requiredOtherEnd === undefined) return true
    if (e.source === requiredOtherEnd || e.target === requiredOtherEnd) return true
  }
  return false
}

// Reverse-reachability for blast-radius rules. Returns the id of a subject-type
// node whose blast radius (its dependents, to the rule's declared depth)
// contains nodeId, or null if none does. This is what lets a blast-radius rule
// surface on the dependents it actually governs, not only on its subject.
function blastRadiusSubjectReaching(
  graph: NeatGraph,
  rule: Extract<PolicyRule, { type: 'blast-radius' }>,
  nodeId: string,
): string | null {
  let found: string | null = null
  graph.forEachNode((subjId, attrs) => {
    if (found !== null) return
    if (subjId === nodeId) return
    if (policyNodeType(attrs as GraphNode) !== rule.nodeType) return
    const radius =
      rule.depth !== undefined
        ? getBlastRadius(graph, subjId, rule.depth)
        : getBlastRadius(graph, subjId)
    if (radius.affectedNodes.some((n) => n.nodeId === nodeId)) found = subjId
  })
  return found
}

function matchPolicyToNode(
  graph: NeatGraph,
  policy: Policy,
  nodeId: string,
  node: GraphNode,
): PolicyMatch | null {
  const rule = policy.rule
  switch (rule.type) {
    case 'structural': {
      if (policyNodeType(node) === rule.fromNodeType) {
        return {
          match: 'subject',
          reason: `every ${rule.fromNodeType} must have a ${rule.edgeType} edge to a ${rule.toNodeType}`,
        }
      }
      // The target end is one hop inside the rule's region — editing it can
      // make a sibling fromNodeType pass or fail the rule.
      if (policyNodeType(node) === rule.toNodeType) {
        return {
          match: 'region',
          reason: `${rule.fromNodeType} nodes must reach a ${rule.toNodeType} like this one via a ${rule.edgeType} edge`,
        }
      }
      return null
    }
    case 'ownership': {
      if (policyNodeType(node) === rule.nodeType) {
        return {
          match: 'subject',
          reason: `every ${rule.nodeType} must declare a non-empty "${rule.field}" field`,
        }
      }
      return null
    }
    case 'blast-radius': {
      const depthLabel = rule.depth !== undefined ? ` at depth ${rule.depth}` : ''
      if (policyNodeType(node) === rule.nodeType) {
        return {
          match: 'subject',
          reason: `no ${rule.nodeType} may exceed a blast radius of ${rule.maxAffected}${depthLabel}`,
        }
      }
      // Dependent surfacing. The whole point of a blast-radius rule is "this
      // subject has too many things depending on it" — so the agent who most
      // needs the warning is the one editing one of those dependents, the nodes
      // that break if the subject changes. We compute the subject's actual
      // blast radius with getBlastRadius (to the rule's own declared depth) and
      // surface the rule on any dependent inside it. This is the buildable slice
      // of ADR-105 §5's scope×distance injection: a real reverse-reachability
      // walk, not the general overlay, so a far-away node still surfaces the
      // invariant.
      const subject = blastRadiusSubjectReaching(graph, rule, nodeId)
      if (subject) {
        return {
          match: 'region',
          reason: `this node is in the blast radius of ${subject} (a ${rule.nodeType} held to a blast radius of ${rule.maxAffected}${depthLabel}), so it breaks if that ${rule.nodeType} changes`,
        }
      }
      return null
    }
    case 'compatibility': {
      const kindLabel = rule.kind ?? 'all compat shapes'
      // The evaluator iterates every ServiceNode, so a ServiceNode is the
      // direct subject.
      if (node.type === NodeType.ServiceNode) {
        return {
          match: 'subject',
          reason: `this service's dependencies are compatibility-checked (${kindLabel})`,
        }
      }
      // A DatabaseNode one CONNECTS_TO hop from a service is in the region of
      // the driver-engine shape — its engine version feeds that check.
      const reachesDriverEngine = rule.kind === undefined || rule.kind === 'driver-engine'
      if (
        reachesDriverEngine &&
        node.type === NodeType.DatabaseNode &&
        nodeTouchesEdgeType(graph, nodeId, EdgeType.CONNECTS_TO)
      ) {
        return {
          match: 'region',
          reason: 'services connecting to this database have their driver/engine compatibility checked against it',
        }
      }
      return null
    }
    case 'provenance': {
      const requiredList = requiredProvenanceList(rule.required)
      // The named target is the direct subject — every governed edge points at
      // it.
      if (rule.targetNodeId !== undefined && nodeId === rule.targetNodeId) {
        return {
          match: 'subject',
          reason: `every ${rule.edgeType} edge into ${rule.targetNodeId} must carry ${requiredList} provenance`,
        }
      }
      // Otherwise the node is in the region if it sits on a governed edge.
      if (nodeTouchesEdgeType(graph, nodeId, rule.edgeType, rule.targetNodeId)) {
        return {
          match: 'region',
          reason:
            rule.targetNodeId !== undefined
              ? `this node sits on a ${rule.edgeType} edge to ${rule.targetNodeId}, which must carry ${requiredList} provenance`
              : `this node sits on a ${rule.edgeType} edge, which must carry ${requiredList} provenance`,
        }
      }
      return null
    }
    case 'openapi': {
      // The service the spec covers is the subject; its routes sit in the region,
      // since each must be declared in the spec. The owner is read from the graph
      // (ADR-200), so this needs no parsed spec.
      const service = rule.service ?? specOwner(graph, rule.spec)
      if (service === undefined) return null
      if (node.type === NodeType.ServiceNode && node.name === service) {
        return { match: 'subject', reason: `this service is held to the OpenAPI spec ${rule.spec}` }
      }
      if (policyNodeType(node) === NodeType.RouteNode && (node as RouteNode).service === service) {
        return {
          match: 'region',
          reason: `this route's service is held to the OpenAPI spec ${rule.spec}, which must declare it`,
        }
      }
      return null
    }
    case 'field-guard': {
      // The governed node is the rule's direct subject — its type (and, when
      // narrowed, its `kind`) is what the rule checks. The rule reads two attribute
      // sets on the one node, so there is no region hop to surface.
      const kindLabel = rule.nodeKind !== undefined ? ` (kind ${rule.nodeKind})` : ''
      if (
        policyNodeType(node) === rule.nodeType &&
        (rule.nodeKind === undefined || (node as { kind?: string }).kind === rule.nodeKind)
      ) {
        return {
          match: 'subject',
          reason: `every ${rule.subjectSet} on this ${rule.nodeType}${kindLabel} must appear in ${rule.guardSet}`,
        }
      }
      return null
    }
    case 'condition': {
      // The nodes the condition names are its subject. A no-path-avoiding condition's
      // `through` nodes are its region: removing one can open a path that avoids the rest.
      const c = rule.condition
      if (c.kind === 'no-new-node-of-type') {
        return policyNodeType(node) === c.nodeType ? { match: 'subject', reason: `no new ${c.nodeType} node may be added` } : null
      }
      if (nodeId === c.from || nodeId === c.to) {
        const reason =
          c.kind === 'no-path'
            ? `no ${(c.edgeTypes ?? ['CALLS']).join('|')} path may run from ${c.from} to ${c.to}`
            : c.kind === 'no-path-avoiding'
              ? `every ${(c.edgeTypes ?? ['CALLS']).join('|')} path from ${c.from} to ${c.to} must visit one of ${c.through.join(', ')}`
              : c.kind === 'keeps-edge'
                ? `the ${c.edgeType} edge ${c.from} -> ${c.to} must stay`
                : `no new ${c.edgeType ?? 'any-type'} edge from ${c.from ?? 'anywhere'} to ${c.to ?? 'anywhere'}`
        return { match: 'subject', reason }
      }
      if (c.kind === 'no-path-avoiding' && c.through.includes(nodeId)) {
        return {
          match: 'region',
          reason: `every ${(c.edgeTypes ?? ['CALLS']).join('|')} path from ${c.from} to ${c.to} must visit one of ${c.through.join(', ')}, this node among them`,
        }
      }
      return null
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Loader
// ──────────────────────────────────────────────────────────────────────────

// Reads <projectRoot>/policy.json. Returns [] when the file doesn't exist —
// a project without policies is a perfectly fine state. Failures to parse
// throw with the Zod error so the daemon surfaces malformed files loudly
// instead of silently dropping rules.
export async function loadPolicyFile(policyPath: string): Promise<Policy[]> {
  // A valid neat.json beside it holds the policies instead (ADR-333, policy-text.ts).
  const raw = await readPolicyText(policyPath)
  if (raw === null) return []
  const json = JSON.parse(raw) as unknown
  const file: PolicyFile = PolicyFileSchema.parse(json)
  return file.policies
}

// The project's policy sources (ADR-297): policy.json and the OpenAPI specs its
// `openapi` rules name, each spec read once whatever number of rules name it.
// `errors` holds the specs that could not be read at all; every policy read
// reports them, never an empty set of violations (policy-schema.md, Validation).
// `skipped` holds the parts of read specs that were skipped (a remote or escaping
// ref). A policy.json that fails to parse throws, as loadPolicyFile does.
export interface PolicySources {
  policies: Policy[]
  // Which of neat.json and policy.json was read, when both are in play (policy-text.ts).
  notice?: string
  specs: Map<string, OpenApiSpec>
  errors: OpenApiSpecError[]
  skipped: OpenApiSpecError[]
}

export async function loadPolicySources(
  policyPath: string,
  root: string = path.dirname(policyPath),
): Promise<PolicySources> {
  const source = await readPolicySource(policyPath)
  if (source.unreadable) throw new PoliciesUnreadableError(source.unreadable)
  const policies = source.text === null ? [] : PolicyFileSchema.parse(JSON.parse(source.text) as unknown).policies
  return { policies, ...(await loadPolicySpecs(policies, root)), ...(source.notice ? { notice: source.notice } : {}) }
}

// The OpenAPI specs a set of parsed policies name, each read once, from `root`
// (the directory policy.json is in). The policy loop and the policy reads use it
// on a policy.json they parsed themselves.
export async function loadPolicySpecs(
  policies: readonly Policy[],
  root: string,
): Promise<Omit<PolicySources, 'policies'>> {
  return readNamedSpecs(policies, root)
}

// ──────────────────────────────────────────────────────────────────────────
// Append-only ndjson writer with id-based dedup
// ──────────────────────────────────────────────────────────────────────────

/**
 * One environment's violation, whether or not its id names the environment: it does only while the graph holds
 * several, so the same violation has both ids over a project's life (policy-evaluation.md §Deterministic ids, #2744).
 */
function keyInEnv(v: PolicyViolation): string | undefined {
  if (v.env === undefined) return undefined
  const at = v.id.lastIndexOf(`@${v.env}`)
  const rest = at < 0 ? undefined : v.id.slice(at + v.env.length + 1)
  // The repo whose rule it is can follow (policy-union.ts).
  return JSON.stringify([v.env, rest === '' || rest?.startsWith('#') ? v.id.slice(0, at) + rest : v.id])
}

// Keeps an in-memory Set of seen violation ids so re-evaluation cycles don't
// produce duplicate ndjson lines. The set hydrates from disk on first append
// — startups that load an existing log don't lose dedup state.
export class PolicyViolationsLog {
  private readonly path: string
  private readonly project: string
  private seen: Set<string> | null = null

  constructor(logPath: string, project: string = DEFAULT_PROJECT) {
    this.path = logPath
    this.project = project
  }

  async append(v: PolicyViolation): Promise<boolean> {
    if (!this.seen) await this.hydrate()
    const inEnv = keyInEnv(v)
    if (this.seen!.has(v.id) || (inEnv !== undefined && this.seen!.has(inEnv))) return false
    this.remember(v)
    await fs.mkdir(path.dirname(this.path), { recursive: true })
    await fs.appendFile(this.path, JSON.stringify(v) + '\n', 'utf8')
    // Emit policy-violation only on first sighting (post-dedup) so SSE
    // consumers don't see the same violation again on every evaluation
    // cycle (ADR-051 #2).
    emitNeatEvent({
      type: 'policy-violation',
      project: this.project,
      payload: { violation: v },
    })
    return true
  }

  async readAll(): Promise<PolicyViolation[]> {
    try {
      const raw = await fs.readFile(this.path, 'utf8')
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as PolicyViolation)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
  }

  private async hydrate(): Promise<void> {
    this.seen = new Set()
    const existing = await this.readAll()
    for (const v of existing) this.remember(v)
  }

  private remember(v: PolicyViolation): void {
    this.seen!.add(v.id)
    const inEnv = keyInEnv(v)
    if (inEnv !== undefined) this.seen!.add(inEnv)
  }
}
