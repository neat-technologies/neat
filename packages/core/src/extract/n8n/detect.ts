import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isTestPath, type DiscoveredService } from '../shared.js'
import { walkSourceFiles } from '../calls/shared.js'

// Where n8n workflow exports can live (ADR-293 decision 12). There is no manifest
// and no fixed filename, so every `.json` file is a candidate, found through the
// same walker the source producers use: `.gitignore`, `IGNORED_DIRS` and each
// service's `excludeDirs` (ADR-200) apply unchanged.

const JSON_EXTENSIONS: ReadonlySet<string> = new Set(['.json'])

// The largest export in the public template corpus is under 200 KB; 2 MB leaves
// room and keeps a stray data dump out of the parser.
export const MAX_WORKFLOW_BYTES = 2 * 1024 * 1024

export interface WorkflowCandidate {
  absPath: string
  // The nearest discovered service that contains the file, or null when none does
  // and the scan root owns it (ADR-293 decision 3).
  service: DiscoveredService | null
  // Path relative to the owner's directory (the service dir, or the scan root).
  relPath: string
}

/** Directories whose workflows are test material, by name, anywhere under the owner's directory. */
const FIXTURE_DIRS = new Set(['test', 'tests', 'fixtures', '__fixtures__'])

/**
 * Whether a workflow file is test material: a test path (`isTestPath`), or a file under a
 * `test`, `tests`, `fixtures` or `__fixtures__` directory. Read on the path relative to its
 * owner, so a scan rooted inside such a directory still reads what it holds.
 */
export function isWorkflowFixturePath(relPath: string): boolean {
  if (isTestPath(relPath)) return true
  const dirs = relPath.replace(/\\/g, '/').split('/').slice(0, -1)
  return dirs.some((d) => FIXTURE_DIRS.has(d.toLowerCase()))
}

export async function findWorkflowCandidates(
  services: DiscoveredService[],
  scanPath: string,
): Promise<WorkflowCandidate[]> {
  const out: WorkflowCandidate[] = []
  const seen = new Set<string>()
  const add = (absPath: string, service: DiscoveredService | null, base: string): void => {
    const key = path.resolve(absPath)
    if (seen.has(key)) return
    seen.add(key)
    const relPath = toPosix(path.relative(base, absPath))
    // A workflow under a test or fixture directory is something a test reads, not one the
    // repo runs (static-extraction.md): it would be judged, and fail, as if it were live.
    if (isWorkflowFixturePath(relPath)) return
    out.push({ absPath, service, relPath })
  }

  for (const service of services) {
    for (const file of await walkSourceFiles(
      service.dir,
      service.excludeDirs ?? [],
      JSON_EXTENSIONS,
    )) {
      add(file, service, service.dir)
    }
  }

  // The scan root owns what no discovered service contains. When a service sits
  // at the scan root itself, it already owns everything.
  const root = path.resolve(scanPath)
  if (!services.some((s) => path.resolve(s.dir) === root)) {
    const serviceDirs = services.map((s) => s.dir)
    for (const file of await walkSourceFiles(scanPath, serviceDirs, JSON_EXTENSIONS)) {
      add(file, null, scanPath)
    }
  }
  return out
}

export async function withinSizeCap(absPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(absPath)
    return stat.size <= MAX_WORKFLOW_BYTES
  } catch {
    return false
  }
}

function toPosix(p: string): string {
  return p.split('\\').join('/')
}
