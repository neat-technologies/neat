import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import type { DependencyNode, GraphEdge, GraphNode, ServiceNode, UnknownVersion } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  confidenceForExtracted,
  dependencyId,
  isDependencyNodeId,
  isDependencySymbolId,
  serviceId,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { exists, makeEdgeId, readJson, type DiscoveredService } from '../shared.js'
import { ownerFor } from '../n8n/index.js'
import { isN8nVersionFile, n8nVersions } from '../n8n/versions.js'
import { recordExtractionError } from '../errors.js'
import { resolveGoMod } from './go-mod.js'
import { parseNpmLock, resolveNpmLock, type ServiceManifest } from './npm-lock.js'
import { parsePnpmLock, resolvePnpmLock, type PnpmSettings } from './pnpm-lock.js'
import { parseYarnLock, resolveYarnLock, type YarnSettings } from './yarn-lock.js'
import { LockfileReader } from './lockfile-reader.js'
import {
  declaredInPyproject,
  declaredInRequirements,
  includedRequirements,
  resolvePoetryLock,
  resolveRequirementsPins,
  resolveUvLock,
  type PoetryProject,
} from './python-lock.js'
import { purlFor, type ResolvedDependency, type ServiceInventory } from './resolved.js'
import { declared } from '../declare.js'
import { parseYaml } from '../../safe-parse.js'
import { buildWorkspaceIndex, realInside, type WorkspaceIndex } from '../workspace-imports.js'
import { treeFilesLeftOut } from '../../copy-links.js'
import { BY_ADDRESS, PAST_LIMIT, declarationsOf, isDependencyFile, type Declaration, type DeclaredPackage, type LockAnswer, type PackageCoverage, unreadMark } from './coverage.js'

// Dependency inventory (ADR-274, docs/contracts/dependency-inventory.md). Reads
// each service's lockfile and mints one DependencyNode per resolved package
// version, plus a `service ──DEPENDS_ON──▶ dep` edge carrying the per-service
// facts. The producer owns those edges: each pass replaces a service's set, and
// a version no service depends on any more is dropped.

const EXACT_SEMVER = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

