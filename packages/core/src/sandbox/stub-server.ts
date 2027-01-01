import { createHmac, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CaseEffect, CaseFault } from '@neat.is/types'
import { templateMatchesPath } from '../ingest/route.js'
import { stubAnswer, type StubPlan } from './stub-plan.js'

// The stub's request handler (sandbox-qa.md §8 and §9, neat#1987): what answers a booted
// service's call to an external host on a Recon run. A plain `(req, res)` handler, so the same
// code serves under `http.createServer` and `https.createServer`. The container that runs it,
// its CA and its network aliases are separate, and need Docker.
//
// - Cases run one at a time (§9). `activateCase` turns on that case's faults and effects and
//   starts an empty log, so a served fault always belongs to the case that ran.
// - Every answer is one log row: host, method, the concrete path, the template that matched,
//   the status, the fault served and the timing (§8). Rows stay in memory. Nothing here writes
//   a log line, and a concrete path never leaves the run (§8).
// - Recipients are read only from the fields a matching effect names, hashed with a key made
//   for this stub, and the values dropped (§9). A request body is never stored.
// - A Flakes re-run is a fresh attempt (§9): `reset` drops the log, the faults, the slow-once
//   state and the hash key, and releases every held request.

export type StubFaultServed = CaseFault['fault']

export interface StubEffectMatch {
  /** Index of the matching effect in the active case. */
  effect: number
  /** Salted hashes of the recipients its named fields held, when it names any and the body was read. */
  recipients?: string[]
  /**
   * The effect names recipient fields but the body couldn't be read: empty, over the limit, or
   * neither JSON nor form-encoded. Never read as zero recipients.
   */
  recipientsUnread?: true
}

export interface StubLogRow {
  host: string
  method: string
  /** The concrete path, without query string or fragment. In memory only. */
  path: string
  /** The template of the fixture or fault that matched, when one did. */
  template?: string
  /** The status answered; null for a `timeout`, which answers nothing. */
  status: number | null
  fault?: StubFaultServed
  ms: number
  /** The address the request came from on the run's internal network. In memory only, like the path. */
  from?: string
  effects?: StubEffectMatch[]
}

export interface StubCase {
  faults?: readonly CaseFault[]
  effects?: readonly CaseEffect[]
}

export interface StubOptions {
  plan: StubPlan
  /** How long `slow-once` holds its first request. §9 says 5 seconds; tests shorten it. */
  slowOnceMs?: number
  now?: () => number
}

export interface Stub {
  handler: (req: IncomingMessage, res: ServerResponse) => void
  /** Start a case: its faults and effects are active, and the log is empty. */
  activateCase(c: StubCase): void
  /** The rows logged since the active case started. */
  log(): readonly StubLogRow[]
  /** Whether the log holds more rows than it kept. */
  truncated(): boolean
  /** Hash a recipient the way the stub does, to compare a case's expected values inside the run. */
  hashRecipient(value: string): string
  /** A fresh attempt: no case active, an empty log, a new hash key, held requests released. */
  reset(): void
  /** Release every held request. */
  close(): void
}

export const SLOW_ONCE_MS = 5000
/** Rows kept per case; past it the stub still answers and reports `truncated`. */
export const STUB_LOG_LIMIT = 10_000
/** How much of a request body the stub reads to find recipients. Larger bodies give none. */
export const STUB_BODY_LIMIT = 1024 * 1024

const FAULT_STATUS: Partial<Record<StubFaultServed, number>> = { '429': 429, '500': 500, '401': 401 }

function hostOf(req: IncomingMessage): string {
  const raw = (req.headers.host ?? '').toLowerCase()
  if (raw.startsWith('[')) return raw.slice(0, raw.indexOf(']') + 1)
  const colon = raw.lastIndexOf(':')
  return colon > 0 && /^\d+$/.test(raw.slice(colon + 1)) ? raw.slice(0, colon) : raw
}

function pathOf(req: IncomingMessage): string {
  const raw = req.url ?? '/'
  const cut = raw.search(/[?#]/)
  return cut === -1 ? raw : raw.slice(0, cut)
}

// The caller's address, an IPv4 one without the IPv6 mapping a dual-stack listener reports it under.
const fromOf = (req: IncomingMessage): string | undefined => req.socket.remoteAddress?.replace(/^::ffff:/, '')

function matchesRequest(
  rule: { host: string; method?: string; path?: string },
  host: string,
  method: string,
  path: string,
): boolean {
  if (rule.host.toLowerCase() !== host) return false
  if (rule.method && rule.method.toUpperCase() !== method) return false
  if (rule.path && !templateMatchesPath(rule.path, path)) return false
  return true
}

type ParsedBody = { kind: 'json'; value: unknown } | { kind: 'form'; value: URLSearchParams }

const clean = (values: string[]): string[] => values.map((s) => s.trim()).filter((s) => s.length > 0)

// The values at a dotted path in a parsed body: a string, or every string in a list. A form
// body reads the key as written (`to`, `message.to`), else its bracket form (`message[to]`), and
// every repeat of it.
function valuesAt(body: ParsedBody, field: string): string[] {
  if (body.kind === 'form') {
    const parts = field.split('.')
    const bracket = parts[0]! + parts.slice(1).map((p) => `[${p}]`).join('')
    const direct = body.value.getAll(field)
    return clean(direct.length > 0 ? direct : body.value.getAll(bracket))
  }
  let v: unknown = body.value
  for (const key of field.split('.')) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return []
    v = (v as Record<string, unknown>)[key]
  }
  if (typeof v === 'string') return clean([v])
  if (Array.isArray(v)) return clean(v.filter((x): x is string => typeof x === 'string'))
  return []
}

// The body, parsed: form-encoded when it says so, else JSON. Undefined when it can't be read:
// empty, over the limit, or neither. An oversized body is read to the end and discarded, never kept.
async function readBody(req: IncomingMessage): Promise<ParsedBody | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  let over = false
  // Read to the end even past the limit, discarding the rest: leaving the loop early would destroy
  // the request stream and break the client's write before it gets its answer.
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > STUB_BODY_LIMIT) over = true
    else chunks.push(chunk as Buffer)
  }
  if (over || size === 0) return undefined
  const text = Buffer.concat(chunks).toString('utf8')
  const type = (req.headers['content-type'] ?? '').toLowerCase()
  if (type.startsWith('application/x-www-form-urlencoded')) return { kind: 'form', value: new URLSearchParams(text) }
  try {
    return { kind: 'json', value: JSON.parse(text) }
  } catch {
    return undefined
  }
}

