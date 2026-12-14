// How much of a repository a scan, diff or gate actually covered (#1821, #1822).
// Absent means the producer doesn't report coverage. `complete: false` says the
// answer is real but partial: a file was skipped because parsing it crashed the
// parser, or the time budget ran out before every phase had read every file. It
// is a coverage note, never a failure by itself (ADR-282 decision 3).

import { z } from 'zod'

export const SkippedFileReasonSchema = z.enum(['native-abort'])
export type SkippedFileReason = z.infer<typeof SkippedFileReasonSchema>

export const ScanCoverageSchema = z.object({
  complete: z.boolean(),
  // Files left out of the extraction, repo-relative with forward slashes. A
  // 'native-abort' file crashed a native parser and was skipped on a restart.
  skippedFiles: z.array(z.object({ path: z.string(), reason: SkippedFileReasonSchema })).optional(),
  // The time budget, when it ran out: the limit, and the extraction phase that
  // was the first to be cut short (null when it can't be named).
  budget: z.object({ limitMs: z.number().int().positive(), stoppedInPhase: z.string().nullable() }).optional(),
  // Plain-language notes on what the answer may be missing that isn't a skipped file or
  // a budget, such as workspace imports NEAT couldn't link (ADR-291). A note, never a
  // failure.
  notes: z.array(z.string()).optional(),
})
export type ScanCoverage = z.infer<typeof ScanCoverageSchema>
