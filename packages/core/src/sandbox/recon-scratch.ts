import type { ErrorEvent } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { handleSpan, readErrorEvents, type IngestContext } from '../ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest, type ParsedSpan } from '../otel.js'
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
  /** What the side's spans showed, by kind (recon-oracles.md section 3, "A pass says what the run saw"). */
  observed: ObservedKinds
  /**
   * The package.json scripts that name NEAT's preload, when the sandbox added none for that reason alone
   * (recon-oracles.md, "An app that carries its own preload"). A side with no spans then says the start
   * that ran may not use them.
   */
  preloadScripts?: string[]
}

/** Counts of what a run's spans showed: an oracle's pass names them, so "nothing new" says how much it saw. */
export interface ObservedKinds {
  server: number
  routed: number
  outbound: number
  database: number
  messaging: number
}

const SPAN_KIND_SERVER = 2
const SPAN_KIND_CLIENT = 3

function kindOf(span: ParsedSpan, observed: ObservedKinds): void {
  if (span.dbSystem) observed.database++
  else if (span.messagingSystem) observed.messaging++
  else if (span.kind === SPAN_KIND_SERVER) {
    observed.server++
    if (typeof span.attributes['http.route'] === 'string' && span.attributes['http.route'] !== '') observed.routed++
  } else if (span.kind === SPAN_KIND_CLIENT) observed.outbound++
}

/**
 * The sink's span file: one OTLP/JSON export body per line (recon-oracles.md section 2). A line
 * that is not JSON is counted and skipped; the bodies that parsed are still read. Truncation is
 * never read from here: the sink records it out of band (`readSink`, sink.ts), so no body can
 * fake or hide it.
 */
export function readSinkBodies(text: string): { bodies: OtlpTracesRequest[]; malformed: number } {
  const bodies: OtlpTracesRequest[] = []
  let malformed = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      bodies.push(JSON.parse(line) as OtlpTracesRequest)
    } catch {
      malformed++
    }
  }
  return { bodies, malformed }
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
  /** From `readSink`: the sink's out-of-band flag says it hit its cap. */
  truncated?: boolean
}): Promise<ScratchSide> {
  const graph = input.extracted.copy() as NeatGraph
  const ctx: IngestContext = { graph, errorsPath: input.errorsPath, scanPath: input.scanPath }
  let spans = 0
  const observed: ObservedKinds = { server: 0, routed: 0, outbound: 0, database: 0, messaging: 0 }
  for (const body of input.bodies) {
    for (const span of parseOtlpRequest(body)) {
      spans++
      kindOf(span, observed)
      await handleSpan(ctx, { ...span, env: RECON_ENV })
    }
  }
  return { graph, incidents: await readErrorEvents(input.errorsPath), spans, truncated: input.truncated ?? false, observed }
}
