// QA runs made outside NEAT and posted to it (recon-external-runs.md, neat#2336).
//
// A runner NEAT didn't start says which build it tested and how each check went. This module checks and
// scrubs a posted run, keeps it in `external-qa-runs.ndjson`, places each check on the live graph when it is
// read, and picks the failing ones for the incident card. The run is the runner's claim, so nothing here
// writes to the graph, and no link in a run is ever opened.

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  EXTERNAL_QA_CLOCK_SKEW_MS,
  EXTERNAL_QA_NOTE_MAX,
  EXTERNAL_QA_RUN_MAX_BYTES,
  EXTERNAL_QA_UNPLACED_SIDE,
  ExternalQaRunRowSchema,
  ExternalQaRunSchema,
  NodeType,
  type ExternalQaCheck,
  type ExternalQaPlacement,
  type ExternalQaRun,
  type ExternalQaRunRow,
  type ExternalQaRunView,
  type ExternalQaTarget,
  type ExternalQaUnplacedReason,
  type GraphNode,
  type IncidentCard,
  type IncidentExternalCheck,
  type RouteNode,
  isPageRoute,
} from '@neat.is/types'
import type { z } from 'zod'
import type { NeatGraph } from './graph.js'
import { redactAndClip, redactEmails, redactSecretValues } from './credential-scrub.js'
import { canonicalizeTemplate, normalizePathTemplate } from './identity/route.js'
import { routeMatchesTemplate, templateMatchesPath } from './ingest/route.js'
import { serialized } from './serial-queue.js'

// ── checking a posted run (contract §1, §2) ─────────────────────────────────

export type ExternalQaParsed = { run: ExternalQaRun } | { refused: string }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function valueAt(body: unknown, at: readonly PropertyKey[]): unknown {
  return at.reduce<unknown>((v, key) => (typeof v === 'object' && v !== null ? (v as Record<PropertyKey, unknown>)[key] : undefined), body)
}

// One zod issue in a sentence. The field is named by its place in the schema, and nothing that was sent is
// quoted: zod's own enum and unknown-key messages do, so those are worded here.
function issueText(issue: z.core.$ZodIssue, body: unknown): string {
  const at = issue.path.map((p, i) => (typeof p === 'number' ? `[${p}]` : `${i ? '.' : ''}${String(p)}`)).join('') || 'the run'
  if (issue.code === 'unrecognized_keys') return `${at} has a field NEAT doesn't take`
  if (issue.code === 'invalid_type' || issue.code === 'invalid_value') {
    if (valueAt(body, issue.path) === undefined) return `${at} is missing`
    return issue.code === 'invalid_value' ? `${at} must be one of ${issue.values.map(String).join(', ')}` : `${at} must be a ${issue.expected}`
  }
  return `${at} ${issue.message}`
}

function cleanLabel(text: string, max: number): string {
  return redactEmails(redactSecretValues(text)).slice(0, max).trim()
}

// The runner's own words on one line: control and invisible characters out, scrubbed, clipped.
function cleanNote(text: string): string | undefined {
  const line = text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .replace(/\p{Cf}/gu, '')
    .trim()
  const kept = redactEmails(redactAndClip(line, EXTERNAL_QA_NOTE_MAX).text).slice(0, EXTERNAL_QA_NOTE_MAX).trim()
  return kept.length > 0 ? kept : undefined
}

function cleanTarget(on: ExternalQaTarget): ExternalQaTarget {
  const service = 'service' in on && on.service !== undefined ? { service: cleanLabel(on.service, 200) } : {}
  if ('screen' in on) {
    return { screen: cleanLabel(on.screen, 200), ...(on.file !== undefined ? { file: cleanLabel(on.file, 500) } : {}), ...service }
  }
  if ('route' in on) return { route: cleanLabel(on.route, 500), ...(on.method ? { method: on.method } : {}), ...service }
  return { service: cleanLabel(on.service, 200) }
}

