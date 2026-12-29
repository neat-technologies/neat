import { z } from 'zod'
import { UnknownVersionSchema } from './nodes.js'
import { ScanCoverageSchema } from './coverage.js'

// The security card (ADR-274, docs/contracts/security-card.md): the work order for
// one known vulnerability in one service, parallel to the incident card. One card
// per (advisory, dependency version, service), composed purely from the graph and
// an advisory snapshot. Every claim carries its provenance.

// The reachability ladder (security-card.md §2): the highest step the evidence
// supports. `present` is context, never a finding. `reachable-release-change` sits
// below `reachable-static`: a call path reaches code the fix release changed, but no
// fix commit narrowed the release to the advisory's own change, and the advisory
// doesn't name the symbol reached, so the release's unrelated changes can't be
// ruled out. `precondition-unmet` (ADR-292) is a `reachable-static` path whose every
// call site was read and fails the option guard the fix's changed code runs under:
// the code is reached, but not in the configuration the advisory is about. It is
// shown, never counted as exploitable and never a gate fail.
export const ReachabilityLevelSchema = z.enum([
  'present',
  'imported',
  'precondition-unmet',
  'reachable-release-change',
  'reachable-static',
  'reachable-observed',
])
export type ReachabilityLevel = z.infer<typeof ReachabilityLevelSchema>

export const SecuritySeverityLabelSchema = z.enum(['critical', 'high', 'moderate', 'low', 'unknown'])
export type SecuritySeverityLabel = z.infer<typeof SecuritySeverityLabelSchema>

export const SecurityCardAdvisorySchema = z.object({
  id: z.string(),
  aliases: z.array(z.string()),
  summary: z.string(),
  severity: z.object({ label: SecuritySeverityLabelSchema, cvss: z.string().optional() }),
  cwe: z.array(z.string()),
  published: z.string().optional(),
  modified: z.string(),
  // When the advisory snapshot was taken (advisory-cache.md §3).
  asOf: z.string(),
})

export const SecurityCardDependencySchema = z.object({
  id: z.string(),
  ecosystem: z.string(),
  name: z.string(),
  version: z.string(),
  scope: z.enum(['direct', 'transitive']),
  dev: z.boolean(),
  introducedBy: z.array(z.string()),
  manifest: z.object({ file: z.string(), line: z.number().int().nonnegative().optional() }),
})

export const SecurityImporterSchema = z.object({
  file: z.string(),
  symbol: z.string().optional(),
  line: z.number().int().nonnegative(),
  // The names the import binds locally (dependency-inventory.md §4).
  bindings: z.array(z.string()).optional(),
  provenance: z.literal('EXTRACTED'),
})

