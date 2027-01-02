import { EdgeType, ENV_UNKNOWN, normalizeEnv, type ErrorEvent, type GraphEdge } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { edgeEnv, isObservedStructure, isRuntimeEdge, runtimeEnvironments } from './runtime-env.js'
import { withUnlabelled } from './env-view.js'
import { incidentConcernsNode } from './traverse.js'

// What an answer for one environment leaves out because only another environment has it, and which recorded
// failures it uses (env-dimension.md §7, #2759). Written here once, so every read says it in the same words.

/** The environment an answer from the code alone is for: no runtime evidence at all. */
export const CODE_ONLY = '\u0000code'

/** The environments the graph has runtime evidence in, `unknown` left out. */
export function namedEnvironments(graph: NeatGraph): string[] {
  return runtimeEnvironments(graph).filter((e) => e !== ENV_UNKNOWN)
}

/** `graph` with every runtime link left out, the structure traffic found kept only where nothing ran: the code alone. */
export function codeOnly(graph: NeatGraph): NeatGraph {
  const view = graph.copy() as NeatGraph
  graph.forEachEdge((key, attrs) => {
    const e = attrs as GraphEdge
    if (isRuntimeEdge(e) && !isObservedStructure(e)) view.dropEdge(key)
  })
  return view
}

/** The environment `question` names, when one of its words is exactly one the graph has evidence in. */
export function environmentAsked(question: string, known: readonly string[]): string | undefined {
  const words = new Set(question.toLowerCase().split(/[^a-z0-9_.-]+/).filter(Boolean).map((w) => normalizeEnv(w)))
  const hits = known.filter((e) => words.has(e))
  return hits.length === 1 ? hits[0] : undefined
}

// Words that name an environment in a question. Closed and short: "test" and "stage" are left out, being too common
// in questions that name no environment.
const ENVIRONMENT_WORDS = ['production', 'prod', 'staging', 'preview', 'dev', 'development', 'qa', 'uat']

/** The environment word `question` uses that the graph has no evidence in, for the answer to say so. */
export function environmentUnseen(question: string, known: readonly string[]): string | undefined {
  const words = question.toLowerCase().split(/[^a-z0-9_.-]+/)
  return words.find((w) => ENVIRONMENT_WORDS.includes(w) && !known.includes(normalizeEnv(w)))
}

export interface FailuresFor {
  /** The failures the answer uses: its environment's, and those that name none NEAT knows. */
  kept: ErrorEvent[]
  /** Of those, how many name no environment NEAT knows. */
  unplaced: number
  /** The failures left out, by their environment. */
  elsewhere: Map<string, ErrorEvent[]>
}

/**
 * The recorded failures an answer for `env` uses. A failure that names no environment, or one the graph has no
 * evidence in, is kept: hiding a real production failure is worse than showing another environment's. With no
 * environment named in the project, every failure is kept, as before.
 */
