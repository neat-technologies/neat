import { z } from 'zod'
import { ReconFindingIdSchema, RECON_FINDING_STEPS_LIMIT } from './recon-findings.js'
import { ReconNameSchema } from './recon.js'

// An agent's proposed change to the Recon suite (recon-suite.md section 9, Recon S5, neat-infra#506).
// Core builds it and checks it; a consumer (the MCP tool, the hosted suite pull request) applies the two
// files as they are and writes none of its own. Draft with the contract section.

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/)
const FlowRef = z.string().regex(/^flow:[0-9a-f]{12}$/)

/** The largest file text a change carries. qa.json holds at most 100 steps of bounded size, so this is generous. */
export const RECON_SUITE_FILE_LIMIT = 1_000_000

/**
 * One tightening, from the closed set recon-agents.md rule 18 allows an agent to propose:
 * - `flows.add`: a mined flow accepted, with its steps committed to qa.json;
 * - `qa.steps`: a backed-up finding's steps committed to qa.json;
 * - `platforms`: a platform added;
 * - `checks.block`: a condition moved from `warn` to `block` (or named `block` where it would warn).
 * Nothing else is a tightening an agent may propose.
 */
export const ReconSuiteTighteningSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('flows.add'), ref: FlowRef }).strict(),
  z.object({ kind: z.literal('qa.steps'), finding: ReconFindingIdSchema, steps: z.number().int().min(1).max(RECON_FINDING_STEPS_LIMIT) }).strict(),
  z.object({ kind: z.literal('platforms'), name: ReconNameSchema }).strict(),
  z.object({ kind: z.literal('checks.block'), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) }).strict(),
])
export type ReconSuiteTightening = z.infer<typeof ReconSuiteTighteningSchema>

/**
 * Why a finding's steps were not proposed (recon-suite.md section 9):
 * - `not-backed-up`: its replay didn't regress (pre-existing, not reproduced, or refused by `recon-repro`);
 * - `failed-on-base`: a step that failed on head failed on base too, so the step would fail on the default branch;
 * - `destructive-get`: a step is a destructive GET under the suite's deny list;
 * - `header`: a step sends a header other than `accept` or `content-type`;
 * - `credential`: a step's request holds a credential-shaped value;
 * - `listed`: qa.json already holds its steps;
 * - `qa-steps-cap`: it would take qa.json past its 100 steps;
 * - `unmatched`: the replay names a finding the pass doesn't hold.
 */
export const ReconFindingRefusalReasonSchema = z.enum([
  'not-backed-up',
  'failed-on-base',
  'destructive-get',
  'header',
  'credential',
  'listed',
  'qa-steps-cap',
  'unmatched',
])
export type ReconFindingRefusalReason = z.infer<typeof ReconFindingRefusalReasonSchema>

const FileHashes = z.object({ qaJsonHash: Sha256Hex, reconFileHash: Sha256Hex }).strict()
const NewFile = z.object({ text: z.string().min(1).max(RECON_SUITE_FILE_LIMIT), hash: Sha256Hex }).strict()

/**
 * A whole suite change: the new text of each file it changes, what it was built against, and what it tightens.
 * - `files`: the new `.neat/qa.json` and `.neat/recon.yml`, written by core, each with the sha256 of its text so a
 *   consumer can show it carried it unchanged. A file the change leaves alone is absent. A consumer commits them as
 *   they are.
 * - `basis`: sha256 of each file as read (of the empty string when absent). A consumer applies nothing unless the
 *   files it is about to replace still hash to these.
 * - `tightening`: what the change does, at least one entry, all from the closed set. Source-free: ids, names, counts.
 * - `refused`: findings left out and why. Ids and reasons only.
 */
export const ReconSuiteChangeSchema = z
  .object({
    version: z.literal(1),
    files: z
      .object({ qaJson: NewFile.optional(), reconYml: NewFile.optional() })
      .strict()
      .refine((f) => f.qaJson !== undefined || f.reconYml !== undefined, { message: 'a change changes a file' }),
    basis: FileHashes,
    tightening: z.array(ReconSuiteTighteningSchema).min(1).max(200),
    refused: z.array(z.object({ finding: ReconFindingIdSchema, reason: ReconFindingRefusalReasonSchema }).strict()).max(100),
  })
  .strict()
export type ReconSuiteChange = z.infer<typeof ReconSuiteChangeSchema>
