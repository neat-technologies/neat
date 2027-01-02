import path from 'node:path'
import type Parser from 'tree-sitter'
import { fileId, type FileNode } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { isTenantHost } from '../../compat.js'
import type { DiscoveredService } from '../shared.js'
import { toPosix, type SourceFile } from './shared.js'
import { collectStringLiterals, isInsideJsxExternalLink, parserForExt, parseSource } from './http.js'

// The customer addresses at a provider that code names in full, such as one project's
// database host (divergence-query.md section 5d-1, #2670). Recorded on the file, hosts
// only, so a divergence can tell production calling another address from production
// supplying one the code left to the environment. Which domains count is compat.json data.

const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])
const parsers = new Map<unknown, Parser>()

// The host of a URL in any scheme, its user and password dropped, or of a bare host name.
// `whole` is false for a template's literal start, where a host running to the end may go on.
function hostIn(text: string, whole: boolean): string | undefined {
  const m = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/(?:[^/?#\s]*@)?)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=$|[:/?#\s])/i.exec(text)
  if (!m || (!whole && m[0].length === text.length && !text.includes('://'))) return undefined
  return m[1]!.toLowerCase()
}

const WRAPPERS = new Set(['string', 'template_string', 'parenthesized_expression', 'as_expression', 'non_null_expression'])

// `process.env.URL ?? 'https://…'`: the address comes from the environment.
function isFallback(node: Parser.SyntaxNode): boolean {
  let child = node
  for (let at = node.parent; at; child = at, at = at.parent) {
    if (WRAPPERS.has(at.type)) continue
    const op = at.type === 'binary_expression' ? at.childForFieldName('operator')?.text : undefined
    return (op === '||' || op === '??') && at.childForFieldName('right')?.id === child.id
  }
  return false
}

export function providerHostsIn(file: SourceFile): string[] {
  const ext = path.extname(file.path)
  if (!JS_EXTS.has(ext)) return []
  // Parse only a file whose text holds such a host at all.
  if (!(file.content.match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi) ?? []).some(isTenantHost)) return []
  const literals: { text: string; node: Parser.SyntaxNode }[] = []
  collectStringLiterals(parseSource(parserForExt(ext, parsers), file.content).rootNode, literals)
  const hosts = new Set<string>()
  for (const { text, node } of literals) {
    const literal = node.parent
    if (literal?.firstNamedChild?.id !== node.id) continue
    const host = hostIn(text, literal.namedChildCount === 1)
    if (host && isTenantHost(host) && !isFallback(node) && !isInsideJsxExternalLink(node)) hosts.add(host)
  }
  return [...hosts].sort()
}

export function recordProviderHosts(graph: NeatGraph, service: DiscoveredService, file: SourceFile): void {
  const id = fileId(service.pkg.name, toPosix(path.relative(service.dir, file.path)))
  if (!graph.hasNode(id)) return
  const { providerHosts: before, ...node } = graph.getNodeAttributes(id) as FileNode
  const hosts = providerHostsIn(file)
  if (hosts.length === 0 && !before) return
  graph.replaceNodeAttributes(id, { ...node, ...(hosts.length > 0 ? { providerHosts: hosts } : {}) })
}
