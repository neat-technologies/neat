import { promises as fs } from 'node:fs'
import type { RawImport } from '../imports.js'
import type { DiscoveredService } from '../shared.js'
import { codeBody, codeImports } from './code.js'
import { findWorkflowCandidates, withinSizeCap } from './detect.js'
import { stepLines } from './index.js'
import { parseN8nWorkflow } from './parse.js'

/** What the code steps of one export import, each at its step's line in the file. */
export interface N8nCodeImports {
  relPath: string
  imports: RawImport[]
}

/**
 * The modules the code steps of a service's n8n exports import, by file and in path order
 * (static-extraction.md, "Code nodes"). A disabled step runs nothing, so it imports nothing. An
 * export that can't be read is skipped: the n8n phase records its error.
 */
export async function n8nCodeImports(service: DiscoveredService): Promise<N8nCodeImports[]> {
  const out: N8nCodeImports[] = []
  for (const { absPath, relPath } of await findWorkflowCandidates([service], service.dir)) {
    if (!(await withinSizeCap(absPath))) continue
    const text = await fs.readFile(absPath, 'utf8').catch(() => '')
    const outcome = parseN8nWorkflow(text)
    if (outcome.kind !== 'workflow') continue
    const lines = stepLines(text, outcome.workflow)
    const imports = outcome.workflow.nodes.flatMap((step) => {
      const body = step.disabled === true ? null : codeBody(step)
      const line = lines.get(step.name) ?? 1
      return body ? codeImports(body).map((imp) => ({ ...imp, line })) : []
    })
    if (imports.length > 0) out.push({ relPath, imports })
  }
  return out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
}
