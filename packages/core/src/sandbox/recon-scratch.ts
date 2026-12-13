import type { ErrorEvent } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { handleSpan, readErrorEvents, type IngestContext } from '../ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../otel.js'
import { RECON_ENV } from '../recon-coverage.js'

// A Recon run's scratch graph, one per side (recon-oracles.md section 1, neat#1982). A copy
// of that side's extracted graph with the run's own spans ingested into it through the
// ordinary ingest path: no new ingest code. In memory only; nothing here is persisted or
// merged into the project graph.

export { RECON_ENV }

/** One side of a run, as the oracles read it. */
export interface ScratchSide {
  /** The extracted graph plus the run's runtime edges. */
  graph: NeatGraph
  /** The incidents the run's spans recorded, from the side's own temporary errors file. */
  incidents: ErrorEvent[]
  /** How many spans the side's sink held. 0 means the run produced none (`no-run-spans`). */
  spans: number
  /** The sink hit its cap and stopped storing spans (`sink-truncated`): the graph is missing some. */
  truncated: boolean
}

/**
 * The record the sink appends as its last line when it hits its cap and stops storing
 * (recon-oracles.md section 2). Never an OTLP body.
 */
export const SINK_TRUNCATED_RECORD = '{"neatSinkTruncated":true}'

/**
 * The sink's file: one OTLP/JSON export body per line (recon-oracles.md section 2). A line
 * that is not JSON is counted and skipped; the bodies that parsed are still read.
 */
export function readSinkBodies(text: string): { bodies: OtlpTracesRequest[]; malformed: number; truncated: boolean } {
  const bodies: OtlpTracesRequest[] = []
  let malformed = 0
  let truncated = false
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    if (line.trim() === SINK_TRUNCATED_RECORD) {
      truncated = true
      continue
    }
    try {
      bodies.push(JSON.parse(line) as OtlpTracesRequest)
    } catch {
      malformed++
    }
  }
  return { bodies, malformed, truncated }
}

/**
 * Build one side's scratch graph. Every span is ingested under `RECON_ENV`, so the run's
 * runtime edges are keyed apart from production's (env-dimension.md) even when an app's SDK
 * drops the resource attribute NEAT sets.
 */
export async function buildScratchGraph(input: {
  extracted: NeatGraph
  bodies: readonly OtlpTracesRequest[]
  scanPath: string
  errorsPath: string
  /** From `readSinkBodies`: the sink recorded that it hit its cap. */
  truncated?: boolean
}): Promise<ScratchSide> {
  const graph = input.extracted.copy() as NeatGraph
  const ctx: IngestContext = { graph, errorsPath: input.errorsPath, scanPath: input.scanPath }
  let spans = 0
  for (const body of input.bodies) {
    for (const span of parseOtlpRequest(body)) {
      spans++
      await handleSpan(ctx, { ...span, env: RECON_ENV })
    }
  }
  return { graph, incidents: await readErrorEvents(input.errorsPath), spans, truncated: input.truncated ?? false }
}
