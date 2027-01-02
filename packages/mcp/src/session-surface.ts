// Opt-in switches that keep an agent session's setup small and identical from
// one session to the next (#1610, #1675, mcp-tools.md "Lean session"). Every
// default is the full surface: nothing changes unless a switch is set.
//
// Why identical matters: a client re-sends the session setup (its instructions
// and tool list) on every turn and caches it by exact prefix. Setup that varies
// between sessions, such as an incident line prepended at startup, means the
// cached copy never matches and the client writes the whole setup afresh.
//
// NEAT_MCP_TOOLS selects which tool FAMILIES a session exposes, so the per-turn
// tool schema stays flat as the surface grows: tools added into an opt-in family
// (one not in DEFAULT_FAMILIES) do not inflate the default session.

import type { MCPToolName, QueryOpName } from '@neat.is/types'

// The /neat extend and hosted connector groups, kept as named exports because
// other call sites and tests refer to them directly.
export const TOOL_GROUPS = {
  // The /neat extend tools (ADR-081, ADR-086): closing instrumentation gaps.
  extend: [
    'neat_list_uninstrumented',
    'neat_lookup_instrumentation',
    'neat_describe_project_instrumentation',
    'neat_apply_extension',
    'neat_dry_run_extension',
    'neat_rollback_extension',
  ],
  // The hosted connector tools (ADR-228): connecting a provider to a hosted project.
  connectors: ['neat_list_connectable', 'neat_connect', 'neat_connection_status', 'neat_disconnect'],
} as const satisfies Record<string, readonly MCPToolName[]>

// Every tool belongs to exactly one family, the same grouping the registry uses
// (tools/<family>.ts). A session exposes a set of families; the rest are hidden.
// A contracts test asserts this map covers the manifest exactly, so a tool added
// to the manifest must be placed in a family here.
export const TOOL_FAMILIES = {
  investigation: ['get_root_cause', 'get_incident_history', 'get_incident_card', 'investigate'],
  // A question in plain words, and an exact read by op (tools/query.ts), which took over fourteen reads.
  navigation: ['ask', 'query'],
  // One policy tool (ADR-297 decision 8): check_policies also reads the authored set.
  policy: ['check_policies'],
  security: ['get_reachable_cves', 'is_reachable', 'scan_diff', 'security_fix_plan'],
  // The stored neat gate run (ADR-282): whether the last gate passed, and why not; and
  // the conditions an agent states its change keeps true (ADR-281 target 4).
  gate: ['gate_verdict', 'check_conditions'],
  // Recon (neat#1991): run Recon hosted or local, read a run and its directives, read the
  // suite, and propose mined flows. On by default and in `core`, like `gate`.
  recon: ['recon_run', 'recon_status', 'recon_suite_get', 'recon_suite_propose', 'recon_suite_configure', 'recon_evidence', 'recon_cases_propose', 'recon_explore_start', 'recon_explore_http', 'recon_explore_end'],
  // Opt-in operational reads (#1694): left out of DEFAULT_FAMILIES, so an agent
  // opts in with NEAT_MCP_TOOLS=...,ops (or =all) and the default surface stays flat.
  ops: ['get_logs', 'get_incident_lead', 'connector_health'],
  // Opt-in agent-session tools (ADR-287): read which sessions touched a file, and
  // submit this agent's own session. Left out of DEFAULT_FAMILIES like `ops`, so a
  // session that records (NEAT_RECORD_SESSIONS) opts the tools in with
  // NEAT_MCP_TOOLS=...,sessions (or =all) and the default surface stays flat.
  sessions: ['submit_session'],
  extend: TOOL_GROUPS.extend,
  connectors: TOOL_GROUPS.connectors,
} as const satisfies Record<string, readonly MCPToolName[]>

type Family = keyof typeof TOOL_FAMILIES

// `query` is listed in `navigation`, but its ops keep the family their old tool had, so a session that names
// `ops` or `sessions` still reads what it read before `query` existed, and no more. `query` is listed whenever
// one of these families is on, and answers only the ops of the families that are. query-tool.test.ts checks
// this map against the ops each family file defines.
export const QUERY_OP_FAMILIES = {
  dependencies: 'navigation',
  dependents: 'navigation',
  observed: 'navigation',
  step: 'navigation',
  path: 'navigation',
  search: 'navigation',
  diff: 'navigation',
  nodes: 'navigation',
  stale: 'navigation',
  divergences: 'navigation',
  edges: 'ops',
  changes: 'ops',
  health: 'ops',
  sessions: 'sessions',
} as const satisfies Record<QueryOpName, Family>

// Families a session exposes when NEAT_MCP_TOOLS is unset. A family in TOOL_FAMILIES
// but left out of here is opt-in: its tools are hidden by default and ride only
// when named (or with NEAT_MCP_TOOLS=all), so the default surface stays flat as the
// surface grows. `ops` is such a family (#1694).
const DEFAULT_FAMILIES: readonly Family[] = [
  'investigation',
  'navigation',
  'policy',
  'security',
  'gate',
  'recon',
  'extend',
  'connectors',
]

