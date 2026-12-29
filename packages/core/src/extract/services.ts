import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Ignore } from 'ignore'
import type { ServiceNode } from '@neat.is/types'
import { NodeType, serviceId } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import {
  IGNORED_DIRS,
  exists,
  isPythonVenvDir,
  readJson,
  type DiscoveredService,
  type PackageJson, isTestOrFixtureDir } from './shared.js'
import { discoverPythonService, pythonDirIsApp, pythonToPackage } from './python.js'
import { discoverGoService } from './go.js'
import { splitGoBinaries } from './go-binaries.js'
import { discoverRubyService } from './ruby.js'
import { discoverPhpService } from './php.js'
import { discoverCsharpService, hasCsharpProject } from './csharp.js'
import { discoverJavaService, hasJavaManifest } from './java.js'
import { discoverKotlinService } from './kotlin.js'
import { discoverRustService, hasRustManifest } from './rust.js'
import { discoverCppService, hasCppManifest } from './cpp.js'
import {
  discoverDockerfileService,
  hasDockerfileDeclaredService,
} from './dockerfile-service.js'
import { computeServiceOwner, loadCodeowners } from './owners.js'
import { recordExtractionError, recordRefusedPatterns } from './errors.js'
import { globMatcher, ignoreRules, RefusedPatternError } from './repo-globs.js'
import { displayPath } from './scan-guard.js'
import { declared } from './declare.js'

const DEFAULT_SCAN_DEPTH = 5

interface RootPackageJson extends PackageJson {
  workspaces?: string[] | { packages?: string[] }
  main?: unknown
  module?: unknown
  bin?: unknown
  scripts?: Record<string, unknown>
}

// A workspaces root that is also an app (#1538): it declares an entry or a
// `start` script, so it runs itself, the way an Expo / React Native client sits at
// the repo root beside a `backend` workspace. A pure monorepo root (tooling
// scripts, no entry) stays a container.
function rootRunsItself(pkg: RootPackageJson): boolean {
  if (!pkg.name) return false
  if (typeof pkg.main === 'string' || typeof pkg.module === 'string' || pkg.bin !== undefined) return true
  return typeof pkg.scripts?.['start'] === 'string'
}

// #1557: a package.json with no `name` is still a service when it is an app: it
// declares an entry, a `start` or `dev` script, or a framework. Apps often leave the
// name out (npm needs one only to publish), e.g. vercel/commerce. A bare
// `{"type": "module"}` marker or a tooling-only root stays out.
function unnamedPackageIsApp(pkg: RootPackageJson): boolean {
  if (typeof pkg.main === 'string' || typeof pkg.module === 'string' || pkg.bin !== undefined) return true
  if (typeof pkg.scripts?.['start'] === 'string' || typeof pkg.scripts?.['dev'] === 'string') return true
  return detectJsFramework(pkg) !== undefined
}

function parseScanDepth(): number {
  const raw = process.env.NEAT_SCAN_DEPTH
  if (!raw) return DEFAULT_SCAN_DEPTH
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_SCAN_DEPTH
}

export function workspaceGlobs(pkg: { workspaces?: string[] | { packages?: string[] } }): string[] | null {
  const ws = pkg.workspaces
  if (!ws) return null
  if (Array.isArray(ws)) return ws.length > 0 ? ws : null
  if (Array.isArray(ws.packages)) return ws.packages.length > 0 ? ws.packages : null
  return null
}

async function hasPythonManifest(dir: string): Promise<boolean> {
  return (
    (await exists(path.join(dir, 'pyproject.toml'))) ||
    (await exists(path.join(dir, 'requirements.txt'))) ||
    (await exists(path.join(dir, 'setup.py')))
  )
}

// go.mod, or golang/dep's Gopkg.toml / Gopkg.lock for a repository that predates
// modules (ADR-256).
async function hasGoManifest(dir: string): Promise<boolean> {
  return (
    (await exists(path.join(dir, 'go.mod'))) ||
    (await exists(path.join(dir, 'Gopkg.toml'))) ||
    (await exists(path.join(dir, 'Gopkg.lock')))
  )
}

async function hasRubyManifest(dir: string): Promise<boolean> {
  return exists(path.join(dir, 'Gemfile'))
}

async function hasPhpManifest(dir: string): Promise<boolean> {
  return exists(path.join(dir, 'composer.json'))
}

