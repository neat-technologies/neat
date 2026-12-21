// The gated write path for connectors (ADR-295, connectors.md section 11).
//
// A connector may change things on the provider it is connected to: fix a CRM
// property, update an n8n workflow. Every such change is a proposed change, and
// it reaches the provider only after `neat gate` has passed it. This module is
// the one place that happens, so a write can't go round the gate:
//
//   1. `proposeConnectorWrite` runs the gate for one write request. Only when the
//      verdict passes, with at least one condition and every condition `pass`, does
//      it mint a `GatePass`. Passes are recorded in a
//      module-private WeakMap, so an object built anywhere else, however it is
//      shaped, is not a pass.
//   2. `executeConnectorWrite` takes the pass and the request. It refuses, before
//      any network call, a pass it didn't mint, a pass minted for a different
//      request, a pass already used, and a verdict that didn't pass. Otherwise it
//      spends the pass and hands the provider's writer a transport. The writer
//      never holds a credential or a raw fetch: the transport adds the auth
//      headers and goes through the connector junction with one attempt, since a
//      retried write could land twice. The transport reaches only the provider's
//      origin, and it is revoked once the writer's `send` settles.
//   3. Every attempt, refused or not, is recorded: what, target, verdict, outcome.
//      The record carries no payload and no credential.
//
// The poll path (connectors/index.ts, every provider's client) stays read-only.
// A write from the poll path would skip the gate.

import { createHash, randomUUID } from 'node:crypto'
import type { NoRegressionGateVerdict } from '@neat.is/types'
import { redactSecretValues } from '../credential-scrub.js'
import { appendLedgerRecords } from '../ledger-write.js'
import { junctionFetch } from './junction.js'
import { sanitizePollError } from './status.js'

/** One change a connector wants to make on its provider. */
export interface ConnectorWriteRequest {
  // The provider token, the same one the connector's config entry names ('hubspot', 'n8n').
  provider: string
  // The connector config entry the write goes through. An identifier, never a secret.
  connectorId: string
  // What kind of change, in the provider's terms ('update-property', 'update-workflow').
  operation: string
  // The provider resource the change lands on ('hubspot:contacts:123:lifecyclestage').
  // An identifier, never a credential and never a record value.
  target: string
  // One line a person reads in the write log.
  summary: string
  // The body the writer sends. Never recorded.
  payload: unknown
  // The graph node ids the write changes, as the provider's staging resolved them. They
  // go in the write record, and the graph marks each one with the write's id (ADR-295
  // decision 8, connectors.md section 11).
  nodes?: string[]
}

/**
 * The gate for one write: turns a request into a no-regression gate verdict. Built by
 * whoever stages the write as a base and a head (connectors.md section 11). A gate that
 * throws refuses the write.
 */
export type ConnectorWriteGate = (request: ConnectorWriteRequest) => Promise<NoRegressionGateVerdict>

/** Proof that the gate passed one exact request. Only this module mints one. */
export interface GatePass {
  readonly provider: string
  readonly connectorId: string
  readonly operation: string
  readonly target: string
  readonly verdict: Readonly<NoRegressionGateVerdict>
}

/** The only way a writer reaches the provider. Auth headers are added for it. */
export type ConnectorWriteTransport = (url: string | URL, init?: RequestInit) => Promise<Response>

/**
 * A provider's write implementation. It builds the provider call from the request and
 * sends it through the transport it is handed. It never imports the junction or calls
 * fetch itself (contracts.test.ts holds provider write modules to that).
 */
export interface ConnectorWriter {
  readonly provider: string
  send(request: ConnectorWriteRequest, transport: ConnectorWriteTransport): Promise<void>
}

export type ConnectorWriteOutcome = 'written' | 'refused' | 'failed'

/** One line of the write log. No payload, no credential. */
export interface ConnectorWriteRecord {
  // A fresh id per attempt. A written write's id is what the graph marks its nodes with.
  id: string
  at: string
  provider: string
  connectorId: string
  operation: string
  target: string
  summary: string
  // The graph node ids the write changes (empty when the request named none).
  nodes: string[]
  outcome: ConnectorWriteOutcome
  // Why a write was refused or failed. Secret-free.
  reason?: string
  // The verdict the write was judged on, by condition. Null when there was no verdict
  // (the gate threw, or the pass wasn't one this module minted).
  verdict: { passed: boolean; conditions: Array<{ name: string; status: string }> } | null
}

