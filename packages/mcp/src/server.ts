// Builds NEAT's MCP server: every tool and resource on one McpServer, closed over
// the daemon client the caller hands it (mcp-tools.md, "Hosting the surface in
// another process", #2110). The entry point (index.ts) builds its one server
// through this, and a host that serves many projects from one process, such as
// the hosted control plane's /mcp, builds one per session. Importing this module
// starts nothing: it resolves no target from the environment, binds no port,
// opens no stdio and starts no poll.

import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { z } from 'zod'
import { toolInputParser } from '@neat.is/types'
import type { HttpClient } from './client.js'
import type { ConnectorDeps } from './connectors.js'
import { runWithBindingLine } from './format.js'
import { keepingNotCounted, readingNotCounted } from './not-counted.js'
import { registerResources } from './resources.js'
import { hiddenTools, queryOpsOn, sessionLeadEnabled } from './session-surface.js'
import { aliasNote, oldNamesListed, TOOL_ALIASES, type ToolAlias } from './tool-aliases.js'
import { hideFromToolList } from './tool-list-filter.js'
import { allTools, sessionIncidentLead, type ToolContext } from './tools.js'
import { queryDescriptionFor } from './tools/query.js'
import type { ReconToolDeps } from './tools/recon-deps.js'

export { createHttpClient, HttpError, ProjectNotFoundError, RequestTimeoutError, type HttpClient } from './client.js'

// Server-level orientation the MCP `initialize` handshake hands the connecting
// agent, so it knows what NEAT's data *is* before it reads a tool result. NEAT
// is one server among however many the agent has wired up; some of them
// (Supabase, Cloudflare, ...) may be the very platforms NEAT's connectors pull
// from. The line to draw: NEAT's tools answer from its own fused graph, not a
// live connection to those platforms, and every answer carries provenance so
// the agent can weigh it. The agent's other servers, and their overlap with
// NEAT's view, are the agent's own to reconcile: NEAT can't see its peers and
// doesn't try to; it just says plainly what its own data is.
export const NEAT_SERVER_INSTRUCTIONS = [
  "NEAT does the investigation for this software system so you spend your effort on the code. It answers from a live graph fusing code, data, infrastructure, runtime traffic, incidents, and supported provider telemetry at the finest grain the evidence allows. These are NEAT's MCP tools (mcp__neat__*); load them before you reach for a shell.",
  'Start here when a system is failing, slow, crashing, or misbehaving. First call: investigate with the service or the symptom — one call composes the incident: the recorded failure with its deploy/env context, the likely cause and its provenance, the blast radius, the governing policies, and where declared and observed behavior diverge. If you already have the exact node, get_incident_card composes the same card; if you do not yet know what is failing, ask a plain-language question first. For detail: get_incident_history and get_root_cause on the failing node; query with op "divergences" for declared-versus-observed drift, op "diff" for what changed, ops "dependents" and "dependencies" before an edit, and ops "step" and "path" to test the cause one hop at a time. Reach for kubectl, logs, or grep after NEAT, or for what the graph does not model.',
  'Every claim carries provenance and confidence: EXTRACTED from source or config, OBSERVED from spans or supported provider signals, INFERRED from a bounded stitch, STALE when a once-seen edge goes quiet. A cluster read (kubectl get pods, a log tail) shows what the system looks like right now; NEAT reads what it actually did over time, fused to the exact service, file, and symbol — plus the declared-versus-observed divergence, the blast radius across observed edges, and the code locus of the failure, which a cluster read has no source for. One investigate call is the cheaper path to that answer.',
  'Trust each result by its provenance and stop once the fault is localized — the failing node and what is wrong with it. A graph answer is not a live call to a provider, and missing observations do not prove a path never runs. Use Read/Grep for comments, arbitrary literals, config minutiae, unsupported syntax, and repositories without a graph.',
].join('\n\n')

export interface NeatMcpServerOptions {
  /** The daemon client every tool reads through. */
  client: HttpClient
  /** The resource poll's own client, so debug counts can tell it apart (#878). Defaults to `client`. */
  pollClient?: HttpClient
  /** The project a tool call uses when it names none. */
  defaultProject?: string
  /** The line under every result's footer saying which project and daemon answered (project-identity.md §6). */
  bindingLine?: string
  /** What `initialize` hands the agent. Defaults to NEAT_SERVER_INSTRUCTIONS; see composeSessionInstructions. */
  instructions?: string
  /** Served to another machine (ADR-296): the extend family is off and file writers return contents. */
  remote?: boolean
  /** The hosted connector tools' control-plane access (ADR-228). Absent, they say they aren't configured. */
  connectorDeps?: ConnectorDeps | null
  /** Surface settings (`NEAT_MCP_TOOLS`). The entry point passes process.env; a host passes what it means. */
  env?: NodeJS.ProcessEnv
  /** How often the incidents resource polls, in ms. */
  incidentsPollMs?: number
  /**
   * A client for the project a tool's `dir` names (#2199), used by the tools that take one when the server
   * started outside any project. A stdio entry point passes it; a remote or multi-project host leaves it out.
   */
  clientFor?: ToolContext['clientFor']
  /** The Recon tools' hosted-or-local inputs (neat#1991): env, binding and daemon. Absent, the ones that need it answer not configured. */
  recon?: ReconToolDeps
  /** Old tool names and the tools that answer them (neat#2630). Defaults to TOOL_ALIASES; tests pass their own. */
  aliases?: readonly ToolAlias[]
}

export interface NeatMcpServer {
  server: McpServer
  /** Stops the server's timers (the incidents poll). */
  stop: () => void
}

