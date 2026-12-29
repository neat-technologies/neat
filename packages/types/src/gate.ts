// The pre-merge no-regression gate verdict (ADR-277). A structured result computed on a
// pull request: four conditions, each pass | fail | unknown, plus a parallel list of
// findings a PR-Sniper run can target (Deniz 2026-11-15). It is additive to the rendered
// verdict comment, and it is Sniper's work-order input, so the finding fields carry
// identifiers and loci only, never messages or snippets.
//
// Observed-break findings are a Sniper target but NOT a gate condition, so they ride the
// findings list and never affect `passed`. Observed-edge findings (ADR-291) are runtime
// evidence a reachable daemon holds about the changed files and their services; they
// inform the verdict and never affect `passed` either.

import { z } from 'zod'
import { ProvenanceSchema } from './edges.js'
import { ScanCoverageSchema } from './coverage.js'
import { EvidenceAbsentSchema, EvidenceLineSchema } from './evidence-line.js'
import { ReconDirectiveSchema } from './recon-directive.js'

// The four built-in conditions. A condition provider (core's gate-providers.ts) can add
// conditions under other names, so a condition's `name` is any non-empty string.
export const GateConditionNameSchema = z.enum(['blast-radius', 'tests', 'no-new-divergence', 'security'])
export type GateConditionName = z.infer<typeof GateConditionNameSchema>

// The kinds of change NEAT may merge on its own (no-regression-gate.md section 6, ADR-311). One
// class, Deniz's pick on 2026-12-13: a dependency bump the deterministic applier wrote that
// clears an advisory. A repo opts in by listing it in `.neat/recon.yml` (recon-suite.md).
export const GateChangeClassSchema = z.enum(['advisory-bump'])
export type GateChangeClass = z.infer<typeof GateChangeClassSchema>

export const GateStatusSchema = z.enum(['pass', 'fail', 'unknown'])
export type GateStatus = z.infer<typeof GateStatusSchema>

// Why a condition (or a Recon run) is `unknown`, from one closed set (neat#1932, ruled by
// Deniz 2026-12-07; `quarantined` from Recon D5, ruled 2026-12-13; `worker-lost` and
// `teardown-failed` from neat-infra recon-runs.md rule 8; `no-run-spans`, `sink-truncated`,
// `fault-unproven`, `capacity` and `service-exited` for Recon's run checks, decided by the
// orchestrator on 2026-12-13; `stub-missed-host` for Recon D9 and `stub-unread-body` for D6's
// side effects, decided the same day; `visual-unproven` for Recon J4's UI drivers, decided the
// same day; `prover-unavailable` for the hosted PR verdict's proofs, neat#2193, ruled by the
// orchestrator on 2026-12-16; `spec-unreadable` for the sandbox `openapi` check, neat#2229, ruled by
// the orchestrator on 2026-12-20; `no-tests-ran` and `base-unrun` for the tests check, agreed with
// neat-infra#736 on 2026-12-24; `tests-need-database` for the same check, ruled by the orchestrator
// on 2026-12-24, neat#2436). This is the one list: the
// control plane's run reasons are these strings. The side says whose cause it is, which
// decides the check run's conclusion: `failure` for the repo's, `action_required` with a
// re-run for NEAT's. Every reason still leaves the condition unknown, so it never passes.
export const GateUnknownReasonSchema = z.enum([
  // The repo's side.
  'no-runtime-plan',
  'no-test-command',
  'build-failed',
  'repo-timeout',
  'quarantined',
  'capacity',
  'service-exited',
  'finding-refused',
  'nothing-judged',
  'failing-on-base',
  'advisories-off',
  'spec-unreadable',
  'no-tests-ran',
  'base-unrun',
  // NEAT's side.
  'sandbox-unavailable',
  'budget',
  'allowance',
  'superseded',
  'worker-lost',
  'teardown-failed',
  'no-run-spans',
  'sink-truncated',
  'fault-unproven',
  'stub-missed-host',
  'stub-unread-body',
  'visual-unproven',
  'test-data-unavailable',
  'prover-unavailable',
  'graph-uncovered',
  'advisories-unavailable',
  'tests-not-run',
  'tests-need-database',
  // ui-replay's (ADR-320): two on the repo's side, one on NEAT's.
  'expectation-changed',
  'recording-stale',
  'platform-unavailable',
])
export type GateUnknownReason = z.infer<typeof GateUnknownReasonSchema>

