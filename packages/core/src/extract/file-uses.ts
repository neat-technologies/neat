import { promises as fs } from 'node:fs'
import path from 'node:path'
import Parser from 'tree-sitter'
import { fileId, parseFileId } from '@neat.is/types'
import { loadTsPathConfig, resolveAcrossPackages, resolveJsImport, type TsPathConfig } from './imports.js'
import { moduleNames, type ModuleNames } from './module-names.js'
import { discoverServices } from './services.js'
import type { DiscoveredService } from './shared.js'
import { GRAMMAR_BY_EXT, parseSource } from './symbols.js'
import { buildWorkspaceIndex } from './workspace-imports.js'

// Which files a file's code leads to (sandbox-qa.md section 5, ADR-348). Importing a name leads to the file that
// declares it, and from there to everything that file takes. A file that only passes names on leads nowhere else, so
// a package's `export *` index doesn't connect its users to the whole package.

interface Module {
  service: DiscoveredService
  dir: string
  names: ModuleNames
}

/** Whether NEAT can read the names a file takes and gives. */
export const readsNames = (file: string): boolean => path.extname(file) in GRAMMAR_BY_EXT

/** The files of `dir` that code in `entries` leads to. The way stops at a file in `closed` that isn't an entry. */
export async function filesUsedBy(dir: string, entries: Iterable<string>, closed: ReadonlySet<string>): Promise<Set<string>> {
  const services = new Map((await discoverServices(dir)).map((s) => [s.pkg.name, s]))
  const workspace = await buildWorkspaceIndex([...services.values()], dir)
  const parser = new Parser()
  const paths = new Map<DiscoveredService, TsPathConfig | null>()
  const modules = new Map<string, Module | null>()

  const read = async (id: string): Promise<Module | null> => {
    const known = modules.get(id)
    if (known !== undefined) return known
    let found: Module | null = null
    const at = parseFileId(id)
    const service = at ? services.get(at.service) : undefined
    const grammar = at ? GRAMMAR_BY_EXT[path.extname(at.relPath)] : undefined
    if (at && service && grammar) {
      try {
        const file = path.join(service.dir, at.relPath)
        parser.setLanguage(grammar)
        found = { service, dir: path.dirname(file), names: moduleNames(parseSource(parser, await fs.readFile(file, 'utf8')).rootNode) }
      } catch {
        // A file that can't be read leads nowhere, which never makes a pass.
      }
    }
    modules.set(id, found)
    return found
  }
  const resolve = async ({ service, dir: from }: Module, specifier: string): Promise<string | null> => {
    if (!paths.has(service)) paths.set(service, await loadTsPathConfig(service.dir, dir))
    const own = await resolveJsImport(specifier, from, service.dir, paths.get(service)!)
    if (own) return fileId(service.pkg.name, own)
    const across = await resolveAcrossPackages(specifier, service, paths.get(service)!, workspace)
    return across && fileId(across.service, across.rel)
  }

  const used = new Set<string>()
  const asked = new Set<string>()
  const pending: Array<[file: string, name: string]> = []

  /** What a file's own code takes: each name it imports, and each module it loads only for its effect. */
  const takes = async (m: Module): Promise<void> => {
    const { imports, loads, exports, stars, declarations } = m.names
    const passed = new Set([...stars, ...[...exports.values()].flatMap((to) => (typeof to === 'string' ? [] : [to.from]))])
    const named = new Set([...imports.values()].map((i) => i.from))
    const handedOn = new Set(exports.values())
    for (const [local, { from, name }] of imports) {
      // Imported only to be exported again: whoever takes that name is led there, not this file.
      if (handedOn.has(local) && !declarations.some((d) => d.uses.some((u) => u === local || u.startsWith(`${local}.`)))) continue
      const target = await resolve(m, from)
      if (!target) continue
      // Of a whole module, only the members its code mentions, unless it also hands the whole of it on.
      const uses = name === '*' ? declarations.flatMap((d) => d.uses.filter((u) => u === local || u.startsWith(`${local}.`))) : []
      const members = uses.length > 0 && !uses.includes(local) ? uses.map((u) => u.slice(local.length + 1)) : [name]
      for (const member of members) pending.push([target, member])
    }
    for (const from of loads) {
      if (named.has(from) || passed.has(from)) continue
      const target = await resolve(m, from)
      if (target) pending.push([target, ''])
    }
  }
  const gives = async (id: string, name: string, seen = new Set<string>()): Promise<boolean> => {
    const m = await read(id)
    if (!m || seen.has(id)) return false
    seen.add(id)
    if (m.names.exports.has(name)) return true
    for (const from of m.names.stars) {
      const target = await resolve(m, from)
      if (target && (await gives(target, name, seen))) return true
    }
    return false
  }

  const start = new Set(entries)
  const enter = async (id: string, m: Module | null): Promise<void> => {
    if (used.has(id)) return
    used.add(id)
    if (m) await takes(m)
  }
  for (const id of start) await enter(id, await read(id))
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [id, name] = next
    if (asked.has(`${id} ${name}`) || (closed.has(id) && !start.has(id))) continue
    asked.add(`${id} ${name}`)
    const m = await read(id)
    const to = m?.names.exports.get(name)
    // The name is only passed on: from another module, or from one this file imports it from.
    const on = typeof to === 'string' ? m!.names.imports.get(to) : to
    if (m && on) {
      const target = await resolve(m, on.from)
      if (target) pending.push([target, on.name])
      continue
    }
    if (m && name !== '' && name !== '*' && to === undefined) {
      let through = false
      for (const from of m.names.stars) {
        const target = await resolve(m, from)
        if (target && (await gives(target, name))) {
          pending.push([target, name])
          through = true
        }
      }
      if (through) continue
    }
    if (m && name === '*') {
      for (const from of m.names.stars) {
        const target = await resolve(m, from)
        if (target) pending.push([target, '*'])
      }
      for (const given of m.names.exports.values()) {
        const target = typeof given === 'string' ? null : await resolve(m, given.from)
        if (target) pending.push([target, (given as { name: string }).name])
      }
    }
    await enter(id, m)
  }
  return used
}
