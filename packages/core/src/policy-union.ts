// A hosted project's policy set (policy-evaluation.md, "A hosted project's policy set";
// ADR-297 decision 6, #2230). The repo sync reads each bound repo's policy sources from
// its clone; this module holds what it read and merges it: the union of every repo's
// policies, one policy per id with the strictest action, each repo's rule evaluated
// under it. The merge and the evaluation are pure; HostedPolicySources is the slot's state.

import { createHash } from 'node:crypto'
import type { PoliciesResponse, Policy, PolicyAction, PolicySeverity, PolicyViolation } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { normalizeSpecPath, type OpenApiSpec } from './openapi.js'
import { evaluateAllPolicies, resolveOnViolation, type PolicyEnvironmentScope } from './policy.js'
import type { DirectoryPolicySources } from './policy-sources.js'
import { specCoverage, type SpecCoverage } from './spec-divergences.js'

/** One bound repo's sources: what its clone held, or `pending` until a pass reads it. */
export type RepoPolicyState = DirectoryPolicySources | { status: 'pending' }

export interface RepoPolicySources {
  /** `owner/name`. */
  repo: string
  state: RepoPolicyState
}

/**
 * Policies evaluated together against one repo's specs. A merged set evaluates unit by
 * unit, so a spec path only ever means a file in the repo whose rule names it.
 */
export interface PolicyUnit {
  repo: string
  policies: Policy[]
  specs: ReadonlyMap<string, OpenApiSpec>
  /** Ids of the policies whose violations carry this repo: an id with several variants. */
  qualified: ReadonlySet<string>
}

/**
 * Policies as one evaluation takes them: a single source's policies and specs, or a
 * merged set's units. `policies` is what is listed, one per id, either way.
 */
export interface PolicySet {
  policies: Policy[]
  specs?: ReadonlyMap<string, OpenApiSpec>
  units?: readonly PolicyUnit[]
}

export type MergedPolicySet =
  | {
      ok: true
      /** One per id, as merged. */
      policies: Policy[]
      units: PolicyUnit[]
      /** Each repo's policies as its policy.json declares them, in repo order. */
      declared: Array<{ repo: string; policies: Policy[] }>
      /** The repos that declare each policy id, in repo order. */
      origins: Record<string, string[]>
      /** Specs that failed to load, each naming its repo. Their rules raise nothing. */
      specErrors: string[]
      /** Parts of loaded specs that were skipped (a remote or escaping ref), each naming its repo. */
      specSkipped: string[]
      /**
       * The policy sources as `GET /policies` lists them (policy-tools.md): each repo's named
       * specs, and their load errors and skipped parts, every file as `owner/name:path`.
       */
      sources: PoliciesResponse['sources']
      /** Moves when any repo's sources do. */
      hash: string
    }
  | { ok: false; error: string; details: string; hash: string }

const ACTION_RANK: Record<PolicyAction, number> = { log: 0, alert: 1, block: 2 }
const SEVERITY_RANK: Record<PolicySeverity, number> = { info: 0, warning: 1, error: 2, critical: 3 }

/** JSON with object keys sorted, so two rules that differ only in key order compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

const byRepo = (a: { repo: string }, b: { repo: string }): number => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0)

/**
 * Merge every bound repo's policy sources into the project's set. Union, strictest wins:
 * an id two repos declare is one policy with the strictest resolved action and the most
 * severe severity, named by the declaration whose action is strictest (the first repo in
 * `owner/name` order on a tie). Its distinct rules are its variants; each is evaluated in
 * the unit of the first repo declaring it, and when there are several, its violations
 * carry that repo. An `openapi` rule is never one variant with another repo's, since its
 * spec path means a file in its own repo. Any repo that is pending or whose policy.json
 * failed puts the whole set in error.
 */