// C#'s marker is a glob (`*.csproj` / `*.sln`), not a fixed filename, so it can't
// be a single `exists` check the way the others are — `hasCsharpProject` reads the
// directory (extract/csharp.ts).
async function hasCsharpManifest(dir: string): Promise<boolean> {
  return hasCsharpProject(dir)
}

// Every service marker other than a `package.json`, in discovery order.
async function hasNonJsManifest(dir: string): Promise<boolean> {
  return (
    (await hasPythonManifest(dir)) ||
    (await hasGoManifest(dir)) ||
    (await hasRubyManifest(dir)) ||
    (await hasPhpManifest(dir)) ||
    (await hasCsharpManifest(dir)) ||
    (await hasJavaManifest(dir)) ||
    (await hasRustManifest(dir)) ||
    (await hasCppManifest(dir))
  )
}

async function loadGitignore(scanPath: string): Promise<Ignore | null> {
  const gitignorePath = path.join(scanPath, '.gitignore')
  if (!(await exists(gitignorePath))) return null
  const raw = await fs.readFile(gitignorePath, 'utf8')
  const { rules, refused } = ignoreRules(raw)
  recordRefusedPatterns(displayPath(gitignorePath), refused)
  return rules
}

interface WalkOptions {
  maxDepth: number
  ig: Ignore | null
  // Resolved directories the walk neither visits nor descends into.
  prune?: Set<string>
}

async function walkDirs(
  start: string,
  scanPath: string,
  options: WalkOptions,
  visit: (dir: string) => Promise<void> | void,
): Promise<void> {
  async function recurse(current: string, depth: number): Promise<void> {
    if (depth > options.maxDepth) return
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (IGNORED_DIRS.has(entry.name)) continue
      const child = path.join(current, entry.name)
      if (options.ig) {
        const rel = path.relative(scanPath, child).split(path.sep).join('/')
        // Trailing slash so `ignore` evaluates the entry as a directory; without
        // it, gitignore patterns like `dist/` won't match because the lib
        // distinguishes file vs. directory tests.
        if (rel && options.ig.ignores(rel + '/')) continue
      }
      // Issue #344 — `pyvenv.cfg` marks every directory that `python -m venv`
      // or `virtualenv` creates, regardless of what the wrapper dir is called.
      // The `IGNORED_DIRS` name list catches the common shapes (`.venv`,
      // `venv`, `.tox`); this catches the long-tail ones (`env-3.11`,
      // `.direnv`, ad-hoc names).
      if (await isPythonVenvDir(child)) continue
      if (options.prune?.has(path.resolve(child))) continue
      await visit(child)
      await recurse(child, depth + 1)
    }
  }
  await recurse(start, 0)
}

