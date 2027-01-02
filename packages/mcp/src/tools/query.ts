// The one query tool (mcp-tools.md, the one query tool): an exact read of the graph by `op`, for when the
// agent already holds a node id or a kind. Fourteen reads that were tools of their own are its ops. Each op
// keeps its old tool's arguments and handler, and its arguments are checked against that old tool's own
// schema, so `query` with an op answers exactly as the old tool did. The old names still answer through it
// (tool-aliases.ts). `ask` stays the front door for a question in plain words.

import { z } from 'zod'
import type { ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js'
import { QueryOpSchema, toolInputParser } from '@neat.is/types'
import { navigationOps } from './navigation.js'
import { opsOps } from './ops.js'
import { sessionOps } from './sessions.js'
import { QUERY_OP_FAMILIES } from '../session-surface.js'
import { defineTool, QUERY_OP_NAMES, type QueryOpDef, type QueryOpName, type ToolAlias } from './registry.js'

export const queryOps: readonly QueryOpDef[] = [...navigationOps, ...opsOps, ...sessionOps]

const byOp = new Map<QueryOpName, QueryOpDef>(queryOps.map((d) => [d.op, d]))
if (byOp.size !== QUERY_OP_NAMES.length || QUERY_OP_NAMES.some((op) => !byOp.has(op))) {
  throw new Error('query: every op needs exactly one read')
}

// Every op's arguments, each optional here: the op's own schema says which it needs. A name two ops share
// takes the wider bound here (`depth` up to 20, `limit` up to 500), and the op's schema then holds it to its own.
function unionShape(): z.ZodRawShape {
  const shape: Record<string, z.ZodTypeAny> = {}
  const seen = new Map<string, QueryOpName[]>()
  for (const def of queryOps) {
    for (const [key, type] of Object.entries(def.schema)) {
      seen.set(key, [...(seen.get(key) ?? []), def.op])
      if (!(key in shape)) shape[key] = (type as z.ZodTypeAny).optional()
    }
  }
  shape.depth = z.number().int().nonnegative().max(20).optional().describe('`dependencies`: 1 to 10 (default 3). `dependents`: 0 to 20 (default 10).')
  shape.limit = z.number().int().positive().max(500).optional().describe('`nodes`: most nodes to list, up to 500 (default 100). `stale`: most events, up to 200 (default 50).')
  shape.nodeId = z.string().optional().describe(`The graph node id to read from. Used by ${(seen.get('nodeId') ?? []).map((o) => `\`${o}\``).join(', ')}.`)
  return shape
}

export const QUERY_SCHEMA = {
  op: QueryOpSchema.describe('Which read. One of: ' + QUERY_OP_NAMES.join(', ') + '.'),
  ...unionShape(),
}


// The description is one literal, which scripts/sync-agent-skill.mjs reads into the skill's tool table.
export const queryTool = defineTool({
  name: 'query',
  description:
    'An exact read of the graph, for when you already hold a node id or a kind. Pick the read with `op`; each takes the arguments named beside it, and every answer carries provenance (EXTRACTED / OBSERVED / INFERRED / STALE) and confidence. For a question in plain words use `ask`; when something is failing use `investigate`.\n- `dependencies` (`nodeId`, `depth`): what a node depends on, across code, data and infrastructure.\n- `dependents` (`nodeId`, `depth`): what depends on a node, and what breaks if it changes.\n- `observed` (`nodeId`): what a node actually called at runtime, OBSERVED edges only.\n- `edges` (`nodeId`): a node\'s edges, in and out, with provenance.\n- `step` (`nodeId`, `direction` up or down): one evidence-bearing hop, each neighbour classed as primary failure, symptom only or unrelated.\n- `path` (`a`, `b`, `maxDepth`): whether two nodes are cause and symptom, with the connecting path.\n- `nodes` (`kind`, `limit`): what is in the system, services by default, with counts of every kind.\n- `search` (`query`): candidate nodes for a description when you cannot name one.\n- `divergences` (`type`, `minConfidence`, `node`): where the code and what runs disagree, ranked.\n- `stale` (`limit`, `edgeType`): traffic that went quiet, OBSERVED edges turned STALE.\n- `diff` (`againstSnapshot`): what changed since a saved snapshot.\n- `changes` (`from`, `at`): what changed near an incident, or near a node.\n- `health`: how far to trust the graph, its freshness and coverage.\n- `sessions` (`nodeId`, a file): which agent sessions touched a file.',
  schema: QUERY_SCHEMA,
  build: (ctx) => {
    const handlers = new Map<QueryOpName, ToolCallback<z.ZodRawShape>>(queryOps.map((d) => [d.op, d.build(ctx)]))
    const parsers = new Map(queryOps.map((d) => [d.op, toolInputParser(d.schema)]))
    const on = ctx.queryOps
    return async (input, extra) => {
      const { op, ...rest } = input as { op: QueryOpName } & Record<string, unknown>
      // An op keeps its old tool's family: one this session didn't turn on answers as that tool would have, absent.
      if (on && !on.has(op)) {
        const family = QUERY_OP_FAMILIES[op]
        return { isError: true, content: [{ type: 'text' as const, text: `\`query\` with \`op: "${op}"\` is not on in this session. It comes with the \`${family}\` family: add \`${family}\` to NEAT_MCP_TOOLS to turn it on.` }] }
      }
      const args = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined))
      const parsed = parsers.get(op)!.safeParse(args)
      if (!parsed.success) {
        // Paths and codes only: a schema message can quote the value it rejected.
        const where = parsed.error.issues.map((i) => `${i.path.join('.') || '(arguments)'}: ${i.code}`).join('; ')
        return { isError: true, content: [{ type: 'text' as const, text: `\`query\` with \`op: "${op}"\`: ${where}` }] }
      }
      return handlers.get(op)!(parsed.data, extra)
    }
  },
})

/**
 * `query`'s description for a session that answers only some ops: the ops it leaves off are left out of the list, so an
 * agent isn't offered a read it would only be refused (a session with only `ops` on used to try `nodes` first). The
 * full text, every op listed, stays the one literal the skill reads.
 */
export function queryDescriptionFor(on: ReadonlySet<QueryOpName> | undefined): string {
  const full = queryTool.description
  if (!on || on.size === QUERY_OP_NAMES.length) return full
  return full
    .split('\n')
    .filter((line) => {
      const op = /^- `([a-z]+)`/.exec(line)?.[1]
      return op === undefined || on.has(op as QueryOpName)
    })
    .join('\n')
}

/** The old names, each answering through `query` with its op (tool-aliases.ts). */
export const QUERY_ALIASES: readonly ToolAlias[] = queryOps.map((d) => ({
  from: d.name,
  to: 'query',
  schema: d.schema,
  description: d.description,
  args: (input: Record<string, unknown>) => ({ op: d.op, ...input }),
  says: `\`query\` with \`op: "${d.op}"\``,
  op: d.op,
}))
