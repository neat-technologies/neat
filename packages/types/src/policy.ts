import { z } from 'zod'
import { ProvenanceSchema, EdgeTypeSchema } from './edges.js'
import { NodeTypeSchema } from './constants.js'
import { StatedConditionSchema } from './conditions.js'

// Policy schema (ADR-042). Lives at <projectRoot>/policy.json. Loaded at
// startup and reloaded on file change. Seven rule types, discriminated by
// `rule.type`. Adding a new rule type requires an ADR amendment plus a
// corresponding evaluator in the engine (ADR-043).

export const PolicySeveritySchema = z.enum(['info', 'warning', 'error', 'critical'])
export type PolicySeverity = z.infer<typeof PolicySeveritySchema>

export const PolicyActionSchema = z.enum(['log', 'alert', 'block'])
export type PolicyAction = z.infer<typeof PolicyActionSchema>

// rule.type === 'structural' — asserts the existence of an edge between
// node-type pairs. e.g. "every ServiceNode must have a CONNECTS_TO edge to a
// DatabaseNode."
export const StructuralRuleSchema = z.object({
  type: z.literal('structural'),
  // Node type the rule applies to. Every node of this type must satisfy the
  // edge requirement below.
  fromNodeType: NodeTypeSchema,
  // Required outbound edge type from each fromNodeType node.
  edgeType: EdgeTypeSchema,
  // Required target node type at the other end of the edge.
  toNodeType: NodeTypeSchema,
})
export type StructuralRule = z.infer<typeof StructuralRuleSchema>

// rule.type === 'compatibility' — re-runs `compat.ts` against current graph
// state. Catches OBSERVED-vs-EXTRACTED divergence: a service whose compat
// shape failed at extract time stays flagged on every evaluation.
export const CompatibilityRuleSchema = z.object({
  type: z.literal('compatibility'),
  // Optional kind narrowing. When omitted, all four compat shapes
  // (driver-engine, node-engine, package-conflict, deprecated-api) run.
  kind: z
    .enum(['driver-engine', 'node-engine', 'package-conflict', 'deprecated-api'])
    .optional(),
})
export type CompatibilityRule = z.infer<typeof CompatibilityRuleSchema>

// rule.type === 'provenance' — asserts that edges of a given type to a given
// target carry a specific provenance (or one of a set). e.g. "every CALLS
// edge to service:payments must have OBSERVED provenance."
export const ProvenanceRuleSchema = z.object({
  type: z.literal('provenance'),
  // Edge type the rule applies to.
  edgeType: EdgeTypeSchema,
  // Target node id (e.g. 'service:payments') that incoming edges of edgeType
  // must satisfy. Optional — when omitted, the rule runs against every edge
  // of edgeType regardless of target.
  targetNodeId: z.string().optional(),
  // Required provenance (single value or one-of). The audit fails if the
  // observed edge's provenance is not in this set.
  required: z.union([ProvenanceSchema, z.array(ProvenanceSchema).min(1)]),
})
export type ProvenanceRule = z.infer<typeof ProvenanceRuleSchema>

// rule.type === 'ownership' — every node of nodeType must declare an `owner`
// field. The field name lives on the node attributes; the rule fires when a
// node of the type doesn't carry it (or carries an empty string).
export const OwnershipRuleSchema = z.object({
  type: z.literal('ownership'),
  // Node type the rule applies to. ServiceNode is the common case; the
  // discriminator stays generic so future node types can opt in.
  nodeType: NodeTypeSchema,
  // Field name on the node attributes that must be non-empty. Defaults to
  // 'owner' if omitted.
  field: z.string().default('owner'),
})
export type OwnershipRule = z.infer<typeof OwnershipRuleSchema>

// rule.type === 'blast-radius' — no node of the given type may have more
// than `maxAffected` transitively-affected downstream nodes. Computed via
// getBlastRadius at evaluation time.
export const BlastRadiusRuleSchema = z.object({
  type: z.literal('blast-radius'),
  // Node type the rule applies to (ServiceNode is the common case).
  nodeType: NodeTypeSchema,
  // Cap on `totalAffected` from getBlastRadius. Inclusive — a node hitting
  // exactly this number passes; > maxAffected fails.
  maxAffected: z.number().int().positive(),
  // Depth to evaluate against. Defaults to the contract's blast-radius
  // default (10) when omitted.
  depth: z.number().int().positive().optional(),
})
export type BlastRadiusRule = z.infer<typeof BlastRadiusRuleSchema>

