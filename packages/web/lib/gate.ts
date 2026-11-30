// Reads the daemon's `GET /gate/verdict` answer into what the Gate page draws.
//
// The page shows a decision someone will act on, so this reader is strict in
// one direction only: nothing becomes a pass unless the daemon said `pass`.
// A status it does not recognise is `unknown`. A part the answer leaves out is
// `not run`. The headline is passed only when the daemon's own `passed` is true
// and every condition it listed is a pass, so a verdict that disagrees with
// itself reads as not passed.

export type GateStatus = 'pass' | 'fail' | 'unknown'

export interface GateConditionView {
  name: string
  status: GateStatus
  detail: string
}

export interface GateFindingView {
  findingId: string
  kind: string
  affectedNode: string
  /** `file:line`, with the symbol when there is one. Null when the daemon named no locus. */
  locus: string | null
  provenance: string
  advisoryId?: string
  fixedIn?: string
}

/**
 * One of the three detail blocks a gate run can attach: sandbox QA, proofs, agent sessions.
 * Each is keyed by the provider that wrote it, and each provider owns the shape of its own entry.
 */
export type GatePart = { state: 'not-run' } | { state: 'present'; providers: GateProviderBlock[] }

export interface GateProviderBlock {
  provider: string
  facts: Array<[string, string]>
  tables: GateTable[]
}

export interface GateTable {
  name: string
  columns: string[]
  rows: string[][]
}

export interface GateView {
  passed: boolean
  conditions: GateConditionView[]
  findings: GateFindingView[]
  baseSha: string | null
  headSha: string | null
  computedAt: string | null
  sandbox: GatePart
  proofs: GatePart
  sessions: GatePart
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function statusOf(v: unknown): GateStatus {
  return v === 'pass' || v === 'fail' ? v : 'unknown'
}

function scalar(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return null
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return ''
  const s = scalar(v)
  if (s !== null) return s
  if (Array.isArray(v)) return v.map(cell).filter(Boolean).join(', ')
  if (isRecord(v)) {
    // A locus-shaped value reads as file:line; anything else as its scalar fields.
    const file = str(v.file)
    if (file) return typeof v.line === 'number' ? `${file}:${v.line}` : file
    return Object.entries(v)
      .map(([k, x]) => (scalar(x) !== null ? `${k} ${scalar(x)}` : ''))
      .filter(Boolean)
      .join(', ')
  }
  return ''
}

function locusOf(v: unknown): string | null {
  if (!isRecord(v)) return null
  const file = str(v.file)
  if (!file) return null
  const at = typeof v.line === 'number' ? `${file}:${v.line}` : file
  const symbol = str(v.symbol)
  return symbol ? `${at} (${symbol})` : at
}

// A part with no provider entry in it was not run.
function partOf(v: unknown): GatePart {
  if (!isRecord(v)) return { state: 'not-run' }
  const providers = Object.entries(v)
    .filter(([, entry]) => entry !== null && entry !== undefined)
    .map(([provider, entry]) => providerBlock(provider, entry))
  return providers.length > 0 ? { state: 'present', providers } : { state: 'not-run' }
}

// A provider's entry is drawn from what it carries: its scalar fields as facts,
// and each list of records as a table. The page does not need to know the
// fields ahead of the provider, and it cannot mislabel one it has never seen.
function providerBlock(provider: string, v: unknown): GateProviderBlock {
  if (Array.isArray(v)) {
    const table = tableOf('', v)
    return { provider, facts: [], tables: table ? [table] : [] }
  }
  if (!isRecord(v)) {
    const text = cell(v)
    return { provider, facts: text ? [['value', text]] : [], tables: [] }
  }
  const facts: Array<[string, string]> = []
  const tables: GateTable[] = []
  for (const [key, value] of Object.entries(v)) {
    const s = scalar(value)
    if (s !== null) {
      facts.push([key, s])
    } else if (Array.isArray(value)) {
      const table = tableOf(key, value)
      if (table) tables.push(table)
    } else if (isRecord(value)) {
      const text = cell(value)
      if (text) facts.push([key, text])
    }
  }
  return { provider, facts, tables }
}

function tableOf(name: string, list: unknown[]): GateTable | null {
  if (list.length === 0) return { name, columns: [], rows: [] }
  if (!list.every(isRecord)) {
    const rows = list.map((x) => [cell(x)]).filter((r) => r[0] !== '')
    return rows.length > 0 ? { name, columns: [name || 'value'], rows } : null
  }
  const columns: string[] = []
  for (const row of list as Record<string, unknown>[]) {
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key)
  }
  const rows = (list as Record<string, unknown>[]).map((row) => columns.map((c) => cell(row[c])))
  return { name, columns, rows }
}

/** Returns null when the body is not a gate answer at all (no verdict object in it). */
export function readGateView(body: unknown): GateView | null {
  if (!isRecord(body) || !isRecord(body.verdict)) return null
  const verdict = body.verdict

  const conditions: GateConditionView[] = []
  if (Array.isArray(verdict.conditions)) {
    for (const c of verdict.conditions) {
      if (!isRecord(c)) continue
      const name = str(c.name)
      if (!name) continue
      conditions.push({ name, status: statusOf(c.status), detail: str(c.detail) ?? '' })
    }
  }

  const findings: GateFindingView[] = []
  if (Array.isArray(verdict.findings)) {
    for (const f of verdict.findings) {
      if (!isRecord(f)) continue
      const findingId = str(f.findingId)
      const affectedNode = str(f.affectedNode)
      if (!findingId || !affectedNode) continue
      const advisoryId = str(f.advisoryId)
      const fixedIn = str(f.fixedIn)
      findings.push({
        findingId,
        kind: str(f.kind) ?? 'unknown',
        affectedNode,
        locus: locusOf(f.locus),
        provenance: str(f.provenance) ?? 'unknown',
        ...(advisoryId ? { advisoryId } : {}),
        ...(fixedIn ? { fixedIn } : {}),
      })
    }
  }

  const passed =
    verdict.passed === true && conditions.length > 0 && conditions.every((c) => c.status === 'pass')

  return {
    passed,
    conditions,
    findings,
    baseSha: str(body.baseSha),
    headSha: str(body.headSha),
    computedAt: str(body.computedAt),
    sandbox: partOf(body.sandbox),
    proofs: partOf(body.proofs),
    sessions: partOf(body.sessions),
  }
}
