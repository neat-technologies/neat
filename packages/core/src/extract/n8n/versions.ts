import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseYaml } from '../../safe-parse.js'
import type { ResolvedDependency, ServiceInventory } from '../dependencies/resolved.js'
import { resolveNpmLock } from '../dependencies/npm-lock.js'
import { recordExtractionError } from '../errors.js'
import { isComposeFileName, isDockerfileName, isTestOrFixturePath, type DiscoveredService } from '../shared.js'
import { walkSourceFiles } from '../calls/shared.js'
import { findWorkflowCandidates, withinSizeCap } from './detect.js'
import { communityPackageOf, parseN8nWorkflow } from './parse.js'

// The versions of n8n and of the community packages a repo's exports run on (ADR-293
// decision 10, dependency-inventory.md §3 "n8n versions"). An export has no manifest, so
// they come from the repo's container files, plus n8n's own nodes lockfile when it is
// committed. Read from disk, never from the graph: a
// security pass doesn't run the whole n8n phase.

// Only a full x.y.z tag is a pin. `docker.io/` is Docker's own spelling of the default.
const N8N_IMAGE = /^(?:docker\.io\/|docker\.n8n\.io\/)?n8nio\/n8n:(\d+\.\d+\.\d+)(?:@sha256:[0-9a-f]{64})?$/
// Any reference to the n8n image, pinned or not: the name, then an optional tag and digest.
const N8N_IMAGE_ANY = /^(?:docker\.io\/|docker\.n8n\.io\/)?n8nio\/n8n(?::([^@\s]+))?(@sha256:[0-9a-f]{64})?$/

export type UnknownVersionReason = 'unpinned-tag' | 'env-interpolated' | 'digest-only' | 'no-image-found'

/**
 * Why an n8n image reference pins no version, or null when it pins one (or isn't the n8n
 * image). A tag that isn't a full x.y.z is not a pin (dependency-inventory.md §3).
 */
export function unpinnedReason(image: string): Exclude<UnknownVersionReason, 'no-image-found'> | null {
  if (N8N_IMAGE.test(image)) return null
  const m = N8N_IMAGE_ANY.exec(image)
  if (!m) return null
  const [, tag, digest] = m
  if (tag === undefined) return digest ? 'digest-only' : 'unpinned-tag'
  if (tag.includes('$')) return 'env-interpolated'
  return 'unpinned-tag'
}

