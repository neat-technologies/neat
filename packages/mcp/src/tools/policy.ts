// Policy family: check_policies covers the state-read, dry-run and soft-guardrail
// (applicable-to) modes (ADR-045 / ADR-108); policy_read returns the authored
// policy set (#1694).

import type {
  ApplicablePoliciesResponse,
  HypotheticalAction,
  PolicyStatusResponse,
  PolicyStatusRow,
  PolicyViolation,
} from '@neat.is/types'
import { HttpError, type HttpClient } from '../client.js'
import {
  formatEmptyResponse,
  formatErrorResponse,
  formatToolResponse,
  type ToolResponse,
} from '../format.js'
import { postJson, projectPath } from './shared.js'
import { z } from 'zod'
import { CheckPoliciesScopeSchema, HypotheticalActionSchema } from '@neat.is/types'
import { defineTool, projectField } from './registry.js'

export interface CheckPoliciesInput {
  // 'all' (default) returns every current violation. 'unresolved' is reserved
  // for future resolution tracking — for the MVP it behaves the same as 'all'.
  // { policyId } narrows to violations of one named policy.
  scope?: 'all' | 'unresolved' | { policyId: string }
  // When provided, dry-run evaluation: return violations that *would* result
  // if the action were applied. Without it, return current violations.
  hypotheticalAction?: HypotheticalAction
  // Soft guardrail (ADR-108). When provided, return the policies APPLICABLE to
  // this node — the rules the agent should keep in mind while editing it,
  // surfaced as context. Informs only; never blocks. Takes precedence over the
  // violation-read and dry-run modes.
  applicableTo?: string
  project?: string
}

interface PoliciesCheckResponse {
  allowed: boolean
  hypotheticalAction?: HypotheticalAction
  violations: PolicyViolation[]
}

