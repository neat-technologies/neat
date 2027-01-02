import path from 'node:path'
import { fileId } from '@neat.is/types'
import Parser from 'tree-sitter'
import { recordExtractionError } from './errors.js'
import { loadTsPathConfig, resolveAcrossPackages, resolveJsImport, type TsPathConfig } from './imports.js'
import { moduleNames, type ModuleNames } from './module-names.js'
import { isTestOrFixturePath, type DiscoveredService } from './shared.js'
import { loadSourceFiles, toPosix } from './calls/shared.js'
import { GRAMMAR_BY_EXT, parseSource } from './symbols.js'
import { buildWorkspaceIndex } from './workspace-imports.js'

// The JavaScript and TypeScript modules of every service, and where a name taken from one is
// declared, in its own package or another one of the workspace. Nothing is parsed until asked for.

export interface ModuleFile {
  service: DiscoveredService
  rel: string
  tsPaths: TsPathConfig | null
  path: string
  content: string
  /** Undefined until read, null when it can't be parsed. */
  names?: ModuleNames | null
  targets: Map<string, string | null>
}

export class Modules {
  private readonly parser = new Parser()
  private constructor(
    readonly files: ReadonlyMap<string, ModuleFile>,
    private readonly workspace: Awaited<ReturnType<typeof buildWorkspaceIndex>> | null,
    readonly scanPath: string | undefined,
  ) {}

  /** Keyed by file id. Test material is left out. */
  static async load(services: DiscoveredService[], scanPath: string | undefined): Promise<Modules> {
    const files = new Map<string, ModuleFile>()
    for (const service of services) {
      const tsPaths = await loadTsPathConfig(service.dir, scanPath)
      for (const f of await loadSourceFiles(service.dir, service.excludeDirs)) {
        const rel = toPosix(path.relative(service.dir, f.path))
        if (!(path.extname(f.path) in GRAMMAR_BY_EXT) || isTestOrFixturePath(rel)) continue
        files.set(fileId(service.pkg.name, rel), { service, rel, tsPaths, path: f.path, content: f.content, targets: new Map() })
      }
    }
    return new Modules(files, scanPath ? await buildWorkspaceIndex(services, scanPath) : null, scanPath)
  }

  /** The module an import specifier names, or null when it isn't one of these. */
  async resolve(file: ModuleFile, specifier: string): Promise<string | null> {
    const known = file.targets.get(specifier)
    if (known !== undefined) return known
    const own = await resolveJsImport(specifier, path.dirname(file.path), file.service.dir, file.tsPaths)
    const across = own || !this.workspace ? null : await resolveAcrossPackages(specifier, file.service, file.tsPaths, this.workspace)
    const id = own ? fileId(file.service.pkg.name, own) : across ? fileId(across.service, across.rel) : null
    const target = id !== null && this.files.has(id) ? id : null
    file.targets.set(specifier, target)
    return target
  }

  parse(file: ModuleFile): Parser.SyntaxNode {
    this.parser.setLanguage(GRAMMAR_BY_EXT[path.extname(file.path)]!)
    return parseSource(this.parser, file.content).rootNode
  }

  names(file: ModuleFile): ModuleNames | null {
    if (file.names !== undefined) return file.names
    try {
      file.names = moduleNames(this.parse(file))
    } catch (err) {
      recordExtractionError('module names', file.path, err)
      file.names = null
    }
    return file.names
  }

  /** The module and local name that declare what `local` means in a module, followed through imports and re-exports. */
  async declarationOf(id: string, local: string, seen = new Set<string>()): Promise<{ id: string; local: string } | null> {
    const file = this.files.get(id)
    const names = file && this.names(file)
    if (!file || !names) return null
    const imported = names.imports.get(local)
    if (!imported) return names.declarations.some((d) => d.names.includes(local)) ? { id, local } : null
    return this.exportOf(await this.resolve(file, imported.from), imported.name, seen)
  }

  private async exportOf(id: string | null, name: string, seen: Set<string>): Promise<{ id: string; local: string } | null> {
    const file = id !== null ? this.files.get(id) : undefined
    const names = file && this.names(file)
    if (!id || !names || name === '*' || seen.has(`${id} ${name}`)) return null
    seen.add(`${id} ${name}`)
    const to = names.exports.get(name)
    if (typeof to === 'string') return this.declarationOf(id, to, seen)
    if (to) return this.exportOf(await this.resolve(file, to.from), to.name, seen)
    for (const from of name === 'default' ? [] : names.stars) {
      const found = await this.exportOf(await this.resolve(file, from), name, seen)
      if (found) return found
    }
    return null
  }
}
