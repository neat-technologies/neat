import { promises as fs } from 'node:fs'
import path from 'node:path'
import { NodeType, type ServiceNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { readQaConfig } from './qa-config.js'

// Which services the start command names, so `routes` asks for theirs first (sandbox-qa.md section 5,
// neat#2546). It's a guess from text: a router package, a preload or a static folder looks the same, so
// nothing may be left out because of it.

const WORKSPACE_FLAGS: ReadonlySet<string> = new Set(['-w', '--workspace', '-F', '--filter', '--scope', 'workspace'])

/** The services the start command in `dir` names, by folder or by workspace flag, else the root's own. */
export async function startedServices(dir: string, graph: NeatGraph): Promise<ReadonlySet<string>> {
  const qa = await readQaConfig(dir)
  const script = await fs.readFile(path.join(dir, 'package.json'), 'utf8').then((t) => (JSON.parse(t) as { scripts?: Record<string, unknown> } | null)?.scripts?.['start']).catch(() => undefined)
  const start = (qa.ok ? qa.config.app?.start : undefined) ?? (typeof script === 'string' ? script : '')
  // The commands before the last one build or prepare. Only the folders they change into count.
  const commands = start.split(/&&|;|\n/).map((c) => c.trim()).filter((c) => c !== '')
  const words = [...commands.slice(0, -1).filter((c) => /^cd\s/.test(c)), commands.at(-1) ?? '']
    .flatMap((c) => c.split(/[\s'"=()]+/))
    .map((w) => w.replace(/^\.\//, '').replace(/\/$/, ''))
  const named = new Set<string>()
  const root = new Set<string>()
  graph.forEachNode((_id, a) => {
    if (a.type !== NodeType.ServiceNode) return
    const { name, repoPath } = a as ServiceNode
    const folder = (repoPath ?? '').split(path.sep).join('/')
    if (folder === '' || folder === '.') root.add(name)
    else if (words.some((w) => w === folder || w.startsWith(`${folder}/`))) named.add(name)
    if (words.some((w, i) => WORKSPACE_FLAGS.has(words[i - 1] ?? '') && w.replace(/^\.{3}|\.{3}$/g, '') === name)) named.add(name)
  })
  return named.size > 0 ? named : root
}