export const GATE_UNKNOWN_REASON_SIDE: Readonly<Record<GateUnknownReason, 'repo' | 'neat'>> = {
  'no-runtime-plan': 'repo',
  'no-test-command': 'repo',
  'build-failed': 'repo',
  'repo-timeout': 'repo',
  quarantined: 'repo',
  capacity: 'repo',
  'service-exited': 'repo',
  'finding-refused': 'repo',
  'nothing-judged': 'repo',
  'failing-on-base': 'repo',
  'advisories-off': 'repo',
  'spec-unreadable': 'repo',
  'no-tests-ran': 'repo',
  'base-unrun': 'repo',
  'sandbox-unavailable': 'neat',
  budget: 'neat',
  allowance: 'neat',
  superseded: 'neat',
  'worker-lost': 'neat',
  'teardown-failed': 'neat',
  'no-run-spans': 'neat',
  'sink-truncated': 'neat',
  'fault-unproven': 'neat',
  'stub-missed-host': 'neat',
  'stub-unread-body': 'neat',
  'visual-unproven': 'neat',
  'test-data-unavailable': 'neat',
  'prover-unavailable': 'neat',
  'graph-uncovered': 'neat',
  'advisories-unavailable': 'neat',
  'tests-not-run': 'neat',
  'tests-need-database': 'neat',
  // ui-replay's (ADR-320, recon-ui-flows.md §4).
  'expectation-changed': 'repo',
  'recording-stale': 'repo',
  'platform-unavailable': 'neat',
}

// Why a passing check checked nothing (no-regression-gate.md section 5, neat-infra#757), so a host
// can say "nothing to check" without reading the note's text or a 0 of 0:
// - `nothing-to-check`: there was nothing for the check to do (no page planned, no route, no step
//   left to run, no case declared);
// - `no-production-graph`: a production-evidence check had no production graph to read.
export const GateCoverageEmptySchema = z.enum(['nothing-to-check', 'no-production-graph'])
export type GateCoverageEmpty = z.infer<typeof GateCoverageEmptySchema>

/** The plain words for a pass that checked nothing, the same as the hosted check's (neat-infra#757). */
export function gateCoverageEmptyText(name: string, empty: GateCoverageEmpty): string {
  if (empty === 'no-production-graph') return 'production edges not checked: no production graph'
  return name === 'ui' ? 'no pages were opened' : 'nothing to check'
}

// What a check that ran could not cover. `note` is one line; `covered` of `total` is the
// measure when the check has one (Recon D2: production edges a run exercised). `empty` only on
// a pass that checked nothing.
export const GateCoverageNoteSchema = z
  .object({
    note: z.string().min(1),
    covered: z.number().int().min(0).optional(),
    total: z.number().int().min(0).optional(),
    empty: GateCoverageEmptySchema.optional(),
  })
  .refine((c) => c.covered === undefined || c.total === undefined || c.covered <= c.total, {
    message: 'covered cannot exceed total',
    path: ['covered'],
  })
export type GateCoverageNote = z.infer<typeof GateCoverageNoteSchema>

// The test command a tests condition ran, from NEAT's own plan and never from repo text, so a
// host can say what ran without the command line (which may carry a repo's env values).
export const GateTestRunnerSchema = z.enum(['npm-test', 'pnpm-test', 'yarn-test', 'pytest', 'unittest'])
export type GateTestRunner = z.infer<typeof GateTestRunnerSchema>
// What a tests run showed it needed and the sandbox didn't give it.
export const GateTestNeedsSchema = z.enum(['database'])
export type GateTestNeeds = z.infer<typeof GateTestNeedsSchema>
const TEST_NEEDS_REASONS: ReadonlySet<string> = new Set(['no-tests-ran', 'failing-on-base', 'base-unrun', 'tests-need-database'])

/**
 * A condition's `testRunner` and `testNeeds`, kept only beside the reasons the schema allows them
 * with. The gate's condition rebuild and the Recon worker's callback both carry them through this
 * (neat#2441), so neither can send a pair the control plane would drop.
 */
export function gateTestFields(c: { reason?: string; testRunner?: GateTestRunner; testNeeds?: GateTestNeeds }): { testRunner?: GateTestRunner; testNeeds?: GateTestNeeds } {
  return {
    ...(c.testRunner && c.reason === 'no-tests-ran' ? { testRunner: c.testRunner } : {}),
    ...(c.testNeeds && c.reason !== undefined && TEST_NEEDS_REASONS.has(c.reason) ? { testNeeds: c.testNeeds } : {}),
  }
}