const NODES_LOCK = /(?:^|\/)\.n8n\/nodes\/package-lock\.json$/
// One token of an npm install line: a community package at an exact version.
const PINNED_PACKAGE = /^((?:@[^/@\s]+\/)?n8n-nodes-[^/@\s]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const NPM_WORD = /(?:^|\W)npm$/
const NPM_INSTALL_WORDS = new Set(['i', 'install', 'add'])

/** Whether a file is one n8n's versions are read from, by its path. */
export function isN8nVersionFile(file: string): boolean {
  const base = path.posix.basename(file).toLowerCase()
  return isDockerfileName(base) || isComposeFileName(base) || NODES_LOCK.test(file)
}

interface Pin {
  // The service whose directory holds the file, or null for the scan root.
  owner: DiscoveredService | null
  file: string
  line: number
  name: string
  version: string
}

// An n8n image a container file names without pinning a version.
interface Unpinned {
  owner: DiscoveredService | null
  file: string
  line: number
  image: string
  reason: Exclude<UnknownVersionReason, 'no-image-found'>
}

/** Why an export's owner has no n8n version, one entry per unpinned image (or none found). */
export interface N8nVersionUnknown {
  reason: UnknownVersionReason
  // Repo-relative, when an image names it.
  file?: string
  line?: number
  image?: string
}

interface NodesLock {
  owner: DiscoveredService | null
  file: string
  lock: Parameters<typeof resolveNpmLock>[0]
}

/**
 * What each owner of an n8n export depends on, by the owning service (null is the scan
 * root). `n8n` comes from image tags; the caller drops it for a service whose own lockfile
 * resolved `n8n`.
 */
export async function n8nInventories(
  services: DiscoveredService[],
  scanPath: string,
): Promise<Map<DiscoveredService | null, ServiceInventory[]>> {
  return (await n8nVersions(services, scanPath)).inventories
}

/**
 * The inventories `n8nInventories` gives, plus, for each export owner that gets no n8n
 * version from them, why (dependency-inventory.md §3, "Version unknown"). The caller drops
 * an owner's unknown when its own lockfile resolves n8n.
 */
export async function n8nVersions(
  services: DiscoveredService[],
  scanPath: string,
): Promise<{
  inventories: Map<DiscoveredService | null, ServiceInventory[]>
  unknown: Map<DiscoveredService | null, N8nVersionUnknown[]>
}> {
  const out = new Map<DiscoveredService | null, ServiceInventory[]>()
  const unknown = new Map<DiscoveredService | null, N8nVersionUnknown[]>()
  const { pins, locks, unpinned } = await readVersionFiles(services, scanPath)
  const owners = await exportOwners(services, scanPath)

  for (const [owner, packages] of owners) {
    const wanted = nearest(pins.filter((p) => p.name === 'n8n'), owner)
    const inventories: ServiceInventory[] = []
    const locked = new Set<string>()
    for (const { file, lock } of nearest(locks, owner)) {
      const manifest = { dependencies: Object.fromEntries([...packages].map((name) => [name, '*'])) }
      const inv = resolveNpmLock(lock, file, '', manifest)
      if (!inv || inv.dependencies.length === 0) continue
      inventories.push(inv)
      for (const d of inv.dependencies) if (d.scope === 'direct') locked.add(d.name)
    }
    for (const name of packages) {
      if (!locked.has(name)) wanted.push(...nearest(pins.filter((p) => p.name === name), owner))
    }
    for (const pin of wanted) {
      inventories.push({ source: pin.file, resolution: 'partial', dependencies: [toDependency(pin)] })
    }
    if (inventories.length > 0) out.set(owner, inventories)
    // No version for n8n itself: say why, never stay silent.
    if (!inventories.some((inv) => inv.dependencies.some((d) => d.name === 'n8n'))) {
      const refs = nearest(unpinned, owner)
      unknown.set(
        owner,
        refs.length > 0
          ? refs.map((u) => ({ reason: u.reason, file: path.relative(scanPath, u.file).split(path.sep).join('/'), line: u.line, image: u.image }))
          : [{ reason: 'no-image-found' }],
      )
    }
  }
  return { inventories: out, unknown }
}

// What the owner's own files say, else what the rest of the repo's do.
function nearest<T extends { owner: DiscoveredService | null }>(found: T[], owner: DiscoveredService | null): T[] {
  const own = found.filter((f) => f.owner === owner)
  return own.length > 0 ? own : found
}

function toDependency(pin: Pin): ResolvedDependency {
  return { ecosystem: 'npm', name: pin.name, version: pin.version, scope: 'direct', dev: false, introducedBy: [], line: pin.line }
}

// Each service that owns an export, with the community packages its exports name. An export
// that can't be read is skipped: the n8n phase records its error.
async function exportOwners(
  services: DiscoveredService[],
  scanPath: string,
): Promise<Map<DiscoveredService | null, Set<string>>> {
  const owners = new Map<DiscoveredService | null, Set<string>>()
  for (const { absPath, service } of await findWorkflowCandidates(services, scanPath)) {
    if (!(await withinSizeCap(absPath))) continue
    const outcome = parseN8nWorkflow(await fs.readFile(absPath, 'utf8').catch(() => ''))
    if (outcome.kind !== 'workflow') continue
    const packages = owners.get(service) ?? new Set<string>()
    for (const step of outcome.workflow.nodes) {
      const name = communityPackageOf(step.type)
      if (name) packages.add(name)
    }
    owners.set(service, packages)
  }
  return owners
}

async function readVersionFiles(
  services: DiscoveredService[],
  scanPath: string,
): Promise<{ pins: Pin[]; locks: NodesLock[]; unpinned: Unpinned[] }> {
  const pins: Pin[] = []
  const locks: NodesLock[] = []
  const unpinned: Unpinned[] = []
  const files = await walkSourceFiles(scanPath, [], (name) => isN8nVersionFile(name) || name === 'package-lock.json')
  // In path order, so the edge of a version two files pin names the same one every pass.
  for (const file of files.sort()) {
    const rel = path.relative(scanPath, file).split(path.sep).join('/')
    if (!isN8nVersionFile(rel)) continue
    const owner = ownerOf(file, services)
    if (isTestOrFixturePath(path.relative(owner?.dir ?? scanPath, file))) continue
    const text = await fs.readFile(file, 'utf8').catch(() => '')
    if (!text.includes('n8n')) continue
    try {
      if (NODES_LOCK.test(rel)) locks.push({ owner, file, lock: JSON.parse(text) })
      else {
        const isDockerfile = isDockerfileName(path.basename(file).toLowerCase())
        const read = isDockerfile ? dockerfilePins(text) : composePins(text)
        pins.push(...read.map((p) => ({ ...p, owner, file })))
        const loose = isDockerfile ? dockerfileUnpinned(text) : composeUnpinned(text)
        unpinned.push(...loose.map((u) => ({ ...u, owner, file })))
      }
    } catch (err) {
      recordExtractionError('n8n versions', rel, err)
    }
  }
  return { pins, locks, unpinned }
}

// The deepest service directory that holds the file.
function ownerOf(file: string, services: DiscoveredService[]): DiscoveredService | null {
  let best: DiscoveredService | null = null
  for (const s of services) {
    if (!path.resolve(file).startsWith(path.resolve(s.dir) + path.sep)) continue
    if (!best || path.resolve(s.dir).length > path.resolve(best.dir).length) best = s
  }
  return best
}

type FilePin = Pick<Pin, 'name' | 'version' | 'line'>

/** The n8n image tags a Dockerfile builds from, and the community packages it installs. */
export function dockerfilePins(text: string): FilePin[] {
  const pins: FilePin[] = []
  for (const instruction of dockerfileInstructions(text)) {
    const whole = instruction.map((l) => l.text).join(' ')
    if (/^\s*from\s/i.test(whole)) {
      const image = whole.trim().split(/\s+/).slice(1).find((word) => !word.startsWith('--'))
      const version = N8N_IMAGE.exec(image ?? '')?.[1]
      if (version) pins.push({ name: 'n8n', version, line: instruction[0]!.line })
    } else if (/^\s*run\s/i.test(whole)) {
      // One shell command at a time, so `npm i a && echo b@1.2.3` installs only `a`.
      let npm = false
      let installs = false
      for (const { text: raw, line } of instruction) {
        for (const [i, part] of raw.replace(/["']/g, ' ').split(/&&|\|\||[;|]/).entries()) {
          if (i > 0) npm = installs = false
          for (const word of part.split(/\s+/)) {
            const pinned = PINNED_PACKAGE.exec(word)
            if (pinned && installs) pins.push({ name: pinned[1]!, version: pinned[2]!, line })
            if (npm && NPM_INSTALL_WORDS.has(word)) installs = true
            if (NPM_WORD.test(word)) npm = true
          }
        }
      }
    }
  }
  return pins
}

type FileUnpinned = Pick<Unpinned, 'image' | 'line' | 'reason'>

/** The n8n images a Dockerfile builds from without pinning a version. */
export function dockerfileUnpinned(text: string): FileUnpinned[] {
  const out: FileUnpinned[] = []
  for (const instruction of dockerfileInstructions(text)) {
    const whole = instruction.map((l) => l.text).join(' ')
    if (!/^\s*from\s/i.test(whole)) continue
    const image = whole.trim().split(/\s+/).slice(1).find((word) => !word.startsWith('--'))
    const reason = image ? unpinnedReason(image) : null
    if (image && reason) out.push({ image, reason, line: instruction[0]!.line })
  }
  return out
}

/** The n8n images a compose file's services run without pinning a version. */
export function composeUnpinned(text: string): FileUnpinned[] {
  const doc = parseYaml(text, { merge: true }) as { services?: Record<string, { image?: unknown } | null> } | null
  const out = new Map<string, FileUnpinned>()
  for (const service of Object.values(doc?.services ?? {})) {
    const image = service?.image
    if (typeof image !== 'string' || out.has(image)) continue
    const reason = unpinnedReason(image)
    if (reason) out.set(image, { image, reason, line: imageLine(text, image) })
  }
  return [...out.values()]
}

// A Dockerfile's instructions, each as its physical lines: a trailing `\` continues one, and
// a comment line inside it is dropped, as Docker reads it.
function dockerfileInstructions(text: string): Array<Array<{ text: string; line: number }>> {
  const out: Array<Array<{ text: string; line: number }>> = []
  let open: Array<{ text: string; line: number }> | null = null
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    if (/^\s*(?:#|$)/.test(raw)) continue
    const continues = /\\\s*$/.test(raw)
    const part = { text: raw.replace(/\\\s*$/, ''), line: i + 1 }
    if (open) open.push(part)
    else out.push((open = [part]))
    if (!continues) open = null
  }
  return out
}

/** The n8n image tags a compose file's services run. */
export function composePins(text: string): FilePin[] {
  // `merge`: n8n's own queue-mode compose file puts the image under a shared `<<` block.
  const doc = parseYaml(text, { merge: true }) as { services?: Record<string, { image?: unknown } | null> } | null
  const pins = new Map<string, FilePin>()
  for (const service of Object.values(doc?.services ?? {})) {
    const image = service?.image
    const version = typeof image === 'string' ? N8N_IMAGE.exec(image)?.[1] : undefined
    if (!version || pins.has(image as string)) continue
    pins.set(image as string, { name: 'n8n', version, line: imageLine(text, image as string) })
  }
  return [...pins.values()]
}

// The first line that names the image and isn't a comment. The parsed value has no position,
// and a merged or anchored one sits outside its service.
function imageLine(text: string, image: string): number {
  const named = new RegExp(`(?:^|[\\s"':])${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.@-])`)
  const at = text.split(/\r?\n/).findIndex((l) => !/^\s*#/.test(l) && named.test(l))
  return at < 0 ? 1 : at + 1
}
