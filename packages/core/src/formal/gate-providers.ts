import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GateStatus } from '@neat.is/types'
import type { GateConditionProvider, GateProviderResult } from '../gate-providers.js'
import { loadPolicyFile } from '../policy.js'
import { parseConditions, proveNoNewPolicyViolation, proveStatedConditions, type ProofResult, type ProveOptions } from './proofs.js'

// The gate's proof conditions (ADR-281), plugged in through the provider seam (#1776).
// Each maps a proof result onto a gate status: proven is `pass`, refuted is `fail`,
// unproven is `unknown`. A required unknown fails the verdict, so an unproven claim
// fails closed. Evidence lands in the stored run's `proofs` section.

function statusOf(r: ProofResult): GateStatus {
  return r.status === 'proven' ? 'pass' : r.status === 'refuted' ? 'fail' : 'unknown'
}

function toCondition(r: ProofResult): Omit<GateProviderResult, 'name'> {
  // The detail is posted on public pull requests: node ids and counts, never source.
  // A missing toolchain says so, so it reads apart from a claim Lean rejected.
  const detail = r.leanUnavailable !== undefined ? `Lean toolchain unavailable: ${r.leanUnavailable}` : r.claim
  return { status: statusOf(r), detail, evidence: r }
}

export interface FormalProviderOptions {
  /** The head checkout. `proven-policies` is registered only when it has a policy.json. */
  headDir: string
  /** A JSON file of conditions the agent states about its change. `stated-conditions` is registered only when one is given. */
  conditionsFile?: string
  /** A JSON object of condition index to Lean proof term, used only where NEAT's own proof fails. */
  agentProofsFile?: string
  /** How the proofs run (the Lean runner, timeouts). Tests pass a runner here. */
  prove?: ProveOptions
}

/** `proven-policies`: the change creates no new violation of the head's policy.json, proven over NEAT's graph. */
export function policyProofProvider(prove: ProveOptions = {}): GateConditionProvider {
  return {
    name: 'proven-policies',
    required: true,
    section: 'proofs',
    async run(ctx) {
      const policies = await loadPolicyFile(path.join(ctx.headDir, 'policy.json'))
      const r = await proveNoNewPolicyViolation({ base: ctx.baseGraph, head: ctx.headGraph, policies }, prove)
      return { name: 'proven-policies', ...toCondition(r) }
    },
  }
}

/** `stated-conditions`: each condition the agent stated, proven over the head graph of its change. */
export function statedConditionsProvider(conditionsFile: string, agentProofsFile?: string, prove: ProveOptions = {}): GateConditionProvider {
  return {
    name: 'stated-conditions',
    required: true,
    section: 'proofs',
    async run(ctx) {
      const conditions = parseConditions(JSON.parse(await fs.readFile(conditionsFile, 'utf8')))
      let agentProofs: Record<number, string> | undefined
      if (agentProofsFile) {
        const raw = JSON.parse(await fs.readFile(agentProofsFile, 'utf8')) as Record<string, unknown>
        agentProofs = Object.fromEntries(
          Object.entries(raw).flatMap(([k, v]) => (typeof v === 'string' && /^\d+$/.test(k) ? [[Number(k), v]] : [])),
        )
      }
      const r = await proveStatedConditions({
        base: ctx.baseGraph,
        head: ctx.headGraph,
        conditions,
        ...(agentProofs ? { agentProofs } : {}),
      }, prove)
      return { name: 'stated-conditions', ...toCondition(r) }
    },
  }
}

/**
 * The proof providers for one gate run, registered conditionally: `proven-policies` only
 * when the head has a policy.json, `stated-conditions` only when the agent stated
 * conditions. A registered proof provider is always required, so an unproven claim
 * (Lean unavailable, a timeout, a claim outside the encodable fragment) fails closed.
 */
export async function formalGateProviders(opts: FormalProviderOptions): Promise<GateConditionProvider[]> {
  const providers: GateConditionProvider[] = []
  if (await isFile(path.join(opts.headDir, 'policy.json'))) providers.push(policyProofProvider(opts.prove))
  if (opts.conditionsFile) providers.push(statedConditionsProvider(opts.conditionsFile, opts.agentProofsFile, opts.prove))
  return providers
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile()
  } catch {
    return false
  }
}
