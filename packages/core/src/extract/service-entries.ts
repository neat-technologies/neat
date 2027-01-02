import { resolveJsImport } from './imports.js'
import type { DiscoveredService, PackageJson } from './shared.js'

// The files a JavaScript service starts from when it runs (static-extraction.md, "Which services
// reach a table"). What they load is what production runs; a script nothing loads is not.

const FILE_TOKEN = /(?:^|[\s=])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[cm]?[jt]sx?)(?=\s|$)/g
const OTHER_SCRIPT = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g
const BUILT_DIR = /^(?:dist|build|lib|out)\//

// Files Next.js loads by their place, with no import naming them.
const NEXT_FILES =
  /^(?:src\/)?(?:app\/(?:.+\/)?(?:page|route|layout|template|default|loading|error|global-error|not-found|sitemap|robots|manifest|opengraph-image|twitter-image|icon|apple-icon)|pages\/.+|middleware|proxy|instrumentation)\.[cm]?[jt]sx?$/

// Code somebody runs once by hand. Left out only when nothing says where the service starts.
const ONE_OFF = /(?:^|\/)(?:scripts?|bin|tools|seeds?|seeders?|migrations?|backfills?)\/|(?:^|\/)(?:seed|backfill|migrate)[^/]*$/i

export interface ServiceEntries {
  files: string[]
  /** False when nothing says where the service starts, and `files` is all of it but one-off code. */
  known: boolean
}

/** `files` are the service's own, relative to it; `routeFiles` the ones that declare its routes. */
export async function serviceEntries(
  service: DiscoveredService,
  files: readonly string[],
  routeFiles: ReadonlySet<string>,
): Promise<ServiceEntries> {
  const { scripts = {}, main, dependencies = {} } = service.pkg as PackageJson & { scripts?: Record<string, unknown>; main?: unknown }
  const own = new Set(files)
  const found = new Set<string>()
  const addFile = async (token: string): Promise<void> => {
    const rel = token.replace(/^\.?\//, '')
    // A start command names the build's output; the source is where the build took it from.
    for (const candidate of [rel, rel.replace(BUILT_DIR, 'src/'), rel.replace(BUILT_DIR, '')]) {
      const file = await resolveJsImport(`./${candidate}`, service.dir, service.dir, null)
      if (file && own.has(file)) {
        found.add(file)
        return
      }
    }
  }

  const names = ['start']
  for (const name of names) {
    const command = typeof scripts[name] === 'string' ? scripts[name] : ''
    for (const m of command.matchAll(FILE_TOKEN)) await addFile(m[1]!)
    for (const m of command.matchAll(OTHER_SCRIPT)) if (m[1]! in scripts && !names.includes(m[1]!)) names.push(m[1]!)
  }
  if ('next' in dependencies) for (const file of files) if (NEXT_FILES.test(file)) found.add(file)
  if (found.size === 0 && typeof main === 'string') await addFile(main)
  if (found.size === 0) for (const file of files) if (routeFiles.has(file) && !ONE_OFF.test(file)) found.add(file)
  return found.size > 0 ? { files: [...found], known: true } : { files: files.filter((f) => !ONE_OFF.test(f)), known: false }
}
