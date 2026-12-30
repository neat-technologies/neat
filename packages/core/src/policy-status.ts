import { createHash } from 'node:crypto'
import { readPolicySource } from './policy-text.js'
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
import { normalizeSpecPath, type OpenApiSpecError } from './openapi.js'
import { specOwner } from './spec-divergences.js'
import { discoveredSpecSets, discoveredSpecsUnder, type DiscoveredSpec } from './spec-sources.js'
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
      notice?: string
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
  const said = file.notice ? { notice: file.notice } : {}
  // No path, or no file: no policies, and the empty hash.
  if (!policyPath || raw === '') return { ok: true, policies, hash: '', ...said }
  const hash = createHash('sha256').update(raw)
  if (!policies.some((p) => p.rule.type === 'openapi')) return { ok: true, policies, hash: hash.digest('hex'), ...said }
  // The OpenAPI specs the `openapi` rules name (ADR-297). One that can't be read is an
  // error on this read, never an empty set of violations (policy-schema.md, Validation).
  // The parsed specs join the hash, so editing a spec moves the cache.
  const named = await loadPolicySpecs(policies, path.dirname(policyPath))
  if (named.errors.length > 0) {
    return { ok: false, error: 'an OpenAPI spec a policy names failed to load', details: named.errors.map((e) => e.message).join('; ') }
  }
  for (const file of [...named.specs.keys()].sort()) hash.update(`\0${file}\0${JSON.stringify(named.specs.get(file))}`)
  return { ok: true, policies, hash: hash.digest('hex'), specs: named.specs, ...said }
}