function cleanCheck(c: ExternalQaCheck): ExternalQaCheck {
  const note = c.note === undefined ? undefined : cleanNote(c.note)
  return {
    name: cleanLabel(c.name, 300),
    status: c.status,
    ...(c.status === 'unknown' ? { reason: c.reason ?? 'not-said' } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(c.on ? { on: cleanTarget(c.on) } : {}),
    ...(c.log !== undefined ? { log: c.log } : {}),
    ...(c.screenshot !== undefined ? { screenshot: c.screenshot } : {}),
  }
}

/** Check and scrub one posted body. A refusal is one plain sentence that never quotes what was sent. */
export function parseExternalQaRun(body: unknown, now: number = Date.now()): ExternalQaParsed {
  if (!isRecord(body)) return { refused: 'the body must be one QA run as a JSON object' }
  const build = body.build
  if (!isRecord(build) || typeof build.id !== 'string' || build.id.trim() === '') {
    return { refused: "the run doesn't say which build it tested: send build.id" }
  }
  if (!Array.isArray(body.checks) || body.checks.length === 0) {
    return { refused: 'the run has no checks, so it says nothing about the build: send at least one' }
  }
  const parsed = ExternalQaRunSchema.safeParse(body)
  if (!parsed.success) return { refused: issueText(parsed.error.issues[0]!, body) }
  const run = parsed.data
  if (Date.parse(run.ranAt) > now + EXTERNAL_QA_CLOCK_SKEW_MS) return { refused: 'ranAt is in the future' }

  const kept: string[] = [run.runId, ...[run.link, ...run.checks.flatMap((c) => [c.log, c.screenshot])].filter((l): l is string => l !== undefined)]
  if (kept.some((s) => redactSecretValues(s) !== s)) return { refused: 'the run id or a link holds something that looks like a credential' }

  const scrubbed = {
    runId: run.runId,
    source: cleanLabel(run.source, 100),
    build: {
      id: cleanLabel(run.build.id, 200),
      ...(run.build.commit ? { commit: run.build.commit } : {}),
      ...(run.build.app ? { app: cleanLabel(run.build.app, 200) } : {}),
      ...(run.build.platform ? { platform: run.build.platform } : {}),
    },
    ...(run.device ? { device: cleanLabel(run.device, 200) } : {}),
    ranAt: run.ranAt,
    ...(run.link ? { link: run.link } : {}),
    checks: run.checks.map(cleanCheck),
  }
  const clean = ExternalQaRunSchema.safeParse(scrubbed)
  if (!clean.success) return { refused: issueText(clean.error.issues[0]!, scrubbed) }
  const seen = new Set<string>()
  for (const [i, c] of clean.data.checks.entries()) {
    if (seen.has(c.name)) return { refused: `checks[${i}].name is the same as an earlier check's: each check is named once` }
    seen.add(c.name)
  }
  return { run: clean.data }
}

// ── the ledger (contract §6, persistence.md) ────────────────────────────────

export const EXTERNAL_QA_MAX_ROWS = 500
export const EXTERNAL_QA_MAX_BYTES = 4 * 1024 * 1024

export class ExternalQaTooLargeError extends Error {}

export interface ExternalQaLedger {
  /** In the order they arrived. */
  rows: ExternalQaRunRow[]
  /** Rows that could not be read. */
  unreadable: number
}

// The parsed ledger, kept while the file is the one it was read from: the incident card reads it every time.
const parsedLedgers = new Map<string, { identity: string; ledger: ExternalQaLedger }>()

/** Read the ledger. No file is no runs; a file that can't be read throws, so it never looks empty. */
export async function readExternalQaRuns(ledgerPath: string): Promise<ExternalQaLedger> {
  const key = path.resolve(ledgerPath)
  let identity: string
  let text: string
  try {
    const s = await fs.stat(key)
    identity = `${s.ino}:${s.size}:${s.mtimeMs}`
    const held = parsedLedgers.get(key)
    if (held?.identity === identity) return held.ledger
    text = await fs.readFile(key, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { rows: [], unreadable: 0 }
    throw err
  }
  const ledger: ExternalQaLedger = { rows: [], unreadable: 0 }
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      ledger.rows.push(ExternalQaRunRowSchema.parse(JSON.parse(line)))
    } catch {
      ledger.unreadable += 1
    }
  }
  parsedLedgers.set(key, { identity, ledger })
  return ledger
}

