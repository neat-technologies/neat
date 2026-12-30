// Old tool names that keep working after the tool set shrinks (neat#2630, mcp-tools.md "Old tool names").
// When tools merge, each old name gets a row here: the tool that answers it now, how its arguments map,
// and the schema it was called with, so an agent or a saved instruction that still uses it gets the same
// answer. Old names are left out of tools/list unless NEAT_MCP_TOOLS names `legacy` (which changes only the
// list, never which tools are on), and every answer to one ends with a line naming the new tool. The table
// starts empty; each merge adds its rows and its payload tests in the same PR.

import type { z } from 'zod'
import type { MCPToolName } from '@neat.is/types'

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
}

export const TOOL_ALIASES: readonly ToolAlias[] = []

/** The first line of every answer to an old name. */
export function aliasNote(alias: Pick<ToolAlias, 'from' | 'says'>): string {
  return `\`${alias.from}\` is now ${alias.says}. The old name still works for now; call the new one.`
}

/** Whether this session lists the old names in tools/list: NEAT_MCP_TOOLS names `legacy`. */
export function oldNamesListed(env: Record<string, string | undefined>): boolean {
  const value = env.NEAT_MCP_TOOLS?.trim()
  if (!value) return false
  return value.split(',').some((s) => s.trim() === 'legacy')
}
