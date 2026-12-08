// The gate for a HubSpot write (ADR-295 decisions 2 and 8, connectors.md section 11).
//
// A write's verdict is the ordinary NoRegressionGateVerdict, and the seam
// (connectors/write.ts) refuses anything short of every condition `pass`. Deniz ruled
// what `tests` means for a CRM write: "Sandbox replay of n8n", the n8n workflows that
// read the changed object replayed in the sandbox through ADR-294's stub path, base
// value against head value. Until that replay exists, HubSpot writes stay refused.
//
// So `tests` comes only from that replay (replay.ts, ADR-303), never from a caller's
// check. With no replay handed in, `tests` is `unknown` and the write is refused. With
// one, `tests` passes only when no covered workflow regressed, and is `unknown` when the
// replay couldn't run.
//
// What blast radius, no new divergence and security mean for a CRM write isn't ruled
// yet either. They are `unknown` unless a caller supplies a check for them, and a check
// that throws is `unknown` too. So on main a HubSpot write is still refused even when
// its replay passes. A fifth condition, `write-scope`, fails a write outside contacts,
// companies, deals and tickets.

import type { GateCondition, NoRegressionGateVerdict } from '@neat.is/types'
import type { ConnectorWriteGate, ConnectorWriteRequest } from '../write.js'
import { HUBSPOT_PROVIDER } from './types.js'
import { replayHubspotWrite, type HubspotReplayDeps } from './replay.js'
import { HUBSPOT_UPDATE_RECORD, hubspotUpdateRefusal } from './write.js'

export const HUBSPOT_TESTS_UNAVAILABLE =
  'no sandbox replay of the n8n workflows that read this object was run for this write, so HubSpot refuses it (ADR-295 decision 8, ADR-303)'

type OverridableCondition = 'blast-radius' | 'no-new-divergence' | 'security'
export type HubspotConditionCheck = (request: ConnectorWriteRequest) => Promise<Omit<GateCondition, 'name'>>

export interface HubspotWriteGateOptions {
  // Checks for the conditions whose meaning for a CRM write is still open. `tests` is
  // deliberately not here.
  checks?: Partial<Record<OverridableCondition, HubspotConditionCheck>>
  // The n8n sandbox replay (ADR-303). The only way `tests` can pass.
  replay?: HubspotReplayDeps
}

async function runCheck(
  name: OverridableCondition,
  check: HubspotConditionCheck | undefined,
  request: ConnectorWriteRequest,
): Promise<GateCondition> {
  if (!check) return { name, status: 'unknown', detail: `${name} is not evaluated for a CRM write yet` }
  try {
    const out = await check(request)
    const status = out.status === 'pass' || out.status === 'fail' ? out.status : 'unknown'
    return { name, status, detail: String(out.detail ?? '') }
  } catch {
    return { name, status: 'unknown', detail: `the ${name} check errored, so it could not run` }
  }
}

function writeScope(request: ConnectorWriteRequest): GateCondition {
  if (request.provider !== HUBSPOT_PROVIDER) {
    return { name: 'write-scope', status: 'fail', detail: 'not a HubSpot write' }
  }
  if (request.operation !== HUBSPOT_UPDATE_RECORD) {
    return { name: 'write-scope', status: 'fail', detail: `no HubSpot write named ${request.operation}` }
  }
  const refusal = hubspotUpdateRefusal(request.payload)
  return refusal
    ? { name: 'write-scope', status: 'fail', detail: refusal }
    : { name: 'write-scope', status: 'pass', detail: 'a record update on a write-scoped object' }
}

/** The gate every HubSpot write is proposed through. On main it never passes. */
export function createHubspotWriteGate(options: HubspotWriteGateOptions = {}): ConnectorWriteGate {
  return async (request): Promise<NoRegressionGateVerdict> => {
    const checks = options.checks ?? {}
    const conditions: GateCondition[] = [
      await runCheck('blast-radius', checks['blast-radius'], request),
      options.replay
        ? (await replayHubspotWrite(request, options.replay)).condition
        : { name: 'tests', status: 'unknown', detail: HUBSPOT_TESTS_UNAVAILABLE },
      await runCheck('no-new-divergence', checks['no-new-divergence'], request),
      await runCheck('security', checks.security, request),
      writeScope(request),
    ]
    return { conditions, findings: [], passed: conditions.every((c) => c.status === 'pass') }
  }
}
