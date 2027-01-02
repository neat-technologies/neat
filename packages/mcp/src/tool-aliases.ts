// Old tool names that keep working after the tool set shrinks (neat#2630, mcp-tools.md "Old tool names").
// When tools merge, each old name gets a row here: the tool that answers it now, how its arguments map,
// and the schema it was called with, so an agent or a saved instruction that still uses it gets the same
// answer. Old names are left out of tools/list unless NEAT_MCP_TOOLS names `legacy` (which changes only the
// list, never which tools are on), and every answer to one ends with a line naming the new tool. Each merge
// adds its rows and its payload tests in the same PR: the fourteen reads `query` took over come first.

import { QUERY_ALIASES } from './tools/query.js'
import type { ToolAlias } from './tools/registry.js'

export type { ToolAlias } from './tools/registry.js'

export const TOOL_ALIASES: readonly ToolAlias[] = [...QUERY_ALIASES]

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
