/**
 * The policy loop for one project graph (policy-evaluation.md, Triggers; ADR-297).
 *
 * Every process that holds a project graph runs one: each `neatd` slot and
 * `neat watch`. It loads the project's `policy.json`, evaluates the policies on
 * the post-extract, post-stale-transition and post-ingest triggers, and appends
 * each violation not already recorded to the slot's `policy-violations.ndjson`
 * (the ledger dedups by id). It watches `policy.json` by mtime and reloads and
 * re-evaluates on a change. It also watches each spec the `openapi` rules name
 * and each spec extraction discovered under the project root (spec-sources.ts,
 * ADR-297 decision 6): a discovered spec that changes is re-read into that state,
 * and only a change to policy.json or a named spec re-evaluates anything. A hosted
 * slot supplies its sources instead, the merged policies of its bound repos
 * (#2230), and reloads the loop itself when they change; it watches no file.
 *
 * Span-driven evaluation is coalesced: a span asks for an evaluation within the
 * window, and a burst of spans runs one. Extraction and the stale tick evaluate
 * at once, so a slot's violations land before its receiver opens. An evaluation
 * is skipped when neither the graph nor the policies changed since the last one
 * that completed: evaluateAllPolicies reads only the graph, and the clock only
 * stamps `observedAt`, so the result would be the same.
 */

import { neatJsonBeside, readPolicySource as readPolicyFileSource } from './policy-text.js'
import { unwatchFile, watchFile, type Stats } from 'node:fs'
import path from 'node:path'
import type { Policy } from '@neat.is/types'
import { PolicyFileSchema } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { mutationCount } from './ref-registry.js'
import { loadPolicySpecs, PolicyViolationsLog } from './policy.js'
import { normalizeSpecPath, type OpenApiSpec } from './openapi.js'
import { evaluatePolicySet, type MergedPolicySet, type PolicyUnit } from './policy-union.js'
import { discoveredSpecsUnder, discoveredSpecsVersion, refreshDiscoveredSpec } from './spec-sources.js'

export const DEFAULT_POLICY_SPAN_WINDOW_MS = 1000
export const DEFAULT_POLICY_FILE_POLL_MS = 2000

export type PolicySourceState =
  // `specs`: the OpenAPI specs the `openapi` rules name, parsed (ADR-297), when any do.
  // `units`: a hosted project's merged set, evaluated repo by repo (policy-union.ts).
  | { status: 'loaded'; policies: Policy[]; specs?: ReadonlyMap<string, OpenApiSpec>; units?: readonly PolicyUnit[] }
  | { status: 'invalid'; error: string }

/**
 * Policy sources that don't come from a file: a hosted project's bound repos (#2230).
 * `fingerprint` moves whenever `state` does; `errors` are reported and leave the rest of
 * the policies in force, as a spec that fails to load does.
 */
export interface SuppliedPolicySources {
  state: PolicySourceState
  fingerprint: string
  errors: readonly string[]
}

/** A hosted project's merged set, as the loop takes it. */
export function suppliedFromMerged(set: MergedPolicySet): SuppliedPolicySources {
  if (!set.ok) return { state: { status: 'invalid', error: `${set.error}: ${set.details}` }, fingerprint: set.hash, errors: [] }
  return { state: { status: 'loaded', policies: set.policies, units: set.units }, fingerprint: set.hash, errors: [...set.specErrors, ...set.specSkipped] }
}

export interface PolicyTriggersInput {
  project: string
  graph: NeatGraph
  /** The project's `policy.json`. A missing file is no policies, not an error. */
  policyPath?: string
  /**
   * Sources that don't come from a file, read on every load in place of `policyPath`.
   * Nothing is watched: whoever holds them calls `reload` when they change.
   */
  sources?: () => SuppliedPolicySources
  /** The slot's `policy-violations.ndjson`. */
  violationsPath: string
  /** How long a span-driven request waits for others to join it. */
  spanWindowMs?: number
  /** How often `policy.json`'s mtime is checked. 0 turns the watch off. */
  pollMs?: number
  now?: () => number
  /** Each new violation, after it is appended. */
  onAppended?: (count: number) => void
  /** A load, evaluation or append failure. The loop keeps running. */
  onError?: (err: Error) => void
  /** Each time `policy.json` is read, at start and on every change. */
  onLoaded?: (state: PolicySourceState) => void
}

export interface PolicyTriggersHandle {
  /**
   * Evaluate now, or join the evaluation already running (a trigger that lands
   * during one runs a single trailing evaluation). The shape of the
   * `onPolicyTrigger` hook, so extraction and the staleness loop take it as is.
   */
  trigger: (graph?: NeatGraph) => Promise<void>
  /** Ask for an evaluation within the span window. A burst collapses into one. */
  schedule: () => void
  /** Re-read `policy.json`, then evaluate. */
  reload: () => Promise<void>
  /** Run anything scheduled now, and wait for it. */
  flush: () => Promise<void>
  /** What the last read of `policy.json` found. */
  state: () => PolicySourceState
  stop: () => void
}

