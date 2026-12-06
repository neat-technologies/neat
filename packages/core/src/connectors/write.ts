// The gated write path for connectors (ADR-295, connectors.md section 11).
//
// A connector may change things on the provider it is connected to: fix a CRM
// property, update an n8n workflow. Every such change is a proposed change, and
// it reaches the provider only after `neat gate` has passed it. This module is
// the one place that happens, so a write can't go round the gate:
//
//   1. `proposeConnectorWrite` runs the gate for one write request. Only when the
//      verdict passes does it mint a `GatePass`. Passes are recorded in a
//      module-private WeakMap, so an object built anywhere else, however it is
//      shaped, is not a pass.
//   2. `executeConnectorWrite` takes the pass and the request. It refuses, before
//      any network call, a pass it didn't mint, a pass minted for a different
//      request, a pass already used, and a verdict that didn't pass. Otherwise it
//      spends the pass and hands the provider's writer a transport. The writer
//      never holds a credential or a raw fetch: the transport adds the auth
//      headers and goes through the connector junction with one attempt, since a
//      retried write could land twice.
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
// request it was minted for.
const minted = new WeakMap<GatePass, string>()

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) out[k] = stable((value as Record<string, unknown>)[k])
    return out
  }
  return value
}

/** A hash of everything that decides what a write does, payload included. */
export function fingerprintConnectorWrite(request: ConnectorWriteRequest): string {
  const { provider, connectorId, operation, target, payload } = request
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
  // Why there is no pass. Secret-free.
  reason?: string
}

/**
 * Run the gate for one write. A pass comes back only when the verdict passes; a gate that
 * throws or a verdict that doesn't pass gives none. Nothing is sent to the provider here.
 */
export async function proposeConnectorWrite(request: ConnectorWriteRequest, gate: ConnectorWriteGate): Promise<ProposeResult> {
  let verdict: NoRegressionGateVerdict
  try {
    verdict = await gate(request)
  } catch (err) {
    return { verdict: null, pass: null, reason: `the gate errored: ${redactSecretValues(sanitizePollError(err))}` }
  }
  if (!verdict || verdict.passed !== true) {
    const failing = (verdict?.conditions ?? []).filter((c) => c.status !== 'pass').map((c) => `${c.name}: ${c.status}`)
    return { verdict: verdict ?? null, pass: null, reason: `the gate did not pass${failing.length ? ` (${failing.join(', ')})` : ''}` }
  }
  const frozenVerdict = Object.freeze({ ...verdict, conditions: Object.freeze(verdict.conditions.map((c) => Object.freeze({ ...c }))) }) as Readonly<NoRegressionGateVerdict>
  const pass: GatePass = Object.freeze({
    provider: request.provider,
    connectorId: request.connectorId,
    operation: request.operation,
    target: request.target,
    verdict: frozenVerdict,
  })
  minted.set(pass, fingerprintConnectorWrite(request))
  return { verdict, pass }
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
  if (expected !== fingerprintConnectorWrite(request)) {
    return finish(recorder, request, 'refused', pass!.verdict, 'the gate pass was minted for a different write')
  }
  if (pass!.verdict.passed !== true) {
    return finish(recorder, request, 'refused', pass!.verdict, 'the gate did not pass')
  }
  if (writer.provider !== request.provider) {
    return finish(recorder, request, 'refused', pass!.verdict, `writer for ${writer.provider} cannot send a ${request.provider} write`)
  }
  // Spend the pass before sending, so a second call with it is refused even while this
  // one is still in flight.
  minted.delete(pass!)

  const transport: ConnectorWriteTransport = (url, init = {}) => {
    const headers = new Headers(init.headers)
    for (const [k, v] of Object.entries(input.authHeaders)) headers.set(k, v)
    return junctionFetch(url, { ...init, headers }, {
      provider: request.provider,
      accountKey: input.accountKey,
      maxAttempts: 1,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    })
  }

  try {
    await writer.send(request, transport)
  } catch (err) {
    return finish(recorder, request, 'failed', pass!.verdict, sanitizePollError(err))
  }
  return finish(recorder, request, 'written', pass!.verdict)
}

/** Propose and, when the gate passes, execute. A refused write is recorded too. */
export async function runGatedConnectorWrite(
  input: Omit<ExecuteConnectorWriteInput, 'pass'> & { gate: ConnectorWriteGate },
): Promise<ConnectorWriteResult> {
  const proposed = await proposeConnectorWrite(input.request, input.gate)
  if (!proposed.pass) return finish(input.recorder, input.request, 'refused', proposed.verdict, proposed.reason)
  return executeConnectorWrite({ ...input, pass: proposed.pass })
}

/** A recorder that appends to an NDJSON write log through the ledger scrub. */
export function connectorWriteLedger(filePath: string): ConnectorWriteRecorder {
  return (record) => appendLedgerRecords(filePath, [record])
}
