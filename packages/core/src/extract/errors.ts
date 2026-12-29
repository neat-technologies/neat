// ADR-065 — loud failure mode for static extraction.
//
// Per-file extraction failures used to land as a single `console.warn` line
// with no aggregate count and no on-disk record. The 2026-05-12 medusa
// experiment ran `neat init` against ~90 files that all silently failed
// extraction with "Invalid argument"; the snapshot shipped with those files
// missing, the user had no signal it had happened, and the divergence query
// couldn't surface gaps it didn't know it had.
//
// This module is the failure-mode plumbing: a process-local sink that every
// producer appends to when a per-file parse fails, with helpers to drain the
// sink to `<projectDir>/neat-out/errors.ndjson` and to surface the aggregate
// count in init / watch banners.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { EdgeEvidence, ExtractionCoverage } from '@neat.is/types'
import { appendLedgerRecords } from '../ledger-write.js'
import { TextLimitError } from '../safe-parse.js'

export interface ExtractionError {
  // Producer name (e.g. "http", "services", "infra docker-compose"). Stable
  // human-readable identifier for logs and contract assertions.
  producer: string
  // Absolute or relative path of the file that failed. Stored verbatim from
  // the call site; no normalisation here.
  file: string
  // The error's `.message`. Stringified if the throw value wasn't an Error.
  error: string
  // Optional stack trace (captured at the call site). Useful for diagnosing
  // tree-sitter "Invalid argument" cases where the message alone is generic.
  stack?: string
  // ISO timestamp of when the error was recorded.
  ts: string
  // Discriminator for `errors.ndjson` consumers — separates extract failures
  // from OTel error events that share the same file (ADR-033).
  source: 'extract'
  // The file was past a limit in safe-parse.ts, so nothing in it was read, or it holds a
  // pattern repo-globs.ts doesn't read.
  refused?: true
}

// The producer of a refused pattern's entry.
export const REFUSED_PATTERN = 'repo patterns'

const sink: ExtractionError[] = []

// Record a per-file extraction failure. Preserves the visible warn line so
// existing scripts/CI consumers still see a per-file message; appends to the
// process-local sink so the aggregate count + sidecar write can fire later.
export function recordExtractionError(
  producer: string,
  file: string,
  err: unknown,
): void {
  const e = err instanceof Error ? err : new Error(String(err))
  const refused = e instanceof TextLimitError || producer === REFUSED_PATTERN
  if (e instanceof TextLimitError && e.file) file = e.file
  sink.push({
    producer,
    file,
    error: e.message,
    stack: e.stack,
    ts: new Date().toISOString(),
    source: 'extract',
    ...(refused ? { refused: true as const } : {}),
  })
  // Visible warn preserved (pre-ADR-065 callers logged this). Banners
  // aggregate, but per-file context still useful for tail -f sessions.
  console.warn(`[neat] ${producer} skipped ${file}: ${e.message}`)
}

// The files a pass could not read in full, each once, relative to the scan with forward slashes.
export function refusedFilesOf(errors: readonly ExtractionError[], scanPath: string): string[] {
  const shown = errors
    .filter((e) => e.refused)
    .map((e) => (path.isAbsolute(e.file) ? path.relative(scanPath, e.file) : e.file).split(path.sep).join('/') || '.')
  return [...new Set(shown)].sort()
}

/** Record the patterns of a file that weren't read, once a pass: several phases read the same file. */
export function recordRefusedPatterns(file: string, refused: readonly Error[]): void {
  for (const err of refused) {
    if (sink.some((e) => e.producer === REFUSED_PATTERN && e.file === file && e.error === err.message)) continue
    recordExtractionError(REFUSED_PATTERN, file, err)
  }
}

/**
 * The result of an extraction that read every pattern, for the security commands. They have no
 * `unknown` to give, so one that was left unread is an error rather than a clean scan.
 */
export function requireEveryPattern<T extends { errorEntries?: readonly ExtractionError[] } | void>(result: T): T {
  const refused = result?.errorEntries?.find((e) => e.producer === REFUSED_PATTERN)
  if (refused) throw new Error(`${refused.file}: ${refused.error}`)
  return result
}

// Drain all queued errors. Idempotent — subsequent calls return an empty
// array until new errors land. Callers (extractFromDirectory) drain at start
// to clear stale state from prior runs, then drain again at end to collect
// the pass's failures.
export function drainExtractionErrors(): ExtractionError[] {
  return sink.splice(0, sink.length)
}