/**
 * A condition's coverage note with `empty` kept only on a pass. The gate's condition rebuild goes
 * through this, and the Recon worker's `coverageOf` holds the same rule, so neither sends an `empty`
 * the schema refuses.
 */
export function gateCoverageFor<C extends { empty?: GateCoverageEmpty }>(status: GateStatus, coverage: C): C {
  if (coverage.empty === undefined || status === 'pass') return coverage
  const { empty: _empty, ...rest } = coverage
  return rest as C
}

export const GateConditionSchema = z
  .object({
    name: z.string().min(1),
    status: GateStatusSchema,
    // One line of human-facing evidence for the status (e.g. "2 new divergences",
    // "advisories disabled", "4 files, 1 service within ceiling 50/10").
    detail: z.string(),
    // Only on an `unknown` condition: why, from the closed set above.
    reason: GateUnknownReasonSchema.optional(),
    // What a check that ran could not cover ({ note: 'none extracted, not applicable' },
    // { note: 'production edges exercised', covered: 37, total: 40 }). Shown beside the
    // status and never read by `passed` (no-regression-gate.md section 5).
    coverage: GateCoverageNoteSchema.optional(),
    // Only beside `no-tests-ran`: the test command that ran and collected nothing.
    testRunner: GateTestRunnerSchema.optional(),
    // Only beside `no-tests-ran`, `failing-on-base`, `base-unrun` or `tests-need-database`: what the run showed the tests
    // needed and didn't have.
    testNeeds: GateTestNeedsSchema.optional(),
  })
  .refine((c) => c.reason === undefined || c.status === 'unknown', {
    message: 'reason is only set on an unknown condition',
    path: ['reason'],
  })
  .refine((c) => c.coverage?.empty === undefined || c.status === 'pass', {
    message: 'coverage.empty is only set on a pass',
    path: ['coverage', 'empty'],
  })
  .refine((c) => c.testRunner === undefined || c.reason === 'no-tests-ran', {
    message: 'testRunner is only set beside no-tests-ran',
    path: ['testRunner'],
  })
  .refine((c) => c.testNeeds === undefined || (c.reason !== undefined && TEST_NEEDS_REASONS.has(c.reason)), {
    message: 'testNeeds is only set beside no-tests-ran, failing-on-base, base-unrun or tests-need-database',
    path: ['testNeeds'],
  })
export type GateCondition = z.infer<typeof GateConditionSchema>

export const GateFindingKindSchema = z.enum(['vulnerability', 'divergence', 'observed-break', 'observed-edge'])
export type GateFindingKind = z.infer<typeof GateFindingKindSchema>

export const GateFindingLocusSchema = z.object({
  // Repo-relative on the head tree, forward slashes, never absolute, no ".." segments.
  file: z.string(),
  line: z.number().int().nonnegative().optional(),
  symbol: z.string().optional(),
})
export type GateFindingLocus = z.infer<typeof GateFindingLocusSchema>

export const GateFindingSchema = z.object({
  // A deterministic lowercase sha256 hex digest. Stable across re-runs of one head SHA, and
  // across later head SHAs while the same issue persists, so a fix-PR can be deduped on it.
  findingId: z.string().regex(/^[0-9a-f]{64}$/),
  kind: GateFindingKindSchema,
  // A node id in the head graph: the side to edit (divergence), the importing service or
  // file (vulnerability), the broken node (observed-break), or the changed file or
  // service an OBSERVED edge reaches (observed-edge).
  affectedNode: z.string(),
  // The code locus on the head tree, or null when none is known (never guessed).
  locus: GateFindingLocusSchema.nullable(),
  // The provenance of the evidence that carries the finding.
  provenance: ProvenanceSchema,
  // Vulnerability findings only: the advisory, and its fixed version when known.
  advisoryId: z.string().optional(),
  fixedIn: z.string().optional(),
})
export type GateFinding = z.infer<typeof GateFindingSchema>

