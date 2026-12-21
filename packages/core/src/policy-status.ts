import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import {
  PolicyFileSchema,
  type GateRunRecord,
  type Policy,
  type PolicyProofStatus,
  type PolicyStatusResponse,
  type PolicyStatusRow,
  type PolicyViolation,
  type PoliciesResponse,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import path from 'node:path'
import { loadPolicySpecs, resolveOnViolation } from './policy.js'
import { evaluatePolicySet, type MergedPolicySet, type PolicySet } from './policy-union.js'
import { normalizeSpecPath } from './openapi.js'
import { specOwner } from './spec-divergences.js'
import { mutationCount } from './ref-registry.js'

// Policy reads answer with the violations the live graph has now (policy-evaluation.md,
// "Current violations on read", ADR-297 decision 6), never the append-only ledger, which
// under bare `neat` nothing writes. The answer is cached on the graph's mutation count and
// a hash of the policy file, so a read between changes costs one comparison.

/**
 * The loaded policy sources: the parsed `policy.json`, or why it couldn't be read. On a
 * hosted project, the merged set of the bound repos (policy-union.ts): `units` is how it
 * evaluates, `declared` each repo's own policies, `origins` the repos behind each id.
 */
export type PolicySources =
  | ({
      ok: true
      hash: string
      declared?: Array<{ repo: string; policies: Policy[] }>
      origins?: Record<string, string[]>
    } & PolicySet)
  | { ok: false; error: string; details: string }

/**
 * A hosted project's merged set as a policy read takes it. A spec that failed to load is
 * an error on the read, as it is for a local policy.json (policy-schema.md, Validation).
 */
export function mergedPolicySources(set: MergedPolicySet): PolicySources {
  if (!set.ok) return { ok: false, error: set.error, details: set.details }
  if (set.specErrors.length > 0) {
    return { ok: false, error: 'an OpenAPI spec a policy names failed to load', details: set.specErrors.join('; ') }
  }
  return { ok: true, policies: set.policies, units: set.units, hash: set.hash, declared: set.declared, origins: set.origins }
}

/**
 * Read and parse `policy.json`. No path, or no file, is an empty set of policies. A file
 * that isn't valid JSON or doesn't match the schema is an error the caller reports as
 * one, never as "no violations".
 */
export async function readPolicySources(policyPath: string | null | undefined): Promise<PolicySources> {
  const file = await readPolicyJson(policyPath)
  if (!file.ok) return file
  const { policies, raw } = file
  // No path, or no file: no policies, and the empty hash.
  if (!policyPath || raw === '') return { ok: true, policies, hash: '' }
  const hash = createHash('sha256').update(raw)
  if (!policies.some((p) => p.rule.type === 'openapi')) return { ok: true, policies, hash: hash.digest('hex') }
  // The OpenAPI specs the `openapi` rules name (ADR-297). One that can't be read is an
  // error on this read, never an empty set of violations (policy-schema.md, Validation).
  // The parsed specs join the hash, so editing a spec moves the cache.
  const named = await loadPolicySpecs(policies, path.dirname(policyPath))
  if (named.errors.length > 0) {
    return { ok: false, error: 'an OpenAPI spec a policy names failed to load', details: named.errors.map((e) => e.message).join('; ') }
  }
  for (const file of [...named.specs.keys()].sort()) hash.update(`\0${file}\0${JSON.stringify(named.specs.get(file))}`)
  return { ok: true, policies, hash: hash.digest('hex'), specs: named.specs }
}

/** `policy.json` parsed, with its text; no path or no file is no policies and empty text. */
async function readPolicyJson(
  policyPath: string | null | undefined,
): Promise<{ ok: true; policies: Policy[]; raw: string } | { ok: false; error: string; details: string }> {
  if (!policyPath) return { ok: true, policies: [], raw: '' }
  let raw: string
  try {
    raw = await fs.readFile(policyPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, policies: [], raw: '' }
    return { ok: false, error: 'policy.json could not be read', details: (err as Error).message }
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (err) {
    return { ok: false, error: 'policy.json failed to parse', details: (err as Error).message }
  }
  const parsed = PolicyFileSchema.safeParse(json)
  if (!parsed.success) {
    return { ok: false, error: 'policy.json failed to parse', details: parsed.error.message }
  }
  return { ok: true, policies: parsed.data.policies, raw }
}

/**
 * The authored policy set and its sources, as `GET /policies` serves them (policy-tools.md,
 * ADR-297 decision 8): the parsed `policy.json`, each OpenAPI spec an `openapi` rule names
 * with its owner, the rules naming it, whether it loaded and its operation count, and the
 * load errors and skipped parts. A spec that fails to load is listed with its error, since
 * this is the read that names the sources; a `policy.json` that fails to parse is an error,
 * never an empty set.
 */
export async function readAuthoredPolicies(
  policyPath: string | null | undefined,
  graph: NeatGraph,
): Promise<{ ok: true; body: PoliciesResponse } | { ok: false; error: string; details: string }> {
  const file = await readPolicyJson(policyPath)
  if (!file.ok) return file
  const { policies } = file
  const namedBy = new Map<string, string[]>()
  for (const p of policies) {
    if (p.rule.type !== 'openapi') continue
    const spec = normalizeSpecPath(p.rule.spec)
    namedBy.set(spec, [...(namedBy.get(spec) ?? []), p.id])
  }
  if (!policyPath || namedBy.size === 0) {
    return { ok: true, body: { version: 1, policies, sources: { specs: [], errors: [], skipped: [] } } }
  }
  const named = await loadPolicySpecs(policies, path.dirname(policyPath))
  const specs = [...namedBy].map(([spec, ids]) => {
    const loaded = named.specs.get(spec)
    const service = specOwner(graph, spec)
    return {
      file: spec,
      ...(service !== undefined ? { service } : {}),
      policies: ids,
      loaded: loaded !== undefined,
      ...(loaded ? { operations: loaded.operations.length } : {}),
    }
  })
  return { ok: true, body: { version: 1, policies, sources: { specs, errors: named.errors, skipped: named.skipped } } }
}

export interface CurrentViolations {
  violations: PolicyViolation[]
  evaluatedAt: string
}

const cache = new WeakMap<NeatGraph, { mutation: number; hash: string; result: CurrentViolations }>()

/**
 * Every violation the graph has now, over every environment present (ADR-280 decision 7),
 * sorted by id so the set reads the same between evaluations. Cached until the graph
 * changes or the policy file does.
 */
export function currentPolicyViolations(
  graph: NeatGraph,
  sources: PolicySet & { hash: string },
  now: () => number = Date.now,
): CurrentViolations {
  const mutation = mutationCount(graph)
  const hit = cache.get(graph)
  if (hit && hit.mutation === mutation && hit.hash === sources.hash) return hit.result
  const violations = evaluatePolicySet(graph, sources, { now }, 'all').sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  const result = { violations, evaluatedAt: new Date(now()).toISOString() }
  cache.set(graph, { mutation, hash: sources.hash, result })
  return result
}

/**
 * What the latest stored gate run's `proven-policies` result says about one policy. The
 * proof covers every encoded policy at once, so a policy is `refuted` when a counterexample
 * names it, `unproven` when the proof didn't hold it or couldn't run, and `proven` only
 * when the whole proof was. Undefined when no run proved policies or the run's head had
 * no such policy.
 */
export function proofFor(run: GateRunRecord | null, policyId: string): PolicyProofStatus | undefined {
  const evidence = run?.proofs?.['proven-policies'] as
    | { status?: string; outside?: unknown; counterexamples?: unknown; encoded?: unknown }
    | undefined
  if (!evidence || typeof evidence.status !== 'string') return undefined
  const outside = Array.isArray(evidence.outside) ? evidence.outside.filter((o): o is string => typeof o === 'string') : []
  if (outside.some((o) => o.startsWith(`${policyId} (`))) return 'unproven'
  const counterexamples = Array.isArray(evidence.counterexamples) ? evidence.counterexamples : []
  if (counterexamples.some((c) => (c as { policyId?: unknown })?.policyId === policyId)) return 'refuted'
  // Only a policy the proof held is proven or not by it. A run from before `encoded` was
  // recorded, or one whose head had no such policy, says nothing more.
  if (!Array.isArray(evidence.encoded) || !evidence.encoded.includes(policyId)) return undefined
  return evidence.status === 'proven' ? 'proven' : 'unproven'
}

/**
 * One status row per policy (policy-tools.md, `GET /policies/status`). `origins`, on a
 * hosted project, names the repos that declare each policy, for the row's `source`.
 */
export function policyStatus(
  current: CurrentViolations,
  policies: Policy[],
  latestRun: GateRunRecord | null,
  origins?: Record<string, string[]>,
): PolicyStatusResponse {
  const counts = new Map<string, number>()
  for (const v of current.violations) counts.set(v.policyId, (counts.get(v.policyId) ?? 0) + 1)
  const rows: PolicyStatusRow[] = policies.map((p) => {
    const violations = counts.get(p.id) ?? 0
    const proof = proofFor(latestRun, p.id)
    return {
      policyId: p.id,
      name: p.name,
      ruleType: p.rule.type,
      onViolation: resolveOnViolation(p),
      source: origins?.[p.id]?.map((repo) => `${repo}:policy.json`).join(', ') || 'policy.json',
      status: violations > 0 ? 'fail' : 'pass',
      violations,
      evaluatedAt: current.evaluatedAt,
      ...(proof ? { proof } : {}),
    }
  })
  return { evaluatedAt: current.evaluatedAt, policies: rows }
}