export const SecurityReachabilitySchema = z.object({
  level: ReachabilityLevelSchema,
  grain: z.enum(['symbol', 'file', 'package']),
  grainSource: z.enum(['fix-diff', 'curated', 'package']),
  changedInFix: z.array(
    z.object({
      symbol: z.string(),
      file: z.string(),
      namedInAdvisory: z.boolean(),
      // The advisory's fix commit touches this symbol (security-card.md §2c). Set
      // only when `fixScope` is 'fix-commit'.
      inFixCommit: z.boolean().optional(),
    }),
  ),
  // What the changed set is scoped to (security-card.md §2c): 'fix-commit' when a
  // fix commit the advisory references was read and narrowed the release diff,
  // 'release' when the whole fix release counts. Absent without a fix-diff.
  fixScope: z.enum(['fix-commit', 'release']).optional(),
  importers: z.array(SecurityImporterSchema),
  path: z
    .array(
      z.object({
        from: z.string(),
        to: z.string(),
        provenance: z.enum(['EXTRACTED', 'OBSERVED', 'INFERRED']),
        // The function the hop's call reaches when its target holds no symbols of its
        // own (the Go standard library): `path/filepath.Dir`.
        callee: z.string().optional(),
      }),
    )
    .nullable(),
  // The operating systems an advisory is limited to (OSV `goos`), and whether this
  // service builds for one of them (security-card.md §2e). Absent when the advisory
  // names no OS. `target` is the OS read from the service's Dockerfile image, absent
  // when NEAT can't tell; `applies` is set only when `target` is.
  platform: z
    .object({
      goos: z.array(z.string()),
      target: z.object({ os: z.string(), image: z.string() }).optional(),
      applies: z.boolean().optional(),
    })
    .optional(),
  observed: z.array(
    z.object({
      source: z.enum(['instrumentation-scope', 'stack-frame']),
      locus: z.string().optional(),
      at: z.string(),
      provenance: z.literal('OBSERVED'),
    }),
  ),
  supporting: z.array(z.object({ kind: z.literal('importer-observed'), symbol: z.string(), at: z.string() })),
  // The fix's option precondition checked against the service's call sites
  // (security-card.md §2d, ADR-292). Set when a call path reached the advisory's own
  // change and the fix commit's changed code sits under option guards.
  precondition: z
    .object({
      status: z.enum(['met', 'unmet', 'unchecked']),
      // The guards in words: a conjunction per changed hunk, joined by "or".
      guards: z.string(),
      sites: z.array(
        z.object({
          file: z.string(),
          line: z.number().int().nonnegative(),
          verdict: z.enum(['met', 'unmet', 'unreadable']),
          detail: z.string(),
        }),
      ),
    })
    .optional(),
  // The enabled n8n workflow steps of a node type the advisory names (security-card.md
  // §2f). Absent when the advisory names no node NEAT maps, or no step has one.
  // `steps` is capped and `more` counts the rest. `disabled` counts the steps of the type
  // n8n doesn't run, which reach nothing.
  workflowSteps: z
    .object({
      steps: z.array(
        z.object({
          workflow: z.string(),
          step: z.string(),
          symbol: z.string(),
          file: z.string(),
          line: z.number().int().nonnegative(),
          type: z.string(),
          typeVersion: z.number().optional(),
          provenance: z.literal('EXTRACTED'),
        }),
      ),
      more: z.number().int().nonnegative(),
      disabled: z.number().int().nonnegative(),
    })
    .optional(),
  method: z.literal('call-graph, no dataflow'),
  limits: z.array(z.string()),
})

// The fix loop (G2, security-card.md §4): a purely-computed remediation for the
// dependency, aggregated across ALL its matched advisories so one bump clears
// them. `bump-to-fixedIn.to` is the lowest same-major (non-breaking) version
// clearing every advisory; `via` names the direct parent(s) for a transitive
// dependency (empty for a direct one, or when a parent can't be attributed).
// `remove-or-replace` when there is no non-breaking bump; `majorTo` carries the
// breaking fix when one exists, so an agent can take it over removal.
export const SecurityFixActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bump-to-fixedIn'), to: z.string(), via: z.array(z.string()) }),
  // `majorTo` is set when a fix exists but clearing every advisory on the
  // dependency needs a major (breaking) bump, so an agent can still choose it.
  z.object({ kind: z.literal('remove-or-replace'), reason: z.string(), majorTo: z.string().optional() }),
])
export type SecurityFixAction = z.infer<typeof SecurityFixActionSchema>

export const SecurityCardSchema = z.object({
  kind: z.literal('security'),
  id: z.string(),
  service: z.string(),
  advisory: SecurityCardAdvisorySchema,
  dependency: SecurityCardDependencySchema,
  // `action` is additive and optional pending Deniz's lock on the §4 shape
  // (filed via orch); buildSecurityCard always sets it.
  fix: z.object({ fixedIn: z.array(z.string()).nullable(), action: SecurityFixActionSchema.optional() }),
  reachability: SecurityReachabilitySchema,
  coverage: z.object({ instrumented: z.enum(['yes', 'no', 'unknown']) }),
  headline: z.string(),
})
export type SecurityCard = z.infer<typeof SecurityCardSchema>

// What a security scan read from (advisory-cache.md §2). `disabled` means
// NEAT_ADVISORIES=off: a surface says "advisories disabled", never "no
// vulnerabilities".
export const AdvisorySourceSchema = z.enum(['mirror', 'osv', 'disabled'])