/** Build one NEAT MCP server. See NeatMcpServerOptions; nothing is read from the environment unless passed. */
export function createNeatMcpServer(options: NeatMcpServerOptions): NeatMcpServer {
  const { client, defaultProject, bindingLine, remote = false } = options
  const server = new McpServer({ name: 'neat', version: '0.1.0' }, { instructions: options.instructions ?? NEAT_SERVER_INSTRUCTIONS })
  const projectFor = (input: { project?: string }): string | undefined => input.project ?? defaultProject

  // Register the whole tool set as one loop over the registry (tools.ts). Each
  // tool's name is constrained to MCP_TOOL_NAMES via ToolDef, and the manifest
  // plus the contracts audit gate the set both ways, so the surface can't drift
  // from the contract. A lean session (NEAT_MCP_TOOLS=core, #1610) skips the
  // groups session-surface.ts names; every defineTool entry stays in source, so
  // the audit still sees the full manifest. build(ctx) closes each handler over
  // the client, the project resolver and the connector deps.
  const hidden = hiddenTools(options.env ?? {}, { remote })
  const queryOps = queryOpsOn(options.env ?? {}, { remote })
  const ctx: ToolContext = {
    client: readingNotCounted(client),
    queryOps,
    projectFor,
    connectorDeps: options.connectorDeps ?? null,
    ...(options.recon ? { recon: options.recon } : {}),
    ...(options.clientFor ? { clientFor: (input) => readingNotCounted(options.clientFor!(input)) } : {}),
    ...(remote ? { remote: true } : {}),
  }
  const built = new Map<string, { handler: ToolCallback<z.ZodRawShape>; schema: z.ZodRawShape }>()
  for (const def of allTools) {
    if (hidden.has(def.name)) continue
    const handler = def.build(ctx)
    // Each call runs in this server's binding scope, so a host with many servers in one process stamps every
    // result and error with the project that answered it (format.ts).
    const answering: typeof handler = (...args) => keepingNotCounted(() => handler(...args))
    const scoped: typeof handler =
      bindingLine === undefined ? answering : (...args) => runWithBindingLine(bindingLine, () => answering(...args))
    // `query` lists only the ops this session answers (tools/query.ts).
    server.tool(def.name, def.name === 'query' ? queryDescriptionFor(queryOps) : def.description, def.schema, scoped)
    built.set(def.name, { handler: scoped, schema: def.schema })
  }

  // Old names (neat#2630): each answers through the tool that replaced it. The call validates against the old
  // schema, and the mapped arguments against the new tool's, so a mapping can't skip validation. The answer ends
  // with a line naming the new tool, so its first item is still the new tool's. An old name whose new tool this
  // session hides is hidden with it.
  const aliasNames = new Set<string>()
  for (const alias of options.aliases ?? TOOL_ALIASES) {
    const target = built.get(alias.to)
    if (!target) continue
    // An old name answering through a `query` op this session leaves off is off with it, as the old tool was.
    if (alias.op && !queryOps.has(alias.op)) continue
    const targetInput = toolInputParser(target.schema)
    const answer: ToolCallback<z.ZodRawShape> = async (input, extra) => {
      const mapped = targetInput.safeParse(alias.args(input as Record<string, unknown>))
      if (!mapped.success) {
        // Paths and codes only: a schema message can quote the value it rejected.
        const where = mapped.error.issues.map((i) => `${i.path.join('.') || '(arguments)'}: ${i.code}`).join('; ')
        return { isError: true, content: [{ type: 'text' as const, text: `\`${alias.from}\` could not be passed to \`${alias.to}\`: ${where}` }] }
      }
      const result = await target.handler(mapped.data, extra)
      return { ...result, content: [...(result.content ?? []), { type: 'text' as const, text: aliasNote(alias) }] }
    }
    server.tool(alias.from, alias.description, alias.schema, answer)
    aliasNames.add(alias.from)
  }
  if (aliasNames.size > 0 && !oldNamesListed(options.env ?? {})) {
    const connect = server.connect.bind(server)
    server.connect = (transport) => connect(hideFromToolList(transport, aliasNames))
  }

  // Resources sit alongside tools: same data, different access pattern. Read
  // the per-node resource for raw attrs+edges JSON; subscribe to the incidents
  // resource to be notified when new errors land.
  const resourceRegistration = registerResources(server, client, {
    ...(options.incidentsPollMs !== undefined ? { incidentsPollMs: options.incidentsPollMs } : {}),
    ...(defaultProject ? { project: defaultProject } : {}),
    ...(bindingLine !== undefined ? { bindingLine } : {}),
    pollClient: options.pollClient ?? client,
  })

  return {
    server,
    stop: () => resourceRegistration.stop(),
  }
}

// ADR-260: the push side at session start. When the daemon holds live incidents,
// open the instructions with the top culprit so the agent reads it before its
// first tool call and reaches for investigate; otherwise fall back to the static
// protocol. Guarded (direction.md rule 8): the read is bounded so a slow or
// unreachable daemon never delays session start, and any failure is swallowed.
const SESSION_LEAD_TIMEOUT_MS = 1500

/** The instructions for one session: NEAT_SERVER_INSTRUCTIONS, led by the top live incident when there is one. */
export async function composeSessionInstructions(
  client: HttpClient,
  project: string | undefined,
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  // NEAT_SESSION_LEAD=0 (#1610): static instructions, identical every session,
  // so the client's prompt cache holds. No daemon read at startup either.
  if (!sessionLeadEnabled(env)) return NEAT_SERVER_INSTRUCTIONS
  const lead = await Promise.race([
    sessionIncidentLead(client, project).catch(() => undefined),
    new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), SESSION_LEAD_TIMEOUT_MS).unref()
    }),
  ])
  return lead ? `${lead}\n\n${NEAT_SERVER_INSTRUCTIONS}` : NEAT_SERVER_INSTRUCTIONS
}