export function mergeRepoPolicies(repos: readonly RepoPolicySources[]): MergedPolicySet {
  const sorted = [...repos].sort(byRepo)
  const hash = createHash('sha256')
  for (const r of sorted) {
    const s = r.state
    hash.update(`\0${r.repo}\0${s.status}\0${s.status === 'loaded' ? s.hash : s.status === 'invalid' ? s.error : ''}`)
  }
  const digest = hash.digest('hex')

  const invalid = sorted.filter((r) => r.state.status === 'invalid')
  const pending = sorted.filter((r) => r.state.status === 'pending')
  if (invalid.length > 0 || pending.length > 0) {
    const details = [
      ...invalid.map((r) => `${r.repo}: ${(r.state as { error: string }).error}`),
      ...pending.map((r) => `${r.repo}: its policies have not been read since the daemon started; its first repo sync has not finished`),
    ].join('; ')
    return {
      ok: false,
      error: invalid.length > 0 ? 'policy.json failed to parse in a bound repo' : 'a bound repo has not been read yet',
      details,
      hash: digest,
    }
  }

  const loaded = sorted.flatMap((r) => (r.state.status === 'loaded' ? [{ repo: r.repo, state: r.state }] : []))
  const declared = loaded.map((r) => ({ repo: r.repo, policies: r.state.policies }))
  const specErrors = loaded.flatMap((r) => r.state.errors.map((e) => `${r.repo}: ${e.message}`))
  const specSkipped = loaded.flatMap((r) => r.state.skipped.map((e) => `${r.repo}: ${e.message}`))

  // Every declaration of each id, in repo order.
  const byId = new Map<string, Array<{ repo: string; policy: Policy }>>()
  for (const r of loaded) {
    for (const p of r.state.policies) {
      const list = byId.get(p.id) ?? []
      list.push({ repo: r.repo, policy: p })
      byId.set(p.id, list)
    }
  }

  const policies: Policy[] = []
  const origins: Record<string, string[]> = {}
  const unitPolicies = new Map<string, Policy[]>(loaded.map((r) => [r.repo, []]))
  const qualified = new Map<string, Set<string>>(loaded.map((r) => [r.repo, new Set<string>()]))
  for (const [id, decls] of byId) {
    origins[id] = decls.map((d) => d.repo)
    let lead = decls[0]!
    let severity = lead.policy.severity
    for (const d of decls) {
      if (ACTION_RANK[resolveOnViolation(d.policy)] > ACTION_RANK[resolveOnViolation(lead.policy)]) lead = d
      if (SEVERITY_RANK[d.policy.severity] > SEVERITY_RANK[severity]) severity = d.policy.severity
    }
    const merged: Policy = { ...lead.policy, severity, onViolation: resolveOnViolation(lead.policy) }
    policies.push(merged)
    // Variants: the first repo declaring each distinct rule evaluates it.
    const variants = new Map<string, { repo: string; policy: Policy }>()
    for (const d of decls) {
      const key = d.policy.rule.type === 'openapi' ? `${d.repo}\0openapi` : canonical(d.policy.rule)
      if (!variants.has(key)) variants.set(key, d)
    }
    for (const v of variants.values()) {
      unitPolicies.get(v.repo)!.push({ ...merged, rule: v.policy.rule })
      if (variants.size > 1) qualified.get(v.repo)!.add(id)
    }
  }

  const units: PolicyUnit[] = loaded.map((r) => ({
    repo: r.repo,
    policies: unitPolicies.get(r.repo)!,
    specs: r.state.specs,
    qualified: qualified.get(r.repo)!,
  }))
  const inRepo = (repo: string, file: string): string => `${repo}:${file}`
  const sources: PoliciesResponse['sources'] = { specs: [], errors: [], skipped: [] }
  for (const r of loaded) {
    const namedBy = new Map<string, string[]>()
    for (const p of r.state.policies) {
      if (p.rule.type !== 'openapi') continue
      const spec = normalizeSpecPath(p.rule.spec)
      namedBy.set(spec, [...(namedBy.get(spec) ?? []), p.id])
    }
    for (const [spec, ids] of namedBy) {
      const read = r.state.specs.get(spec)
      sources.specs.push({ file: inRepo(r.repo, spec), policies: ids, loaded: read !== undefined, ...(read ? { operations: read.operations.length } : {}) })
    }
    for (const e of r.state.errors) sources.errors.push({ file: inRepo(r.repo, e.file), message: e.message })
    for (const e of r.state.skipped) sources.skipped.push({ file: inRepo(r.repo, e.file), message: e.message })
  }
  return { ok: true, policies, units, declared, origins, specErrors, specSkipped, sources, hash: digest }
}