// rule.type === 'field-guard' — a generic declared-set-subset assertion on one
// node (ADR-169). For every node of `nodeType` (optionally narrowed to an
// InfraNode `nodeKind`), every member of set A — the "must be covered" set named
// by `subjectSet` — must appear in set B, the node's `guardSet` string[]
// attribute. A member of A absent from B is the violation. The rule is
// data-configured, tied to no one datastore: the node type, kind, and the two
// set selectors are all config. Firestore is the first instance — A =
// client-written columns (`ColumnAttr` whose `sdkWrites` includes `'client'`;
// admin writes bypass security rules and are excluded), B = `guardedFields`
// folded from `firestore.rules`. A node whose `guardSet` attribute is absent is
// INDETERMINATE: the check stays silent, never a false positive. Another
// instance is a new `subjectSet` value plus a branch in the evaluator's set-A
// resolver (ADR-043 growth) — no interface change.
export const FieldGuardRuleSchema = z.object({
  type: z.literal('field-guard'),
  // Node type the rule governs. InfraNode for the Firestore instance.
  nodeType: NodeTypeSchema,
  // Optional narrowing on InfraNode's free-string `kind` sub-type, so the rule
  // applies to `firestore-collection` nodes without governing every InfraNode.
  nodeKind: z.string().optional(),
  // Set A — the named selector the evaluator resolves into the "must be covered"
  // set. 'client-written-columns' reads ColumnAttr whose sdkWrites includes
  // 'client'. A new instance adds a value here plus a resolver branch.
  subjectSet: z.enum(['client-written-columns']),
  // Set B — the covering set: the node attribute (a string[]) whose members must
  // include all of set A. 'guardedFields' for Firestore. Absent ⇒ indeterminate
  // ⇒ silent.
  guardSet: z.string(),
})
export type FieldGuardRule = z.infer<typeof FieldGuardRuleSchema>

// rule.type === 'openapi' (ADR-297): "this service implements its OpenAPI
// spec, and serves nothing the spec doesn't declare." `spec` is the spec's
// repo-relative path and is required: a spec counts only once a policy names it.
// `service` defaults to the spec's owner, the nearest discovered service that
// contains the file (ADR-200). `checks` defaults to all three; each is the
// matching divergence type (divergence-query.md §5k) turned into a violation.
export const OpenApiCheckSchema = z.enum(['unimplemented', 'undeclared', 'violated'])
export type OpenApiCheck = z.infer<typeof OpenApiCheckSchema>

export const OpenApiRuleSchema = z.object({
  type: z.literal('openapi'),
  spec: z.string().min(1),
  service: z.string().min(1).optional(),
  checks: z.array(OpenApiCheckSchema).min(1).optional(),
})
export type OpenApiRule = z.infer<typeof OpenApiRuleSchema>

// rule.type === 'condition' (ADR-297 decision 7): a standing condition in the
// check_conditions language, the same schema as a `.neat/conditions.json` element, with
// nodes named by id. The daemon evaluates the state kinds (no-path, no-path-avoiding,
// keeps-edge) on the live graph; no-new-edge and no-new-node-of-type need a base, so only
// the gate holds them (formal-proofs.md section 7).
export const ConditionRuleSchema = z.object({
  type: z.literal('condition'),
  condition: StatedConditionSchema,
})
export type ConditionRule = z.infer<typeof ConditionRuleSchema>

export const PolicyRuleSchema = z.discriminatedUnion('type', [
  StructuralRuleSchema,
  CompatibilityRuleSchema,
  ProvenanceRuleSchema,
  OwnershipRuleSchema,
  BlastRadiusRuleSchema,
  FieldGuardRuleSchema,
  OpenApiRuleSchema,
  ConditionRuleSchema,
])
export type PolicyRule = z.infer<typeof PolicyRuleSchema>

// Every rule type, read off the union so the schemas below follow it rather than
// repeating the list (policy-schema.md).
const POLICY_RULE_TYPES = PolicyRuleSchema.options.map((o) => o.shape.type.value) as [
  PolicyRule['type'],
  ...PolicyRule['type'][],
]
export const PolicyRuleTypeSchema = z.enum(POLICY_RULE_TYPES)

export const PolicySchema = z.object({
  // Unique within the file. Duplicates fail PolicyFileSchema.parse.
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  severity: PolicySeveritySchema,
  // When omitted, the engine derives a default from severity per ADR-044
  // (info→log, warning→alert, error→alert, critical→block).
  onViolation: PolicyActionSchema.optional(),
  rule: PolicyRuleSchema,
})
export type Policy = z.infer<typeof PolicySchema>

