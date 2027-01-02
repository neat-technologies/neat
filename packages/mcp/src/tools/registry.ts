// The tool registry: the one shape every family declares its tools in, so
// index.ts registers them in a single loop instead of 28 hand-written call
// sites. Adding a tool is one `defineTool({...})` entry in its family module;
// the manifest in @neat.is/types (ADR-091) and the contracts audit still gate
// the set.

import { z } from 'zod'
import type { ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { MCPToolName, QueryOpName } from '@neat.is/types'
import type { HttpClient } from '../client.js'
import type { ConnectorDeps } from '../connectors.js'
import type { ReconToolDeps } from './recon-deps.js'

// What a tool's handler needs at registration time, assembled once per server.
// The graph tools read `client`/`projectFor`; the hosted connector tools read
// `connectorDeps` (the control plane) instead.
export interface ToolContext {
  client: HttpClient
  projectFor: (input: { project?: string }) => string | undefined
  connectorDeps: ConnectorDeps | null
  // Served over HTTP (ADR-296): a tool that would write the caller's files
  // returns the contents instead, since this server's disk isn't the caller's.
  remote?: boolean
  // The Recon tools' hosted-or-local inputs (neat#1991): the env, the binding and the daemon.
  recon?: ReconToolDeps
  // A tool that names `dir` or `project` reaches that project even when this server's own
  // target is unresolved (dir-client.ts). Absent, the tool uses `client`.
  clientFor?: (input: { dir?: string; project?: string }) => HttpClient
  // The `query` ops this session answers (session-surface.ts QUERY_OP_FAMILIES). Absent, every op.
  queryOps?: ReadonlySet<QueryOpName>
}

// One registered tool, as data. `build` closes over the context to produce the
// MCP callback, so a family declares the tool without holding the live client.
export interface ToolDef {
  name: MCPToolName
  description: string
  schema: z.ZodRawShape
  build: (ctx: ToolContext) => ToolCallback<z.ZodRawShape>
}

// Each tool fixes its own schema shape, so defineTool is generic over it: inside
// one call, `schema` and the `build` callback's input are checked against the
// same Args. The result widens to ToolDef so a heterogeneous set of tools lives
// in one array behind one registration loop.
export function defineTool<Args extends z.ZodRawShape>(def: {
  name: MCPToolName
  description: string
  schema: Args
  build: (ctx: ToolContext) => ToolCallback<Args>
}): ToolDef {
  return def as unknown as ToolDef
}

// The project arg every graph tool carries. Shared so each family's schema reads
// the same, and the one description stays single-sourced.
export const projectField = z
  .string()
  .optional()
  .describe(
    'Project name when the core hosts more than one (set NEAT_PROJECTS=...). Omit to use the default project.',
  )

// One op of the `query` tool (mcp-tools.md, the one query tool): a read of the graph that was its own tool
// before the tool set shrank. It keeps the old tool's name, description, schema and handler, so `query` with
// this op answers exactly as the old tool did, and the old name keeps answering through it (tool-aliases.ts).
export { QUERY_OP_NAMES, type QueryOpName } from '@neat.is/types'

/** An old tool name and the tool that answers it now (tool-aliases.ts holds the table). */
export interface ToolAlias {
  /** The old name. Never a name in MCP_TOOL_NAMES: an alias only exists for a tool that was removed. */
  from: string
  /** The tool that answers it now. */
  to: MCPToolName
  /** The old tool's input schema, so a call written for it still validates. */
  schema: z.ZodRawShape
  /** The old tool's description, shown only when the old names are listed. */
  description: string
  /** Turns the old call's arguments into the new tool's. */
  args: (input: Record<string, unknown>) => Record<string, unknown>
  /** How the new call reads, for the note: `query` with `op: "dependents"`. */
  says: string
  /** The `query` op it answers through, when it does: the old name is on only where that op is. */
  op?: QueryOpName
}

export interface QueryOpDef {
  op: QueryOpName
  /** The old tool's name, which still answers (tool-aliases.ts). */
  name: string
  description: string
  schema: z.ZodRawShape
  build: (ctx: ToolContext) => ToolCallback<z.ZodRawShape>
}

export function defineOp<Args extends z.ZodRawShape>(def: {
  op: QueryOpName
  name: string
  description: string
  schema: Args
  build: (ctx: ToolContext) => ToolCallback<Args>
}): QueryOpDef {
  return def as unknown as QueryOpDef
}

export function isQueryOp(def: ToolDef | QueryOpDef): def is QueryOpDef {
  return 'op' in def
}