async function readPolicySource(policyPath: string): Promise<{ raw: string | null; state: PolicySourceState; notice?: string; keepLast?: boolean }> {
  let raw: string
  let notice: string | undefined
  try {
    // A valid neat.json beside it holds the policies instead (ADR-333, policy-text.ts).
    const source = await readPolicyFileSource(policyPath)
    // neat.json broke with no policy.json beside it: the caller keeps the policies it last read.
    if (source.unreadable) return { raw: null, state: { status: 'invalid', error: source.unreadable }, keepLast: true }
    notice = source.notice
    if (source.text === null) return { raw: null, state: { status: 'loaded', policies: [] }, ...(notice ? { notice } : {}) }
    raw = source.text
  } catch (err) {
    return { raw: null, state: { status: 'invalid', error: `${policyPath} could not be read: ${(err as Error).message}` } }
  }
  try {
    const file = PolicyFileSchema.parse(JSON.parse(raw) as unknown)
    return { raw, state: { status: 'loaded', policies: file.policies }, ...(notice ? { notice } : {}) }
  } catch (err) {
    return { raw, state: { status: 'invalid', error: `${policyPath} failed to parse: ${(err as Error).message}` } }
  }
}

/**
 * Load `policy.json`, evaluate once, and start the loop. Resolves after that
 * first evaluation, so a caller that awaits it has the violations on disk.
 */
