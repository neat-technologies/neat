import path from 'node:path'

interface Kept {
  raw: string
  parse: unknown
  outcome: { ok: true; value: unknown } | { ok: false; error: unknown }
}

/**
 * Parses each lockfile once for one dependency pass. Every service of a workspace
 * resolves from the same root lockfile, and parsing it can cost more than the rest
 * of the extraction (#2497).
 *
 * Make one per pass and let it go with the pass: nothing here outlives it. A kept
 * file is used again only for the same path, the same content and the same parser.
 * What `read` returns is shared between services, so a caller must not change it.
 */
export class LockfileReader {
  private readonly kept = new Map<string, Kept>()

  read<T>(file: string, raw: string, parse: (raw: string) => T): T {
    let hit = this.kept.get(file)
    if (!hit || hit.raw !== raw || hit.parse !== parse) {
      // Only a lockfile above this one can still be shared with it, so the others are
      // let go. A repo with hundreds of separate lockfiles then never holds them all.
      for (const other of this.kept.keys()) {
        if (path.relative(path.dirname(other), path.dirname(file)).startsWith('..')) this.kept.delete(other)
      }
      let outcome: Kept['outcome']
      try {
        outcome = { ok: true, value: parse(raw) }
      } catch (error) {
        // Kept too, so a broken lockfile is reported for each service but parsed once.
        outcome = { ok: false, error }
      }
      hit = { raw, parse, outcome }
      this.kept.set(file, hit)
    }
    if (!hit.outcome.ok) throw hit.outcome.error
    return hit.outcome.value as T
  }
}
