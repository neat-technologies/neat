import type { CallOptions, CallOptionValue, GraphEdge } from '@neat.is/types'
import { EdgeType, Provenance, isDependencySymbolId } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { FixPreconditions, OptionGuard, OptionLiteral } from '../advisories/option-guards.js'
import { importersOf, isServiceCode } from './reachability.js'

// Whether an advisory's option precondition holds at a service's call sites
// (#1840, ADR-292 tier 1). Pure over the graph and the fix-diff's preconditions.
//
// The fix's changed code runs only under its option guards (one conjunction per
// hunk). A call site meets the precondition when, for some hunk, every guard holds
// with the site's options merged over the library's defaults. The card's verdict:
// - 'met' when any call site that reaches the fixed code meets it;
// - 'unchecked' when none meets it but some site's options can't be read, or the
//   advisory isn't gated (a hunk with no guard), or there are no preconditions;
// - 'unmet' only when every resolved call site that reaches the fixed code was read
//   and fails every hunk, every file importing the package has a resolved call
//   into it, and no file uses the package other than as the callee of a resolved
//   call (`const p = qs.parse`, `qs.parse.call(...)`): such a use may call it in a
//   way the extractor can't follow, so 'unmet' isn't claimed.

export type SiteVerdict = 'met' | 'unmet' | 'unreadable'

export interface CallSitePrecondition {
  file: string
  line: number
  verdict: SiteVerdict
  // What decided it: the guard that failed, or the one that held, in words.
  detail: string
}

export interface PreconditionResult {
  status: 'met' | 'unmet' | 'unchecked'
  // The guards, in words, for the card's limits line.
  guards: string
  sites: CallSitePrecondition[]
  // Why the status is 'unchecked', when it is.
  reason?: 'not-read' | 'not-gated' | 'unreadable-call-site' | 'no-call-site' | 'unresolved-importer'
  // Files that import the package but have no resolved call into it, or use it
  // other than as a resolved call, when that is why.
  unresolved?: string[]
}

const MAX_SITES = 10

function describe(g: OptionGuard): string {
  switch (g.test.kind) {
    case 'truthy':
      return `\`${g.key}\` is set`
    case 'falsy':
      return `\`${g.key}\` is not set`
    case 'equals':
      return `\`${g.key}\` is ${JSON.stringify(g.test.value)}`
    case 'notEquals':
      return `\`${g.key}\` is not ${JSON.stringify(g.test.value)}`
    case 'includes':
      return `\`${g.key}\` includes ${JSON.stringify(g.test.value)}`
    case 'notIncludes':
      return `\`${g.key}\` does not include ${JSON.stringify(g.test.value)}`
  }
}

export function describeGuards(pre: FixPreconditions): string {
  const hunks = pre.hunks.map((h) => h.map(describe).join(' and '))
  return [...new Set(hunks)].join(', or ')
}

// An option's effective value at a call site: what the site passed, else the
// library's default, else undefined (null here). A list keeps its members (a member
// that isn't a literal stays as it is). 'unknown' when it can't be told.
type Effective = OptionLiteral | { list: CallOptionValue[] } | 'truthy-object' | 'unknown'

function effective(key: string, values: Record<string, CallOptionValue>, defaults: FixPreconditions['defaults']): Effective {
  if (Object.prototype.hasOwnProperty.call(values, key)) {
    const v = values[key]!
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
    if (Array.isArray(v)) return { list: v }
    return v.nonLiteral === 'function' ? 'truthy-object' : 'unknown'
  }
  if (Object.prototype.hasOwnProperty.call(defaults, key)) {
    const d = defaults[key]!
    if (Array.isArray(d)) return { list: d }
    return d === '?' ? 'unknown' : d
  }
  return null
}

// Whether a list option holds `x`: null when a member that isn't a literal could be it,
// or the value isn't a list a library would read as one (`(options.k || [])` makes an
// unset or falsy value an empty list).
function includes(v: Effective, x: OptionLiteral): boolean | null {
  if (v === 'unknown' || v === 'truthy-object') return null
  if (typeof v === 'object' && v !== null) {
    if (v.list.some((m) => m === x)) return true
    return v.list.every((m) => m === null || typeof m !== 'object') ? false : null
  }
  return v ? null : false
}

// true / false, or null when the value can't be told.
function holds(g: OptionGuard, v: Effective): boolean | null {
  if (v === 'unknown') return null
  const isList = typeof v === 'object' && v !== null
  const truthy = v === 'truthy-object' || isList || !!v
  switch (g.test.kind) {
    case 'truthy':
      return truthy
    case 'falsy':
      return !truthy
    case 'equals':
      return v === 'truthy-object' || isList ? false : v === g.test.value
    case 'notEquals':
      return v === 'truthy-object' || isList ? true : v !== g.test.value
    case 'includes':
      return includes(v, g.test.value)
    case 'notIncludes': {
      const h = includes(v, g.test.value)
      return h === null ? null : !h
    }
  }
}

