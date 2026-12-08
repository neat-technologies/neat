import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileId } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { blastReach } from '../src/pr-verdict.js'

// ADR-291's evidence, reproducible: the blast radius ruling 2 defines (changed files plus
// one hop of EXTRACTED IMPORTS or CALLS dependents, file or symbol targets), measured
// over this repository's own packages/mcp for the files two merged PRs changed there.
// It extracts a real package, so it runs only on request:
//   NEAT_MEASURE_GATE_REACH=1 npx vitest run test/gate-reach-measure.test.ts
const here = path.dirname(fileURLToPath(import.meta.url))
const MCP = path.resolve(here, '../../mcp')

const CHANGES: Record<string, string[]> = {
  '#1922 (MCP over HTTP)': ['src/http-transport.ts', 'src/index.ts', 'src/session-surface.ts', 'src/tools/gate.ts', 'src/tools/registry.ts'],
  '#1909 (debug mode, MCP side)': ['src/client.ts', 'src/index.ts', 'src/resources.ts'],
}

describe.runIf(process.env.NEAT_MEASURE_GATE_REACH === '1')('ADR-291 blast radius over packages/mcp', () => {
  it('prints changed files and their direct dependents per change', async () => {
    const g = makeGraph()
    await extractFromDirectory(g, MCP, { announce: false })
    const service = g.filterNodes((_id, a) => (a as { type?: string }).type === 'ServiceNode').map((id) => (g.getNodeAttributes(id) as { name: string }).name)[0]!
    for (const [label, files] of Object.entries(CHANGES)) {
      const changed = files.map((f) => fileId(service, f)).filter((id) => g.hasNode(id))
      const reach = blastReach(g, changed)
      console.log(`${label}: ${changed.length} changed, ${reach.dependents.length} depend on them, ${reach.services.length} service(s)`)
      console.log(`  dependents: ${reach.dependents.join(', ')}`)
      expect(changed.length).toBe(files.length)
    }
  }, 300_000)
})