/**
 * Evaluate a policy set. A single source's set is `evaluateAllPolicies` as it always was.
 * A merged set evaluates each unit against its own repo's specs, and a violation of an id
 * with several variants ends `#owner/name` and says whose rule it broke.
 */
export function evaluatePolicySet(
  graph: NeatGraph,
  set: PolicySet,
  ctx: { now: () => number },
  scope: PolicyEnvironmentScope = 'all',
): PolicyViolation[] {
  if (!set.units) {
    return evaluateAllPolicies(graph, set.policies, { now: ctx.now, ...(set.specs ? { specs: set.specs } : {}) }, scope)
  }
  const out: PolicyViolation[] = []
  for (const unit of set.units) {
    if (unit.policies.length === 0) continue
    for (const v of evaluateAllPolicies(graph, unit.policies, { now: ctx.now, specs: unit.specs }, scope)) {
      out.push(
        unit.qualified.has(v.policyId)
          ? { ...v, id: `${v.id}#${unit.repo}`, message: `${v.message} (the rule ${unit.repo} declares)` }
          : v,
      )
    }
  }
  return out
}

/**
 * Every rule a set evaluates, as a policy: a single source's policies, or each variant of a
 * merged set's ids under its merged name, severity and action, in listed order. The
 * applicable-policy reads match a node against these, so an id applies when any of its
 * repos' rules does (policy-evaluation.md, "A hosted project's policy set").
 */
export function policyVariants(set: PolicySet): Policy[] {
  if (!set.units) return set.policies
  const byId = new Map<string, Policy[]>()
  for (const unit of set.units) {
    for (const p of unit.policies) byId.set(p.id, [...(byId.get(p.id) ?? []), p])
  }
  return set.policies.flatMap((p) => byId.get(p.id) ?? [])
}

/**
 * The spec coverage `computeDivergences` takes for a set (divergence-query.md section 5k):
 * each `openapi` rule whose spec loaded. A merged set's coverage names each unit's repo, so
 * a repo's rules are judged against its own specs only, as `evaluatePolicySet` judges them.
 */
export function policySetSpecCoverage(set: PolicySet): SpecCoverage[] {
  if (!set.units) return specCoverage(set.policies, set.specs ?? new Map())
  return set.units.flatMap((u) => specCoverage(u.policies, u.specs).map((c) => ({ ...c, repo: u.repo })))
}

/**
 * The slot's policy sources on a hosted project: what the repo sync last read from each
 * bound repo. The set is in error until the bound-repo list is first read. A repo is pending from when the control plane first lists it until a pass
 * reads its clone; a failed pass leaves its last read in place; a repo no longer listed
 * goes. `onChange` hears every change that moves the merged set.
 */
export class HostedPolicySources {
  private readonly repos = new Map<string, RepoPolicyState>()
  private readonly listeners = new Set<() => void>()
  private cached: MergedPolicySet | null = null
  // Until the control plane's repo list is first read, which repos are bound is unknown,
  // and an empty set would read as "no policies" (policy-evaluation.md).
  private listed = false

  /** A repo's clone was read. */
  set(repo: string, state: DirectoryPolicySources): void {
    this.repos.set(repo, state)
    this.changed()
  }

  /** The repos the control plane lists now: new ones are pending, missing ones go. */
  retain(repos: readonly string[]): void {
    const want = new Set(repos)
    let moved = !this.listed
    this.listed = true
    for (const r of [...this.repos.keys()]) {
      if (want.has(r)) continue
      this.repos.delete(r)
      moved = true
    }
    for (const r of want) {
      if (this.repos.has(r)) continue
      this.repos.set(r, { status: 'pending' })
      moved = true
    }
    if (moved) this.changed()
  }

  merged(): MergedPolicySet {
    if (!this.listed) {
      return {
        ok: false,
        error: 'the bound repos have not been read yet',
        details: 'the repo sync has not read the control plane\'s list of bound repos since the daemon started',
        hash: 'unlisted',
      }
    }
    this.cached ??= mergeRepoPolicies([...this.repos].map(([repo, state]) => ({ repo, state })))
    return this.cached
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    this.cached = null
    for (const l of this.listeners) l()
  }
}