// What makes part of a workspace pattern more than a name.
const GLOB_CHARACTER = /[*?[{(]/

const bangs = (pattern: string): number => /^!*/.exec(pattern)![0].length

/** The folder a workspace pattern starts from: its parts before the first with a glob character. */
export function workspacePatternStart(pattern: string): string {
  const parts = pattern.replace(/^!+/, '').replace(/^\.?\/+/, '').split('/')
  const first = parts.findIndex((p) => GLOB_CHARACTER.test(p))
  return (first < 0 ? parts : parts.slice(0, first)).join('/')
}

/**
 * The package directories a workspace list names, read as npm reads it. `!` leaves out what the rest of it matches,
 * and a later pattern that it matches as text undoes it. A pattern that isn't read goes to `onRefused`, or is thrown
 * when there is none.
 */
export async function expandWorkspaceGlobs(
  scanPath: string,
  globs: readonly string[],
  onRefused?: (err: RefusedPatternError) => void,
): Promise<string[]> {
  const found = new Set<string>()
  const scanDepth = parseScanDepth()
  const matcherOf = (pattern: string, options?: { dot: boolean }): ((path: string) => boolean) | null => {
    try {
      return globMatcher(pattern, options)
    } catch (err) {
      if (!onRefused || !(err instanceof RefusedPatternError)) throw err
      onRefused(err)
      return null
    }
  }

  let patterns: string[] = []
  let excluded: Array<{ text: (pattern: string) => boolean; dir: (rel: string) => boolean }> = []
  for (const raw of globs) {
    const marks = bangs(raw)
    const pattern = raw.slice(marks).replace(/^\.?\/+/, '').replace(/\/+$/, '')
    if (marks % 2 === 0) {
      excluded = excluded.filter((x) => !x.text(pattern))
      patterns.push(pattern)
      continue
    }
    const text = matcherOf(pattern)
    const dir = text && matcherOf(pattern, { dot: true })
    if (text && dir) excluded.push({ text, dir: (rel) => dir(rel) || dir(`${rel}/`) })
  }
  patterns = patterns.filter((p) => !excluded.some((x) => x.text(p)))
  const add = (dir: string): void => {
    const rel = path.relative(scanPath, dir).split(path.sep).join('/')
    if (!excluded.some((x) => x.dir(rel))) found.add(dir)
  }

  for (const pattern of patterns) {
    if (!GLOB_CHARACTER.test(pattern)) {
      const candidate = path.join(scanPath, pattern)
      if (await exists(path.join(candidate, 'package.json'))) add(candidate)
      continue
    }

    const from = workspacePatternStart(pattern)
    const start = path.join(scanPath, from)
    if (!(await exists(start))) continue
    const matches = matcherOf(pattern)
    if (!matches) continue

    // A `/` inside braces counts too, so this is never too shallow for one of their alternatives.
    const below = pattern.split('/').length - (from === '' ? 0 : from.split('/').length)
    const walkDepth = pattern.includes('**') ? scanDepth : below - 1

    // With its `/` too, since `packages/b/**` names `packages/b` itself.
    const visit = async (dir: string): Promise<void> => {
      const rel = path.relative(scanPath, dir).split(path.sep).join('/')
      if ((matches(rel) || matches(`${rel}/`)) && (await exists(path.join(dir, 'package.json')))) add(dir)
    }
    if (from !== '') await visit(start)
    await walkDirs(start, scanPath, { maxDepth: walkDepth, ig: null }, visit)
  }

  return [...found]
}

// Framework detection from package.json deps (ADR-074 §3). Mirrors the
// installer dispatch precedence so a project the installer recognises as
// Remix records `framework: 'remix'` on its ServiceNode. The static
// extractor sees only manifest data, so detection is dep-presence based —
// it doesn't crack open config files. Detection precedence: Next → Remix
// → SvelteKit → Nuxt → Astro → NestJS → Expo → React Native → Electron →
// vanilla Node. Expo sits before React Native because every Expo app depends
// on react-native (#2070).
function detectJsFramework(pkg: PackageJson): string | undefined {
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  if (deps['next'] !== undefined) return 'next'
  if (deps['remix'] !== undefined) return 'remix'
  for (const k of Object.keys(deps)) {
    if (k.startsWith('@remix-run/')) return 'remix'
  }
  if (deps['@sveltejs/kit'] !== undefined) return 'sveltekit'
  if (deps['nuxt'] !== undefined) return 'nuxt'
  if (deps['astro'] !== undefined) return 'astro'
  if (deps['@nestjs/core'] !== undefined) return 'nestjs'
  if (deps['expo'] !== undefined) return 'expo'
  if (deps['react-native'] !== undefined) return 'react-native'
  if (deps['electron'] !== undefined) return 'electron'
  return undefined
}

// A JS-manifest service is TypeScript when its package depends on `typescript`
// or carries a tsconfig — otherwise we default to javascript. The per-file
// extractor already routes by extension (`languageForPath`); this only sets the
// ServiceNode's own `language` field, which the static walker can't read off a
// single file. One readdir, conservative on the javascript side.
async function detectJsServiceLanguage(
  dir: string,
  pkg: PackageJson,
): Promise<'typescript' | 'javascript'> {
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  if (deps['typescript'] !== undefined) return 'typescript'
  const entries = await fs.readdir(dir).catch(() => [] as string[])
  if (entries.some((name) => /^tsconfig(\..+)?\.json$/.test(name))) return 'typescript'
  return 'javascript'
}

async function discoverNodeService(
  scanPath: string,
  dir: string,
): Promise<DiscoveredService | null> {
  const pkgPath = path.join(dir, 'package.json')
  if (!(await exists(pkgPath))) return null
  let pkg: PackageJson
  try {
    pkg = await readJson<PackageJson>(pkgPath)
  } catch (err) {
    recordExtractionError('services', path.relative(scanPath, pkgPath), err)
    return null
  }
  // No declared name: the directory basename, the same default ADR-273 gives a
  // project's display name and the Go/Ruby/Java/Rust readers give a nameless
  // manifest. It depends only on where the service sits, so it is stable across
  // passes, which the ServiceNode id needs.
  const declared = typeof pkg.name === 'string' ? pkg.name.trim() : ''
  if (!declared && !unnamedPackageIsApp(pkg as RootPackageJson)) return null
  const name = declared || path.basename(path.resolve(dir))
  const framework = detectJsFramework(pkg)
  const language = await detectJsServiceLanguage(dir, pkg)
  const node: ServiceNode = {
    id: serviceId(name),
    type: NodeType.ServiceNode,
    name,
    language,
    version: pkg.version,
    dependencies: pkg.dependencies ?? {},
    repoPath: path.relative(scanPath, dir),
    ...(pkg.engines?.node ? { nodeEngine: pkg.engines.node } : {}),
    ...(framework ? { framework } : {}),
  }
  // Every later phase names the service by `pkg.name` (file, symbol and route ids
  // all hang off it), so the fallback has to be written there too, not only on the node.
  if (declared) return { pkg, dir, node }
  return { pkg: { ...pkg, name }, dir, node, nameFromDir: true }
}

async function discoverPyService(
  scanPath: string,
  dir: string,
): Promise<DiscoveredService | null> {
  const py = await discoverPythonService(dir)
  if (!py) return null
  const pkg = pythonToPackage(py)
  const node: ServiceNode = {
    id: serviceId(py.name),
    type: NodeType.ServiceNode,
    name: py.name,
    language: 'python',
    version: py.version,
    dependencies: py.dependencies,
    repoPath: path.relative(scanPath, dir),
  }
  return { pkg, dir, node }
}

// Phase 1 — discover service directories under scanPath. A service is any
// directory containing a language manifest — a JS/TS `package.json`, a Python
// `pyproject.toml` / `requirements.txt` / `setup.py`, a Go `go.mod`, a Ruby
// `Gemfile`, a PHP `composer.json`, a C#/.NET `*.csproj` / `*.sln` (ADR-196), or a
// Java or Kotlin `pom.xml` / `build.gradle` / `build.gradle.kts` (ADR-197, ADR-199 —
// the JVM manifest is shared, so the `.kt`-vs-`.java` source decides which language),
// or a Rust `Cargo.toml` (ADR-201), or a C++ `CMakeLists.txt` (ADR-202) — with the
// manifest paths tried in that order so an earlier one wins on tie. A
// manifest-less directory that a `Dockerfile` plus source declares is discovered last
// (ADR-194), so a manifest always takes precedence and nothing double-mints.
//
// If the root `package.json` declares `workspaces`, those globs are
// authoritative for JS services: no other `package.json` is read. The root is a
// service too when it runs itself (an entry or a `start` script, #1538). Either way we
// walk recursively, depth-bounded by `NEAT_SCAN_DEPTH` (default 5), skipping
// `IGNORED_DIRS` and anything matched by the root `.gitignore`; with workspaces the
// walk looks only for non-JS manifests and Dockerfile-declared services, outside the
// members' own trees (#2270).
//
// Two manifests sharing a `name` collapse to one node per ADR-010; the
// duplicate logs a warning naming both paths.
export async function discoverServices(scanPath: string): Promise<DiscoveredService[]> {
  const rootPkgPath = path.join(scanPath, 'package.json')
  let rootPkg: RootPackageJson | null = null
  if (await exists(rootPkgPath)) {
    try {
      rootPkg = await readJson<RootPackageJson>(rootPkgPath)
    } catch (err) {
      recordExtractionError(
        'services workspaces',
        path.relative(scanPath, rootPkgPath),
        err,
      )
    }
  }
  const wsGlobs = rootPkg ? workspaceGlobs(rootPkg) : null

  const candidateDirs: string[] = []
  // Services the workspace walk found beside the JS members. They place after every
  // member, so a member keeps a name they share.
  const walkedDirs = new Set<string>()
  // Python dirs the walk skipped for want of an app signal. Their files stay in an
  // enclosing service's walk; one with no enclosing service is reported below.
  const skippedPython: string[] = []
  if (wsGlobs) {
    // The root joins as a service only when it is itself an app; nearest-service
    // ownership (ADR-200, below) keeps its file walk out of the members.
    if (rootPkg && rootRunsItself(rootPkg)) candidateDirs.push(scanPath)
    // A package the list leaves out with `!` is still the repository's, so it stays a service and is checked.
    const named = wsGlobs.filter((g) => bangs(g) % 2 === 0)
    const members = await expandWorkspaceGlobs(scanPath, named, (err) => recordRefusedPatterns(displayPath(rootPkgPath), [err]))
    // A glob can match a fixture app (`packages/**`, or `test/fixtures/*` itself). It is test material here too
    // (static-extraction.md, neat#2220), and it still prunes the walk below, so nothing in it is found again.
    candidateDirs.push(...members.filter((m) => !isTestOrFixtureDir(path.relative(scanPath, m))))
    const walked: string[] = []
    // The workspace globs are authoritative for JS only. A polyglot repo keeps its
    // Python / Go / Dockerfile services beside the JS members (a `frontend` member
    // next to a FastAPI `backend/`), so walk for every non-JS marker outside the
    // members' own trees (#2270). A `package.json` the globs don't name stays out.
    const ig = await loadGitignore(scanPath)
    await walkDirs(
      scanPath,
      scanPath,
      { maxDepth: parseScanDepth(), ig, prune: new Set(members.map((m) => path.resolve(m))) },
      async (dir) => {
        if (isTestOrFixtureDir(path.relative(scanPath, dir))) return
        if (await exists(path.join(dir, 'package.json'))) return
        // A JS repo keeps Python files for its tooling too (a docs/requirements.txt
        // for mkdocs), so a Python manifest dir here needs an app signal. Python is
        // first in the discovery chain, so one without a signal is skipped whole.
        if (await hasPythonManifest(dir)) {
          if (await pythonDirIsApp(dir)) walked.push(dir)
          else skippedPython.push(dir)
          return
        }
        if ((await hasNonJsManifest(dir)) || (await hasDockerfileDeclaredService(dir))) {
          walked.push(dir)
        }
      },
    )
    walked.sort()
    for (const dir of walked) walkedDirs.add(dir)
  } else {
    if (rootPkg && (rootPkg.name || unnamedPackageIsApp(rootPkg))) {
      candidateDirs.push(scanPath)
    } else if (await hasNonJsManifest(scanPath)) {
      // A Python / Go / Rails / Laravel / .NET / Java / Rust / C++ project commonly keeps
      // its manifest at the repo root with the code in a subpackage and no
      // package.json anywhere. The walk only visits descendants, so without this
      // the root manifest is never seen and the whole project discovers zero
      // services.
      candidateDirs.push(scanPath)
    }
    const ig = await loadGitignore(scanPath)
    await walkDirs(
      scanPath,
      scanPath,
      { maxDepth: parseScanDepth(), ig },
      async (dir) => {
        // A manifest or Dockerfile under a test or fixture directory declares an example app a test reads, not a
        // service the repo runs (static-extraction.md, neat#2220). Read relative to the scan root, so a scan
        // rooted inside such a directory still discovers what it holds.
        if (isTestOrFixtureDir(path.relative(scanPath, dir))) return
        if (await exists(path.join(dir, 'package.json'))) {
          candidateDirs.push(dir)
        } else if (await hasNonJsManifest(dir)) {
          candidateDirs.push(dir)
        } else if (await hasDockerfileDeclaredService(dir)) {
          // A manifest-less dir that a Dockerfile plus source declares a service
          // (ADR-194). Ordered last so any manifest wins; the walk has already
          // skipped IGNORED_DIRS and .gitignore, so vendored dirs never land here.
          candidateDirs.push(dir)
        }
      },
    )
  }

  candidateDirs.sort()
  candidateDirs.push(...walkedDirs)

  const seen = new Map<string, string>()
  const seenDirs = new Set<string>()
  const out: DiscoveredService[] = []
  // Services named after their directory are placed after every declared name is
  // in, so a sibling that declares the same name keeps it (#1557).
  const fromDir: DiscoveredService[] = []
  const walkedServices: DiscoveredService[] = []
  for (const dir of candidateDirs) {
    const service =
      (await discoverNodeService(scanPath, dir)) ??
      (await discoverPyService(scanPath, dir)) ??
      (await discoverGoService(scanPath, dir)) ??
      (await discoverRubyService(scanPath, dir)) ??
      (await discoverPhpService(scanPath, dir)) ??
      (await discoverCsharpService(scanPath, dir)) ??
      // Kotlin runs ahead of Java: both mark a service with the same Maven/Gradle
      // manifest, so Kotlin claims a JVM-manifest dir whose source is `.kt` (ADR-199)
      // and a `.java`-dominant one falls through to the Java reader unchanged.
      (await discoverKotlinService(scanPath, dir)) ??
      (await discoverJavaService(scanPath, dir)) ??
      // Rust keys on a `Cargo.toml`, a manifest no other language shares (ADR-201),
      // so its order among the distinct-manifest discoverers doesn't matter.
      (await discoverRustService(scanPath, dir)) ??
      // C++ keys on a `CMakeLists.txt`, likewise a manifest no other language shares
      // (ADR-202), so it too sits anywhere among the distinct-manifest discoverers.
      (await discoverCppService(scanPath, dir)) ??
      (await discoverDockerfileService(scanPath, dir))
    if (!service) continue

    // A C# service root and its nested `src/` project resolve to the same service
    // directory (ADR-196), and the recursive walk surfaces both as candidates.
    // Collapse them silently on that resolved directory — before the name check,
    // so the nested layout never double-mints and never trips the duplicate-name
    // warning. Every other discoverer anchors on the candidate dir itself, which
    // is unique per candidate, so this only ever folds the C# root/src pair.
    if (seenDirs.has(service.dir)) continue
    seenDirs.add(service.dir)
    if (walkedDirs.has(dir)) {
      walkedServices.push(service)
      continue
    }
    if (service.nameFromDir) {
      fromDir.push(service)
      continue
    }

    const existingDir = seen.get(service.node.name)
    if (existingDir !== undefined) {
      const a = path.relative(scanPath, existingDir) || '.'
      const b = path.relative(scanPath, dir) || '.'
      console.warn(
        `[neat] duplicate package name "${service.node.name}" — keeping ${a}, ignoring ${b}`,
      )
      continue
    }
    seen.set(service.node.name, dir)
    out.push(service)

    // ADR-255 — a Go module with two or more `cmd/<name>/main.go` is one service
    // per binary, plus the module service for the code they share.
    for (const bin of await splitGoBinaries(service)) {
      const taken = seen.get(bin.node.name)
      if (taken !== undefined) {
        console.warn(
          `[neat] duplicate package name "${bin.node.name}" — keeping ${path.relative(scanPath, taken) || '.'}, ignoring the Go binary cmd/${bin.node.name}`,
        )
        continue
      }
      seen.set(bin.node.name, dir)
      out.push(bin)
    }
  }

  // Claim a service's name, or on a clash its repo-relative path, which is unique per
  // directory and still a real name. The root has no path to fall back on, so a clash
  // there is skipped with the usual warning.
  function placeByPath(service: DiscoveredService, why: string): boolean {
    let name = service.node.name
    if (seen.has(name)) {
      const rel = service.node.repoPath!.split(path.sep).join('/')
      if (!rel || seen.has(rel)) {
        console.warn(
          `[neat] duplicate package name "${name}": keeping ${path.relative(scanPath, seen.get(name)!) || '.'}, ignoring ${rel || '.'} ${why}`,
        )
        return false
      }
      name = rel
      service.node = { ...service.node, id: serviceId(name), name }
      service.pkg = { ...service.pkg, name }
    }
    seen.set(name, service.dir)
    return true
  }

  // A walked service never yields its place, only its plain name: on a clash it takes
  // an id qualified by its repo-relative directory, `service:api@services/api`, shown
  // as "api (services/api/)". The qualifier depends only on where the service sits,
  // so the id is stable across passes, and `pkg.name` carries it too, because file,
  // symbol and route ids all hang off `pkg.name` (#2270).
  function placeQualified(service: DiscoveredService): boolean {
    const name = service.node.name
    if (!seen.has(name)) {
      seen.set(name, service.dir)
      return true
    }
    const rel = service.node.repoPath!.split(path.sep).join('/')
    const qualified = `${name}@${rel}`
    const kept = path.relative(scanPath, seen.get(name)!).split(path.sep).join('/') || '.'
    if (seen.has(qualified)) {
      console.warn(
        `[neat] duplicate package name "${name}": keeping ${kept}, ignoring ${rel} (its qualified name "${qualified}" is taken too)`,
      )
      return false
    }
    console.warn(
      `[neat] duplicate package name "${name}": kept both, ${kept} as ${serviceId(name)} and ${rel} as ${serviceId(qualified)}`,
    )
    service.node = { ...service.node, id: serviceId(qualified), name: `${name} (${rel}/)` }
    service.pkg = { ...service.pkg, name: qualified }
    seen.set(qualified, service.dir)
    return true
  }

  // A directory-named service whose basename a declared service already holds takes
  // its repo-relative path instead (`apps/web`), which is unique per directory and
  // still a real name, not a made-up one. The root has no path to fall back on, so a
  // clash there keeps the declared service and skips the root with the usual warning.
  for (const service of fromDir) {
    if (placeByPath(service, '(no name in its package.json)')) out.push(service)
  }
  // A walked service beside JS workspace members places last, so on a clash the
  // member keeps its id and the walked one is qualified by its directory (#2270).
  for (const service of walkedServices) {
    if (!placeQualified(service)) continue
    out.push(service)
    for (const bin of await splitGoBinaries(service)) {
      if (seen.has(bin.node.name)) {
        console.warn(
          `[neat] duplicate package name "${bin.node.name}": keeping ${path.relative(scanPath, seen.get(bin.node.name)!) || '.'}, ignoring the Go binary cmd/${bin.node.name}`,
        )
        continue
      }
      seen.set(bin.node.name, service.dir)
      out.push(bin)
    }
  }
  // Keep discovery order by directory, as before. The sort is stable, so a Go
  // module still precedes the binaries split from it.
  if (fromDir.length || walkedServices.length) out.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))

  // Owner extraction (ADR-054). CODEOWNERS first, package.json `author`
  // fallback, undefined otherwise. Read once per discovery pass; the file
  // is small and parsing it per-service would be wasteful.
  const codeowners = await loadCodeowners(scanPath)
  for (const service of out) {
    const owner = await computeServiceOwner(codeowners, service.node.repoPath, service.dir)
    if (owner !== undefined) service.node.owner = owner
  }

  // ADR-200 — nearest-service-wins file ownership. A source file belongs to the
  // deepest discovered service that contains it. When the root manifest has a
  // name but no `workspaces`, the root becomes a service at `scanPath` *and* the
  // recursive walk discovers every nested service under it; without ownership the
  // root's file walk re-visits each nested service's subtree and re-mints its
  // symbols/routes/ORM nodes under the root — inert repo-relative phantoms that
  // never fuse and double-count every nested service. So for each service, record
  // the dirs of the other discovered services nested strictly under it; the shared
  // file walk skips those subtrees. Applied uniformly to every service (root,
  // no-workspace, and workspace member alike) — a workspace member that nests a
  // discovered service excludes it the same way.
  const resolvedDirs = out.map((s) => path.resolve(s.dir))
  for (let i = 0; i < out.length; i++) {
    const self = resolvedDirs[i]!
    const nested: string[] = []
    for (let j = 0; j < out.length; j++) {
      if (i === j) continue
      const other = resolvedDirs[j]!
      if (other.startsWith(self + path.sep)) nested.push(other)
    }
    // Appended, not replaced: a Go binary split (ADR-255) has already excluded the
    // files it doesn't own.
    out[i]!.excludeDirs = [...(out[i]!.excludeDirs ?? []), ...nested]
  }

  // A skipped Python library no discovered service contains has no owner to key its
  // FileNodes by, so its code is not extracted. Say so in extraction health rather
  // than drop it silently (ADR-065, #2270).
  for (const dir of skippedPython) {
    const self = path.resolve(dir)
    if (resolvedDirs.some((owner) => self.startsWith(owner + path.sep))) continue
    recordExtractionError(
      'services',
      path.relative(scanPath, dir).split(path.sep).join('/'),
      new Error('not extracted: no owning service'),
    )
  }

  return out
}

export function addServiceNodes(graph: NeatGraph, services: DiscoveredService[]): number {
  let nodesAdded = 0
  for (const service of services) {
    declared(graph, 'node', service.node.id)
    if (!graph.hasNode(service.node.id)) {
      graph.addNode(service.node.id, { ...service.node, discoveredVia: 'static' })
      nodesAdded++
      continue
    }
    // OTel ingest may have auto-created a minimal node at this id. Merge per
    // ADR-033 / identity contract: static fields override OTel-derived fields,
    // and discoveredVia flips to 'merged' when both layers contributed.
    const existing = graph.getNodeAttributes(service.node.id) as ServiceNode
    const mergedDiscoveredVia: 'static' | 'otel' | 'merged' =
      existing.discoveredVia === 'otel' ? 'merged' : 'static'
    graph.replaceNodeAttributes(service.node.id, {
      ...existing,
      ...service.node,
      discoveredVia: mergedDiscoveredVia,
    })
  }
  return nodesAdded
}