async function trim(key: string): Promise<void> {
  const lines = (await fs.readFile(key, 'utf8')).split('\n').filter(Boolean)
  const keep: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && keep.length < EXTERNAL_QA_MAX_ROWS; i--) {
    const size = Buffer.byteLength(lines[i]!, 'utf8') + 1
    if (keep.length > 0 && bytes + size > EXTERNAL_QA_MAX_BYTES) break
    keep.push(lines[i]!)
    bytes += size
  }
  const tmp = `${key}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await fs.writeFile(tmp, keep.reverse().join('\n') + '\n', 'utf8')
  await fs.rename(tmp, key)
}

/**
 * Keep one run. The same run posted again is `same` and writes nothing; the same id from the same runner with
 * other content is `conflict`, because a stored run never changes. One at a time per ledger, so two posts of one
 * run can't both be new.
 */
export function storeExternalQaRun(ledgerPath: string, run: ExternalQaRun, now: Date = new Date()): Promise<'stored' | 'same' | 'conflict'> {
  const line = JSON.stringify({ receivedAt: now.toISOString(), run } satisfies ExternalQaRunRow)
  if (Buffer.byteLength(line, 'utf8') > EXTERNAL_QA_RUN_MAX_BYTES) return Promise.reject(new ExternalQaTooLargeError('external QA run too large'))
  const key = path.resolve(ledgerPath)
  return serialized(key, async () => {
    const held = await readExternalQaRuns(key)
    const prior = held.rows.find((r) => r.run.runId === run.runId && r.run.source === run.source)
    if (prior) return JSON.stringify(prior.run) === JSON.stringify(run) ? 'same' : 'conflict'
    await fs.mkdir(path.dirname(key), { recursive: true })
    const torn = await endsMidLine(key)
    await fs.appendFile(key, `${torn ? '\n' : ''}${line}\n`, 'utf8')
    if (held.rows.length + held.unreadable + 1 > EXTERNAL_QA_MAX_ROWS || (await fs.stat(key)).size > EXTERNAL_QA_MAX_BYTES) await trim(key)
    return 'stored'
  })
}

// A crash can leave a last line with no newline. The next row starts on its own line, so only the torn one is lost.
async function endsMidLine(key: string): Promise<boolean> {
  let fh: fs.FileHandle
  try {
    fh = await fs.open(key, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
  try {
    const { size } = await fh.stat()
    if (size === 0) return false
    const last = Buffer.alloc(1)
    await fh.read(last, 0, 1, size - 1)
    return last[0] !== 0x0a
  } finally {
    await fh.close()
  }
}

// ── placing a check on the graph (contract §3) ──────────────────────────────

// Source files that declare a screen. A plain `.js` or `.ts` file is as likely to be a server's, so a screen
// written in one is placed by its `file`.
const SCREEN_FILE = /\.(?:tsx|jsx|vue|svelte|swift|kt|dart|storyboard|xib)$/i

interface PlaceIndex {
  services: Map<string, string[]>
  routes: RouteNode[]
  // `path` is under the service's own directory; `repoPath` is from the repository root.
  files: { id: string; path: string; repoPath: string; service: string }[]
  screenSymbols: Map<string, { id: string; service: string }[]>
}

// A path with no leading `/` or `./` and no trailing `/`, so two spellings of one file compare equal.
const bare = (p: string): string => p.replace(/^(?:\.?\/)+/, '').replace(/^\.$/, '').replace(/\/+$/, '')

function indexGraph(graph: NeatGraph): PlaceIndex {
  const index: PlaceIndex = { services: new Map(), routes: [], files: [], screenSymbols: new Map() }
  const dirs = new Map<string, string>()
  graph.forEachNode((id, attrs: GraphNode) => {
    if (attrs.type === NodeType.ServiceNode) {
      index.services.set(attrs.name, [...(index.services.get(attrs.name) ?? []), id])
      if (attrs.repoPath) dirs.set(attrs.name, bare(attrs.repoPath))
    } else if (attrs.type === NodeType.RouteNode) index.routes.push(attrs)
    else if (attrs.type === NodeType.FileNode) index.files.push({ id, path: bare(attrs.path), repoPath: '', service: attrs.service })
    else if (attrs.type === NodeType.SymbolNode && SCREEN_FILE.test(attrs.relPath)) {
      index.screenSymbols.set(attrs.qualname, [...(index.screenSymbols.get(attrs.qualname) ?? []), { id, service: attrs.service }])
    }
  })
  for (const f of index.files) {
    const dir = dirs.get(f.service)
    f.repoPath = dir ? `${dir}/${f.path}` : f.path
  }
  return index
}

const unplaced = (reason: ExternalQaUnplacedReason): ExternalQaPlacement => ({ node: null, reason, side: EXTERNAL_QA_UNPLACED_SIDE[reason] })

// The one match, or why there isn't one. Several is never a pick.
function only(ids: readonly string[]): ExternalQaPlacement {
  if (ids.length === 1) return { node: ids[0]! }
  return unplaced(ids.length === 0 ? 'not-in-graph' : 'ambiguous')
}

const baseName = (p: string): string => (p.split('/').pop() ?? p).replace(/\.[^.]+$/, '')

function placeOne(index: PlaceIndex, on: ExternalQaTarget | undefined): ExternalQaPlacement {
  if (!on) return unplaced('not-named')
  const inService = (n: { service: string }): boolean => on.service === undefined || n.service === on.service
  if ('route' in on) {
    const routes = index.routes.filter(inService)
    const byMethod = (r: RouteNode): boolean => !on.method || r.method === 'ALL' || r.method === on.method
    // The declared template itself first, then the shape a span joins a route by, then a request path.
    const declared = canonicalizeTemplate(on.route)
    const shape = normalizePathTemplate(on.route)
    for (const match of [
      (r: RouteNode) => byMethod(r) && canonicalizeTemplate(r.pathTemplate) === declared,
      (r: RouteNode) => routeMatchesTemplate(r, r.service, on.method, shape),
      (r: RouteNode) => byMethod(r) && templateMatchesPath(r.pathTemplate, declared),
    ]) {
      const hits = routes.filter(match)
      // A declared page is the answer only when no other route is, so it never makes one ambiguous.
      const others = hits.filter((r) => !isPageRoute(r))
      if (hits.length > 0) return only((others.length > 0 ? others : hits).map((r) => r.id))
    }
    return unplaced('not-in-graph')
  }
  if ('screen' in on) {
    const files = index.files.filter(inService)
    if (on.file !== undefined) {
      const wanted = bare(on.file)
      const fromRoot = files.filter((f) => f.repoPath === wanted)
      return only((fromRoot.length > 0 ? fromRoot : files.filter((f) => f.path === wanted)).map((f) => f.id))
    }
    const byName = files.filter((f) => SCREEN_FILE.test(f.path) && baseName(f.path) === on.screen)
    if (byName.length > 0) return only(byName.map((f) => f.id))
    return only((index.screenSymbols.get(on.screen) ?? []).filter(inService).map((s) => s.id))
  }
  return only(index.services.get(on.service) ?? [])
}

/** Where each check of a run lands on the graph as it is now. Reads the graph and nothing else. */
export function placeExternalChecks(graph: NeatGraph, checks: readonly ExternalQaCheck[]): ExternalQaPlacement[] {
  const index = indexGraph(graph)
  return checks.map((c) => placeOne(index, c.on))
}

// ── reading (contract §4, §5) ───────────────────────────────────────────────

// Newest first by when the runner says it ran, then by when it arrived.
function newestFirst(rows: readonly ExternalQaRunRow[]): ExternalQaRunRow[] {
  return [...rows].sort((a, b) => Date.parse(b.run.ranAt) - Date.parse(a.run.ranAt) || Date.parse(b.receivedAt) - Date.parse(a.receivedAt))
}

/** The newest `limit` runs as `GET /recon/external-runs` serves them. */
export function viewExternalQaRuns(graph: NeatGraph, rows: readonly ExternalQaRunRow[], limit: number): ExternalQaRunView[] {
  const index = indexGraph(graph)
  return newestFirst(rows)
    .slice(0, limit)
    .map(({ receivedAt, run }) => {
      const counts = { pass: 0, fail: 0, unknown: 0 }
      for (const c of run.checks) counts[c.status] += 1
      return {
        ...run,
        receivedAt,
        result: counts.fail > 0 ? 'failed' : counts.unknown > 0 ? 'unknown' : 'passed',
        counts,
        checks: run.checks.map((c) => ({ ...c, ...(c.status === 'unknown' ? { side: 'repo' as const } : {}), placed: placeOne(index, c.on) })),
      }
    })
}

const CARD_CHECKS_LIMIT = 5

/**
 * The checks failing now that belong on a card about `subject`: placed on it, on a node of its root-cause
 * chain, or, for a service, on a node it owns. A check is failing now when the newest pass or fail for its
 * runner, app, platform and name is a fail; a later unknown doesn't clear it.
 */
export function failingExternalChecks(
  graph: NeatGraph,
  subject: string,
  chain: readonly string[],
  rows: readonly ExternalQaRunRow[],
): IncidentCard['externalChecks'] {
  if (rows.length === 0 || !graph.hasNode(subject)) return undefined
  const attrs = graph.getNodeAttributes(subject) as { type?: string; name?: string }
  const owned = attrs.type === NodeType.ServiceNode ? attrs.name : undefined
  const nodes = new Set([subject, ...chain])
  const onCard = (id: string): boolean =>
    nodes.has(id) || (owned !== undefined && (graph.getNodeAttributes(id) as { service?: string }).service === owned)

  const judged = new Set<string>()
  const failing: IncidentExternalCheck[] = []
  let index: PlaceIndex | undefined
  for (const { run } of newestFirst(rows)) {
    for (const c of run.checks) {
      if (c.status === 'unknown') continue
      const key = JSON.stringify([run.source, run.build.app ?? null, run.build.platform ?? null, c.name])
      if (judged.has(key)) continue
      judged.add(key)
      if (c.status !== 'fail') continue
      const placed = placeOne((index ??= indexGraph(graph)), c.on)
      if (placed.node === null || !onCard(placed.node)) continue
      failing.push({
        source: run.source,
        runId: run.runId,
        check: c.name,
        build: run.build,
        ranAt: run.ranAt,
        node: placed.node,
        ...(c.note !== undefined ? { note: c.note } : {}),
        ...(c.log !== undefined ? { log: c.log } : {}),
        ...(c.screenshot !== undefined ? { screenshot: c.screenshot } : {}),
      })
    }
  }
  if (failing.length === 0) return undefined
  const more = failing.length - CARD_CHECKS_LIMIT
  return { failing: failing.slice(0, CARD_CHECKS_LIMIT), ...(more > 0 ? { more } : {}) }
}