/** `policy.json` parsed, with its text; no path or no file is no policies and empty text. */
async function readPolicyJson(
  policyPath: string | null | undefined,
): Promise<{ ok: true; policies: Policy[]; raw: string; notice?: string } | { ok: false; error: string; details: string }> {
  if (!policyPath) return { ok: true, policies: [], raw: '' }
  let raw: string
  let notice: string | undefined
  try {
    // neat.json beside it can hold the policies instead (ADR-333, policy-text.ts).
    const source = await readPolicySource(policyPath)
    if (source.unreadable) return { ok: false, error: 'the policies could not be read', details: source.unreadable }
    notice = source.notice
    if (source.text === null) return { ok: true, policies: [], raw: '', ...(notice ? { notice } : {}) }
    raw = source.text
  } catch (err) {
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
  return { ok: true, policies: parsed.data.policies, raw, ...(notice ? { notice } : {}) }
}

/** `GET /policies`: a hosted project adds `repos`, each bound repo's policies as declared. */
export type AuthoredPolicies = PoliciesResponse & { repos?: Array<{ repo: string; policies: Policy[] }> }

/**
 * The authored policy set and its sources, as `GET /policies` serves them (policy-tools.md,
 * ADR-297 decision 8): the parsed `policy.json`, then each OpenAPI spec, named by an
 * `openapi` rule or discovered under the project root, with its owner, the rules naming
 * it, whether it loaded and its operation count, and the load errors and skipped parts.
 * The named specs come first, read as the policies naming them read them; then the
 * discovered ones no rule names, from the set extraction kept, with `policies: []`.
 * Listing one evaluates nothing (policy-schema.md, only named specs count). A spec that
 * fails to load is listed with its error, since this is the read that names the sources;
 * a `policy.json` that fails to parse is an error, never an empty set. On a hosted project
 * (`hosted`, the slot's merged set) it answers from the bound repos instead, as
 * `hostedAuthoredPolicies` says, and a set in error is that error.
 */
export async function readAuthoredPolicies(
  policyPath: string | null | undefined,
  graph: NeatGraph,
  hosted?: () => MergedPolicySet,
): Promise<{ ok: true; body: AuthoredPolicies } | { ok: false; error: string; details: string }> {
  if (hosted) {
    const set = hosted()
    if (!set.ok) return { ok: false, error: set.error, details: set.details }
    return { ok: true, body: hostedAuthoredPolicies(set, graph) }
  }
  const file = await readPolicyJson(policyPath)
  if (!file.ok) return file
  const { policies } = file
  const said = file.notice ? { notice: file.notice } : {}
  const sources: PoliciesResponse['sources'] = { specs: [], errors: [], skipped: [] }
  if (!policyPath) return { ok: true, body: { version: 1, policies, sources, ...said } }
  const root = path.dirname(policyPath)
  const namedBy = namedSpecs(policies)
  if (namedBy.size > 0) {
    const named = await loadPolicySpecs(policies, root)
    for (const [spec, ids] of namedBy) {
      const loaded = named.specs.get(spec)
      const service = specOwner(graph, spec)
      sources.specs.push({
        file: spec,
        ...(service !== undefined ? { service } : {}),
        policies: ids,
        loaded: loaded !== undefined,
        ...(loaded ? { operations: loaded.operations.length } : {}),
      })
    }
    sources.errors.push(...named.errors)
    sources.skipped.push(...named.skipped)
  }
  addDiscovered(sources, discoveredSpecsUnder(graph, root), new Set(namedBy.keys()), {
    fileAs: (file) => file,
    scrub: (message) => message,
    service: true,
  })
  return { ok: true, body: { version: 1, policies, sources, ...said } }
}

/**
 * A hosted project's `GET /policies` (policy-tools.md, "A hosted project's sources, one
 * merged list"): the merged policies, each repo's own, and one `sources` list. The merge
 * lists each repo's named specs; after them come each repo's discovered specs that no rule
 * of its own names, from the set its latest repo-sync pass kept under its source, every
 * file as `owner/name:path` and with no `service`, like the named ones. The clone is gone,
 * so nothing here names its directory.
 */
export function hostedAuthoredPolicies(
  set: Extract<MergedPolicySet, { ok: true }>,
  graph: NeatGraph,
): AuthoredPolicies {
  const sources: PoliciesResponse['sources'] = {
    specs: [...set.sources.specs],
    errors: [...set.sources.errors],
    skipped: [...set.sources.skipped],
  }
  const sets = discoveredSpecSets(graph)
  for (const { repo, policies } of set.declared) {
    const found = sets.filter((s) => s.source === repo)
    const named = new Set(namedSpecs(policies).keys())
    for (const s of found) {
      addDiscovered(sources, s.specs, named, {
        fileAs: (file) => `${repo}:${file}`,
        scrub: (message) => message.split(s.root).join('.'),
        service: false,
      })
    }
  }
  return { version: 1, policies: set.policies, sources, repos: set.declared }
}

/** The specs a set of policies' `openapi` rules name, normalised, each with the ids naming it, in first-named order. */
function namedSpecs(policies: readonly Policy[]): Map<string, string[]> {
  const namedBy = new Map<string, string[]>()
  for (const p of policies) {
    if (p.rule.type !== 'openapi') continue
    const spec = normalizeSpecPath(p.rule.spec)
    namedBy.set(spec, [...(namedBy.get(spec) ?? []), p.id])
  }
  return namedBy
}

/**
 * Append the discovered specs no rule names, once each and by path, with `policies: []`.
 * A read that stopped puts its errors in `errors`; a read spec's skipped parts go in
 * `skipped`. A named spec is already listed, as its rules read it, so it is left out here.
 * `service` is false on a hosted project, whose sources name no owner (policy-tools.md).
 */
function addDiscovered(
  sources: PoliciesResponse['sources'],
  discovered: readonly DiscoveredSpec[],
  named: ReadonlySet<string>,
  opts: { fileAs: (file: string) => string; scrub: (message: string) => string; service: boolean },
): void {
  const { fileAs, scrub } = opts
  const seen = new Set<string>()
  const unnamed = discovered
    .filter((d) => !named.has(normalizeSpecPath(d.file)))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  const as = (e: OpenApiSpecError): { file: string; message: string } => ({ file: fileAs(e.file), message: scrub(e.message) })
  for (const d of unnamed) {
    if (seen.has(d.file)) continue
    seen.add(d.file)
    sources.specs.push({
      file: fileAs(d.file),
      ...(opts.service && d.service !== undefined ? { service: d.service } : {}),
      policies: [],
      loaded: d.spec !== null,
      ...(d.spec ? { operations: d.spec.operations.length } : {}),
    })
    if (d.spec) sources.skipped.push(...d.errors.map(as))
    else sources.errors.push(...d.errors.map(as))
  }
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
  notice?: string,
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
  return { evaluatedAt: current.evaluatedAt, policies: rows, ...(notice ? { notice } : {}) }
}
