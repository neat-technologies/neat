// `neat.json` (ADR-333): one settings file at the repository root, in place of `.neat/qa.json`,
// `.neat/recon.yml`, `.neat/stubs.json` and `policy.json`. Each key keeps the shape and limits of the
// file it came from. Recorded traffic, stated conditions and saved journeys are not in it: NEAT stores
// them. Every key is optional, and an unknown key is rejected at every level.

import { z } from 'zod'
import { QaConfigSchema, STUB_FIXTURES_LIMIT, StubFixtureSchema, stubFixtureKey } from './sandbox.js'
import { ReconFlowRefSchema, ReconNameSchema, ReconSuiteSchema } from './recon.js'
import {
  BlastRadiusRuleSchema,
  CompatibilityRuleSchema,
  ConditionRuleSchema,
  FieldGuardRuleSchema,
  OpenApiRuleSchema,
  OwnershipRuleSchema,
  PolicySchema,
  ProvenanceRuleSchema,
  StructuralRuleSchema,
} from './policy.js'

export const NEAT_JSON_PATH = 'neat.json'

/**
 * A journey reference: `journey:<12 hex>` for a journey NEAT saved, or what `.neat/recon.yml` already
 * accepts (`flow:<12 hex>` for a mined flow, `step:<name>` for an entry in `steps`).
 */
export const NeatJourneyRefSchema = z.union([z.string().regex(/^journey:[0-9a-f]{12}$/), ReconFlowRefSchema])

const qa = QaConfigSchema.shape

// policy.json's shapes strip a key they don't name. neat.json's are strict, as every other part is, so a
// misspelled key inside a policy or a rule is an error rather than a setting that silently does nothing.
// policy.json's own reader is unchanged.
export const NeatPolicyRuleSchema = z.discriminatedUnion('type', [
  StructuralRuleSchema.strict(),
  CompatibilityRuleSchema.strict(),
  ProvenanceRuleSchema.strict(),
  OwnershipRuleSchema.strict(),
  BlastRadiusRuleSchema.strict(),
  FieldGuardRuleSchema.strict(),
  OpenApiRuleSchema.strict(),
  ConditionRuleSchema.strict(),
])
export const NeatPolicySchema = PolicySchema.extend({ rule: NeatPolicyRuleSchema }).strict()

export const NeatJsonSchema = z
  .object({
    $schema: z.string().url().optional(),
    version: z.literal(1).optional(),
    app: qa.app,
    routes: qa.routes,
    steps: qa.steps,
    cases: qa.cases,
    stubs: z
      .array(StubFixtureSchema)
      .max(STUB_FIXTURES_LIMIT)
      .superRefine((fixtures, ctx) => {
        const seen = new Set<string>()
        fixtures.forEach((f, i) => {
          const key = stubFixtureKey(f)
          if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i], message: `two fixtures for ${key}` })
          seen.add(key)
        })
      })
      .optional(),
    journeys: z
      .object({
        add: z.array(NeatJourneyRefSchema).optional(),
        skip: z.array(NeatJourneyRefSchema).optional(),
        deny: z.array(ReconNameSchema).optional(),
      })
      .strict()
      .optional(),
    recon: ReconSuiteSchema.omit({ version: true, flows: true }).optional(),
    policies: z
      .array(NeatPolicySchema)
      .superRefine((policies, ctx) => {
        const seen = new Set<string>()
        policies.forEach((p, i) => {
          if (seen.has(p.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'id'], message: 'duplicate policy id' })
          seen.add(p.id)
        })
      })
      .optional(),
    behaviour: z
      .object({
        // Pull requests NEAT reports on before it blocks (the Training Phase). Default 10.
        training: z.object({ pullRequests: z.number().int().min(0).max(1000).optional() }).strict().optional(),
        // A flaky test: retry, and open a pull request that fixes it (`fix-pr`, the default), or say so only (`note`).
        flaky: z.enum(['fix-pr', 'note']).optional(),
        // Where Sniper's fixes go. Only `branch`, the pull request's own branch, is decided.
        sniperFixes: z.enum(['branch']).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type NeatJson = z.infer<typeof NeatJsonSchema>
