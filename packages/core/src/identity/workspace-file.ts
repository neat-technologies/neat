// Which workspace package's file a runtime path names (#2647, file-awareness.md §4). One rule for ingest, which lands
// a span on that file, and for the snapshot migration, which moves the history an older NEAT kept under another id.

import { fileId } from '@neat.is/types'

export interface WorkspacePackage {
  name: string
  repoPath: string
}

/** A service's folder in the repository as a path can be matched against it, or undefined for the root or none. */
export function packageRoot(repoPath: string | undefined): string | undefined {
  const root = (repoPath ?? '').split('\\').join('/').replace(/^\/+|\/+$/g, '')
  return root && root !== '.' ? root : undefined
}

/**
 * The static file of another package that `relPath` names. `relPath` was made relative to the service that ran it, so a
 * file outside that service's folder keeps its absolute form (`Users/me/repo/packages/b/src/x.ts`, or
 * `app/packages/b/src/x.ts` in an image rooted at /app). A package whose folder appears in it as whole segments owns
 * it if it has a static file at the tail. The longest folder wins (packages/b/sub over packages/b); a tie, or no
 * static file, matches nothing: never a guess.
 */
export function workspaceFile(
  relPath: string,
  // Every other service with a folder of its own (packageRoot).
  others: Iterable<WorkspacePackage>,
  isStaticFile: (fileNodeId: string) => boolean,
  // Where the repo root sits in the running service's own paths, when that is known.
  deployedRepoRoot?: string,
): { service: string; path: string; fileNodeId: string } | undefined {
  const p = `/${relPath.split('\\').join('/').replace(/^\/+/, '')}`
  let best: { service: string; path: string; fileNodeId: string; rootLen: number } | undefined
  let tie = false
  for (const { name, repoPath: root } of others) {
    const idx = p.lastIndexOf(`/${root}/`)
    if (idx === -1) continue
    const tail = p.slice(idx + root.length + 2)
    if (!tail) continue
    // A published package is never a workspace file, whatever its folder is called.
    if (p.slice(0, idx + 1).includes('/node_modules/') || tail.includes('node_modules/')) continue
    // Anchor on the deployed repo root when known; without it, a one-segment folder (`utils`, `app`) is too easy to
    // find by accident, so it is refused.
    if (deployedRepoRoot !== undefined ? p.slice(0, idx) !== deployedRepoRoot : !root.includes('/')) continue
    const fileNodeId = fileId(name, tail)
    if (!isStaticFile(fileNodeId)) continue
    if (!best || root.length > best.rootLen) {
      best = { service: name, path: tail, fileNodeId, rootLen: root.length }
      tie = false
    } else if (root.length === best.rootLen) tie = true
  }
  if (!best || tie) return undefined
  const { rootLen: _r, ...hit } = best
  return hit
}