export const NoRegressionGateVerdictSchema = z.object({
  // The four built-in conditions, always all present, then any provider conditions.
  conditions: z.array(GateConditionSchema),
  // Targetable findings, parallel to the conditions. observed-break entries ride here but
  // never affect `passed`.
  findings: z.array(GateFindingSchema),
  // True only when every built-in and every required provider condition is `pass`; any
  // unknown or fail among them makes it false (fail-closed). Whether a false verdict blocks a merge is the action's opt-in (G4).
  passed: z.boolean(),
  // How much of the base and head the verdict covered (coverage.ts). Incomplete
  // coverage is a note and never changes `passed` (ADR-282 decision 3).
  coverage: ScanCoverageSchema.optional(),
  // How many FRONTIER edges the change's proposal has staged in the project graph
  // (ADR-310). Only the count: a verdict may be posted on a public PR. Never affects `passed`.
  stagedCount: z.number().int().nonnegative().optional(),
  // The PR scope's evidence line (evidence-line.md §3, §4), present only when the verdict was
  // built with a live graph and a production environment resolved. Shown, never read by `passed`.
  evidence: EvidenceLineSchema.optional(),
  // Why `evidence` is absent. Absence is never read as static-only.
  evidenceAbsent: EvidenceAbsentSchema.optional(),
  // The conditions in `conditions` that never count toward `passed` (no-regression-gate.md
  // sections 3a and 5): non-required provider conditions, and blast-radius when it exceeds no
  // ceiling the caller set (ADR-325). Absent when every condition counts.
  advisory: z.array(z.string().min(1)).optional(),
}).refine((v) => v.evidence === undefined || v.evidenceAbsent === undefined, {
  message: 'a verdict carries evidence or evidenceAbsent, never both',
  path: ['evidenceAbsent'],
})
export type NoRegressionGateVerdict = z.infer<typeof NoRegressionGateVerdictSchema>

// The blast-radius ceilings a repo set (ADR-325). Each is set or not set on its own; one that
// isn't set is measured at its default and, exceeded, warns instead of blocking. At least one.
export const BlastRadiusCeilingSchema = z
  .object({ maxFiles: z.number().int().positive().optional(), maxServices: z.number().int().positive().optional() })
  .refine((c) => c.maxFiles !== undefined || c.maxServices !== undefined, { message: 'set maxFiles, maxServices or both' })
export type BlastRadiusCeiling = z.infer<typeof BlastRadiusCeilingSchema>

// Inputs the gate cannot compute from the two graphs: the repo's test outcome (absent makes
// the tests condition `unknown`) and the blast-radius ceilings the repo set. Supplied by the
// caller (the action's workflow job, a host's check run).
export const GateInputSchema = z.object({
  tests: z.enum(['pass', 'fail']).optional(),
  blastRadius: BlastRadiusCeilingSchema.optional(),
})
export type GateInput = z.infer<typeof GateInputSchema>

// Where a gate provider's evidence lands in a stored gate run: the sandbox the app was
// booted in, the proofs a check produced, or the agent sessions it read.
export const GateEvidenceSectionSchema = z.enum(['sandbox', 'proofs', 'sessions'])
export type GateEvidenceSection = z.infer<typeof GateEvidenceSectionSchema>

// A Recon run's scope (neat-infra recon-runs.md rule 3): `blast-radius` for a pull request,
// `full` for what ships. A `full` pass answers a `blast-radius` question, never the reverse.
export const ReconScopeSchema = z.enum(['blast-radius', 'full'])
export type ReconScope = z.infer<typeof ReconScopeSchema>

// The subject a Recon verdict speaks for (recon-runs.md rule 1): the repository, a full commit,
// the digest of the files that differ from it (rest-api.md, GET /recon/subject), and the scope.
export const ReconSubjectKeySchema = z
  .object({
    owner: z.string().min(1).nullable(),
    name: z.string().min(1).nullable(),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    subjectDigest: z.string().regex(/^[0-9a-f]{64}$/),
    scope: ReconScopeSchema,
  })
  .strict()
export type ReconSubjectKey = z.infer<typeof ReconSubjectKeySchema>