export type ConnectorWriteRecorder = (record: ConnectorWriteRecord) => Promise<void> | void

export interface ConnectorWriteResult {
  outcome: ConnectorWriteOutcome
  reason?: string
  record: ConnectorWriteRecord
}

// Passes this module minted and hasn't seen spent, each with the fingerprint of the
// request it was minted for and the payload's wire form at mint time.
const minted = new WeakMap<GatePass, string>()
const mintedPayload = new WeakMap<GatePass, unknown>()
const mintedAt = new WeakMap<GatePass, number>()

/**
 * How long a pass stays good. The verdict judged the provider's state when the gate ran;
 * a pass held longer than this is refused and the write has to be proposed again.
 */
export const GATE_PASS_TTL_MS = 10 * 60 * 1000

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) out[k] = stable((value as Record<string, unknown>)[k])
    return out
  }
  return value
}

// The payload as it goes on the wire: its JSON form, so a Date, a Map or a class
// instance is fingerprinted as what the writer would send, never as `{}`. Throws on
// a payload JSON can't carry (a BigInt, a cycle).
function wirePayload(payload: unknown): unknown {
  if (payload === undefined) return undefined
  const text = JSON.stringify(payload)
  return text === undefined ? undefined : JSON.parse(text)
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v)
    Object.freeze(value)
  }
  return value
}

/** A hash of everything that decides what a write does, payload included, as it goes on the wire. */
export function fingerprintConnectorWrite(request: ConnectorWriteRequest): string {
  const { provider, connectorId, operation, target } = request
  const payload = wirePayload(request.payload)
  return createHash('sha256').update(JSON.stringify(stable({ provider, connectorId, operation, target, payload }))).digest('hex')
}

function verdictSummary(verdict: NoRegressionGateVerdict | null | undefined): ConnectorWriteRecord['verdict'] {
  if (!verdict || typeof verdict !== 'object' || !Array.isArray(verdict.conditions)) return null
  return {
    passed: verdict.passed === true,
    conditions: verdict.conditions.map((c) => ({ name: String(c.name), status: String(c.status) })),
  }
}

function makeRecord(
  request: ConnectorWriteRequest,
  outcome: ConnectorWriteOutcome,
  verdict: NoRegressionGateVerdict | null | undefined,
  reason?: string,
): ConnectorWriteRecord {
  return {
    id: randomUUID(),
    at: new Date().toISOString(),
    provider: request.provider,
    connectorId: request.connectorId,
    operation: request.operation,
    target: redactSecretValues(request.target),
    summary: redactSecretValues(request.summary),
    nodes: [...(request.nodes ?? [])],
    outcome,
    ...(reason ? { reason: sanitizePollError(redactSecretValues(reason)) } : {}),
    verdict: verdictSummary(verdict),
  }
}

async function finish(
  recorder: ConnectorWriteRecorder,
  request: ConnectorWriteRequest,
  outcome: ConnectorWriteOutcome,
  verdict: NoRegressionGateVerdict | null | undefined,
  reason?: string,
): Promise<ConnectorWriteResult> {
  const record = makeRecord(request, outcome, verdict, reason)
  await recorder(record)
  return { outcome, ...(reason ? { reason: record.reason } : {}), record }
}

export interface ProposeResult {
  // The verdict, or null when the gate threw.
  verdict: NoRegressionGateVerdict | null
  // Present only when the verdict passed.
  pass: GatePass | null
  // The frozen copy of the request the gate judged, payload in its wire form. Execute
  // with this: the pass is bound to it. Null when the payload can't be sent as JSON.
  request: Readonly<ConnectorWriteRequest> | null
  // Why there is no pass. Secret-free.
  reason?: string
}

