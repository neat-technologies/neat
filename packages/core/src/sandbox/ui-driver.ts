import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  UiDriverCompareOutputSchema,
  UiDriverReplayOutputSchema,
  UiDriverVisitOutputSchema,
  type UiComparison,
  type UiDriverReplayOutput,
  type UiSideResult,
} from '@neat.is/types'

// Where core keeps the UI driver, and how it reads the driver's answer (recon-ui.md section 2).
// The driver is a static `.mjs` asset in `packages/core/ui-driver/`, shipped beside `proto/` and
// copied as text into the UI driver image's build context. Core never imports it at runtime.

/** The driver asset's path, from the source tree (two levels up) or the built bundle (one). */
export function uiDriverPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url))
  for (const up of [['..', '..'], ['..']]) {
    const candidate = path.resolve(here, ...up, 'ui-driver', 'driver.mjs')
    if (existsSync(candidate)) return candidate
  }
  return null
}

export type UiDriverOutput =
  | { kind: 'visit'; side: UiSideResult }
  | { kind: 'compare'; comparisons: UiComparison[] }
  | { kind: 'replay'; replays: UiDriverReplayOutput['replays'] }

/**
 * The driver's last stdout line, checked against the result shape. Anything else, including a
 * field the shape doesn't have, is null: the run reads it as the driver not answering, never as
 * a pass. Strict, so nothing beyond names, classes and counts gets through.
 */
export function parseUiDriverOutput(stdout: string): UiDriverOutput | null {
  let raw: unknown
  try {
    raw = JSON.parse(stdout.trim().split('\n').pop() ?? '')
  } catch {
    return null
  }
  const visit = UiDriverVisitOutputSchema.safeParse(raw)
  if (visit.success) return { kind: 'visit', side: { runs: visit.data.runs } }
  const compare = UiDriverCompareOutputSchema.safeParse(raw)
  if (compare.success) return { kind: 'compare', comparisons: compare.data.comparisons }
  // A recorded UI flow's replay (recon-ui-flows.md section 3).
  const replay = UiDriverReplayOutputSchema.safeParse(raw)
  if (replay.success) return { kind: 'replay', replays: replay.data.replays }
  return null
}