// Read-only count of currently-queued errors. Used by callers that want the
// count without consuming the sink (the banner case — we want the count for
// display and the entries for `errors.ndjson`).
export function pendingExtractionErrors(): number {
  return sink.length
}

// Append the drained entries to `<projectDir>/neat-out/errors.ndjson`. The
// file is shared with OTel error events (per ADR-033); the `source: 'extract'`
// discriminator separates them for consumers. Creates the directory if
// missing. Append-only, and scrubbed of credentials on the way in: a parser's
// message can quote the offending source line (the yaml package does), which
// may be a `PASSWORD=` line from a compose file.
export async function writeExtractionErrors(
  errors: ExtractionError[],
  errorsPath: string,
): Promise<void> {
  await appendLedgerRecords(errorsPath, errors)
}

// ─────────────────────────────────────────────────────────────────────────
// #883 — extraction coverage in the query surface.
//
// errors.ndjson is append-only and shared with OTel error events, so it can't
// answer "is the CURRENT graph complete?" — its extract lines accumulate across
// every pass. This sidecar is overwritten each full pass (zero included), so it
// always reflects the latest coverage, and a daemon reads it to put the count on
// /health. Without it, a partial extraction is invisible to anything querying
// the graph.
// ─────────────────────────────────────────────────────────────────────────

// The health sidecar sits beside errors.ndjson and mirrors its per-project
// naming: errors.ndjson → extraction-health.json;
// errors.<project>.ndjson → extraction-health.<project>.json.
export function extractionHealthPathFor(errorsPath: string): string {
  const dir = path.dirname(errorsPath)
  const suffix = path.basename(errorsPath).replace(/^errors/, '').replace(/\.ndjson$/, '')
  return path.join(dir, `extraction-health${suffix}.json`)
}

// Up to this many failed-file paths are sampled into the sidecar; the count is
// always exact, the list is a bounded aid.
const HEALTH_FILE_SAMPLE = 100

// Overwrite the sidecar with this pass's coverage. Called on every full pass so
// a clean re-run clears a prior gap (skippedFiles: 0). Best-effort at the call
// site; failure to write never fails extraction.
export async function writeExtractionHealth(
  errors: ExtractionError[],
  healthPath: string,
  now: string = new Date().toISOString(),
  routePrefixGaps: UnresolvedRoutePrefixNote[] = [],
): Promise<void> {
  const byProducer: Record<string, number> = {}
  for (const e of errors) byProducer[e.producer] = (byProducer[e.producer] ?? 0) + 1
  const coverage: ExtractionCoverage = {
    skippedFiles: errors.length,
    byProducer,
    files: errors.slice(0, HEALTH_FILE_SAMPLE).map((e) => e.file),
    updatedAt: now,
  }
  // Absent on a pass with no gap, so a service with no Python mounts reads as
  // it always has.
  if (routePrefixGaps.length > 0) {
    coverage.unresolvedRoutePrefixes = {
      count: routePrefixGaps.length,
      items: routePrefixGaps.slice(0, HEALTH_FILE_SAMPLE),
    }
  }
  await fs.mkdir(path.dirname(healthPath), { recursive: true })
  await fs.writeFile(healthPath, JSON.stringify(coverage), 'utf8')
}

// Read the coverage sidecar. Returns undefined when absent or malformed —
// discovery is convenience, never fatal, so a missing/garbled file just means
// "no recorded coverage," not an error.
export async function readExtractionHealth(
  healthPath: string,
): Promise<ExtractionCoverage | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(healthPath, 'utf8')
  } catch {
    return undefined
  }
  try {
    const obj = JSON.parse(raw) as ExtractionCoverage
    if (typeof obj?.skippedFiles !== 'number' || !obj.byProducer || !Array.isArray(obj.files)) {
      return undefined
    }
    return obj
  } catch {
    return undefined
  }
}

// ADR-065 — `NEAT_STRICT_EXTRACTION=1` makes any per-file extraction failure
// cause the calling command to exit non-zero. Default is forgiving (banner
// only). The check is at the caller (cli.ts / server.ts / watch.ts) so the
// extraction phase itself stays library-shaped.
export function isStrictExtractionEnabled(): boolean {
  const raw = process.env.NEAT_STRICT_EXTRACTION
  return raw === '1' || raw === 'true'
}

// Format the unconditional summary banner. Zero errors is a positive signal
// ("0 files skipped") so callers print this even on clean runs.
export function formatExtractionBanner(count: number): string {
  if (count === 1) return `[neat] 1 file skipped due to parse errors`
  return `[neat] ${count} files skipped due to parse errors`
}

