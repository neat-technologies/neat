import { z } from 'zod'

// Single source of truth for the MCP tool surface (ADR-091).
// Adding or renaming a tool means editing this tuple; the MCP server
// registration and the contracts audit both derive from it, so they
// never disagree about what tools exist.
export const MCP_TOOL_NAMES = [
  'get_root_cause',
  'get_blast_radius',
  'get_dependencies',
  'get_observed_dependencies',
  'get_incident_history',
  // One self-sufficient work order per incident (ADR-221): the incident fused
  // with its root-cause chain, blast radius, governing policies, and node
  // divergence, each claim provenance-stamped.
  'get_incident_card',
  // The obvious first call for a failing system (ADR-258): resolve a service
  // name, a symptom, or a node id to a node and compose its card (the ADR-244
  // pull side), so the entry point does not require a node id in hand.
  'investigate',
  'semantic_search',
  // What the graph holds, by kind: its services by default (neat#2218).
  'list_nodes',
  'get_graph_diff',
  'get_recent_stale_edges',
  'check_policies',
  'get_divergences',
  // Two-way RCA navigation (ADR-189): step the graph and confirm a link.
  'expand',
  'relate',
  // Plain-language door over the fused graph (ADR-198): resolve a question to
  // nodes, route to the right traversal, answer with provenance-tagged context.
  'ask',
  // Known vulnerabilities by exposure (ADR-274, security-card.md): the ranked
  // security cards, and the dependency-grain reachability answer for one package.
  'get_reachable_cves',
  'is_reachable',
  // What a change did to them: introduced, removed, still present.
  'scan_diff',
  // The upgrade plan to clear them (ADR-274 fix loop): per dependency, the bump
  // that fixes it or why it cannot be auto-fixed. Read-only; applying stays in the
  // CLI (`neat security fix`).
  'security_fix_plan',
  // The last neat gate run the daemon stored (ADR-282 decision 8). Read-only.
  'gate_verdict',
  // The conditions an agent states its change keeps true (ADR-281 target 4): resolved
  // and previewed by the daemon, then written to .neat/conditions.json for neat gate.
  'check_conditions',
  // Four Recon tools (neat#1991, mcp-tools.md the Recon tools): start a run hosted or local, read
  // a run with its directives, read the suite, and propose (and apply) mined flows.
  'recon_run',
  'recon_status',
  'recon_suite_get',
  'recon_suite_propose',
  // A person configuring recon.yml through their own agent (recon-suite.md section 10).
  'recon_suite_configure',
  // The n8n and cases evidence of a run (sandbox-qa.md section 5), and cases an agent proposes
  // through the suite proposal path (recon-suite.md section 9, qa.cases).
  'recon_evidence',
  'recon_cases_propose',
  // The QA agent explore pass, local path (recon-explore.md, neat-infra#502): a bounded sandboxed
  // session on the checkout app, one typed HTTP action at a time, ended with findings.
  'recon_explore_start',
  'recon_explore_http',
  'recon_explore_end',
  // Six /neat extend tools (ADR-081, ADR-086, #387).
  'neat_list_uninstrumented',
  'neat_lookup_instrumentation',
  'neat_describe_project_instrumentation',
  'neat_apply_extension',
  'neat_dry_run_extension',
  'neat_rollback_extension',
  // Four hosted connector tools (ADR-228): connect a provider to the hosted
  // project headlessly. The only tools that call the control plane rather than
  // the daemon; connect/disconnect write connection state, never the graph.
  'neat_list_connectable',
  'neat_connect',
  'neat_connection_status',
  'neat_disconnect',
  // Read-only operational tools (#1694). The six below form the opt-in `ops`
  // family (session-surface.ts), hidden by default so the per-turn surface stays
  // flat. The authored policy set is check_policies with authored (ADR-297).
  'get_logs',
  'get_changes',
  'graph_trust',
  'get_incident_lead',
  'get_edges',
  'connector_health',
  // Agent sessions as a graph source (ADR-287, agent-sessions.md §8). The opt-in
  // `sessions` family: a read-only tool for which recorded sessions touched a file,
  // and a submit tool through which an agent hands the daemon its own session (the
  // daemon scrubs and ingests it; the MCP server calls no graph mutation itself).
  'get_file_sessions',
  'submit_session',
  // The base attach (ADR-305, mcp-attach.md): instrumentation by attachment
  // (ADR-232), run in the stdio server process on the machine it runs on. A
  // dry-run that writes nothing, an apply bound to its plan id, and a rollback.
  // Never registered over HTTP; the hosted relay never carries them.
  'neat_attach_dry_run',
  'neat_attach_apply',
  'neat_attach_rollback',
] as const

export type MCPToolName = (typeof MCP_TOOL_NAMES)[number]

// The parser for a tool's input, from the raw shape a tool declares (neat#2630). The MCP server checks an old
// tool name's mapped arguments with the new tool's parser, and builds it here so the schema stays in this package.
export function toolInputParser<Shape extends z.ZodRawShape>(shape: Shape): z.ZodObject<Shape> {
  return z.object(shape)
}
