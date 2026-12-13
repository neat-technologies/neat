// The committed Recon suite file, `.neat/recon.yml` (docs/contracts/recon-suite.md, Recon D8).
// Suite policy only: budgets, personas, platforms, flows to add, skip or deny, block or warn per
// check, test-data names and auto-merge classes. It refers to `.neat/qa.json` steps by name and
// never repeats them. Every key is optional and unknown keys are rejected at every level.

import { z } from 'zod'
import { GateChangeClassSchema, GateConditionNameSchema } from './gate.js'

/** A persona, platform, test-data or deny-list name: lowercase letters, digits and dashes. */
export const ReconNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)

/**
 * A flow reference: `flow:<12 hex>` for a mined flow the repo accepted (recon-flows.md), or
 * `step:<name>` for a step in `.neat/qa.json`. The prefix is required.
 */
export const ReconFlowRefSchema = z.string().regex(/^(?:flow:[0-9a-f]{12}|step:.{1,100})$/)

/**
 * Conditions another contract holds required, which `checks` can never set to `warn`: the four
 * built-ins (ADR-277) and the two proof conditions (formal-proofs.md section 1).
 */
export const RECON_UNWARNABLE_CONDITIONS: readonly string[] = [
  ...GateConditionNameSchema.options,
  'proven-policies',
  'stated-conditions',
]

export const ReconSuiteSchema = z
  .object({
    version: z.literal(1).optional(),
    budgets: z
      .object({
        minutes: z.number().int().min(1).optional(),
        fixAttempts: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
    personas: z.array(ReconNameSchema).optional(),
    platforms: z.array(ReconNameSchema).optional(),
    flows: z
      .object({
        add: z.array(ReconFlowRefSchema).optional(),
        skip: z.array(ReconFlowRefSchema).optional(),
        deny: z.array(ReconNameSchema).optional(),
      })
      .strict()
      .optional(),
    checks: z
      .record(z.string().min(1), z.enum(['block', 'warn']))
      .superRefine((checks, ctx) => {
        for (const [name, level] of Object.entries(checks)) {
          if (level === 'warn' && RECON_UNWARNABLE_CONDITIONS.includes(name)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: 'cannot be set to warn' })
          }
        }
      })
      .optional(),
    testData: z
      .object({
        accounts: z.array(ReconNameSchema).optional(),
        seeds: z.array(ReconNameSchema).optional(),
        database: z.enum(['branch', 'seeded', 'staging']).optional(),
      })
      .strict()
      .optional(),
    autoMerge: z.object({ classes: z.array(GateChangeClassSchema) }).strict().optional(),
  })
  .strict()

export type ReconSuite = z.infer<typeof ReconSuiteSchema>

/** What the file leaves out: the default preset, from the planner and the control plane's maxima. */
export interface ReconSuitePreset {
  budgets: { minutes: number; fixAttempts: number }
  personas: string[]
  platforms: string[]
}

/** The suite a run runs under, resolved from the preset, base's file and head's file. */
export interface ResolvedReconSuite {
  budgets: { minutes: number; fixAttempts: number }
  personas: string[]
  platforms: string[]
  flows: { add: string[]; skip: string[]; deny: string[] }
  checks: Record<string, 'block' | 'warn'>
  testData: { accounts: string[]; seeds: string[]; database?: 'branch' | 'seeded' | 'staging' }
  autoMerge: { classes: z.infer<typeof GateChangeClassSchema>[] }
}