// Top-level shape of policy.json. version: z.literal(1) — bumping requires
// an ADR amendment per the schema-growth contract (ADR-031).
export const PolicyFileSchema = z
  .object({
    version: z.literal(1),
    policies: z.array(PolicySchema),
  })
  .superRefine((file, ctx) => {
    // id uniqueness is enforced at parse time, not at registry-add time.
    // Duplicates collapse silently otherwise — we'd evaluate the second one
    // and lose the first.
    const seen = new Set<string>()
    for (const [i, p] of file.policies.entries()) {
      if (seen.has(p.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['policies', i, 'id'],
          message: `duplicate policy id "${p.id}"`,
        })
      }
      seen.add(p.id)
    }
  })
export type PolicyFile = z.infer<typeof PolicyFileSchema>

// Emitted by the evaluator. Appended to policy-violations.ndjson.
// Deterministic id (per ADR-043) means re-evaluating the same graph + same
// policies produces the same violation ids; the writer skips duplicates.
// Hypothetical action for POST /policies/check (ADR-045). Each action shape
// names a candidate change to the graph; the engine simulates it and returns
// any violations that *would* result. MVP scope is the two action shapes
// below; new shapes need an ADR amendment.
export const HypotheticalActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('promote-frontier'),
    // The FrontierNode id that would be promoted.
    frontierId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('add-edge'),
    source: z.string().min(1),
    target: z.string().min(1),
    edgeType: EdgeTypeSchema,
    provenance: ProvenanceSchema,
  }),
])
export type HypotheticalAction = z.infer<typeof HypotheticalActionSchema>

// Body of POST /policies/check.
export const PoliciesCheckBodySchema = z.object({
  hypotheticalAction: HypotheticalActionSchema.optional(),
})
export type PoliciesCheckBody = z.infer<typeof PoliciesCheckBodySchema>

// Scope filter for the check_policies MCP tool. 'all' (default) returns
// every current violation; 'unresolved' is reserved for future resolution
// tracking and behaves like 'all' for the MVP; { policyId } narrows to one
// named policy.
export const CheckPoliciesScopeSchema = z.union([
  z.enum(['all', 'unresolved']),
  z.object({ policyId: z.string().min(1) }),
])
export type CheckPoliciesScope = z.infer<typeof CheckPoliciesScopeSchema>

// Soft guardrail (ADR-108 / policies-soft-guardrail.md). The launch form of
// "every agent stays inside the lines": policies INFORM, they never block. An
// ApplicablePolicy is one policy that governs the node an agent is working at —
// matched by a direct subject/region rule match (the node's type is the rule's
// subject, or the node sits one hop inside the rule's region). It is delivered
// as context, surfaced through check_policies; it carries no violation, no
// gate, no allowed/denied verdict. `match` records why it applies:
//   - 'subject' — the node is the rule's direct subject (its type is governed).
//   - 'region'  — the node sits one hop inside the rule's region (e.g. the
//                 target end of a structural edge, or a node on a governed edge).
// The far-away downstream-breaking invariants the full overlay would surface
// (ADR-105 §5) need the unbuilt policy overlay; this MVP matches one hop only.
export const ApplicablePolicySchema = z.object({
  policyId: z.string().min(1),
  policyName: z.string().min(1),
  description: z.string().optional(),
  severity: PolicySeveritySchema,
  // The action the post-launch kernel gate WOULD take (ADR-093) — resolved
  // from policy.onViolation or the severity default. Shown for awareness only;
  // the soft guardrail never acts on it.
  onViolation: PolicyActionSchema,
  ruleType: PolicyRuleTypeSchema,
  match: z.enum(['subject', 'region']),
  // Human-readable reason the policy applies here — rides into agent context.
  reason: z.string().min(1),
})
export type ApplicablePolicy = z.infer<typeof ApplicablePolicySchema>

// Response shape of GET /policies/applicable.
export const ApplicablePoliciesResponseSchema = z.object({
  node: z.string().min(1),
  applicable: z.array(ApplicablePolicySchema),
})
export type ApplicablePoliciesResponse = z.infer<typeof ApplicablePoliciesResponseSchema>

