// The OTel hook files of a project or one service, and which of them NEAT
// generated. Read by the wiring check (sdk-install.md, What counts as wired)
// and by `neat extend`, which splices registrations into one.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  FRAMEWORK_OTEL_INIT_HEADER,
  NEXT_INSTRUMENTATION_HEADER,
  OTEL_INIT_HEADER,
} from './templates.js'

// Directories the hook-file walk never descends into: dependency trees, VCS
// metadata, build output, and NEAT's own output dir. None can hold a user's
// instrumentation hook, and node_modules especially would make the walk crawl.
// Every dot-prefixed directory (`.git`, `.next`, `.turbo`, `.vercel`, …) is
// skipped too: a generated hook never lands in one.
const HOOK_WALK_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'neat-out'])

/**
 * Every OTel init hook under `root`: a file whose basename starts with
 * `instrumentation` or `otel-init` in any JS/TS module flavor (js/ts/cjs/mjs).
 * The orchestrator writes the hook adjacent to the resolved entry, commonly a
 * subdirectory like `src/otel-init.cjs`, and the Next branch writes
 * `instrumentation.node.{ts,js}` under `src/` for --src-dir layouts, so the
 * search walks the whole tree (#823). With `ownPackage`, a nested directory
 * with its own package.json is another service's and is left out. Paths are
 * relative to `root`, with forward slashes on every platform.
 */
export async function findHookFiles(root: string, opts: { ownPackage?: boolean } = {}): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    if (opts.ownPackage && dir !== root && entries.some((e) => e.isFile() && e.name === 'package.json')) return
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || HOOK_WALK_SKIP_DIRS.has(entry.name)) continue
        await walk(path.join(dir, entry.name))
      } else if (
        entry.isFile() &&
        (entry.name.startsWith('instrumentation') || entry.name.startsWith('otel-init')) &&
        /\.(ts|js|cjs|mjs)$/.test(entry.name)
      ) {
        found.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'))
      }
    }
  }
  await walk(root)
  return found.sort()
}

// A file --source-edit generated that starts the SDK itself. Its siblings that
// only import it (a Nuxt plugin, Next's instrumentation.ts) don't count.
export function startsGeneratedSdk(raw: string): boolean {
  return (
    [OTEL_INIT_HEADER, NEXT_INSTRUMENTATION_HEADER, FRAMEWORK_OTEL_INIT_HEADER].some((h) => raw.includes(h)) &&
    raw.includes('new NodeSDK(')
  )
}