// GET /graph/security/reachable-cves (security-card.md §5, §6). `findings` are
// the ranked cards at `imported` or above; `present` cards are context, never
// findings, and come back separately.
export const SecurityScanResultSchema = z.object({
  advisories: AdvisorySourceSchema,
  asOf: z.string().nullable(),
  // Packages served from a cache past its refresh because the refresh failed.
  stale: z.number().int().nonnegative(),
  errors: z.array(z.string()),
  // DependencyNodes checked.
  inventory: z.number().int().nonnegative(),
  findings: z.array(SecurityCardSchema),
  context: z.array(SecurityCardSchema),
  // How much of the repository the scan covered (coverage.ts). Absent on a
  // daemon's live-graph answer, which isn't an extraction run.
  coverage: ScanCoverageSchema.optional(),
  // Versions the repo doesn't pin, per service: their advisories can't be matched,
  // so the answer says so rather than "none found" (dependency-inventory.md §3).
  unknownVersions: z.array(UnknownVersionSchema.extend({ service: z.string() })).optional(),
})
export type SecurityScanResult = z.infer<typeof SecurityScanResultSchema>

// GET /graph/security/is-reachable: one package's answer. At dependency grain,
// `reachable` is true when a known-vulnerable version of the package is imported
// by first-party code (`level` at `imported` or above). At symbol grain it is
// true when an EXTRACTED call path runs from the service's code to the named
// function (security-card.md §2). `level` is the highest step any card reaches, null when
// no advisory matches the package or it isn't in the inventory.
export const ReachabilityAnswerSchema = SecurityScanResultSchema.extend({
  package: z.string(),
  // `dependency`: is an affected version imported. `symbol`: does a call path
  // from the service's code reach the named function in the package.
  grain: z.enum(['dependency', 'symbol']),
  reachable: z.boolean(),
  level: ReachabilityLevelSchema.nullable(),
  symbol: z.string().optional(),
  // The call path, at symbol grain, when one was found.
  path: SecurityReachabilitySchema.shape.path.optional(),
  // Why a symbol-grain answer is false or limited.
  limits: z.array(z.string()).optional(),
})
export type ReachabilityAnswer = z.infer<typeof ReachabilityAnswerSchema>

// One vulnerability in a before/after comparison (security-card.md §6,
// `scan_diff`). The same advisory, package and service on both sides is the
// same entry whatever the version, so a bump that stays affected reads as
// still present, not as one removed and one introduced. `before` / `after` is
// that side's card, null where the side has none.
export const SecurityDiffEntrySchema = z.object({
  advisoryId: z.string(),
  ecosystem: z.string(),
  package: z.string(),
  service: z.string(),
  before: SecurityCardSchema.nullable(),
  after: SecurityCardSchema.nullable(),
})
export type SecurityDiffEntry = z.infer<typeof SecurityDiffEntrySchema>

// GET /graph/security/scan-diff: the known vulnerabilities a change introduced,
// removed and left in place. Findings (`imported` and above) are compared;
// matches that are only in the lockfile move in `context`, never as findings.
// Both sides are judged against one advisory snapshot, so a difference is the
// change's, not the advisory feed's.
export const SecurityDiffSchema = z.object({
  advisories: AdvisorySourceSchema,
  asOf: z.string().nullable(),
  stale: z.number().int().nonnegative(),
  errors: z.array(z.string()),
  base: z.object({ ref: z.string(), inventory: z.number().int().nonnegative() }),
  head: z.object({ ref: z.string(), inventory: z.number().int().nonnegative() }),
  introduced: z.array(SecurityDiffEntrySchema),
  removed: z.array(SecurityDiffEntrySchema),
  stillPresent: z.array(SecurityDiffEntrySchema),
  context: z.object({ introduced: z.array(SecurityDiffEntrySchema), removed: z.array(SecurityDiffEntrySchema) }),
  // How much of the two checkouts the diff covered (coverage.ts), both sides together.
  coverage: ScanCoverageSchema.optional(),
  // What head uses isn't known by the gate's rule (no-regression-gate.md section 3), so no finding says nothing of it.
  packagesUnknown: z.string().min(1).max(200).optional(),
  // Versions the head checkout doesn't pin: their advisories can't be matched on
  // either side (dependency-inventory.md §3).
  unknownVersions: z.array(UnknownVersionSchema.extend({ service: z.string() })).optional(),
})
export type SecurityDiff = z.infer<typeof SecurityDiffSchema>
