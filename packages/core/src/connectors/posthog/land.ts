// Where an exception lands (connectors.md §10): the file its deepest in-app stack frame names, when exactly one
// FileNode in the graph ends with that path; that file's service is the exception's service. Read once per poll
// so the incident's `service` and the node it lands on agree.

import { NodeType, parseFileId } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import type { PosthogException, PosthogFrame } from './types.js'

/** A frame's path with any URL scheme, bundler prefix and leading `./`, `~/` or `/` taken off. */
export function framePath(filename: string): string {
  return filename
    .replace(/^[a-z][a-z0-9+.-]*:\/\/\/?/i, '')
    .replace(/^(\.\/|~\/|\/)+/, '')
    .replace(/\\/g, '/')
}

/** Every FileNode id by its service-relative path's segments, for a suffix match. */
export function fileIndex(graph: NeatGraph): Map<string, string[]> {
  const byBase = new Map<string, string[]>()
  graph.forEachNode((id, attrs) => {
    if ((attrs as { type?: string }).type !== NodeType.FileNode) return
    const parsed = parseFileId(id)
    if (!parsed) return
    const base = parsed.relPath.split('/').pop()!
    const list = byBase.get(base) ?? []
    list.push(id)
    byBase.set(base, list)
  })
  return byBase
}

/** The one FileNode whose relative path the frame path ends with, or null for none or several. */
export function fileForFrame(index: Map<string, string[]>, frame: PosthogFrame): string | null {
  if (typeof frame.filename !== 'string' || !frame.filename) return null
  const path = framePath(frame.filename)
  const base = path.split('/').pop()
  if (!base) return null
  const hits = (index.get(base) ?? []).filter((id) => {
    const rel = parseFileId(id)!.relPath
    return path === rel || path.endsWith(`/${rel}`)
  })
  return hits.length === 1 ? hits[0]! : null
}

/** The deepest in-app frame that names a file in the graph. Frames run oldest first, so the throw site is last. */
export function landException(index: Map<string, string[]>, ex: PosthogException): { fileId: string; service: string; frame: PosthogFrame } | null {
  for (const entry of ex.exceptionList) {
    const frames = entry.stacktrace?.frames ?? []
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i]!
      if (frame.in_app === false) continue
      const fileId = fileForFrame(index, frame)
      if (fileId) return { fileId, service: parseFileId(fileId)!.service, frame }
    }
  }
  return null
}
