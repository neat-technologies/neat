/**
 * Which database driver modules a Python service's own code imports (ADR-322).
 *
 * The ORM-over-driver rule leaves a driver's instrumentation out only when the
 * app reaches the driver solely through SQLAlchemy. A service that imports the
 * driver itself (a migration script, a hand-written query) keeps it, so those
 * queries still have spans. Read statically: every `.py` file under the
 * service, skipping what extraction skips (ignored and virtualenv directories,
 * test and fixture material), in sorted order, so the answer is the same on
 * every run.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { IGNORED_DIRS, isPythonVenvDir, isTestOrFixturePath } from '../extract/shared.js'

const MAX_DEPTH = 8

// `import psycopg`, `import psycopg.pool as p`, `import os, psycopg2`,
// `from asyncpg import connect`, `from psycopg import sql`. Line-anchored, so a
// module name in a string or a comment doesn't count.
function importedModules(source: string, wanted: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>()
  source.split(/\r?\n/).forEach((line, i) => {
    const from = line.match(/^\s*from\s+([A-Za-z_][\w]*)(?:\.[\w.]*)?\s+import\b/)
    const imp = line.match(/^\s*import\s+(.+)$/)
    const names: string[] = []
    if (from) names.push(from[1]!)
    else if (imp) {
      for (const part of imp[1]!.split('#')[0]!.split(',')) {
        const m = part.trim().match(/^([A-Za-z_][\w]*)/)
        if (m) names.push(m[1]!)
      }
    }
    for (const n of names) if (wanted.has(n) && !out.has(n)) out.set(n, i + 1)
  })
  return out
}

// Module -> the first place the service imports it (`relative/path.py:line`).
export async function driverImports(serviceDir: string, modules: readonly string[]): Promise<Map<string, string>> {
  const wanted = new Set(modules)
  const found = new Map<string, string>()
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || found.size === wanted.size) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const full = path.join(dir, e.name)
      const rel = path.relative(serviceDir, full)
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue
        if (await isPythonVenvDir(full)) continue
        await walk(full, depth + 1)
      } else if (e.isFile() && e.name.endsWith('.py') && !isTestOrFixturePath(rel)) {
        const source = await fs.readFile(full, 'utf8').catch(() => '')
        for (const [mod, line] of importedModules(source, wanted)) {
          if (!found.has(mod)) found.set(mod, `${rel.split(path.sep).join('/')}:${line}`)
        }
      }
    }
  }
  await walk(serviceDir, 0)
  return found
}