// Fail closed (ADR-295 decision 2): a write passes only on a verdict that passed,
// holds at least one condition, and has every condition `pass`. The gate's own
// `passed` can be true while a condition no rule requires is `unknown` or `fail`;
// a write is refused on either. Returns why, or null when the verdict clears.
function verdictRefusal(verdict: NoRegressionGateVerdict | null | undefined): string | null {
  if (!verdict || typeof verdict !== 'object') return 'the gate returned no verdict'
  const conditions = Array.isArray(verdict.conditions) ? verdict.conditions : []
  const notPassing = conditions.filter((c) => c?.status !== 'pass').map((c) => `${c?.name}: ${c?.status}`)
  if (verdict.passed !== true || notPassing.length > 0) {
    return `the gate did not pass${notPassing.length ? ` (${notPassing.join(', ')})` : ''}`
  }
  if (conditions.length === 0) return 'the gate checked no condition'
  return null
}

/**
 * Run the gate for one write. A pass comes back only when the verdict passes; a gate that
 * throws or a verdict that doesn't pass gives none. Nothing is sent to the provider here.
 */
export async function proposeConnectorWrite(request: ConnectorWriteRequest, gate: ConnectorWriteGate): Promise<ProposeResult> {
  // Take the exact change before the gate runs: the gate judges a frozen copy, the pass
  // is bound to that copy's fingerprint, and the writer is later handed that copy's
  // payload. A caller that changes its request while the gate runs gets a pass for what
  // was judged, never for the changed request (Deniz, 2026-12-07: the verdict is for
  // that exact change).
  let judged: ConnectorWriteRequest
  let fingerprint: string
  try {
    judged = deepFreeze({
      provider: request.provider,
      connectorId: request.connectorId,
      operation: request.operation,
      target: request.target,
      summary: request.summary,
      payload: wirePayload(request.payload),
      ...(request.nodes ? { nodes: [...request.nodes] } : {}),
    })
    fingerprint = fingerprintConnectorWrite(judged)
  } catch (err) {
    return { verdict: null, pass: null, request: null, reason: `the payload can't be sent as JSON: ${sanitizePollError(err)}` }
  }
  let verdict: NoRegressionGateVerdict
  try {
    verdict = await gate(judged)
  } catch (err) {
    return { verdict: null, pass: null, request: judged, reason: `the gate errored: ${redactSecretValues(sanitizePollError(err))}` }
  }
  const refusal = verdictRefusal(verdict)
  if (refusal) return { verdict: verdict ?? null, pass: null, request: judged, reason: refusal }
  const frozenVerdict = Object.freeze({ ...verdict, conditions: Object.freeze(verdict.conditions.map((c) => Object.freeze({ ...c }))) }) as Readonly<NoRegressionGateVerdict>
  const pass: GatePass = Object.freeze({
    provider: judged.provider,
    connectorId: judged.connectorId,
    operation: judged.operation,
    target: judged.target,
    verdict: frozenVerdict,
  })
  minted.set(pass, fingerprint)
  mintedPayload.set(pass, judged.payload)
  mintedAt.set(pass, Date.now())
  return { verdict, pass, request: judged }
}

