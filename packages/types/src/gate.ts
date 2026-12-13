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

// The four built-in conditions. A condition provider (core's gate-providers.ts) can add
// conditions under other names, so a condition's `name` is any non-empty string.
export const GateConditionNameSchema = z.enum(['blast-radius', 'tests', 'no-new-divergence', 'security'])
export type GateConditionName = z.infer<typeof GateConditionNameSchema>

export const GateStatusSchema = z.enum(['pass', 'fail', 'unknown'])
export type GateStatus = z.infer<typeof GateStatusSchema>

export const GateConditionSchema = z.object({
  name: z.string().min(1),
  status: GateStatusSchema,
  // One line of human-facing evidence for the status (e.g. "2 new divergences",
  // "advisories disabled", "4 files, 1 service within ceiling 50/10").
  detail: z.string(),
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
  // The PR scope's evidence line (evidence-line.md §3, §4), present only when the verdict was
  // built with a live graph and a production environment resolved. Shown, never read by `passed`.
  evidence: EvidenceLineSchema.optional(),
  // Why `evidence` is absent. Absence is never read as static-only.
  evidenceAbsent: EvidenceAbsentSchema.optional(),
}).refine((v) => v.evidence === undefined || v.evidenceAbsent === undefined, {
  message: 'a verdict carries evidence or evidenceAbsent, never both',
  path: ['evidenceAbsent'],
})
export type NoRegressionGateVerdict = z.infer<typeof NoRegressionGateVerdictSchema>

// Inputs the gate cannot compute from the two graphs: the repo's test outcome (absent makes
// the tests condition `unknown`) and the blast-radius ceiling. Supplied by the caller (the
// action's workflow job, a host's check run).
export const GateInputSchema = z.object({
  tests: z.enum(['pass', 'fail']).optional(),
  blastRadius: z
    .object({ maxFiles: z.number().int().positive(), maxServices: z.number().int().positive() })
    .optional(),
})
export type GateInput = z.infer<typeof GateInputSchema>

// Where a gate provider's evidence lands in a stored gate run: the sandbox the app was
// booted in, the proofs a check produced, or the agent sessions it read.
export const GateEvidenceSectionSchema = z.enum(['sandbox', 'proofs', 'sessions'])
export type GateEvidenceSection = z.infer<typeof GateEvidenceSectionSchema>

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
})
export type GateRunRecord = z.infer<typeof GateRunRecordSchema>