// The hosted connector tools read NEAT_CP_URL and NEAT_API_KEY; without both, each
// one only answers that connectors aren't configured. A default session leaves the
// family out until it can act, and naming it still registers it (#2271,
// mcp-tools.md "Lean session"). Read once at startup, so the list stays identical
// across a session's turns.
export function connectorsConfigured(env: Env): boolean {
  return Boolean(env.NEAT_CP_URL?.trim() && env.NEAT_API_KEY?.trim())
}

function defaultFamilies(env: Env): readonly Family[] {
  return connectorsConfigured(env) ? DEFAULT_FAMILIES : DEFAULT_FAMILIES.filter((f) => f !== 'connectors')
}

// `core` keeps its meaning: the graph-read families, without the operative extend
// group and the hosted connector group.
const CORE_FAMILIES: readonly Family[] = ['investigation', 'navigation', 'policy', 'security', 'gate', 'recon']

type Env = Record<string, string | undefined>

// Which families NEAT_MCP_TOOLS asks for. Unset or empty is the default set;
// `all` is every family, including opt-in ones; `core` is the read set; otherwise
// a comma-list of family names exposes exactly those. A value that names no real
// family falls back to the default set rather than hiding everything, so a typo
// never blanks the tools.
function selectedFamilies(raw: string | undefined, env: Env): readonly Family[] {
  const value = raw?.trim()
  if (!value) return defaultFamilies(env)
  if (value === 'all') return Object.keys(TOOL_FAMILIES) as Family[]
  if (value === 'core') return CORE_FAMILIES
  const named = value
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is Family => s in TOOL_FAMILIES)
  return named.length > 0 ? named : defaultFamilies(env)
}

// NEAT_MCP_TOOLS with every `legacy` token removed; undefined when nothing else is left.
export function withoutLegacy(raw: string | undefined): string | undefined {
  const rest = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== 'legacy')
  return rest.length > 0 ? rest.join(',') : undefined
}

// Whether NEAT_MCP_TOOLS asks for the extend tools by name: `all`, or a list that names `extend`.
function namesExtend(raw: string | undefined): boolean {
  const value = raw?.trim()
  if (!value) return false
  if (value === 'all') return true
  return value.split(',').some((s) => s.trim() === 'extend')
}

function sessionFamilies(env: Env, opts: { remote?: boolean }): readonly Family[] {
  // `legacy` only lists old tool names (tool-aliases.ts, neat#2630). It never changes which tools are on, so it
  // is taken out before anything else reads the value: `legacy` alone reads as unset, `all,legacy` as `all`.
  const tools = withoutLegacy(env.NEAT_MCP_TOOLS)
  // Over the HTTP transport (ADR-296) the server's disk is not the caller's, so
  // the extend tools are off unless the value names `extend` or is `all`. A value
  // that falls back to the default set never brings them in. Read after `legacy` is
  // taken out, so `all,legacy` counts as `all`.
  const selected = selectedFamilies(tools, env)
  return opts.remote && !namesExtend(tools) ? selected.filter((f) => f !== 'extend') : selected
}

/** The `query` ops this session answers: those whose family it has on (QUERY_OP_FAMILIES). */
export function queryOpsOn(env: Env = process.env, opts: { remote?: boolean } = {}): ReadonlySet<QueryOpName> {
  const families = new Set(sessionFamilies(env, opts))
  return new Set((Object.keys(QUERY_OP_FAMILIES) as QueryOpName[]).filter((op) => families.has(QUERY_OP_FAMILIES[op])))
}

/**
 * The tools this session leaves out. NEAT_MCP_TOOLS selects the families to
 * expose (unset keeps every tool, `core` drops the extend and connector groups,
 * a comma-list exposes exactly the named families); every tool outside the
 * selected families is hidden.
 */
export function hiddenTools(env: Env = process.env, opts: { remote?: boolean } = {}): ReadonlySet<MCPToolName> {
  const families = sessionFamilies(env, opts)
  const shown = new Set<MCPToolName>()
  for (const family of families) {
    for (const tool of TOOL_FAMILIES[family]) shown.add(tool)
  }
  // `query` rides with any family that has an op in it.
  if (queryOpsOn(env, opts).size > 0) shown.add('query')
  const hidden = new Set<MCPToolName>()
  for (const tools of Object.values(TOOL_FAMILIES)) {
    for (const tool of tools) if (!shown.has(tool)) hidden.add(tool)
  }
  return hidden
}

/**
 * Whether the ADR-260 session-start lead may read the daemon and prepend a live
 * incident to the instructions. `NEAT_SESSION_LEAD=0` (or `false`) keeps the
 * instructions static.
 */
export function sessionLeadEnabled(env: Env = process.env): boolean {
  const v = env.NEAT_SESSION_LEAD?.trim()
  return !(v === '0' || v === 'false')
}