export interface ExecuteConnectorWriteInput {
  pass: GatePass | null | undefined
  request: ConnectorWriteRequest
  writer: ConnectorWriter
  // Headers that authorize the call ('Authorization: Bearer ...'). Added by the transport,
  // never handed to the writer, never recorded.
  authHeaders: Record<string, string>
  // The junction's per-account key for this provider. An identifier, never a secret.
  accountKey: string
  // The provider's API origin ('https://api.hubapi.com'). The transport refuses any
  // other origin before it adds the auth headers.
  origin: string
  recorder: ConnectorWriteRecorder
  // Test seam for the junction's fetch.
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/**
 * Send one write, if and only if it carries a pass this module minted for this exact
 * request and hasn't been spent. Every refusal happens before any network call.
 */
export async function executeConnectorWrite(input: ExecuteConnectorWriteInput): Promise<ConnectorWriteResult> {
  const { pass, request, writer, recorder } = input
  const expected = pass && typeof pass === 'object' ? minted.get(pass) : undefined
  if (expected === undefined) {
    return finish(recorder, request, 'refused', null, 'no gate pass: the write was not passed by the gate, or its pass was already used')
  }
  let actual: string | null
  try {
    actual = fingerprintConnectorWrite(request)
  } catch {
    actual = null
  }
  if (expected !== actual) {
    return finish(recorder, request, 'refused', pass!.verdict, 'the gate pass was minted for a different write')
  }
  if (Date.now() - (mintedAt.get(pass!) ?? 0) > GATE_PASS_TTL_MS) {
    minted.delete(pass!)
    mintedPayload.delete(pass!)
    return finish(recorder, request, 'refused', pass!.verdict, 'the gate pass expired; propose the write again')
  }
  const refusal = verdictRefusal(pass!.verdict)
  if (refusal) return finish(recorder, request, 'refused', pass!.verdict, refusal)
  let origin: string
  try {
    origin = new URL(input.origin).origin
  } catch {
    return finish(recorder, request, 'refused', pass!.verdict, 'the provider origin is not a URL')
  }
  if (writer.provider !== request.provider) {
    return finish(recorder, request, 'refused', pass!.verdict, `writer for ${writer.provider} cannot send a ${request.provider} write`)
  }
  // Spend the pass before sending, so a second call with it is refused even while this
  // one is still in flight. The writer gets the payload as the gate saw it.
  const payload = mintedPayload.get(pass!)
  minted.delete(pass!)
  mintedPayload.delete(pass!)
  const sent: ConnectorWriteRequest = Object.freeze({ ...request, payload })

  // The transport is good for this one send, and for the provider's origin only.
  let open = true
  const statuses: number[] = []
  const transport: ConnectorWriteTransport = async (url, init = {}) => {
    if (!open) throw new Error('the write transport was used after its write finished')
    let target: URL
    try {
      target = new URL(url)
    } catch {
      throw new Error('the write transport takes an absolute URL')
    }
    if (target.origin !== origin) throw new Error(`the write transport only reaches ${origin}`)
    const headers = new Headers(init.headers)
    for (const [k, v] of Object.entries(input.authHeaders)) headers.set(k, v)
    // A redirect is not followed: it could carry the auth headers somewhere else.
    const res = await junctionFetch(target, { ...init, headers, redirect: 'error' }, {
      provider: request.provider,
      accountKey: input.accountKey,
      maxAttempts: 1,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    })
    statuses.push(res.status)
    return res
  }

  try {
    await writer.send(sent, transport)
  } catch (err) {
    open = false
    return finish(recorder, request, 'failed', pass!.verdict, sanitizePollError(err))
  }
  open = false
  // A provider that answered with an error didn't take the write, whether or not
  // the writer checked; nothing is marked as written.
  const rejected = statuses.find((status) => status < 200 || status >= 300)
  if (rejected !== undefined) {
    return finish(recorder, request, 'failed', pass!.verdict, `the provider answered ${rejected}`)
  }
  if (statuses.length === 0) {
    return finish(recorder, request, 'failed', pass!.verdict, 'the writer sent nothing')
  }
  return finish(recorder, request, 'written', pass!.verdict)
}

/** Propose and, when the gate passes, execute. A refused write is recorded too. */
export async function runGatedConnectorWrite(
  input: Omit<ExecuteConnectorWriteInput, 'pass'> & {
    gate: ConnectorWriteGate
    // The connection's writes setting (connectors.md §3c, neat-infra connections rule 16). `false` refuses before
    // the gate runs or any request is made. Absent: the local profile, which has no connection settings.
    writes?: boolean
  },
): Promise<ConnectorWriteResult> {
  if (input.writes === false) return finish(input.recorder, input.request, 'refused', null, "writes are off for this connection: an owner or admin can turn them on in the connection's settings")
  const proposed = await proposeConnectorWrite(input.request, input.gate)
  if (!proposed.pass || !proposed.request) return finish(input.recorder, input.request, 'refused', proposed.verdict, proposed.reason)
  // Exactly the change the gate judged, whatever happened to the caller's object since.
  return executeConnectorWrite({ ...input, request: proposed.request, pass: proposed.pass })
}

/** A recorder that appends to an NDJSON write log through the ledger scrub. */
export function connectorWriteLedger(filePath: string): ConnectorWriteRecorder {
  return (record) => appendLedgerRecords(filePath, [record])
}