// A site's verdict, and the words for it.
function judgeSite(options: CallOptions | undefined, pre: FixPreconditions): { verdict: SiteVerdict; detail: string } {
  if (!options || !options.readable) return { verdict: 'unreadable', detail: 'its options are not a literal here' }
  const values = options.values ?? {}
  const failed: string[] = []
  let unknown = false
  for (const hunk of pre.hunks) {
    let hunkHolds: boolean | null = true
    let failedGuard: OptionGuard | null = null
    for (const g of hunk) {
      const h = holds(g, effective(g.key, values, pre.defaults))
      if (h === false) {
        hunkHolds = false
        failedGuard = g
        break
      }
      if (h === null) hunkHolds = null
    }
    if (hunkHolds === true) return { verdict: 'met', detail: hunk.map(describe).join(' and ') }
    if (hunkHolds === null) unknown = true
    if (failedGuard) {
      const passed = Object.prototype.hasOwnProperty.call(values, failedGuard.key)
      failed.push(`${describe(failedGuard)} does not hold (${passed ? 'passed' : 'left at the library default'})`)
    }
  }
  if (unknown) return { verdict: 'unreadable', detail: 'an option the precondition needs is not a literal here' }
  return { verdict: 'unmet', detail: [...new Set(failed)].join('; ') }
}

// The dependency symbols from which `targets` can be reached inside the package.
function reachingSymbols(graph: NeatGraph, depId: string, targets: Set<string>): Set<string> {
  const owned = new Set(graph.outNeighbors(depId).filter(isDependencySymbolId))
  const seen = new Set<string>(targets)
  const queue = [...targets]
  while (queue.length) {
    const t = queue.shift()!
    graph.forEachInEdge(t, (_e, attrs, source) => {
      const e = attrs as GraphEdge
      if (e.type !== EdgeType.CALLS || seen.has(source) || !owned.has(source)) return
      seen.add(source)
      queue.push(source)
    })
  }
  return seen
}

/**
 * The option precondition for one service's use of a package, against the fix's targets. `targets`
 * are the symbols the reach path aims at (the fix commit's changed symbols).
 */
export function evaluatePrecondition(
  graph: NeatGraph,
  serviceName: string,
  depId: string,
  targets: Set<string>,
  pre: FixPreconditions | undefined,
): PreconditionResult {
  if (!pre) return { status: 'unchecked', guards: '', sites: [], reason: 'not-read' }
  const guards = describeGuards(pre)
  if (pre.hunks.length === 0 || pre.hunks.some((h) => h.length === 0)) {
    return { status: 'unchecked', guards, sites: [], reason: 'not-gated' }
  }
  const reaching = reachingSymbols(graph, depId, targets)
  const sites: CallSitePrecondition[] = []
  for (const sym of reaching) {
    graph.forEachInEdge(sym, (_e, attrs, source) => {
      const e = attrs as GraphEdge
      if (e.type !== EdgeType.CALLS || e.provenance !== Provenance.EXTRACTED || !isServiceCode(source, serviceName)) return
      const file = e.evidence?.file ?? source
      const line = e.evidence?.line ?? 0
      const entries = e.callOptions && e.callOptions.length > 0 ? e.callOptions : [undefined]
      for (const opts of entries) {
        if (opts?.unresolvedUse) continue
        const { verdict, detail } = judgeSite(opts, pre)
        sites.push({ file, line: opts?.line ?? line, verdict, detail })
      }
    })
  }
  if (sites.length === 0) return { status: 'unchecked', guards, sites, reason: 'no-call-site' }
  sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  const shown = sites.slice(0, MAX_SITES)
  if (sites.some((s) => s.verdict === 'met')) return { status: 'met', guards, sites: shown }
  if (sites.some((s) => s.verdict === 'unreadable')) return { status: 'unchecked', guards, sites: shown, reason: 'unreadable-call-site' }
  const owned = new Set(graph.outNeighbors(depId).filter(isDependencySymbolId))
  const callingFiles = new Set<string>()
  const escaping = new Set<string>()
  for (const sym of owned) {
    graph.forEachInEdge(sym, (_e, attrs, source) => {
      const e = attrs as GraphEdge
      if (e.type !== EdgeType.CALLS || e.provenance !== Provenance.EXTRACTED || !isServiceCode(source, serviceName) || !e.evidence?.file) return
      callingFiles.add(e.evidence.file)
      for (const o of e.callOptions ?? []) if (o.unresolvedUse) escaping.add(o.file ?? e.evidence.file)
    })
  }
  const unresolved = [
    ...importersOf(graph, serviceName, depId)
      .map((i) => i.file)
      .filter((f) => !callingFiles.has(f)),
    ...escaping,
  ]
  if (unresolved.length > 0) return { status: 'unchecked', guards, sites: shown, reason: 'unresolved-importer', unresolved: [...new Set(unresolved)].sort() }
  return { status: 'unmet', guards, sites: shown }
}