export function createStub(opts: StubOptions): Stub {
  const slowOnceMs = opts.slowOnceMs ?? SLOW_ONCE_MS
  const now = opts.now ?? Date.now
  const observed = new Map(opts.plan.hosts.map((h) => [h.host, h.observedErrorStatus]))

  let key = randomBytes(32)
  let active: StubCase = {}
  let rows: StubLogRow[] = []
  let dropped = 0
  let slowOnceUsed = new Set<number>()
  let held = new Set<ServerResponse>()

  const hashRecipient = (value: string): string => createHmac('sha256', key).update(value).digest('hex')

  const record = (row: StubLogRow): void => {
    if (rows.length < STUB_LOG_LIMIT) rows.push(row)
    else dropped++
  }

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {})
    res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', ...headers })
    res.end(text)
  }

  const releaseHeld = (): void => {
    for (const res of held) res.destroy()
    held = new Set()
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = now()
    const host = hostOf(req)
    const method = (req.method ?? 'GET').toUpperCase()
    const path = pathOf(req)
    const from = fromOf(req)
    // The case this request belongs to, fixed now, so a request still reading its body when
    // the next case starts can't log into it.
    const theCase = active
    const theRows = rows

    const effects = (theCase.effects ?? [])
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => matchesRequest(e, host, method, path))
    const body = effects.some(({ e }) => e.recipients) ? await readBody(req) : (req.resume(), undefined)
    const effectMatches: StubEffectMatch[] = effects.map(({ e, i }) => {
      if (!e.recipients) return { effect: i }
      if (body === undefined) return { effect: i, recipientsUnread: true as const }
      const values = new Set(e.recipients.fields.flatMap((f) => valuesAt(body, f)))
      return { effect: i, recipients: [...values].map(hashRecipient).sort() }
    })

    const faultIndex = (theCase.faults ?? []).findIndex((f) => matchesRequest(f, host, method, path))
    const fault = faultIndex === -1 ? undefined : theCase.faults![faultIndex]!
    const normal = stubAnswer(opts.plan.fixtures, { host, method, path })
    const row = (status: number | null, served?: StubFaultServed, template?: string): StubLogRow => ({
      host,
      method,
      path,
      ...(template ? { template } : {}),
      status,
      ...(served ? { fault: served } : {}),
      ms: now() - started,
      ...(from ? { from } : {}),
      ...(effectMatches.length > 0 ? { effects: effectMatches } : {}),
    })
    const log = (r: StubLogRow): void => {
      if (theRows === rows) record(r)
    }

    if (fault) {
      const template = fault.path
      const status = FAULT_STATUS[fault.fault]
      if (status !== undefined) {
        log(row(status, fault.fault, template))
        send(res, status, {}, fault.fault === '429' ? { 'retry-after': '1' } : {})
        return
      }
      if (fault.fault === 'observed') {
        const observedStatus = observed.get(host)
        if (observedStatus !== undefined) {
          log(row(observedStatus, 'observed', template))
          send(res, observedStatus, {})
          return
        }
        // No observed error for this host: the fault can't be served, so the case's proof
        // check finds it unserved. The request gets its normal answer.
      } else if (fault.fault === 'timeout') {
        // Accept and answer nothing; the case's time limit, a reset or close releases it.
        log(row(null, 'timeout', template))
        held.add(res)
        res.on('close', () => held.delete(res))
        return
      } else if (fault.fault === 'slow-once' && !slowOnceUsed.has(faultIndex)) {
        slowOnceUsed.add(faultIndex)
        held.add(res)
        await new Promise((resolve) => setTimeout(resolve, slowOnceMs))
        held.delete(res)
        if (res.destroyed) return
        log(row(normal.status, 'slow-once', normal.template ?? template))
        send(res, normal.status, normal.body)
        return
      }
    }

    log(row(normal.status, undefined, normal.template))
    send(res, normal.status, normal.body)
  }

  return {
    handler(req, res) {
      handle(req, res).catch(() => {
        // The stub's own failure: answered as a 502 with no fault, so no fault reads as served.
        if (!res.headersSent && !res.destroyed) send(res, 502, {})
      })
    },
    activateCase(c) {
      releaseHeld()
      active = c
      rows = []
      dropped = 0
      slowOnceUsed = new Set()
    },
    log: () => rows,
    truncated: () => dropped > 0,
    hashRecipient,
    reset() {
      releaseHeld()
      active = {}
      rows = []
      dropped = 0
      slowOnceUsed = new Set()
      key = randomBytes(32)
    },
    close: releaseHeld,
  }
}
