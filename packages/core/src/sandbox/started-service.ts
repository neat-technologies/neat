import { promises as fs } from 'node:fs'
import path from 'node:path'
import { NodeType, type RouteNode, type ServiceNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { readQaConfig } from './qa-config.js'

// Which service the sandbox's one app is, so `routes` doesn't ask it for another service's routes
// (sandbox-qa.md section 5, neat#2546).

const WORKSPACE_FLAGS: ReadonlySet<string> = new Set(['-w', '--workspace', '-F', '--filter', '--scope', 'workspace'])
// A command that hands over to another one: what it starts isn't in its own text.
const RUNNER = /(?:^|[\s/])(?:turbo|nx|lerna|rush|concurrently|npm-run-all2?|run-[ps]|wsrun|npm|pnpm|yarn|bun|make|just|foreman|overmind|docker|sh|bash)(?=\s|$)/
const isRoot = (repoPath: string): boolean => repoPath === '' || repoPath === '.'

/**
 * The services a start command names: by folder, or by name after a workspace flag. Only its last command
 * counts, since the ones before it build or prepare, and the folders those change into.
 */
function namedServices(start: string, services: ReadonlyArray<{ name: string; repoPath: string }>): Set<string> {
  const commands = start.split(/&&|;|\n/).map((c) => c.trim()).filter((c) => c !== '')
  const words = [...commands.slice(0, -1).filter((c) => /^cd\s/.test(c)), commands.at(-1) ?? '']
    .flatMap((c) => c.split(/[\s'"=()]+/))
    .map((w) => w.replace(/^\.\//, '').replace(/\/$/, ''))
  const out = new Set<string>()
  for (const { name, repoPath } of services) {
    const folder = !isRoot(repoPath) && words.some((w) => w === repoPath || w.startsWith(`${repoPath}/`))
    if (folder || words.some((w, i) => WORKSPACE_FLAGS.has(words[i - 1] ?? '') && w.replace(/^\.{3}|\.{3}$/g, '') === name)) out.add(name)
  }
  return out
}

/** The services the app started from `dir` is, or null when NEAT can't tell. */
export async function startedServices(dir: string, graph: NeatGraph): Promise<ReadonlySet<string> | null> {
  const services: Array<{ name: string; repoPath: string }> = []
  const withRoutes = new Set<string>()
  graph.forEachNode((_id, a) => {
    if (a.type === NodeType.ServiceNode) services.push({ name: (a as ServiceNode).name, repoPath: ((a as ServiceNode).repoPath ?? '').split(path.sep).join('/') })
    if (a.type === NodeType.RouteNode) withRoutes.add((a as RouteNode).service)
  })
  const qa = await readQaConfig(dir)
  const scripts = await fs.readFile(path.join(dir, 'package.json'), 'utf8').then((t) => (JSON.parse(t) as { scripts?: Record<string, unknown> }).scripts, () => undefined).catch(() => undefined)
  const start = (qa.ok ? qa.config.app?.start : undefined) ?? (typeof scripts?.['start'] === 'string' ? scripts['start'] : '')
  const named = namedServices(start, services)
  if (named.size > 0) return named
  if (RUNNER.test(start.split(/&&|;|\n/).at(-1)!)) return null
  const root = services.find((s) => isRoot(s.repoPath))
  return root && withRoutes.has(root.name) ? new Set([root.name]) : null
}

/** The service in the folder a compose service is built from, or null when there is none. */
export function serviceInFolder(graph: NeatGraph, context: string): ReadonlySet<string> | null {
  const folder = path.posix.normalize(context).replace(/\/$/, '')
  let found: string | null = null
  graph.forEachNode((_id, a) => {
    if (a.type !== NodeType.ServiceNode) return
    const at = ((a as ServiceNode).repoPath ?? '').split(path.sep).join('/')
    if (at === folder || (isRoot(at) && isRoot(folder))) found = (a as ServiceNode).name
  })
  return found === null ? null : new Set([found])
}