// The latest stored gate run, as GET /gate/verdict serves it (404 when no gate has run).
// The verdict is always there; the rest is present when the run knew it. Each evidence
// section is keyed by the name of the provider that produced it.
export const GateRunRecordSchema = z.object({
  verdict: NoRegressionGateVerdictSchema,
  baseSha: z.string().optional(),
  headSha: z.string().optional(),
  // ISO-8601, when the verdict was computed.
  computedAt: z.string().optional(),
  sandbox: z.record(z.string(), z.unknown()).optional(),
  proofs: z.record(z.string(), z.unknown()).optional(),
  sessions: z.record(z.string(), z.unknown()).optional(),
  // Where the tests condition's outcome came from: 'provider' when a `tests` gate
  // provider ran the suite, 'attested' when the caller handed the outcome in
  // (`neat gate --tests`). Absent when neither did, and the condition is unknown.
  testsSource: z.enum(['attested', 'provider']).optional(),
  // A local Recon run (rest-api.md, the Recon run routes): the id the daemon handed the run
  // in NEAT_RECON_RUN_ID, absent on a gate nobody started through POST /recon/runs.
  reconRunId: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  // The checkout the gate ran on, as GET /recon/subject gives it, with the run's scope, so
  // GET /recon/verdict can find this subject's verdict (neat-infra recon-runs.md rules 1-3).
  subject: ReconSubjectKeySchema.optional(),
  // What the run hands the user to fix on the repo's side (incident-card.md section 7, D9).
  directives: z.array(ReconDirectiveSchema).optional(),
  // The conditions that ran as non-required providers in this run (no-regression-gate.md
  // section 5), by name. Every other condition was required. A hosted Recon worker reports these
  // as `agent` conditions and the rest as `oracle` ones, so the control plane reads the gate's
  // own split (neat-infra recon-runs rule 7). Absent when every condition was required.
  advisory: z.array(z.string().min(1)).optional(),
})
export type GateRunRecord = z.infer<typeof GateRunRecordSchema>

// The verdict file `neat gate --sandbox --verdict-file` writes and `neat gate check` holds a
// checkout against (no-regression-gate.md section 7, neat-infra#490): the run's outcome, the hash
// of every file it covered, and when it stops counting. No condition detail and no evidence.
export const VERDICT_MAX_AGE_DAYS = 90
export const VERDICT_DEFAULT_AGE_DAYS = 14
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/)
export const GateVerdictFileSchema = z
  .object({
    version: z.literal(1),
    passed: z.boolean(),
    conditions: z
      .array(
        z
          .object({
            name: z.string().min(1),
            status: GateStatusSchema,
            reason: GateUnknownReasonSchema.optional(),
            // False for a condition that never affects `passed` (section 5).
            required: z.boolean(),
          })
          .strict(),
      )
      .min(1),
    baseSha: z.string().regex(/^[0-9a-f]{40}$/),
    // HEAD when the run started. What the verdict speaks for is `files`, not this commit.
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    computedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    // The digest of `files`, in neat-infra recon-runs.md rule 1's encoding.
    digest: Sha256Hex,
    // Sorted by path, bytewise.
    files: z.array(z.object({ path: z.string().min(1), hash: Sha256Hex }).strict()),
  })
  .strict()
export type GateVerdictFile = z.infer<typeof GateVerdictFileSchema>

/** Why `neat gate check` refuses a verdict. */
export const GateCheckReasonSchema = z.enum(['missing', 'unreadable', 'not-passed', 'expired', 'stale', 'checkout-unreadable'])
export type GateCheckReason = z.infer<typeof GateCheckReasonSchema>

/** What `neat gate check --json` prints. `reason` is there exactly when `ok` is false. */
export const GateCheckResultSchema = z
  .object({
    ok: z.boolean(),
    reason: GateCheckReasonSchema.optional(),
    detail: z.string(),
    computedAt: z.string().optional(),
    expiresAt: z.string().optional(),
    digest: Sha256Hex.optional(),
    changed: z.array(z.object({ path: z.string(), change: z.enum(['changed', 'missing', 'added']) }).strict()).optional(),
    changedCount: z.number().int().nonnegative().optional(),
  })
  .strict()
export type GateCheckResult = z.infer<typeof GateCheckResultSchema>

// The conditions that count toward `passed`: every one the verdict doesn't list in `advisory`
// (no-regression-gate.md sections 3a and 5). What a reader counts as blocking.
export function blockingConditions<C extends { name: string }>(verdict: { conditions: readonly C[]; advisory?: readonly string[] }): C[] {
  const advisory = new Set(verdict.advisory ?? [])
  return verdict.conditions.filter((c) => !advisory.has(c.name))
}

// A blast radius over a default limit, which warns and doesn't block (ADR-325).
export function blastRadiusWarns(verdict: { advisory?: readonly string[] }, c: { name: string; status: string }): boolean {
  return c.name === 'blast-radius' && c.status === 'fail' && (verdict.advisory ?? []).includes(c.name)
}

// What every surface says beside a blast radius that warns (ADR-325).
export const BLAST_RADIUS_WARNS_TEXT = "Over NEAT's default limit, which only warns. Set your own limit to make it block."
