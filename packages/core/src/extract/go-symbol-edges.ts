import { promises as fs } from 'node:fs'
import path from 'node:path'
import Parser from 'tree-sitter'
import { symbolId } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { DiscoveredService } from './shared.js'
import { recordExtractionError } from './errors.js'
import { loadSourceFiles, toPosix } from './calls/shared.js'
import { SYMBOL_GRAMMAR_BY_EXT, parseSource } from './symbols.js'
import { buildGoModuleIndex, goCallEdgesOfFile, type GoFileInput } from './go-calls.js'
import { declared } from './declare.js'

// Static Go symbol *edges* (ADR-158 §3, ADR-290 decision 4). symbol-edges.ts mints
// JS/TS symbol->symbol CALLS; Go gets its own producer under the same never-guess bar,
// with the resolution in go-calls.ts: a same-package call in any file of the package,
// a `pkg.F` call into another package of the same module through the file's import
// binding, and a method call only on a receiver whose struct type the package
// declares. Anything that needs a type the code doesn't spell out stays unresolved
// rather than guessed (file-awareness.md §6). Runs after `addSymbols`, through the
// same `collectGoSymbolDefs`, so ids and spans line up exactly with the SymbolNodes
// that producer minted. Every edge grades EXTRACTED with evidence pinned to the call.

export async function addGoSymbolEdges(
  graph: NeatGraph,
  services: DiscoveredService[],
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  const grammar = SYMBOL_GRAMMAR_BY_EXT['.go']
  if (!grammar) return { nodesAdded: 0, edgesAdded: 0 }
  const parser = new Parser()
  parser.setLanguage(grammar)

  let edgesAdded = 0
  for (const service of services) {
    const serviceName = service.pkg.name
    const inputs: GoFileInput[] = []
    for (const file of await loadSourceFiles(service.dir, service.excludeDirs)) {
      if (path.extname(file.path) !== '.go') continue
      const relPath = toPosix(path.relative(service.dir, file.path))
      try {
        inputs.push({ relPath, content: file.content, root: parseSource(parser, file.content).rootNode })
      } catch (err) {
        recordExtractionError('go symbol edge extraction', file.path, err)
      }
    }
    if (inputs.length === 0) continue
    // One index per service: the package symbol tables and the module path, so a call
    // into another file or another package of the same module resolves (ADR-290).
    const modulePath = await goModulePath(service.dir)
    const index = buildGoModuleIndex(modulePath, inputs, (relPath, qualname, d) => symbolId(serviceName, relPath, qualname, d))
    for (const input of inputs) {
      for (const edge of goCallEdgesOfFile(input, index)) {
        if (!graph.hasNode(edge.source) || !graph.hasNode(edge.target)) continue
        declared(graph, 'edge', edge.id)
        if (graph.hasEdge(edge.id)) continue
        graph.addEdgeWithKey(edge.id, edge.source, edge.target, edge)
        edgesAdded++
      }
    }
  }
  return { nodesAdded: 0, edgesAdded }
}

// The module path from the service's go.mod, or null without one (a GOPATH-era repo).
async function goModulePath(dir: string): Promise<string | null> {
  const raw = await fs.readFile(path.join(dir, 'go.mod'), 'utf8').catch(() => null)
  return raw?.match(/^[^\S\r\n\u2028\u2029]*module\s+"?([^\s"]+)"?/m)?.[1] ?? null
}