// check_policies — single MCP tool covering both state-read and dry-run modes
// per ADR-045. The contract explicitly rejects the audit's two-tool split
// (evaluate_policy + get_policy_violations); both modes route through here.
export async function checkPolicies(
  client: HttpClient,
  input: CheckPoliciesInput,
): Promise<ToolResponse> {
  try {
    // Soft guardrail mode (ADR-108). Surface the policies that govern the node
    // the agent is working at, as a labeled context block. It informs; it does
    // not block — there is no allowed/denied verdict on this path.
    if (input.applicableTo) {
      const body = await client.get<ApplicablePoliciesResponse>(
        projectPath(
          input.project,
          `/policies/applicable?node=${encodeURIComponent(input.applicableTo)}`,
        ),
      )
      return formatApplicablePolicies(body)
    }

    let violations: PolicyViolation[]
    let allowed = true
    let hypothetical: HypotheticalAction | undefined
    // One line per policy on the state read (ADR-297). Undefined when the daemon has no
    // status route yet, so an older daemon still answers with its violations.
    let statusRows: PolicyStatusRow[] | undefined

    if (input.hypotheticalAction) {
      // Dry-run via POST /policies/check.
      const body = await postJson<PoliciesCheckResponse>(
        client,
        projectPath(input.project, '/policies/check'),
        { hypotheticalAction: input.hypotheticalAction },
      )
      violations = body.violations
      allowed = body.allowed
      hypothetical = body.hypotheticalAction
    } else {
      // State read: the violations the live graph has now (GET /policies/violations,
      // ADR-297), never the ledger. Optional scope filters via ?policyId=; severity
      // isn't surfaced in the tool input today.
      const onePolicy = typeof input.scope === 'object' && 'policyId' in input.scope ? input.scope.policyId : undefined
      const qs = onePolicy ? `?${new URLSearchParams({ policyId: onePolicy }).toString()}` : ''
      let body: { violations: PolicyViolation[] }
      try {
        body = await client.get<{ violations: PolicyViolation[] }>(
          projectPath(input.project, `/policies/violations${qs}`),
        )
      } catch (err) {
        // A policy file that can't be read is that error, never "no violations".
        if (err instanceof HttpError && err.status === 400) {
          return formatErrorResponse(`No policy was checked, because the policy file can't be read: ${err.message}`)
        }
        throw err
      }
      violations = body.violations
      allowed = violations.every((v) => v.onViolation !== 'block')
      try {
        const status = await client.get<PolicyStatusResponse>(projectPath(input.project, '/policies/status'))
        statusRows = status.policies.filter((r) => onePolicy === undefined || r.policyId === onePolicy)
      } catch {
        statusRows = undefined
      }
    }

    const statusBlock = statusRows && statusRows.length > 0 ? `Policies:\n${statusRows.map(formatStatusLine).join('\n')}` : undefined

    if (violations.length === 0) {
      if (hypothetical) {
        return formatEmptyResponse(`No violations would result from the hypothetical action (${hypothetical.kind}).`)
      }
      if (statusRows && statusRows.length === 0) {
        return formatEmptyResponse('No policies are configured for this project, so there is nothing to violate.')
      }
      const n = statusRows?.length
      return formatToolResponse({
        summary: n === undefined
          ? 'No current policy violations.'
          : `No current policy violations across ${n} polic${n === 1 ? 'y' : 'ies'}.`,
        ...(statusBlock ? { block: statusBlock } : {}),
        confidence: 1,
        provenance: 'evaluated',
      })
    }

    const blockCount = violations.filter((v) => v.onViolation === 'block').length
    const summaryParts: string[] = []
    if (hypothetical) {
      summaryParts.push(
        `Hypothetical ${hypothetical.kind} would surface ${violations.length} violation${violations.length === 1 ? '' : 's'}`,
      )
    } else {
      summaryParts.push(
        `${violations.length} policy violation${violations.length === 1 ? '' : 's'} on the graph now`,
      )
    }
    if (blockCount > 0) {
      summaryParts.push(`${blockCount} of which block`)
    }
    if (!allowed && hypothetical) {
      summaryParts.push('action denied')
    }
    const summary = summaryParts.join('; ') + '.'

    const blockLines = violations.map((v) => {
      const subject = v.subject.nodeId ?? v.subject.edgeId ?? v.subject.path?.[0] ?? '(global)'
      return `  • [${v.severity}/${v.onViolation}] ${v.policyName}: ${v.message} — ${subject}`
    })
    const severities = [...new Set(violations.map((v) => v.severity))]
    return formatToolResponse({
      summary,
      block: statusBlock ? `${blockLines.join('\n')}\n\n${statusBlock}` : blockLines.join('\n'),
      // Confidence: hypothetical results inherit a 0.7 cap (the engine
      // can't fully simulate every action shape in MVP); confirmed
      // violations report 1.00 since the engine ran against current state.
      confidence: hypothetical ? 0.7 : 1,
      provenance: severities.join(' '),
    })
  } catch (err) {
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

// The soft-guardrail context block (ADR-108). This is the "hook to the top of
// agent memory": the policies that govern where the agent is working, surfaced
// so the rules ride along as it edits. It INFORMS — there is deliberately no
// allowed/denied verdict and no blocking language here. The post-launch kernel
// gate (ADR-093) is the only surface that refuses an action; this is not it.
function formatApplicablePolicies(body: ApplicablePoliciesResponse): ToolResponse {
  const { node, applicable } = body
  if (applicable.length === 0) {
    return formatEmptyResponse(
      `No policies apply to ${node}. Nothing to keep inside the lines here — and note this is advisory: NEAT surfaces policies for awareness, it never blocks your edit.`,
    )
  }
  const summary =
    `APPLICABLE POLICIES — ${applicable.length} ${applicable.length === 1 ? 'policy applies' : 'policies apply'} where you're working (${node}). ` +
    `Keep these in mind as you edit. They inform; they do not block. Nothing here gates or stops your change.`
  const lines = applicable.map((p) => {
    const tail = p.match === 'region' ? ' [nearby]' : ''
    return `  • [${p.severity}/${p.onViolation}] ${p.policyName}${tail}: ${p.reason}`
  })
  return formatToolResponse({
    summary,
    block: lines.join('\n'),
    // The policies themselves are declared in policy.json — EXTRACTED, fully
    // known; the confidence is in the rule's existence, not a guess.
    confidence: 1,
    provenance: 'EXTRACTED (policy.json)',
  })
}

export interface PolicyReadInput {
  project?: string
}

interface AuthoredPolicy {
  id: string
  name: string
  severity: string
  onViolation?: string
  rule: { type: string }
}
interface PolicyFileResponse {
  version: number
  policies: AuthoredPolicy[]
}

// policy_read (#1694): the authored policy set (GET /policies, the declared
// policy.json). The current violations and the rules governing a node are
// check_policies (state-read and applicableTo); this is the one piece
// check_policies does not surface.
export async function policyRead(client: HttpClient, input: PolicyReadInput): Promise<ToolResponse> {
  try {
    const r = await client.get<PolicyFileResponse>(projectPath(input.project, '/policies'))
    if (r.policies.length === 0) {
      return formatEmptyResponse(
        'No policies are authored for this project (policy.json is absent or empty). check_policies reports current violations; check_policies with applicableTo lists the rules for a node.',
      )
    }
    const lines = r.policies.map(
      (p) =>
        `  • [${p.severity}${p.onViolation ? `/${p.onViolation}` : ''}] ${p.id} (${p.rule.type}): ${p.name}`,
    )
    return formatToolResponse({
      summary: `${r.policies.length} authored polic${r.policies.length === 1 ? 'y' : 'ies'} (policy.json). For current violations call check_policies; for the rules governing a node, check_policies with applicableTo.`,
      block: lines.join('\n'),
      confidence: 1,
      provenance: 'EXTRACTED (policy.json)',
    })
  } catch (err) {
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

export const policyTools = [
  defineTool({
    name: 'policy_read',
    description:
      'Read the authored architectural policies for this project (the declared policy.json): each policy with its id, severity, on-violation action, and rule type. Distinct from check_policies, which reports current violations and the rules that govern a given node. Use it to see what rules exist before an edit.',
    schema: { project: projectField },
    build: (ctx) => async (input) => policyRead(ctx.client, { project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'check_policies',
    description:
      'Before an edit, ask which architectural policies apply to its node; before a proposed action, dry-run its policy effect. Returns advisory rules or violations across structure, compatibility, provenance, ownership, and blast radius. Policies inform the agent; this tool does not block changes.',
    schema: {
      scope: CheckPoliciesScopeSchema.optional().describe('Narrow to a subset. Default "all".'),
      hypotheticalAction: HypotheticalActionSchema.optional().describe(
        'Dry-run mode: simulate the action and return resulting violations. Omit for current state.',
      ),
      applicableTo: z
        .string()
        .optional()
        .describe(
          'Soft guardrail (ADR-108): pass the node id you are about to edit and check_policies returns the policies that govern it, as a context block — so you stay inside the lines. Advisory only; never blocks.',
        ),
      project: projectField,
    },
    build: (ctx) => async (input) =>
      checkPolicies(ctx.client, {
        ...input,
        project: ctx.projectFor(input),
      } as Parameters<typeof checkPolicies>[1]),
  }),
]

// One policy's standing (GET /policies/status): evaluated on the live graph now, and the
// latest gate run's proof when it held the policy. The daemon evaluates; only the gate proves.
function formatStatusLine(r: PolicyStatusRow): string {
  const count = r.violations > 0 ? ` (${r.violations})` : ''
  const proof = r.proof ? `, last gate: ${r.proof}` : ''
  return `  • ${r.policyId} [${r.ruleType}/${r.onViolation}]: ${r.status}${count}${proof}`
}