export const PolicyViolationSchema = z.object({
  // ${policy.id}:${violation-context}. The violation-context is shape-
  // specific (e.g. nodeId for structural; edgeId for provenance).
  id: z.string().min(1),
  policyId: z.string().min(1),
  policyName: z.string().min(1),
  severity: PolicySeveritySchema,
  // Resolved at evaluation time — either the explicit policy.onViolation or
  // the severity-derived default per ADR-044.
  onViolation: PolicyActionSchema,
  ruleType: PolicyRuleTypeSchema,
  subject: z
    .object({
      nodeId: z.string().optional(),
      edgeId: z.string().optional(),
      path: z.array(z.string()).optional(),
    })
    .refine(
      (s) => s.nodeId !== undefined || s.edgeId !== undefined || s.path !== undefined,
      { message: 'subject must carry at least one of nodeId, edgeId, path' },
    ),
  message: z.string().min(1),
  observedAt: z.string().datetime(),
  // The environment whose runtime evidence produced the violation (ADR-280
  // decision 7). Absent for a violation static structure alone produces, and for
  // `unknown`.
  env: z.string().optional(),
})
export type PolicyViolation = z.infer<typeof PolicyViolationSchema>

// One row of `GET /policies/status` (policy-tools.md, ADR-297 decision 8): where a policy
// stands on the live graph now, and what the latest stored gate run proved about it.
// `gate-only` is for a rule that means nothing without a base (a `condition` rule's
// `no-new-edge`), and `error` for a policy source that failed to read.
export const PolicyStatusValueSchema = z.enum(['pass', 'fail', 'gate-only', 'error'])
export type PolicyStatusValue = z.infer<typeof PolicyStatusValueSchema>

export const PolicyProofStatusSchema = z.enum(['proven', 'refuted', 'unproven'])
export type PolicyProofStatus = z.infer<typeof PolicyProofStatusSchema>

export const PolicyStatusRowSchema = z.object({
  policyId: z.string().min(1),
  name: z.string().min(1),
  ruleType: z.string().min(1),
  onViolation: PolicyActionSchema,
  // `policy.json`, or the repo-relative path of the spec the policy came from.
  source: z.string().min(1),
  status: PolicyStatusValueSchema,
  violations: z.number().int().nonnegative(),
  // When the current violations were evaluated (ISO-8601).
  evaluatedAt: z.string().datetime(),
  // From the latest stored gate run's `proven-policies` result, when there is one and it
  // held this policy. The daemon evaluates; only the gate proves.
  proof: PolicyProofStatusSchema.optional(),
})
export type PolicyStatusRow = z.infer<typeof PolicyStatusRowSchema>

export const PolicyStatusResponseSchema = z.object({
  evaluatedAt: z.string().datetime(),
  policies: z.array(PolicyStatusRowSchema),
  // Where the policies came from when neat.json and policy.json are both in play (ADR-333): which was read.
  notice: z.string().optional(),
})
export type PolicyStatusResponse = z.infer<typeof PolicyStatusResponseSchema>

// One OpenAPI spec, named by an `openapi` rule or discovered by extraction, as
// `GET /policies` lists it among the policy sources (policy-tools.md, ADR-297 decision 8).
// `policies` is the ids of the rules naming it, empty for a discovered spec no rule names,
// which is listed but never evaluated. `service` is the nearest discovered service
// containing the file (ADR-200); a rule that names its own service carries it on the
// policy. `operations` is present when the spec loaded.
export const PolicySpecSourceSchema = z.object({
  file: z.string().min(1),
  service: z.string().optional(),
  policies: z.array(z.string().min(1)),
  loaded: z.boolean(),
  operations: z.number().int().nonnegative().optional(),
})
export type PolicySpecSource = z.infer<typeof PolicySpecSourceSchema>

// A spec that could not be read, or a part of a read spec that was skipped.
export const PolicySourceErrorSchema = z.object({
  file: z.string().min(1),
  message: z.string().min(1),
})
export type PolicySourceError = z.infer<typeof PolicySourceErrorSchema>

// Response shape of `GET /policies`: the parsed policy.json and the policy sources beside
// it. A policy.json that fails to parse is a 400, never this shape with no policies.
export const PoliciesResponseSchema = z.object({
  version: z.literal(1),
  policies: z.array(PolicySchema),
  sources: z.object({
    specs: z.array(PolicySpecSourceSchema),
    errors: z.array(PolicySourceErrorSchema),
    skipped: z.array(PolicySourceErrorSchema),
  }),
  // Where the policies came from when neat.json and policy.json are both in play (ADR-333): which was read.
  notice: z.string().optional(),
})
export type PoliciesResponse = z.infer<typeof PoliciesResponseSchema>
