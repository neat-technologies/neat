import path from 'node:path'
import { toPosix } from './calls/shared.js'
import { resolveJsImport } from './imports.js'
import type { DiscoveredService, PackageJson } from './shared.js'
import { ONE_OFF, startCommands, type StartCommand } from './start-commands.js'

// The files a JavaScript service starts from when it runs (static-extraction.md, "Which services
// reach a table"). What they load is what production runs; a script nothing loads is not.

const FILE_TOKEN = /(?:^|[\s=])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[cm]?[jt]sx?)(?=\s|$)/g
const PACKAGE_SCRIPT = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g
const BUILT_DIR = /^(?:dist|build|lib|out)\//

// Files Next.js loads by their place, with no import naming them.
const NEXT_FILES =
  /^(?:src\/)?(?:app\/(?:.+\/)?(?:page|route|layout|template|default|loading|error|global-error|not-found|sitemap|robots|manifest|opengraph-image|twitter-image|icon|apple-icon)|pages\/.+|middleware|proxy|instrumentation)\.[cm]?[jt]sx?$/

export interface ServiceEntries {
  files: string[]
  /** False when nothing says where the service starts, and `files` is all of it but one-off code. */
  known: boolean
}

/** `files` are the service's own, relative to it; `routeFiles` the ones that declare its routes. */
export async function serviceEntries(
  service: DiscoveredService,
  scanPath: string | undefined,
  files: readonly string[],
  routeFiles: ReadonlySet<string>,
): Promise<ServiceEntries> {
  const { scripts = {}, main, dependencies = {} } = service.pkg as PackageJson & { scripts?: Record<string, unknown>; main?: unknown }
  const own = new Set(files)
  const found = new Set<string>()
  const addFile = async (rel: string): Promise<boolean> => {
    // A start command names the build's output; the source is where the build took it from.
    for (const candidate of [rel, rel.replace(BUILT_DIR, 'src/'), rel.replace(BUILT_DIR, '')]) {
      const file = await resolveJsImport(`./${candidate}`, service.dir, service.dir, null)
      if (file && own.has(file)) {
        found.add(file)
        return true
      }
    }
    return false
  }

  const home = toPosix(path.relative(scanPath ?? service.dir, service.dir))
  const inService = (file: string): string | null => (home === '' ? file : file.startsWith(`${home}/`) ? file.slice(home.length + 1) : null)
  const start: StartCommand = { command: 'npm start', dir: home || '.', container: false, own: true }
  const commands = [start, ...(await startCommands(service, scanPath))]
  const names = new Set<string>()
  for (const at of commands) {
    let cwd = at.dir
    for (const step of at.command.replace(/["']/g, ' ').split(/&&|\|\||[;|]/)) {
      const cd = /^\s*cd\s+(\S+)/.exec(step)?.[1]
      if (cd) cwd = path.posix.join(cwd, cd)
      for (const m of cd ? [] : step.matchAll(FILE_TOKEN)) {
        const file = at.container ? path.posix.resolve('/', cwd, m[1]!) : path.posix.join(cwd, m[1]!)
        // In an image the repo's folders sit somewhere below its root: the longest path that is a file here is the one.
        const parts = file.split('/').filter(Boolean)
        for (const tail of at.container ? parts.map((_p, i) => parts.slice(i).join('/')) : [file]) {
          const rel = inService(tail)
          if ((rel !== null && (await addFile(rel))) || (at.container && at.own && (await addFile(tail)))) break
        }
      }
      if (!at.own && cwd !== (home || '.') && !cwd.endsWith(`/${home}`)) continue
      for (const m of step.matchAll(PACKAGE_SCRIPT)) {
        const command = scripts[m[1]!]
        if (typeof command !== 'string' || names.has(m[1]!)) continue
        names.add(m[1]!)
        commands.push({ ...start, command })
      }
    }
  }
  if ('next' in dependencies) for (const file of files) if (NEXT_FILES.test(file)) found.add(file)
  if (found.size === 0 && typeof main === 'string') await addFile(main)
  if (found.size === 0) for (const file of files) if (routeFiles.has(file) && !ONE_OFF.test(file)) found.add(file)
  return found.size > 0 ? { files: [...found], known: true } : { files: files.filter((f) => !ONE_OFF.test(f)), known: false }
}