// ─────────────────────────────────────────────────────────────────────────
// #2270: route mount prefixes left unresolved.
//
// A FastAPI / Flask route under a mount prefix NEAT can't resolve statically (an
// env-only value, a computed string) keeps the prefix the per-file reader
// composes, so its RouteNode won't fuse with the span's full path. The gap is
// recorded here with its reason rather than guessed, and lands on the
// extraction-health sidecar (`coverage.unresolvedRoutePrefixes` on /health).

export interface UnresolvedRoutePrefixNote {
  service: string
  file: string
  line: number
  expression: string
  reason: string
}

const routePrefixSink: UnresolvedRoutePrefixNote[] = []

export function noteUnresolvedRoutePrefix(note: UnresolvedRoutePrefixNote): void {
  routePrefixSink.push(note)
}

export function drainUnresolvedRoutePrefixes(): UnresolvedRoutePrefixNote[] {
  return routePrefixSink.splice(0, routePrefixSink.length)
}

// ─────────────────────────────────────────────────────────────────────────
// ADR-066 — precision-floor drop accounting.
//
// EXTRACTED candidates whose graded confidence falls below
// NEAT_EXTRACTED_PRECISION_FLOOR (default 0.7) are computed but never added
// to the graph. The drop count surfaces on the extraction banner;
// NEAT_EXTRACTED_REJECTED_LOG=1 routes the per-candidate detail to
// `<projectDir>/neat-out/rejected.ndjson`. The default keeps the sidecar
// surface quiet.
// ─────────────────────────────────────────────────────────────────────────

export interface DroppedExtractedEdge {
  source: string
  target: string
  type: string
  confidence: number
  confidenceKind: string
  evidence: EdgeEvidence
}

const droppedSink: DroppedExtractedEdge[] = []

export function noteExtractedDropped(edge: DroppedExtractedEdge): void {
  droppedSink.push(edge)
}

export function drainDroppedExtracted(): DroppedExtractedEdge[] {
  return droppedSink.splice(0, droppedSink.length)
}

export function pendingDroppedExtracted(): number {
  return droppedSink.length
}

// ─────────────────────────────────────────────────────────────────────────
// #1258 — files read but deliberately not parsed.
//
// A minified bundle is machine output: thousands of one-character declarations
// on a single line, each of which would mint a SymbolNode nobody can navigate
// to. The file still exists in the graph — its FileNode is a true fact about
// the repo — but nothing is extracted *from* it. Silently doing that would be
// worse than the symbols, so the skip is counted and named the way a parse
// error or a precision-floor drop is.

export interface SkippedSourceFile {
  path: string
  reason: 'minified'
  detail: string
}

// Keyed by path, because every producer reads the tree separately: symbols,
// calls, routes, imports, actions, zod and the edge builders each come through
// `loadSourceFiles`, so one skipped file is noted once per producer. Counting
// reads instead of files reported six minified files in a repo that had one.
const skippedSink = new Map<string, SkippedSourceFile>()

export function noteSkippedFile(file: SkippedSourceFile): void {
  if (!skippedSink.has(file.path)) skippedSink.set(file.path, file)
}

export function drainSkippedFiles(): SkippedSourceFile[] {
  const out = [...skippedSink.values()]
  skippedSink.clear()
  return out
}

export function pendingSkippedFiles(): number {
  return skippedSink.size
}

// Silent on zero — unlike the parse banner, which reports a clean run as
// evidence it ran. A repo with no minified files should say nothing about them.
export function formatSkippedBanner(count: number): string | null {
  if (count <= 0) return null
  if (count === 1) return `[neat] 1 minified file read but not parsed (FileNode kept, no symbols or calls)`
  return `[neat] ${count} minified files read but not parsed (FileNodes kept, no symbols or calls)`
}

export function isRejectedLogEnabled(): boolean {
  const raw = process.env.NEAT_EXTRACTED_REJECTED_LOG
  return raw === '1' || raw === 'true'
}

export async function writeRejectedExtracted(
  drops: DroppedExtractedEdge[],
  rejectedPath: string,
): Promise<void> {
  // Evidence snippets are source text, so they go through the credential scrub.
  const ts = new Date().toISOString()
  await appendLedgerRecords(rejectedPath, drops.map((d) => ({ ...d, ts })))
}

export function formatPrecisionFloorBanner(count: number): string {
  if (count === 1) return `[neat] 1 extracted edge dropped below precision floor`
  return `[neat] ${count} extracted edges dropped below precision floor`
}
