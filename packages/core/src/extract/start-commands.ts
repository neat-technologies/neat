import { promises as fs } from 'node:fs'
import path from 'node:path'
import { toPosix } from './calls/shared.js'
import { recordExtractionError } from './errors.js'
import { exists, findComposeFile, readComposeServices, readJson, type ComposeService, type DiscoveredService } from './shared.js'

// The commands a repo says a service is started with, besides its own `start` script: `app.start` in
// NEAT's settings, a Procfile, a Dockerfile and a compose file (static-extraction.md, "Which services
// reach a table"). Read as text; nothing is run.

export interface StartCommand {
  command: string
  /** Where it runs, from the scanned directory. In a container, the image's working directory. */
  dir: string
  /** A path in an image says where the build put the file, so its first folders may not be the repo's. */
  container: boolean
  /** The repo says it for this service, not for the repo as a whole. */
  own: boolean
}

// Code somebody runs once by hand.
export const ONE_OFF = /(?:^|\/)(?:scripts?|bin|tools|seeds?|seeders?|migrations?|backfills?)\/|(?:^|\/)(?:seed|backfill|migrate)[^/]*$/i

const read = (file: string): Promise<string | null> => fs.readFile(file, 'utf8').catch(() => null)
const within = (dir: string): string => toPosix(dir) || '.'

/** `["node", "server.js"]` and a list read as the command line they are. */
const line = (command: string | readonly string[]): string => (typeof command === 'string' ? command.replace(/[[\]",]/g, ' ') : command.join(' '))

/** What the image's last stage runs, following a stage it is built from. */
function imageCommand(content: string): { command: string; workdir: string } | null {
  interface Stage { entrypoint?: string; cmd?: string; workdir: string }
  const stages = new Map<string, Stage>()
  let stage: Stage = { workdir: '/' }
  for (const raw of content.replace(/\\\r?\n/g, ' ').split('\n')) {
    const [, keyword = '', rest = ''] = /^\s*(\w+)\s+(.*)$/.exec(raw) ?? []
    switch (keyword.toUpperCase()) {
      case 'FROM': {
        const [base = '', as, name] = rest.split(/\s+/).filter((w) => !w.startsWith('--'))
        stage = { ...(stages.get(base.toLowerCase()) ?? { workdir: '/' }) }
        if (as?.toLowerCase() === 'as' && name) stages.set(name.toLowerCase(), stage)
        break
      }
      case 'WORKDIR':
        stage.workdir = path.posix.resolve(stage.workdir, rest.trim())
        break
      case 'ENTRYPOINT':
        stage.entrypoint = line(rest)
        stage.cmd = undefined
        break
      case 'CMD':
        stage.cmd = line(rest)
    }
  }
  const command = [stage.entrypoint, stage.cmd].filter(Boolean).join(' ')
  return command ? { command, workdir: stage.workdir } : null
}

async function appStart(dir: string): Promise<string | null> {
  for (const file of ['neat.json', path.join('.neat', 'qa.json')]) {
    if (!(await exists(path.join(dir, file)))) continue
    try {
      const settings = await readJson<{ app?: { start?: unknown } } | null>(path.join(dir, file))
      if (typeof settings?.app?.start === 'string') return settings.app.start
    } catch (err) {
      recordExtractionError('start command', path.join(dir, file), err)
    }
  }
  return null
}

/** The compose services built from this service's directory, or named after it when they name no directory. */
async function composeOf(service: DiscoveredService, root: string): Promise<Array<{ svc: ComposeService; dockerfile: string | null; named: boolean }>> {
  const file = await findComposeFile(root)
  let all: Record<string, ComposeService> | null = null
  try {
    if (file) all = await readComposeServices(file)
  } catch (err) {
    recordExtractionError('start command', file!, err)
  }
  return Object.entries(all ?? {}).flatMap(([name, svc]) => {
    const build = typeof svc.build === 'string' ? { context: svc.build } : svc.build
    const context = path.resolve(root, build?.context ?? '.')
    const dockerfile = build ? path.resolve(context, build.dockerfile ?? 'Dockerfile') : null
    const named = name === service.node.name || name === path.basename(service.dir)
    const built = build !== undefined && (context === service.dir || (dockerfile !== null && path.dirname(dockerfile) === service.dir))
    return built || named ? [{ svc, dockerfile, named }] : []
  })
}

export async function startCommands(service: DiscoveredService, scanPath: string | undefined): Promise<StartCommand[]> {
  const root = scanPath ?? service.dir
  const dirs = [...new Set([service.dir, root])]
  const out: StartCommand[] = []
  const dockerfiles = new Map(dirs.map((dir) => [path.join(dir, 'Dockerfile'), dir === service.dir]))
  for (const { svc, dockerfile, named } of await composeOf(service, root)) {
    if (dockerfile) dockerfiles.set(dockerfile, true)
    const command = [svc.entrypoint, svc.command].filter((c) => c !== undefined && c !== null).map((c) => line(c!)).join(' ')
    // A second compose service on the same image is often a migration or a seed.
    if (command && (named || !command.split(/\s+/).some((word) => ONE_OFF.test(word)))) out.push({ command, dir: within(path.relative(root, service.dir)), container: true, own: true })
  }
  for (const dir of dirs) {
    const at = within(path.relative(root, dir))
    const start = await appStart(dir)
    if (start) out.push({ command: start, dir: at, container: false, own: dir === service.dir })
    for (const entry of ((await read(path.join(dir, 'Procfile'))) ?? '').split('\n')) {
      // `release` runs once before a deploy; it is not the service.
      const [, name, command] = /^\s*([\w-]+)\s*:\s*(.+)$/.exec(entry) ?? []
      if (name && command && name !== 'release') out.push({ command, dir: at, container: false, own: dir === service.dir })
    }
  }
  for (const [file, own] of dockerfiles) {
    const image = imageCommand((await read(file)) ?? '')
    if (image) out.push({ command: image.command, dir: image.workdir, container: true, own })
  }
  return out
}