export async function startPolicyTriggers(input: PolicyTriggersInput): Promise<PolicyTriggersHandle> {
  const spanWindowMs = input.spanWindowMs ?? DEFAULT_POLICY_SPAN_WINDOW_MS
  const pollMs = input.pollMs ?? DEFAULT_POLICY_FILE_POLL_MS
  const now = input.now ?? Date.now
  const log = new PolicyViolationsLog(input.violationsPath, input.project)
  const graph = input.graph
  // Start counting mutations from here, so the first comparison has a baseline.
  mutationCount(graph)

  let state: PolicySourceState = { status: 'loaded', policies: [] }
  // What the last load read: policy.json's bytes and the named specs as parsed, with
  // any spec error, so a spec that changes, appears or goes missing is a change too.
  let fingerprint: string | null = null
  let loadedOnce = false
  // What the loop last said while keeping its policies over an unreadable neat.json, so it says it once per change.
  let keptNotice: string | null = null
  // Bumped each time the policies in force change.
  let generation = 0
  // `${mutations}:${generation}` of the last evaluation that completed.
  let lastEvaluated: string | null = null
  let running: Promise<void> | null = null
  let pending = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const fail = (err: unknown): void => {
    if (!stopped) input.onError?.(err instanceof Error ? err : new Error(String(err)))
  }

  // Adopt what a load read: the same fingerprint (or the same absence) leaves the
  // policies in force as they are.
  const adopt = (next: PolicySourceState, print: string, errors: readonly string[]): void => {
    if (loadedOnce && print === fingerprint && state.status === next.status) return
    loadedOnce = true
    fingerprint = print
    state = next
    generation++
    input.onLoaded?.(state)
    if (state.status === 'invalid') fail(new Error(state.error))
    for (const m of errors) fail(new Error(m))
  }

  const load = async (): Promise<void> => {
    if (input.sources) {
      const supplied = input.sources()
      if (!stopped) adopt(supplied.state, supplied.fingerprint, supplied.errors)
      return
    }
    if (!input.policyPath) return
    const policyPath = input.policyPath
    const read = await readPolicySource(policyPath)
    if (stopped) return
    // A running loop keeps the policies it last read when neat.json breaks with nothing to fall back to: rules don't
    // disappear because of a typo. A fresh start has none to keep, so the source is invalid and nothing passes.
    if (read.keepLast && loadedOnce && state.status === 'loaded') {
      const kept = `${read.state.status === 'invalid' ? read.state.error : 'the policies could not be read'}; the policies last read stay in force until it's fixed`
      if (kept !== keptNotice) {
        keptNotice = kept
        fail(new Error(kept))
      }
      return
    }
    keptNotice = null
    let next = read.state
    // The OpenAPI specs the policies name, read from beside policy.json (ADR-297).
    // A spec that can't be read is reported; its rule raises nothing until it can
    // be, and every other policy stays in force.
    const specErrors: string[] = []
    let specPart = ''
    if (next.status === 'loaded' && next.policies.some((p) => p.rule.type === 'openapi')) {
      const named = await loadPolicySpecs(next.policies, path.dirname(policyPath))
      if (stopped) return
      next = { ...next, specs: named.specs }
      for (const e of [...named.errors, ...named.skipped]) specErrors.push(e.message)
      for (const file of [...named.specs.keys()].sort()) specPart += `\0${file}\0${JSON.stringify(named.specs.get(file))}`
      specPart += `\0${JSON.stringify(specErrors)}`
    }
    if (next.status === 'loaded') watchNamedSpecs(next.policies)
    // Which of neat.json and policy.json was read, when both are in play (ADR-333): said with the load, and again
    // whenever it changes.
    const said = read.notice ? [read.notice] : []
    adopt(next, `${read.raw ?? '\0absent'}${specPart}\0${read.notice ?? ''}`, [...said, ...specErrors])
  }

  const evaluate = async (): Promise<void> => {
    // An extraction pass since the last evaluation may have discovered specs.
    syncSpecWatches()
    // A file that does not parse holds no policy in force: nothing is evaluated
    // until it parses again, as the read path reports the error rather than an
    // empty set (policy-schema.md, Validation).
    if (state.status !== 'loaded' || state.policies.length === 0) return
    const key = `${mutationCount(graph)}:${generation}`
    if (key === lastEvaluated) return
    const violations = evaluatePolicySet(graph, state, { now })
    let appended = 0
    for (const v of violations) {
      if (stopped) return
      if (await log.append(v)) appended++
    }
    lastEvaluated = key
    if (appended > 0) input.onAppended?.(appended)
  }

  const run = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (running) {
      pending = true
      return running
    }
    running = (async () => {
      try {
        await evaluate()
      } catch (err) {
        fail(err)
      } finally {
        running = null
        if (pending && !stopped) {
          pending = false
          void run()
        }
      }
    })()
    return running
  }

  const cancel = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  // Not a debounce: under steady traffic a timer that every span pushed back
  // would never fire. The first span in a window starts it, the rest ride along.
  const schedule = (): void => {
    if (stopped || timer) return
    timer = setTimeout(() => {
      timer = null
      void run()
    }, spanWindowMs)
    timer.unref?.()
  }

  const reload = async (): Promise<void> => {
    try {
      await load()
    } catch (err) {
      fail(err)
    }
    await run()
  }

  let watching = false
  const onStat = (curr: Stats, prev: Stats): void => {
    if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size && curr.ino === prev.ino) return
    void reload()
  }
  // The spec files the `openapi` rules name are watched like policy.json, so a spec
  // edited, added or restored reloads the policies. So is every spec extraction
  // discovered under the project root (ADR-297 decision 6): a change to one is
  // re-read into the discovered set first, and the reload that follows leaves
  // the policies in force alone unless a rule names it. Specs discovered under
  // another root (a hosted clone, removed after its pass) are not watched, and a
  // hosted slot, which has no policy.json of its own, watches none. A file a spec
  // reaches through a $ref is re-read on each reload but not watched itself.
  const root = input.policyPath && !input.sources ? path.dirname(input.policyPath) : null
  let namedSpecs = new Set<string>()
  let watchedVersion = -1
  const specWatches = new Map<string, (curr: Stats, prev: Stats) => void>()
  function watchNamedSpecs(policies: readonly Policy[]): void {
    if (root === null) return
    namedSpecs = new Set(policies.flatMap((p) => (p.rule.type === 'openapi' ? [path.resolve(root, normalizeSpecPath(p.rule.spec))] : [])))
    watchedVersion = -1
    syncSpecWatches()
  }
  function syncSpecWatches(): void {
    if (pollMs <= 0 || stopped || root === null) return
    const version = discoveredSpecsVersion(graph)
    if (version === watchedVersion) return
    watchedVersion = version
    const discovered = new Set(discoveredSpecsUnder(graph, root).map((d) => path.resolve(root, d.file)))
    const want = new Set([...namedSpecs, ...discovered])
    for (const [f, listener] of specWatches) {
      if (want.has(f)) continue
      unwatchFile(f, listener)
      specWatches.delete(f)
    }
    for (const f of want) {
      if (specWatches.has(f)) continue
      const listener = (curr: Stats, prev: Stats): void => {
        if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size && curr.ino === prev.ino) return
        void (async () => {
          try {
            await refreshDiscoveredSpec(graph, root, path.relative(root, f))
          } catch (err) {
            fail(err)
          }
          await reload()
        })()
      }
      watchFile(f, { interval: pollMs, persistent: false }, listener).unref?.()
      specWatches.set(f, listener)
    }
  }
  await reload()
  if (pollMs > 0 && !stopped && input.policyPath && !input.sources) {
    // By mtime, so a file that does not exist yet is picked up when it appears.
    const watcher = watchFile(input.policyPath, { interval: pollMs, persistent: false }, onStat)
    watcher.unref?.()
    // neat.json beside it can hold the policies (ADR-333), so a change there reloads them too.
    watchFile(neatJsonBeside(input.policyPath), { interval: pollMs, persistent: false }, onStat).unref?.()
    watching = true
  }

  return {
    trigger: () => run(),
    schedule,
    reload,
    flush: async () => {
      cancel()
      await run()
      // A trailing evaluation that the one above queued.
      while (running) await running
    },
    state: () => state,
    stop: () => {
      stopped = true
      cancel()
      if (watching && input.policyPath) {
        unwatchFile(input.policyPath, onStat)
        unwatchFile(neatJsonBeside(input.policyPath), onStat)
        watching = false
      }
      for (const [f, listener] of specWatches) unwatchFile(f, listener)
      specWatches.clear()
    },
  }
}