export function failuresFor(incidents: readonly ErrorEvent[], env: string, known: readonly string[]): FailuresFor {
  const out: FailuresFor = { kept: [], unplaced: 0, elsewhere: new Map() }
  for (const e of incidents) {
    const at = e.env === undefined ? undefined : normalizeEnv(e.env)
    if (at !== undefined && at !== env && known.includes(at)) {
      out.elsewhere.set(at, [...(out.elsewhere.get(at) ?? []), e])
      continue
    }
    out.kept.push(e)
    if (at !== env) out.unplaced++
  }
  return out
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
const list = (xs: readonly string[]): string => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`)

/** The parts `ask` finds in the whole graph that it doesn't in `env`'s, by the other environments that saw them. */
function partsElsewhere(whole: NeatGraph, narrowed: NeatGraph, env: string, ask: (graph: NeatGraph) => Iterable<string>): { ids: string[]; envs: string[] } {
  const here = env === CODE_ONLY ? [...ask(narrowed)] : withUnlabelled(whole, narrowed, (g) => [...ask(g)])
  return partsBetween(whole, env, ask(whole), here)
}

/**
 * `narrowed` with the links that name no environment in it, as its own copy, for a question that answers
 * asynchronously: `withUnlabelled` puts them into the shared view only while a synchronous question runs.
 */
export function unlabelledCopy(whole: NeatGraph, narrowed: NeatGraph): NeatGraph {
  const view = narrowed.copy() as NeatGraph
  whole.forEachEdge((key, attrs, source, target) => {
    const e = attrs as GraphEdge
    if (isRuntimeEdge(e) && edgeEnv(e) === ENV_UNKNOWN && !isObservedStructure(e) && !view.hasEdge(key)) view.addEdgeWithKey(key, source, target, attrs)
  })
  return view
}

/** The parts found in the whole graph and not in `env`'s (with its unlabelled links), and who saw them. */
export function partsBetween(whole: NeatGraph, env: string, inWhole: Iterable<string>, inEnv: Iterable<string>): { ids: string[]; envs: string[] } {
  const here = new Set(inEnv)
  const found = new Set([...inWhole].filter((id) => !here.has(id) && whole.hasNode(id)))
  // An owner comes along with the part it owns.
  const ids = [...found].filter((id) =>
    !whole.outboundEdges(id).some((k) => {
      const e = whole.getEdgeAttributes(k) as GraphEdge
      return e.type === EdgeType.CONTAINS && found.has(e.target)
    }))
  const envs = new Set<string>()
  for (const id of ids) {
    for (const k of whole.edges(id)) {
      const e = whole.getEdgeAttributes(k) as GraphEdge
      if (isRuntimeEdge(e) && !isObservedStructure(e) && edgeEnv(e) !== env && edgeEnv(e) !== ENV_UNKNOWN) envs.add(edgeEnv(e))
    }
  }
  return { ids, envs: [...envs].sort() }
}

export interface ElsewhereInput {
  whole: NeatGraph
  /** The graph the answer came from: `whole` narrowed to `env`. */
  narrowed: NeatGraph
  env: string
  /** The question asked again of another graph: the parts its answer reaches. */
  ask?: (graph: NeatGraph) => Iterable<string>
  /** Instead of `ask`, the parts already worked out (`partsBetween`), for a question asked asynchronously. */
  parts?: { ids: string[]; envs: string[] }
  /** The recorded failures, as `failuresFor` split them. */
  failures?: FailuresFor
  /** The parts the answer is about: a failure elsewhere is said only when it concerns one of them. */
  about?: readonly string[]
  /** Whether the answer is about failures, so that none here is worth saying. */
  aboutFailures?: boolean
  /** How the agent asks about another environment, e.g. `"why is shop failing in staging?"`. */
  askAs?: (env: string) => string
}

/** The sentences for what only another environment has, or undefined when there is nothing to say. */
export function elsewhere(input: ElsewhereInput): string | undefined {
  const { whole, env } = input
  // Asked for the traffic that names no environment: the caller chose to leave the rest out.
  if (env === ENV_UNKNOWN) return undefined
  const known = namedEnvironments(whole)
  const said: string[] = []
  const codeAlone = env === CODE_ONLY
  if (codeAlone) said.push(`This answer is from the code alone: the project has runtime evidence in ${list(known)} and none of them is its production environment.`)
  const parts = input.parts ?? (input.ask ? partsElsewhere(whole, input.narrowed, env, input.ask) : { ids: [], envs: [] })
  const concerns = (e: ErrorEvent) => !input.about || input.about.some((id) => incidentConcernsNode(e, id))
  const failedElsewhere = [...(input.failures?.elsewhere ?? [])]
    .map(([at, es]) => [at, es.filter(concerns).length] as const)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
  const failedHere = (input.failures?.kept ?? []).filter(concerns).length
  if (parts.ids.length > 0) {
    const one = parts.ids.length === 1
    said.push(`${plural(parts.ids.length, 'part')} ${one ? 'was' : 'were'} only seen in ${list(parts.envs.length ? parts.envs : ['another environment'])} and ${one ? "isn't" : "aren't"} in this answer${codeAlone ? '' : `, which is for ${env}`}.`)
  }
  if (failedElsewhere.length > 0) {
    const what = failedElsewhere.map(([at, n]) => `${at} has ${plural(n, 'recorded failure')}`).join(', ')
    said.push(input.aboutFailures && failedHere === 0
      ? `No failure was recorded ${codeAlone ? 'outside another environment' : `in ${env}`} for this; ${what}.`
      : `${what.charAt(0).toUpperCase()}${what.slice(1)} that ${failedElsewhere.reduce((s, [, n]) => s + n, 0) === 1 ? "isn't" : "aren't"} in this answer.`)
  }
  const unplaced = known.length > 0 && input.failures ? (input.failures.kept.filter(concerns).filter((e) => e.env === undefined || normalizeEnv(e.env) !== env).length) : 0
  if (unplaced > 0) said.push(`${plural(unplaced, 'recorded failure')} in this answer ${unplaced === 1 ? 'names' : 'name'} no environment NEAT knows, so ${unplaced === 1 ? 'it' : 'they'} may be from another one.`)
  const others = [...new Set([...failedElsewhere.map(([at]) => at), ...parts.envs, ...(codeAlone ? known : [])])]
  if (others.length > 0 && (parts.ids.length > 0 || failedElsewhere.length > 0 || codeAlone)) {
    const first = others[0]!
    said.push(`To ask about ${first}, name it in ask: ${input.askAs ? input.askAs(first) : `"… in ${first}"`}.`)
  }
  return said.length > 0 ? said.join(' ') : undefined
}