async function readText(p: string): Promise<string | null> {
  try {
    return (await fs.readFile(p, 'utf8')).replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

// The JS lockfiles NEAT reads, in the order it prefers them when one directory
// holds more than one.
const JS_LOCKFILES = ['npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'] as const
type JsLockfile = (typeof JS_LOCKFILES)[number]

type JsLock = { path: string; kind: JsLockfile }

// The JS lockfiles in one directory. `packageManager` beside them says which one is installed from.
async function jsLocksIn(dir: string): Promise<JsLock[]> {
  const here: JsLock[] = []
  for (const kind of JS_LOCKFILES) {
    const candidate = path.join(dir, kind)
    if (await exists(candidate)) here.push({ path: candidate, kind })
  }
  if (here.length < 2) return here
  const { packageManager } = (await readJson<{ packageManager?: unknown } | null>(path.join(dir, 'package.json')).catch(() => null)) ?? {}
  const named = LOCKFILES_OF[/^[a-z]+/.exec(typeof packageManager === 'string' ? packageManager : '')?.[0] ?? '']
  const chosen = here.filter((l) => named?.includes(l.kind))
  return chosen.length > 0 ? chosen : here
}

// The JS lockfiles of the nearest directory that has one, at or above the service directory and
// without leaving the scan root.
async function nearestJsLocks(serviceDir: string, scanPath: string): Promise<JsLock[]> {
  const root = path.resolve(scanPath)
  let dir = path.resolve(serviceDir)
  for (;;) {
    const here = await jsLocksIn(dir)
    if (here.length > 0) return here
    if (dir === root || !dir.startsWith(root)) return []
    const up = path.dirname(dir)
    if (up === dir) return []
    dir = up
  }
}

const LOCKFILES_OF: Record<string, readonly JsLockfile[] | undefined> = {
  npm: ['npm-shrinkwrap.json', 'package-lock.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
}

// The workspace index names a pnpm-workspace.yaml that can't be read, so nothing is said of it here.
// Every value is text, as it is to Yarn and pnpm 12: `1.10` is a range, not a number.
// Without a .yarnrc.yml that can be read, a `catalog:` range resolves to nothing.
async function settingsIn<T>(file: string): Promise<T | null> {
  const raw = await readText(file)
  try {
    return raw === null ? null : ((parseYaml(raw, { schema: 'failsafe' }) ?? null) as T | null)
  } catch {
    return null
  }
}

function exactPins(deps: Record<string, string> | undefined, ecosystem: ResolvedDependency['ecosystem']): ResolvedDependency[] {
  return Object.entries(deps ?? {})
    .filter(([, v]) => EXACT_SEMVER.test(v.trim()))
    .map(([name, v]) => ({
      ecosystem,
      name,
      version: v.trim().replace(/^v/, ''),
      scope: 'direct' as const,
      dev: false,
      introducedBy: [],
    }))
}

/** What the service inventories need of the pass: the shared lockfiles, and which package belongs to which workspace. */
interface PassReads {
  scanPath: string
  locks: LockfileReader
  workspace: () => Promise<WorkspaceIndex | null>
  coverage: PackageCoverage[]
}

const relativeTo = (scanPath: string, file: string): string => path.relative(scanPath, file).split(path.sep).join('/')

/** Whether the lockfile in `lockDir` is the service's: it sits beside it, or a workspace declared there lists it. */
async function governs(lockDir: string, svcDir: string, reads: PassReads): Promise<boolean> {
  return path.resolve(lockDir) === path.resolve(svcDir) || (await workspaceRoot(svcDir, reads)) === path.resolve(lockDir)
}

// The root of the workspace that lists the service, when it isn't the service's own directory. The index holds real
// paths; this is the folder above the service that is that root, written the way the service's own path is.
async function workspaceRoot(svcDir: string, reads: PassReads): Promise<string | null> {
  const real = (dir: string): Promise<string> => fs.realpath(dir).catch(() => dir)
  const root = (await reads.workspace())?.rootOf.get(await real(path.resolve(svcDir)))
  if (root === undefined) return null
  for (let dir = path.resolve(svcDir); path.dirname(dir) !== dir; ) {
    dir = path.dirname(dir)
    if ((await real(dir)) === root) return dir
  }
  return null
}

async function npmInventory(svc: DiscoveredService, reads: PassReads): Promise<ServiceInventory | null> {
  const { scanPath, locks } = reads
  // The npm manifest always comes from package.json on disk, never from
  // `svc.pkg`: for a Go- or Python-primary service `svc.pkg` carries that other
  // ecosystem's modules (discoverGoService fills `pkg.dependencies` with Go
  // modules), so feeding it to the npm resolver would mint Go modules as npm
  // nodes. No package.json in the service directory means npm contributes
  // nothing.
  const pkgPath = path.join(svc.dir, 'package.json')
  let manifest: ServiceManifest
  try {
    manifest = await readJson<ServiceManifest>(pkgPath)
  } catch {
    return null
  }
  const index = await reads.workspace()
  const nearest = await nearestJsLocks(svc.dir, scanPath)
  // A workspace installs its members from the lockfile at its root. One inside a member counts only when
  // the root has none, or has one without that member.
  const home = await workspaceRoot(svc.dir, reads)
  const shared = home === null ? [] : await jsLocksIn(home)
  const inside = nearest[0] !== undefined && path.dirname(nearest[0].path) === path.resolve(svc.dir)
  const groups = shared.length === 0 ? [nearest] : inside ? [shared, nearest] : [shared]
  let candidates = groups[0]!
  const asked = declarationsOf(manifest, index?.byName ?? new Map())
  const cover = (lockfile: string | null, unread: string | null, answer: LockAnswer): void => {
    if (asked.length === 0) return
    reads.coverage.push({
      service: svc.node.id, ecosystem: 'npm', manifest: relativeTo(scanPath, pkgPath),
      lockfile: lockfile === null ? null : relativeTo(scanPath, lockfile), unread, beside: candidates.map((l) => relativeTo(scanPath, l.path)), ...answer,
    })
  }
  let unread: string | null = null
  // The first that resolves everything declared, else the first that can be read: one of two lockfiles
  // in a directory is often left over from another package manager.
  let read: { inv: ServiceInventory; lockfile: string | null } | null = null
  for (const group of groups) {
    if (read || unread !== null) break
    candidates = group
    for (const lock of group) {
      const raw = await readText(lock.path)
      if (raw === null) {
        if (lock === group[0]) unread = unreadMark(null)
        recordExtractionError('dependencies', path.relative(scanPath, lock.path), new Error('the lockfile could not be read'))
      } else {
        try {
          const serviceKey = path.relative(path.dirname(lock.path), svc.dir).split(path.sep).join('/')
          const root = serviceKey === '' ? manifest : await readJson<unknown>(path.join(path.dirname(lock.path), 'package.json')).catch(() => null)
          const ask = { declared: asked, root }
          const settings = lock.kind === 'pnpm-lock.yaml' ? await settingsIn<PnpmSettings>(path.join(path.dirname(lock.path), 'pnpm-workspace.yaml')) : undefined
          const inv =
            lock.kind === 'package-lock.json' || lock.kind === 'npm-shrinkwrap.json'
              ? resolveNpmLock(locks.read(lock.path, raw, parseNpmLock), lock.path, serviceKey, manifest, ask)
              : lock.kind === 'pnpm-lock.yaml'
                ? resolvePnpmLock(locks.read(lock.path, raw, parsePnpmLock), lock.path, serviceKey, { ...ask, ...(settings ? { settings } : {}) })
                : resolveYarnLock(locks.read(lock.path, raw, parseYarnLock), lock.path, manifest, { ownsLockfile: serviceKey === '' }, { ...ask, workspace: `${(manifest as { name?: string }).name}@workspace:${serviceKey || '.'}`, settings: lock.kind === 'yarn.lock' ? await settingsIn<YarnSettings>(path.join(path.dirname(lock.path), '.yarnrc.yml')) : null })
          if (inv) {
            // yarn v1 names no workspace, so a package outside it is told by where it sits.
            const its = lock.kind !== 'yarn.lock' || (await governs(path.dirname(lock.path), svc.dir, reads))
            const whole = inv.answer!.declared.every((d) => d.found)
            if (whole || !read) read = { inv, lockfile: its ? lock.path : null }
            if (whole) break
          }
        } catch (err) {
          if (lock === group[0]) unread = unreadMark(raw)
          recordExtractionError('dependencies', path.relative(scanPath, lock.path), err)
        }
      }
    }
  }
  const first = candidates[0] ?? null
  if (read && (unread === null || read.inv.answer!.declared.every((d) => d.found))) {
    cover(read.lockfile, null, read.inv.answer!)
    return read.inv
  }
  // With no lockfile, exact pins are all that resolve. A manifest that declares no
  // dependencies at all has nothing to inventory and returns null, so a Go or
  // Python service that merely ships a package.json is not marked partial on its
  // account. A manifest that declares dependencies it could not resolve stays
  // partial, so a surface never reads an incomplete inventory as complete.
  const declared = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies }
  if (Object.keys(declared).length === 0) return null
  const pins = exactPins(manifest.dependencies, 'npm')
  const its = first !== null && (unread !== null || (await governs(path.dirname(first.path), svc.dir, reads)))
  const pinned = new Set(pins.map((p) => p.name))
  cover(its ? first!.path : null, unread, { declared: asked.map(({ name, range }) => ({ name, range, found: !its && pinned.has(name) })), missing: [] })
  return { source: pkgPath, resolution: 'partial', dependencies: pins }
}

const MAX_REQUIREMENTS_FILES = 100

/** A requirements.txt and the files it includes, one inventory each, so a pin's manifest is the file it is in. */
async function requirementsInventories(
  first: string,
  reads: PassReads,
  cover: (manifest: string, lockfile: string | null, unread: string | null, answer: LockAnswer, included?: true) => void,
  hasLockfile: boolean,
): Promise<ServiceInventory[]> {
  const { scanPath } = reads
  const root = await fs.realpath(scanPath).catch(() => path.resolve(scanPath))
  const leftOut = treeFilesLeftOut(scanPath)
  const out: ServiceInventory[] = []
  const queue = [first]
  const seen = new Set(queue)
  const nothing = { declared: [], missing: [] }
  const past = createHash('sha256')
  for (const [i, file] of queue.entries()) {
    const rel = relativeTo(scanPath, file)
    const raw = (await realInside(file, root)) ? await readText(file) : null
    const included = file === first ? undefined : (true as const)
    // Past the limit a file is only compared with base's, one answer for all of them.
    const read = i < MAX_REQUIREMENTS_FILES
    if (!read) past.update(`${rel} ${unreadMark(raw)}\n`)
    // pip also reads UTF-16, and this doesn't.
    if (raw === null || raw.includes('\0')) {
      if (!read) continue
      recordExtractionError('dependencies', path.relative(scanPath, file), new Error(raw === null ? 'the requirements file could not be read' : 'not UTF-8 text'))
      cover(file, file, raw === null ? (leftOut.get(rel) ?? unreadMark(null)) : unreadMark(raw), nothing, included)
      continue
    }
    if (read) {
      if (!hasLockfile) cover(file, null, null, { declared: declaredInRequirements(raw), missing: [] }, included)
      out.push(resolveRequirementsPins(raw, file))
    }
    const addresses: string[] = []
    for (const name of includedRequirements(raw)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) {
        addresses.push(name)
        continue
      }
      const next = path.resolve(path.dirname(file), name)
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(next)
    }
    // An address can hold a password, so it is compared and never shown.
    if (addresses.length > 0 && read) {
      const at = path.join(scanPath, `${rel}${BY_ADDRESS}`)
      cover(at, at, unreadMark(addresses.sort().join('\n')), nothing, true)
    }
  }
  if (queue.length > MAX_REQUIREMENTS_FILES) {
    recordExtractionError('dependencies', path.relative(scanPath, queue[MAX_REQUIREMENTS_FILES]!), new Error(`only the first ${MAX_REQUIREMENTS_FILES} of ${queue.length} requirements files were read`))
    const at = path.join(scanPath, `${relativeTo(scanPath, first)}${PAST_LIMIT}`)
    cover(at, at, past.digest('hex'), nothing, true)
  }
  return out
}

// The nearest uv.lock at or above the service directory, inside the scan root: a uv workspace keeps one at its root.
async function nearestUvLock(serviceDir: string, scanPath: string): Promise<string> {
  const root = path.resolve(scanPath)
  const own = path.join(serviceDir, 'uv.lock')
  for (let dir = path.resolve(serviceDir); ; dir = path.dirname(dir)) {
    if (await exists(path.join(dir, 'uv.lock'))) return path.join(dir, 'uv.lock')
    if (dir === root || !dir.startsWith(root + path.sep)) return own
  }
}

async function pythonInventory(svc: DiscoveredService, reads: PassReads): Promise<ServiceInventory[]> {
  const { scanPath } = reads
  const pyprojectPath = path.join(svc.dir, 'pyproject.toml')
  const pyprojectRaw = await readText(pyprojectPath)
  let pyproject: PoetryProject = {}
  try {
    if (pyprojectRaw !== null) pyproject = parseToml(pyprojectRaw) as PoetryProject
  } catch (err) {
    // The discovery phase reports a manifest it can't read; a poetry.lock is still read without it, below.
    if (await exists(path.join(svc.dir, 'poetry.lock'))) recordExtractionError('dependencies', path.relative(scanPath, pyprojectPath), err)
  }
  const asked = declaredInPyproject(pyproject)
  const cover = (manifest: string, lockfile: string | null, unread: string | null, answer: LockAnswer, included?: true): void => {
    if (answer.declared.length === 0 && unread === null) return
    reads.coverage.push({
      service: svc.node.id, ecosystem: 'PyPI', manifest: relativeTo(scanPath, manifest),
      lockfile: lockfile === null ? null : relativeTo(scanPath, lockfile), unread, ...answer, ...(included ? { included } : {}),
    })
  }
  const none = (list: readonly Declaration[]): DeclaredPackage[] => list.map(({ name, range }) => ({ name, range, found: false }))
  let unread: { path: string; mark: string } | null = null
  const uvPath = await nearestUvLock(svc.dir, scanPath)
  const uvIsOwn = path.dirname(uvPath) === path.resolve(svc.dir) || uvPath === path.join(svc.dir, 'uv.lock')
  const uv = pyprojectRaw === null && !uvIsOwn ? null : await readText(uvPath)
  if (uv !== null) {
    try {
      const inv = resolveUvLock(parseToml(uv) as never, uvPath, uvIsOwn ? null : path.relative(path.dirname(uvPath), svc.dir).split(path.sep).join('/'), svc.node.name, asked)
      if (inv) {
        cover(pyprojectPath, uvPath, null, inv.answer!)
        return [inv]
      }
    } catch (err) {
      unread = { path: uvPath, mark: unreadMark(uv) }
      recordExtractionError('dependencies', path.relative(scanPath, uvPath), err)
    }
  }
  const poetryPath = path.join(svc.dir, 'poetry.lock')
  const poetry = await readText(poetryPath)
  if (poetry !== null) {
    try {
      const inv = resolvePoetryLock(parseToml(poetry) as never, poetryPath, pyproject, asked)
      cover(pyprojectPath, unread?.path ?? poetryPath, unread?.mark ?? null, inv.answer!)
      return [inv]
    } catch (err) {
      unread ??= { path: poetryPath, mark: unreadMark(poetry) }
      recordExtractionError('dependencies', path.relative(scanPath, poetryPath), err)
    }
  }
  const reqPath = path.join(svc.dir, 'requirements.txt')
  const req = await readText(reqPath)
  if (unread) cover(pyprojectPath, unread.path, unread.mark, { declared: none(asked), missing: [] })
  if (req !== null) return requirementsInventories(reqPath, reads, cover, unread !== null)
  // A uv.lock that doesn't list this project resolves nothing for it.
  if (!unread) cover(pyprojectPath, uv === null || !uvIsOwn ? null : uvPath, null, { declared: none(asked), missing: [] })
  return []
}

// The nearest go.mod at or above the service directory: a Go binary under
// cmd/<name> shares its module root's go.mod (ADR-255).
async function goInventory(svc: DiscoveredService, scanPath: string): Promise<ServiceInventory | null> {
  const root = path.resolve(scanPath)
  let dir = path.resolve(svc.dir)
  for (;;) {
    const modPath = path.join(dir, 'go.mod')
    const source = await readText(modPath)
    if (source !== null) {
      // go.sum sits beside go.mod and completes a pre-1.17 module set.
      const sum = await readText(path.join(dir, 'go.sum'))
      return resolveGoMod(source, modPath, sum)
    }
    if (dir === root || !dir.startsWith(root)) return null
    const up = path.dirname(dir)
    if (up === dir) return null
    dir = up
  }
}

// Every ecosystem whose manifest a service directory holds contributes an
// inventory, independent of the service's primary language. A directory with a
// go.mod and a package.json side by side (a Go backend shipping a bundled JS
// frontend) yields both a Go and an npm inventory, so neither module tree is
// missed. Each resolver self-gates on its own manifests and returns null when
// none are present. An inventory that resolved a real manifest is kept even when
// it minted no nodes, so its resolution still stamps the service (a
// declared-but-unresolved manifest keeps the service partial).
async function inventoriesFor(svc: DiscoveredService, reads: PassReads): Promise<ServiceInventory[]> {
  const gathered = [
    await npmInventory(svc, reads),
    ...(await pythonInventory(svc, reads)),
    await goInventory(svc, reads.scanPath),
  ]
  return gathered.filter((inv): inv is ServiceInventory => inv !== null)
}

export interface DependencyPhaseResult {
  nodesAdded: number
  edgesAdded: number
  edgesRemoved: number
  nodesRemoved: number
  /** What each service declares and whether a lockfile resolves it, for the gate. Never on the graph. */
  coverage: PackageCoverage[]
}

const isN8n = (d: ResolvedDependency): boolean => d.ecosystem === 'npm' && d.name === 'n8n'

/** Whether a service has a dependency a container file pinned (§3, "n8n versions"). */
export function hasN8nVersionEdges(graph: NeatGraph, svcId: string): boolean {
  return graph.outboundEdges(svcId).some((id) => {
    const e = graph.getEdgeAttributes(id) as GraphEdge
    return e.type === EdgeType.DEPENDS_ON && isDependencyNodeId(e.target) && isN8nVersionFile(e.evidence?.file ?? '')
  })
}

export async function addDependencies(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath: string,
): Promise<DependencyPhaseResult> {
  const result: DependencyPhaseResult = { nodesAdded: 0, edgesAdded: 0, edgesRemoved: 0, nodesRemoved: 0, coverage: [] }
  let index: Promise<WorkspaceIndex | null> | undefined
  const reads: PassReads = {
    scanPath,
    locks: new LockfileReader(),
    workspace: () => (index ??= buildWorkspaceIndex(services, scanPath).catch(() => null)),
    coverage: result.coverage,
  }

  // One the copy doesn't have is still in the repository, so it is reported, not taken for absent.
  for (const [rel, id] of treeFilesLeftOut(scanPath)) {
    if (isDependencyFile(rel)) result.coverage.push({ service: rel, ecosystem: 'npm', manifest: rel, lockfile: rel, unread: id, declared: [], missing: [], included: true })
  }

  // An n8n export's versions belong to the service that owns it, or to the scan root's
  // node (null) when none does (§3, "n8n versions").
  const { inventories: n8n, unknown: n8nUnknown } = await n8nVersions(services, scanPath)
  const rootId = serviceId(path.basename(path.resolve(scanPath)))
  if (n8n.has(null) || n8nUnknown.has(null)) result.nodesAdded += ownerFor(graph, { service: null }, scanPath).nodesAdded
  const owners: Array<{ id: string; svc: DiscoveredService | null }> = services.map((svc) => ({ id: svc.node.id, svc }))
  if (!services.some((s) => s.node.id === rootId)) owners.push({ id: rootId, svc: null })

  for (const { id: svcId, svc } of owners) {
    if (!graph.hasNode(svcId)) continue
    let invs: ServiceInventory[]
    try {
      invs = svc ? await inventoriesFor(svc, reads) : []
    } catch (err) {
      recordExtractionError('dependencies', svc ? path.relative(scanPath, svc.dir) || '.' : '.', err)
      continue
    }
    // A lockfile that resolves n8n wins over an image tag.
    const locked = invs.some((inv) => inv.resolution === 'complete' && inv.dependencies.some(isN8n))
    for (const inv of n8n.get(svc) ?? []) if (!(locked && inv.dependencies.some(isN8n))) invs.push(inv)
    // An n8n version the repo doesn't pin is recorded as unknown, with why (§3, "Version
    // unknown"), unless a lockfile resolved it. A pass that finds a pin drops it.
    const unknown = locked || invs.some((inv) => inv.dependencies.some(isN8n)) ? undefined : n8nUnknown.get(svc)
    if (unknown && unknown.length > 0) {
      const entries: UnknownVersion[] = unknown.map((u) => ({
        package: 'n8n',
        reason: u.reason,
        side: 'repo' as const,
        ...(u.file !== undefined ? { file: u.file } : {}),
        ...(u.line !== undefined ? { line: u.line } : {}),
        ...(u.image !== undefined ? { image: u.image } : {}),
      }))
      graph.mergeNodeAttributes(svcId, { unknownVersions: entries } as Partial<ServiceNode>)
    } else if ((graph.getNodeAttributes(svcId) as ServiceNode).unknownVersions) {
      graph.removeNodeAttribute(svcId, 'unknownVersions' as never)
    }
    // With nothing to resolve, only a version a container file no longer pins is dropped:
    // that file is still there, so the missing-file sweep never retires it.
    if (invs.length === 0 && !hasN8nVersionEdges(graph, svcId)) continue

    // Union every ecosystem's resolved dependencies, keyed by dependency id, each
    // carrying the manifest that resolved it so a dependency's DEPENDS_ON edge
    // points at its own ecosystem's file. First writer wins on a duplicate id.
    const wanted = new Map<string, { dep: ResolvedDependency; source: string }>()
    for (const inv of invs) {
      for (const d of inv.dependencies) {
        const depId = dependencyId(d.ecosystem, d.name, d.version)
        if (!wanted.has(depId)) wanted.set(depId, { dep: d, source: inv.source })
      }
    }

    // Replace this service's dependency edges with the union this pass resolved.
    // Running against the full union keeps a service's Go edges while its npm
    // inventory is written, and vice versa.
    for (const edgeId of [...graph.outboundEdges(svcId)]) {
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (e.type !== EdgeType.DEPENDS_ON || e.provenance !== Provenance.EXTRACTED) continue
      if (!isDependencyNodeId(e.target) || wanted.has(e.target)) continue
      if (invs.length === 0 && !isN8nVersionFile(e.evidence?.file ?? '')) continue
      graph.dropEdge(edgeId)
      result.edgesRemoved++
    }

    for (const [depId, { dep: d, source }] of wanted) {
      declared(graph, 'node', depId)
      if (!graph.hasNode(depId)) {
        const node: DependencyNode = {
          id: depId,
          type: NodeType.DependencyNode,
          name: d.name,
          ecosystem: d.ecosystem,
          version: d.version,
          purl: purlFor(d.ecosystem, d.name, d.version),
          discoveredVia: 'static',
        }
        graph.addNode(depId, node as GraphNode)
        result.nodesAdded++
      }
      const evidenceFile = path.relative(scanPath, source).split(path.sep).join('/')
      const edgeId = makeEdgeId(svcId, depId, EdgeType.DEPENDS_ON)
      const edge: GraphEdge = {
        id: edgeId,
        source: svcId,
        target: depId,
        type: EdgeType.DEPENDS_ON,
        provenance: Provenance.EXTRACTED,
        confidence: confidenceForExtracted('structural'),
        evidence: { file: evidenceFile, ...(d.line !== undefined ? { line: d.line } : {}) },
        dependency: { scope: d.scope, dev: d.dev, introducedBy: d.introducedBy },
      }
      if (graph.hasEdge(edgeId)) {
        graph.replaceEdgeAttributes(edgeId, edge)
      } else {
        graph.addEdgeWithKey(edgeId, svcId, depId, edge)
        result.edgesAdded++
      }
    }

    if (invs.length === 0) {
      graph.removeNodeAttribute(svcId, 'dependencyResolution' as never)
      continue
    }
    // Partial if any ecosystem's inventory is partial, otherwise complete.
    const resolution = invs.some((inv) => inv.resolution === 'partial') ? 'partial' : 'complete'
    graph.mergeNodeAttributes(svcId, { dependencyResolution: resolution } as Partial<ServiceNode>)
  }

  // A version no service depends on any more leaves the graph. Only DEPENDS_ON
  // counts: a first-party IMPORTS edge (imports-to-deps.ts) is rebuilt after this
  // phase, so a leftover one must not keep a dropped version alive.
  const orphans: string[] = []
  graph.forEachNode((id, attrs) => {
    if ((attrs as GraphNode).type !== NodeType.DependencyNode) return
    const depended = graph.someInEdge(id, (_e, a) => (a as GraphEdge).type === EdgeType.DEPENDS_ON)
    if (!depended) orphans.push(id)
  })
  for (const id of orphans) {
    // Its extracted code goes with it (dependency-symbols, ADR-274).
    for (const sym of graph.outNeighbors(id).filter(isDependencySymbolId)) {
      graph.dropNode(sym)
      result.nodesRemoved++
    }
    graph.dropNode(id)
    result.nodesRemoved++
  }
  return result
}
