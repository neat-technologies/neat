/**
 * Node / TypeScript SDK installer (ADR-047 + ADR-069).
 *
 * Detects services by the presence of a `package.json` carrying a `name`
 * field — same shape `extract/services.ts` uses to decide what counts as a
 * Node service. The plan adds four OTel-adjacent packages to `dependencies`
 * (api, sdk-node, auto-instrumentations-node, dotenv), writes a generated
 * `otel-init.{js,ts}` adjacent to the resolved entry, and injects the
 * require/import as the first non-shebang line of that entry. Per-package
 * `.env.neat` carries `OTEL_SERVICE_NAME` (scope-preserved) so dashboards
 * joining OBSERVED spans against the EXTRACTED graph use the same key.
 *
 * Lockfiles are never touched (ADR-047 §4). The apply phase writes only to
 * package.json, otel-init.{js,ts}, and .env.neat (ADR-069 §7). After
 * `--apply`, init prints "run npm install" so the user owns the lockfile
 * commit.
 *
 * Idempotency (ADR-069 §6): the generated otel-init's presence is the
 * primary signal that a package is instrumented end-to-end — when it
 * exists, the apply phase logs `already instrumented` and skips the file
 * write and the entry-point injection together. Existing `.env.neat` files
 * are preserved (never overwritten).
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { withIndexCheck } from './index-check.js'
import { findHookFiles, startsGeneratedSdk } from './hook-files.js'
import { readPackageVersion } from '../package-version.js'
import { prismaTracingWarning, prismaTracingWorks } from './prisma-tracing.js'
import { installedPrismaClientVersion } from '../extract/databases/prisma-schema.js'
import type {
  ApplyResult,
  DependencyEdit,
  EntrypointEdit,
  EnvEdit,
  GeneratedFile,
  Installer,
  InstallPlan,
  PlanOptions,
  StartPathEdit,
  StartPathPlan,
  Wiring,
} from './shared.js'
import {
  ASTRO_MIDDLEWARE_JS,
  ASTRO_MIDDLEWARE_TS,
  ASTRO_OTEL_INIT_JS,
  ASTRO_OTEL_INIT_TS,
  NEXT_INSTRUMENTATION_EDGE_JS,
  NEXT_INSTRUMENTATION_EDGE_TS,
  NEXT_INSTRUMENTATION_HEADER,
  NEXT_INSTRUMENTATION_JS,
  NEXT_INSTRUMENTATION_NODE_JS,
  NEXT_INSTRUMENTATION_NODE_TS,
  NEXT_INSTRUMENTATION_TS,
  NUXT_OTEL_INIT_JS,
  NUXT_OTEL_INIT_TS,
  NUXT_OTEL_PLUGIN_JS,
  NUXT_OTEL_PLUGIN_TS,
  OTEL_INIT_CJS,
  OTEL_INIT_ESM,
  OTEL_INIT_HEADER,
  OTEL_INIT_STAMP,
  OTEL_INIT_TS,
  OTEL_INIT_TS_CJS,
  REMIX_OTEL_SERVER_JS,
  REMIX_OTEL_SERVER_TS,
  SVELTEKIT_HOOKS_SERVER_JS,
  SVELTEKIT_HOOKS_SERVER_TS,
  SVELTEKIT_OTEL_INIT_JS,
  SVELTEKIT_OTEL_INIT_TS,
  renderEnvNeat,
  inspectEnvNeat,
  renderFrameworkOtelInit,
  renderNextInstrumentationNode,
  renderNodeOtelInit,
} from './templates.js'
import { resolve as resolveRegistry } from '@neat.is/instrumentation-registry'
import { applyStartPathEdit, planNodeStartPath, type PackageShape } from './node-start-path.js'
import {
  addServerExternal,
  hookBlock,
  hookCarriesNeat,
  hookInsertPoint,
  tracerInDeps,
  tracerInScripts,
  tracerInLocalImports,
  NEXT_HOOK_NAMES,
  NEXT_HOOK_PACKAGE,
  nextHookLines,
  nextHookSupport,
  nextVersion,
  renderNextHook,
  serverExternalLine,
  tracedPackagesToKeepExternal,
} from './next-hook.js'

// ADR-069 §5 — three OTel packages land in `dependencies`. `dotenv` was a
// fourth from v0.3.6 through v0.4.3; the generated `otel-init` templates
// no longer load `.env.neat` from disk (issue #369), so it's gone from the
// dep set.
const SDK_PACKAGES = [
  { name: '@opentelemetry/api', version: '^1.9.0' },
  { name: '@opentelemetry/sdk-node', version: '^0.57.0' },
  { name: '@opentelemetry/auto-instrumentations-node', version: '^0.55.0' },
] as const

// ADR-126 — the Next.js edge-runtime file is the first named exception to
// the four-deps invariant (framework-installers.md §6/§7): the standard Node
// SDK can't execute inside Next's Edge runtime at all, so
// instrumentation.edge.{ts,js} depends on `@vercel/otel` instead of the
// shared SDK_PACKAGES set. Scoped to this one generated file's dependency
// list — SDK_PACKAGES itself is untouched, and every other framework branch
// keeps reading only SDK_PACKAGES.
const NEXT_EDGE_PACKAGES = [{ name: '@vercel/otel', version: '^2.1.3' }] as const

// Issue #376 — non-bundled instrumentations. The auto-instrumentations-node
// set covers HTTP, fetch, and the common DB drivers via the wire protocol,
// but libraries that bypass those wires (Prisma's Rust query engine talks
// to its own engine binary; LangChain wraps model calls in its own SDK)
// need their own instrumentation package registered explicitly. The detected
// entries here compose into the generated otel-init's `instrumentations`
// array — one `instrumentations.push(...)` line per entry — and join the
// package.json dep set so the registration line resolves at runtime.
//
// v0.4.5 scope is Prisma alone (first library that meaningfully widens
// NEAT's OBSERVED coverage on real codebases). The function's interface is
// stable so the v0.5.0 instrumentation registry (ADR-080) can return more
// entries without revisiting the template.
interface NonBundledInstrumentation {
  pkg: string
  version: string
  registration: string
  // The constructor `pkg` exports — what the attachment preload instantiates
  // from NEAT_OTEL_INSTRUMENTATIONS (ADR-232).
  exportName: string
}

// Pull the leading integer out of a semver range. `^6.2.0`, `~6.2.0`, `6.x`,
// `>=6.0.0 <7` all return 6. Anything we can't parse (workspace:*, file:…,
// undefined) returns 0 so the caller falls through to the pre-Prisma-6 path.
export function getMajor(versionRange: string | undefined): number {
  if (!versionRange) return 0
  const match = versionRange.match(/(\d+)/)
  return match ? parseInt(match[1]!, 10) : 0
}

// The `@prisma/instrumentation` range for a client, or null when there is no
// point adding one. Prisma publishes the two in lockstep (every client release
// from 4.1.0 has an instrumentation release of the same version; there is no
// 3.x and no 4.0.0 instrumentation), and the interface the client calls on the
// instrumentation changed between releases, not only majors: #381 hit
// `dispatchEngineSpans is not a function` pairing ^5 with Prisma 6, and a 4.16
// client sent no spans through ^5 (#2271). So:
//   - a client below 4.2.0 has no tracing at all: null, nothing to add;
//   - a client from 4.2.0 up to 6.1.0: null too, unless its release was measured to work (prismaTracingWorks,
//     #2752). Up to 6.0.x each release's own instrumentation builds engine spans with OpenTelemetry's SDK 1.x Span
//     class and stops the app on NEAT's SDK 2.x tracer, and 6.1.0 and later lack the createEngineSpan a 5.x client
//     calls. With tracing on, the app stops at its first query; with it off, it sends no spans anyway;
//   - a known release client: that exact version;
//   - a known prerelease client: its major's caret range;
//   - only a declared range: its major's caret range, ^5 when it names none.
const PRISMA_TRACING_FROM = '4.2.0'
const PRISMA_TRACING_GA = '6.1.0'

export function prismaInstrumentationRange(
  clientRange: string | undefined,
  clientVersion?: string | null,
): string | null {
  const known = clientVersion ? semver.valid(clientVersion) : null
  if (known) {
    if (semver.lt(known, PRISMA_TRACING_FROM)) return null
    // Below 6.1.0 only a release measured to work gets its instrumentation (#2752).
    if (!prismaTracingWorks(known)) return null
    if (semver.prerelease(known)) return `^${semver.major(known)}.0.0`
    return known
  }
  if (clientRange && semver.validRange(clientRange) && !semver.intersects(clientRange, `>=${PRISMA_TRACING_FROM}`, { includePrerelease: true })) {
    return null
  }
  // Only a declared range: its major's latest, and only where every release it allows is 6.1.0 or later. Anything
  // that could install a release below 6.1.0 gets nothing: those aren't measured as a range (#2752).
  if (clientRange && semver.validRange(clientRange) && semver.subset(clientRange, `>=${PRISMA_TRACING_GA}`)) {
    const major = semver.minVersion(clientRange)?.major
    return major !== undefined ? `^${major}.0.0` : null
  }
  return null
}

// The installed or locked `@prisma/client` version, read only when the
// service depends on Prisma.
async function prismaClientVersionFor(serviceDir: string, pkg: PackageJsonShape): Promise<string | null> {
  return '@prisma/client' in allDeps(pkg) ? installedPrismaClientVersion(serviceDir) : null
}

export function detectNonBundledInstrumentations(
  pkg: PackageJsonShape,
  prismaClientVersion?: string | null,
): NonBundledInstrumentation[] {
  const deps = allDeps(pkg)
  const out: NonBundledInstrumentation[] = []
  if ('@prisma/client' in deps) {
    const prismaInstrVersion = prismaInstrumentationRange(deps['@prisma/client'], prismaClientVersion)
    // Below 4.2.0 Prisma has no tracing; the init warning says so.
    if (prismaInstrVersion) out.push({
      pkg: '@prisma/instrumentation',
      version: prismaInstrVersion,
      registration:
        "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
      exportName: 'PrismaInstrumentation',
    })
  }
  // The Nest instrumentation bundled by auto-instrumentations-node@0.55 only
  // supports @nestjs/core <11. Register the current package explicitly for
  // Nest 11 so SERVER spans retain the framework route template (ADR-155).
  if (getMajor(deps['@nestjs/core']) >= 11) {
    out.push({
      pkg: '@opentelemetry/instrumentation-nestjs-core',
      version: '^0.67.0',
      registration:
        "instrumentations.push(new (require('@opentelemetry/instrumentation-nestjs-core').NestInstrumentation)())",
      exportName: 'NestInstrumentation',
    })
  }
  return out
}

const OTEL_ENV: EnvEdit = {
  // ADR-069 §4 — endpoint moves into the per-package .env.neat (written
  // by the apply phase). The envEdits surface stays for the dry-run
  // patch render: it documents the key/value the user can inspect in the
  // generated .env.neat.
  file: null,
  key: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  value: 'http://localhost:4318/projects/<project>/v1/traces',
}

interface PackageJsonShape {
  name?: string
  type?: string
  main?: string
  bin?: string | Record<string, string>
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

// v0.4.4 — `OTEL_SERVICE_NAME` regains its proper semantic role: the
// ServiceNode id inside the project's graph, not the project name. v0.4.1
// papered over the missing routing key by writing the project basename here;
// the project-scoped OTLP URL (issue #367) means the URL carries the routing
// key and the env var goes back to naming the ServiceNode.
function serviceNodeName(pkg: PackageJsonShape, serviceDir: string): string {
  return pkg.name ?? path.basename(serviceDir)
}

// The URL routing key. When the orchestrator threads a project through we use
// it verbatim; ad-hoc / test usage falls back to the package's own name so
// the generated file is still well-formed.
function projectToken(
  pkg: PackageJsonShape,
  serviceDir: string,
  project: string | undefined,
): string {
  if (project && project.length > 0) return project
  return pkg.name ?? path.basename(serviceDir)
}

// Issue #370 — runtime-kind detection. The installer historically treated
// every JavaScript package as a Node service; Brief's frontend workspace
// showed that wrong assumption write `instrumentation-node/register` into a
// Vite browser bundle and an Expo React Native entry, where the Node SDK
// can't execute. Detection runs after framework dispatch (Next / Remix /
// SvelteKit / Nuxt / Astro all render server-side, so they classify as
// `node`); only the framework-less packages reach the bucket here.
type RuntimeKind = 'node' | 'browser-bundle' | 'react-native' | 'bun' | 'deno' | 'cloudflare-workers' | 'electron'

async function readJsonFile(p: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(p, 'utf8')
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

async function detectRuntimeKind(
  pkgRoot: string,
  pkg: PackageJsonShape,
): Promise<RuntimeKind> {
  const deps = allDeps(pkg)
  if ('react-native' in deps || 'expo' in deps) return 'react-native'
  // Expo apps sometimes carry the SDK only as a transitive dep but always
  // ship an `app.json` carrying an `expo` block — that's the canonical Expo
  // signal.
  const appJson = await readJsonFile(path.join(pkgRoot, 'app.json'))
  if (appJson && typeof appJson === 'object' && 'expo' in (appJson as Record<string, unknown>)) {
    return 'react-native'
  }
  if (
    (await exists(path.join(pkgRoot, 'vite.config.js'))) ||
    (await exists(path.join(pkgRoot, 'vite.config.ts'))) ||
    (await exists(path.join(pkgRoot, 'vite.config.mjs'))) ||
    'vite' in deps
  ) {
    return 'browser-bundle'
  }
  // Issues #389 #390 — out-of-scope runtime detection for BYO-OTel escape hatch.
  // Order: wrangler.toml first (Workers projects may also carry package.json),
  // then bun.lockb (Bun projects often have package.json too), then Deno signals.
  if (await exists(path.join(pkgRoot, 'wrangler.toml'))) return 'cloudflare-workers'
  if (await exists(path.join(pkgRoot, 'bun.lockb'))) return 'bun'
  if (
    (await exists(path.join(pkgRoot, 'deno.json'))) ||
    (await exists(path.join(pkgRoot, 'deno.lock')))
  ) {
    return 'deno'
  }
  const engines = (pkg as { engines?: Record<string, unknown> }).engines ?? {}
  if ('electron' in engines) return 'electron'
  return 'node'
}

// Issue #368 — `OTel deps in package.json` is no longer the signal for
// `already-instrumented`. The hook file is. Each `plan<Framework>` reads its
// canonical hook path off disk via `await exists(...)` before queueing the
// generated-file write, so deps-present-but-hook-absent correctly buckets
// the package as `instrumented` (the installer writes the hook), not
// `already-instrumented`. The next-deps-no-hook fixture in the contract
// suite locks this against regression.

async function readPackageJson(serviceDir: string): Promise<PackageJsonShape | null> {
  try {
    const raw = await fs.readFile(path.join(serviceDir, 'package.json'), 'utf8')
    return JSON.parse(raw) as PackageJsonShape
  } catch {
    return null
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

// Read a file's contents, or null when it doesn't exist. Used by the
// otel-init migration check (file-awareness.md §4) so a single read decides
// between write / migrate / preserve.
async function readFileMaybe(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return null
  }
}

// Decide what to do with the generated otel-init at `file`, given its rendered
// current contents. A missing file is written (skipIfExists honours a race
// where it appears between plan and apply). A NEAT-owned file (carries
// OTEL_INIT_HEADER) on an older template — no current stamp — is regenerated so
// a re-run upgrades the install. A current-stamp NEAT file is already current,
// and a hand-written init (no header) is never touched.
async function planOtelInitGeneration(
  file: string,
  contents: string,
): Promise<GeneratedFile | null> {
  const existing = await readFileMaybe(file)
  if (existing === null) {
    return { file, contents, skipIfExists: true }
  }
  if (existing.includes(OTEL_INIT_HEADER) && !existing.includes(OTEL_INIT_STAMP)) {
    return { file, contents, skipIfExists: false }
  }
  return null
}

async function detect(serviceDir: string): Promise<boolean> {
  const pkg = await readPackageJson(serviceDir)
  return pkg !== null && typeof pkg.name === 'string'
}

// Returns true when the currently-installed range and the registry-resolved
// expected range have no intersection — meaning the installed version is
// incompatible and an upgrade edit should be emitted.
function needsVersionUpgrade(installed: string, expected: string): boolean {
  return (
    !semver.satisfies(
      semver.minVersion(installed)?.version ?? installed,
      expected,
    ) && !semver.intersects(installed, expected)
  )
}

// ADR-073 §1 — Next.js detection. A package is Next-flavored when it
// declares `next` as a (dev)dependency AND ships a `next.config.{js,ts,mjs}`
// at the package root. Both are required: a stray `next` import without the
// config file isn't a Next app, and a config file without the dep is dead
// configuration.
const NEXT_CONFIG_CANDIDATES = ['next.config.js', 'next.config.ts', 'next.config.mjs']

async function findNextConfig(serviceDir: string): Promise<string | null> {
  for (const name of NEXT_CONFIG_CANDIDATES) {
    const candidate = path.join(serviceDir, name)
    if (await exists(candidate)) return candidate
  }
  return null
}

function hasNextDependency(pkg: PackageJsonShape): boolean {
  return (
    (pkg.dependencies?.next !== undefined) ||
    (pkg.devDependencies?.next !== undefined)
  )
}

// Read the merged dep + devDep map once per detection step. Framework checks
// only care about presence, not version.
function allDeps(pkg: PackageJsonShape): Record<string, string> {
  return { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
}

// Issue #545 — web-framework signals. When a package depends on one of these
// but the installer couldn't resolve an entry point, it's almost certainly a
// runnable app whose runtime layer is about to silently fail to engage rather
// than a true library. The orchestrator uses this to turn a quiet `lib-only N`
// tally into a loud, actionable line. Presence is enough — version doesn't
// matter for the warning.
const WEB_FRAMEWORK_DEPS = [
  'express',
  'fastify',
  'koa',
  '@hapi/hapi',
  'hapi',
  'restify',
  'connect',
  '@nestjs/core',
  'next',
  'hono',
  'elysia',
  'polka',
  'micro',
] as const

// Issue #570 — background-worker / queue-consumer signals. A package that
// pulls jobs off a queue or consumes a message bus is a runnable process, not
// a pure library: a lib-only classification on one of these is a missed entry
// just like a web framework, so it earns the same loud warning instead of a
// silent `lib-only N`. These sit alongside WEB_FRAMEWORK_DEPS rather than in
// the registry because they're an app-shape heuristic, not instrumentation
// coverage — the registry stays the single source of truth for what is/isn't
// observed (uninstrumentedLibraries below), and these only answer "is this a
// runnable app whose entry we failed to find?".
const WORKER_FRAMEWORK_DEPS = [
  'bullmq',
  'bull',
  'bee-queue',
  'agenda',
  'kafkajs',
  'amqplib',
  'amqp-connection-manager',
  'nats',
  'node-resque',
  'pg-boss',
  'graphile-worker',
] as const

// Every dependency family that marks a package as a runnable application
// (inbound web framework or background worker) rather than a library.
const APP_FRAMEWORK_DEPS = [...WEB_FRAMEWORK_DEPS, ...WORKER_FRAMEWORK_DEPS] as const

// The application-framework dependencies a package declares — the names the
// orchestrator puts in its warning so a lib-only-but-app-shaped package gets a
// specific recovery line ("depends on bullmq but neat couldn't resolve an
// entry") instead of a silent tally bump.
export function appFrameworkDependencies(pkg: PackageJsonShape): string[] {
  const deps = allDeps(pkg)
  return APP_FRAMEWORK_DEPS.filter((name) => name in deps)
}

// Issue #546 — libraries whose calls aren't observed by the default
// auto-instrumentation set. Resolved through the instrumentation registry (the
// single source of truth, contract §3) rather than a hardcoded list: a
// dependency whose registry coverage is `gap` produces no OBSERVED edges out of
// the box. `sqlite3` / `better-sqlite3` are the motivating cases — in-process
// drivers that never cross an instrumented wire. Returns the library names so
// the orchestrator can name them in its guidance line.
export function uninstrumentedLibraries(pkg: PackageJsonShape): string[] {
  const deps = allDeps(pkg)
  const out: string[] = []
  for (const [name, version] of Object.entries(deps)) {
    const entry = resolveRegistry(name, version)
    if (entry && entry.coverage === 'gap') out.push(name)
  }
  return out
}

// ADR-074 §3 — Remix detection. A package is Remix-flavored when it declares
// `remix` or any `@remix-run/*` package AND ships an entry-server file at one
// of the canonical paths (`app/entry.server.{ts,tsx,js,jsx}`).
const REMIX_ENTRY_CANDIDATES = [
  'app/entry.server.ts',
  'app/entry.server.tsx',
  'app/entry.server.js',
  'app/entry.server.jsx',
]

function hasRemixDependency(pkg: PackageJsonShape): boolean {
  const deps = allDeps(pkg)
  if ('remix' in deps) return true
  for (const name of Object.keys(deps)) {
    if (name.startsWith('@remix-run/')) return true
  }
  return false
}

async function findRemixEntry(serviceDir: string): Promise<string | null> {
  for (const rel of REMIX_ENTRY_CANDIDATES) {
    const candidate = path.join(serviceDir, rel)
    if (await exists(candidate)) return candidate
  }
  return null
}

// ADR-074 §3 — SvelteKit detection. `@sveltejs/kit` dep, plus either an
// existing `src/hooks.server.{ts,js}` or a top-level `svelte.config.{js,ts}`
// (the absent-hooks case where the installer creates the hook file).
const SVELTEKIT_HOOKS_CANDIDATES = ['src/hooks.server.ts', 'src/hooks.server.js']
const SVELTEKIT_CONFIG_CANDIDATES = ['svelte.config.js', 'svelte.config.ts']

function hasSvelteKitDependency(pkg: PackageJsonShape): boolean {
  return '@sveltejs/kit' in allDeps(pkg)
}

async function findSvelteKitHooks(serviceDir: string): Promise<string | null> {
  for (const rel of SVELTEKIT_HOOKS_CANDIDATES) {
    const candidate = path.join(serviceDir, rel)
    if (await exists(candidate)) return candidate
  }
  return null
}

async function findSvelteKitConfig(serviceDir: string): Promise<string | null> {
  for (const rel of SVELTEKIT_CONFIG_CANDIDATES) {
    const candidate = path.join(serviceDir, rel)
    if (await exists(candidate)) return candidate
  }
  return null
}

// ADR-074 §3 — Nuxt detection. `nuxt` dep + `nuxt.config.{ts,js,mjs}`.
const NUXT_CONFIG_CANDIDATES = ['nuxt.config.ts', 'nuxt.config.js', 'nuxt.config.mjs']

function hasNuxtDependency(pkg: PackageJsonShape): boolean {
  return 'nuxt' in allDeps(pkg)
}

async function findNuxtConfig(serviceDir: string): Promise<string | null> {
  for (const name of NUXT_CONFIG_CANDIDATES) {
    const candidate = path.join(serviceDir, name)
    if (await exists(candidate)) return candidate
  }
  return null
}

// ADR-074 §3 — Astro detection. `astro` dep + `astro.config.{mjs,ts,js}`.
const ASTRO_CONFIG_CANDIDATES = ['astro.config.mjs', 'astro.config.ts', 'astro.config.js']

function hasAstroDependency(pkg: PackageJsonShape): boolean {
  return 'astro' in allDeps(pkg)
}

async function findAstroConfig(serviceDir: string): Promise<string | null> {
  for (const name of ASTRO_CONFIG_CANDIDATES) {
    const candidate = path.join(serviceDir, name)
    if (await exists(candidate)) return candidate
  }
  return null
}

// Parse the leading major version out of a semver range like "^14.0.3" or
// "~15.0" or "15.0.0". Returns null when the range can't be read (workspace
// links, git refs, "*", etc.).
export function parseNextMajor(range: string | undefined): number | null {
  if (!range) return null
  const cleaned = range.trim().replace(/^[\^~>=<\s]+/, '')
  const match = cleaned.match(/^(\d+)/)
  if (!match) return null
  const n = Number(match[1])
  return Number.isFinite(n) ? n : null
}

async function isTypeScriptProject(serviceDir: string): Promise<boolean> {
  return exists(path.join(serviceDir, 'tsconfig.json'))
}

// ADR-069 §2 + ADR-070 + issue #545 #570 — entry resolution: pkg.main →
// pkg.bin → scripts.start → scripts.dev → src/index.* →
// src/{server,main,app,worker}.* → root {server,app,main,worker}.* →
// root index.*. `pkg.main` is only accepted when
// the file it names actually exists; a stale `main` (e.g. `dist/index.js` that
// hasn't been built, or a leftover that was deleted) falls through to the rest
// of the chain rather than marking the package lib-only. Returns the absolute
// path to the resolved entry, or null when the package is lib-only (no
// resolvable entry).
const INDEX_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs']
const INDEX_CANDIDATES = INDEX_EXTENSIONS.map((ext) => `index${ext}`)
const SRC_INDEX_CANDIDATES = INDEX_EXTENSIONS.map((ext) => `src/index${ext}`)
// `worker` joins the named set (issue #570) — a background-queue worker
// (bullmq, kafkajs, …) is a runnable process whose entry conventionally lives
// in `worker.{js,ts}`, never under `index`. Without it the worker fell to
// lib-only and its runtime layer silently never engaged.
const SRC_NAMED_CANDIDATES = ['server', 'main', 'app', 'worker'].flatMap((name) =>
  INDEX_EXTENSIONS.map((ext) => `src/${name}${ext}`),
)
// Issue #545 / #570 — a runnable app commonly keeps its entry at the repo root
// under a conventional name (`server.js`, `app.js`, `main.js`, or `worker.js`
// for a queue consumer) with no `scripts.start` and a `pkg.main` that points at
// a build output that doesn't exist yet. Those shapes resolved to lib-only
// before — the runtime layer never engaged. Root named candidates sit just
// before the `index.*` root fallback so they're the last resort after the
// manifest/script/src signals, but still keep the app from silently dropping
// out of instrumentation.
const ROOT_NAMED_CANDIDATES = ['server', 'app', 'main', 'worker'].flatMap((name) =>
  INDEX_EXTENSIONS.map((ext) => `${name}${ext}`),
)

// ADR-070 — script-entry tokeniser. Launchers and similar wrappers we strip
// before reading the first file-shaped argument. Anything not in this set is
// treated as a candidate entry if it looks like a relative file path.
const SCRIPT_LAUNCHERS = new Set([
  'node',
  'ts-node',
  'tsx',
  'ts-node-dev',
  'nodemon',
  'npx',
  'pnpm',
  'yarn',
  'npm',
  'cross-env',
  'dotenv',
  '--',
])

const PRELOAD_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader'])

// True when the token resembles a path inside the package — contains a `/` or
// ends in one of the JS/TS extensions we instrument.
function looksLikeEntryPath(token: string): boolean {
  if (token.length === 0) return false
  if (token.startsWith('-')) return false
  if (token.includes('=')) return false // env-var assignments
  if (token.includes('/')) return true
  return /\.(?:m?[jt]sx?|c[jt]s)$/.test(token)
}

// Bail when the script chains commands or pipes — those scripts mean an
// orchestrator runs multiple things and our heuristic can't pick safely.
function scriptHasShellChain(script: string): boolean {
  return /(?:&&|\|\||;|\|(?!\|))/.test(script)
}

// Pull the first file-shaped argument out of a script invocation, after
// stripping recognised launchers and inline env-var assignments. Returns
// undefined when no candidate surfaces (or when shell chaining bails us out).
export function entryFromScript(script: string | undefined): string | undefined {
  if (!script) return undefined
  if (scriptHasShellChain(script)) return undefined
  const tokens = script.split(/\s+/).filter((t) => t.length > 0)
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k]!
    const lower = token.toLowerCase()
    if (SCRIPT_LAUNCHERS.has(lower)) continue
    // A preload's module (`--require x`, `--import x`, the ADR-322 start-path
    // edit among them) is not the entry; skip it with its flag.
    if (PRELOAD_FLAGS.has(lower)) {
      k++
      continue
    }
    // Strip a leading `./` so the existence check resolves cleanly.
    const cleaned = token.startsWith('./') ? token.slice(2) : token
    if (looksLikeEntryPath(cleaned)) return cleaned
  }
  return undefined
}

export async function resolveEntry(
  serviceDir: string,
  pkg: PackageJsonShape,
): Promise<string | null> {
  // 1) pkg.main — but only when it actually exists on disk (ADR-070).
  if (typeof pkg.main === 'string' && pkg.main.length > 0) {
    const candidate = path.resolve(serviceDir, pkg.main)
    if (await exists(candidate)) return candidate
    // Manifest points main at a missing build output (e.g. dist/index.js
    // pre-build). Fall through to bin/scripts/src heuristics rather than
    // marking lib-only.
  }
  // 2) pkg.bin (string or pkg.name-keyed map).
  if (pkg.bin) {
    let binEntry: string | undefined
    if (typeof pkg.bin === 'string') {
      binEntry = pkg.bin
    } else if (pkg.name && typeof pkg.bin[pkg.name] === 'string') {
      binEntry = pkg.bin[pkg.name]
    } else {
      const first = Object.values(pkg.bin)[0]
      if (typeof first === 'string') binEntry = first
    }
    if (binEntry) {
      const candidate = path.resolve(serviceDir, binEntry)
      if (await exists(candidate)) return candidate
    }
  }
  // 3) scripts.start — ADR-070.
  const startEntry = entryFromScript(pkg.scripts?.start)
  if (startEntry) {
    const candidate = path.resolve(serviceDir, startEntry)
    if (await exists(candidate)) return candidate
  }
  // 4) scripts.dev — ADR-070.
  const devEntry = entryFromScript(pkg.scripts?.dev)
  if (devEntry) {
    const candidate = path.resolve(serviceDir, devEntry)
    if (await exists(candidate)) return candidate
  }
  // 5) src/index.* — ADR-070.
  for (const rel of SRC_INDEX_CANDIDATES) {
    const candidate = path.join(serviceDir, rel)
    if (await exists(candidate)) return candidate
  }
  // 6) src/server.*, src/main.*, src/app.*, src/worker.* — ADR-070 + #570.
  for (const rel of SRC_NAMED_CANDIDATES) {
    const candidate = path.join(serviceDir, rel)
    if (await exists(candidate)) return candidate
  }
  // 7) root server.*, app.*, main.*, worker.* — issue #545 / #570. Common for
  // a runnable app or queue worker whose entry sits at the repo root.
  for (const rel of ROOT_NAMED_CANDIDATES) {
    const candidate = path.join(serviceDir, rel)
    if (await exists(candidate)) return candidate
  }
  // 8) root index.* — original ADR-069 §3 fallback.
  for (const name of INDEX_CANDIDATES) {
    const candidate = path.join(serviceDir, name)
    if (await exists(candidate)) return candidate
  }
  return null
}

// ADR-069 §1, §3 — dispatch by entry extension + pkg.type.
type EntryFlavor = 'cjs' | 'esm' | 'ts' | 'ts-cjs'

export function dispatchEntry(entryFile: string, pkg: PackageJsonShape): EntryFlavor {
  const ext = path.extname(entryFile).toLowerCase()
  if (ext === '.ts' || ext === '.tsx') return pkg.type === 'module' ? 'ts' : 'ts-cjs'
  if (ext === '.mjs') return 'esm'
  if (ext === '.cjs') return 'cjs'
  // .js — disambiguate on pkg.type. "module" → ESM, anything else → CJS.
  return pkg.type === 'module' ? 'esm' : 'cjs'
}

// Generated-file basename per flavor.
function otelInitFilename(flavor: EntryFlavor): string {
  if (flavor === 'ts' || flavor === 'ts-cjs') return 'otel-init.ts'
  if (flavor === 'esm') return 'otel-init.mjs'
  return 'otel-init.cjs'
}

function otelInitContents(flavor: EntryFlavor): string {
  if (flavor === 'ts') return OTEL_INIT_TS
  if (flavor === 'ts-cjs') return OTEL_INIT_TS_CJS
  if (flavor === 'esm') return OTEL_INIT_ESM
  return OTEL_INIT_CJS
}

// Build the injection line per flavor. The relative path is computed against
// the entry's directory so the injection works regardless of the entry's
// depth inside the package.
export function injectionLine(
  flavor: EntryFlavor,
  entryFile: string,
  otelInitFile: string,
): string {
  let rel = path.relative(path.dirname(entryFile), otelInitFile)
  if (!rel.startsWith('.')) rel = `./${rel}`
  // Normalize to forward slashes for cross-platform module specifiers.
  rel = rel.split(path.sep).join('/')
  if (flavor === 'cjs') return `require('${rel}')`
  if (flavor === 'esm') return `import '${rel}'`
  // TS: drop the .ts extension so the resolver doesn't choke on it under
  // either tsc-output or runtime-loader pipelines.
  const tsRel = rel.replace(/\.ts$/, '')
  return `import '${tsRel}'`
}

// Detect whether a given line already matches an injection of our otel-init.
// Used for the entry-point idempotency check (ADR-069 §6).
function lineIsOtelInjection(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length === 0) return false
  // Match require('./otel-init…') and import './otel-init…' shapes.
  return /(?:require\(|import\s+)['"]\.\/otel-init[^'"]*['"]/.test(trimmed)
}

// `create-next-app --src-dir` puts source under `src/` and Next then resolves
// the instrumentation hook from `src/instrumentation.ts`. Routing the
// generated files to root in that case means the hook never loads. We detect
// src-layout by the presence of `src/app/` or `src/pages/` AND the absence of
// the same at the package root — a project with both is treated as flat, the
// safer default for monorepos that vendor a `src/` subpackage.
async function detectsSrcLayout(serviceDir: string): Promise<boolean> {
  const [hasSrcApp, hasSrcPages, hasRootApp, hasRootPages] = await Promise.all([
    exists(path.join(serviceDir, 'src', 'app')),
    exists(path.join(serviceDir, 'src', 'pages')),
    exists(path.join(serviceDir, 'app')),
    exists(path.join(serviceDir, 'pages')),
  ])
  return (hasSrcApp || hasSrcPages) && !hasRootApp && !hasRootPages
}

// ADR-073 §1 / ADR-126 — Next.js apply path. Emits `instrumentation.{ts,js}`,
// `instrumentation.node.{ts,js}`, and `instrumentation.edge.{ts,js}` at the
// package root (or under `src/` for `--src-dir` layouts), plus `.env.neat`
// co-located with them. Skips entry-point injection entirely — Next loads
// the instrumentation file through its own runtime hook. Queues a
// next.config edit only when the declared major is < 15 (the flag is
// on-by-default from Next 15 on).
async function planNext(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  nextConfigPath: string,
  project: string | undefined,
): Promise<InstallPlan> {
  const useTs = await isTypeScriptProject(serviceDir)
  const srcLayout = await detectsSrcLayout(serviceDir)
  // Co-locate the generated files with where Next looks for the hook. When
  // src-layout is detected the framework resolves `src/instrumentation.{ts,js}`
  // and we route the .env.neat alongside so an operator reading the codebase
  // finds the wiring in one place. The flat layout keeps the existing root
  // placement.
  const baseDir = srcLayout ? path.join(serviceDir, 'src') : serviceDir
  const instrumentationFile = path.join(baseDir, useTs ? 'instrumentation.ts' : 'instrumentation.js')
  const instrumentationNodeFile = path.join(
    baseDir,
    useTs ? 'instrumentation.node.ts' : 'instrumentation.node.js',
  )
  const instrumentationEdgeFile = path.join(
    baseDir,
    useTs ? 'instrumentation.edge.ts' : 'instrumentation.edge.js',
  )
  const envNeatFile = path.join(baseDir, '.env.neat')

  // Dependency edits — `dotenv` is gone repo-wide from v0.4.4 (issue #369),
  // so SDK_PACKAGES has the three OTel packages the apply phase adds and the
  // Next branch shares the same loop as every other framework. Issue #376
  // adds non-bundled instrumentations (Prisma in v0.4.5) — each detected
  // entry contributes one dep + one registration line into the generated
  // instrumentation.node file.
  const existingDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  const dependencyEdits: DependencyEdit[] = []
  for (const sdk of SDK_PACKAGES) {
    if (sdk.name in existingDeps) {
      if (needsVersionUpgrade(existingDeps[sdk.name]!, sdk.version)) {
        dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: sdk.name, version: sdk.version, fromVersion: existingDeps[sdk.name]! })
      }
      continue
    }
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: sdk.name, version: sdk.version })
  }
  // ADR-126 — `@vercel/otel` lands only for the edge file's sake, read from
  // NEXT_EDGE_PACKAGES rather than SDK_PACKAGES. Same existing-deps / upgrade
  // check as the loop above so a project that already depends on
  // `@vercel/otel` (e.g. it already had ambient Vercel tracing) doesn't get a
  // redundant or downgrading edit.
  for (const sdk of NEXT_EDGE_PACKAGES) {
    if (sdk.name in existingDeps) {
      if (needsVersionUpgrade(existingDeps[sdk.name]!, sdk.version)) {
        dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: sdk.name, version: sdk.version, fromVersion: existingDeps[sdk.name]! })
      }
      continue
    }
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: sdk.name, version: sdk.version })
  }
  const nonBundled = detectNonBundledInstrumentations(pkg, await prismaClientVersionFor(serviceDir, pkg))
  for (const inst of nonBundled) {
    if (inst.pkg in existingDeps) {
      if (needsVersionUpgrade(existingDeps[inst.pkg]!, inst.version)) {
        dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: inst.pkg, version: inst.version, fromVersion: existingDeps[inst.pkg]! })
      }
      continue
    }
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: inst.pkg, version: inst.version })
  }

  // Generated files — instrumentation pair + .env.neat. Existing files are
  // preserved (skipIfExists honours user customisations and keeps the apply
  // phase idempotent per ADR-069 §6). The instrumentation.node template
  // carries `__SERVICE_NAME__` (the ServiceNode id) and `__PROJECT__` (the
  // registered project basename — the URL routing key) placeholders we
  // substitute here so the bundler-survivable `process.env.X ||=` lines land
  // with both values verbatim.
  const svcName = serviceNodeName(pkg, serviceDir)
  const projectName = projectToken(pkg, serviceDir, project)
  const registrations = nonBundled.map((i) => i.registration)
  const generatedFiles: GeneratedFile[] = []
  if (!(await exists(instrumentationFile))) {
    generatedFiles.push({
      file: instrumentationFile,
      contents: useTs ? NEXT_INSTRUMENTATION_TS : NEXT_INSTRUMENTATION_JS,
      skipIfExists: true,
    })
  }
  if (!(await exists(instrumentationNodeFile))) {
    generatedFiles.push({
      file: instrumentationNodeFile,
      contents: renderNextInstrumentationNode(
        useTs ? NEXT_INSTRUMENTATION_NODE_TS : NEXT_INSTRUMENTATION_NODE_JS,
        svcName,
        projectName,
        registrations,
      ),
      skipIfExists: true,
    })
  }
  // ADR-126 — the edge-runtime file. Same substitution style as the Node
  // file (renderFrameworkOtelInit does the same __SERVICE_NAME__/__PROJECT__
  // regex replace renderNextInstrumentationNode does), same skipIfExists
  // idempotency so a re-run never clobbers a hand-edited registerOTel() call.
  if (!(await exists(instrumentationEdgeFile))) {
    generatedFiles.push({
      file: instrumentationEdgeFile,
      contents: renderFrameworkOtelInit(
        useTs ? NEXT_INSTRUMENTATION_EDGE_TS : NEXT_INSTRUMENTATION_EDGE_JS,
        svcName,
        projectName,
      ),
      skipIfExists: true,
    })
  }
  if (!(await exists(envNeatFile))) {
    generatedFiles.push({
      file: envNeatFile,
      contents: renderEnvNeat(svcName, projectName),
      skipIfExists: true,
    })
  }

  // ADR-073 §1 — `experimental.instrumentationHook: true` is required for
  // Next 13 / 14 and a no-op on Next 15+. Plan the edit only when the
  // declared major is < 15 and the flag isn't already present.
  let nextConfigEdit: InstallPlan['nextConfigEdit']
  const nextRange = pkg.dependencies?.next ?? pkg.devDependencies?.next
  const nextMajor = parseNextMajor(nextRange)
  if (nextMajor !== null && nextMajor < 15) {
    try {
      const raw = await fs.readFile(nextConfigPath, 'utf8')
      if (!raw.includes('instrumentationHook')) {
        nextConfigEdit = {
          file: nextConfigPath,
          reason: `enable experimental.instrumentationHook (Next ${nextMajor} requires the opt-in flag)`,
        }
      }
    } catch {
      // Config disappeared between detect and plan. Skip the edit.
    }
  }

  const empty =
    dependencyEdits.length === 0 &&
    generatedFiles.length === 0 &&
    nextConfigEdit === undefined

  if (empty) {
    return {
      language: 'javascript',
      serviceDir,
      dependencyEdits: [],
      entrypointEdits: [],
      envEdits: [],
      generatedFiles: [],
      framework: 'next',
    }
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits: [],
    envEdits: [OTEL_ENV],
    generatedFiles,
    framework: 'next',
    ...(nextConfigEdit ? { nextConfigEdit } : {}),
  }
}

// ── Meta-framework planners (ADR-074 §3). ───────────────────────────────
//
// Each planner mirrors planNext's shape: build dep edits via the same
// SDK_PACKAGES + existing-deps filter, queue generated files for the
// framework-canonical hook surface, record `framework: '<name>'`, never
// inject into pkg.main. Idempotency rides on `skipIfExists` for generated
// files and on a re-read header-grep for the inject-into-existing case.

function buildDependencyEdits(
  pkg: PackageJsonShape,
  manifestPath: string,
): DependencyEdit[] {
  const existingDeps = allDeps(pkg)
  const edits: DependencyEdit[] = []
  for (const sdk of SDK_PACKAGES) {
    if (sdk.name in existingDeps) continue
    edits.push({
      file: manifestPath,
      kind: 'add',
      name: sdk.name,
      version: sdk.version,
    })
  }
  return edits
}

async function queueEnvNeat(
  serviceDir: string,
  pkg: PackageJsonShape,
  project: string | undefined,
  generatedFiles: GeneratedFile[],
): Promise<void> {
  const envNeatFile = path.join(serviceDir, '.env.neat')
  if (!(await exists(envNeatFile))) {
    generatedFiles.push({
      file: envNeatFile,
      contents: renderEnvNeat(
        serviceNodeName(pkg, serviceDir),
        projectToken(pkg, serviceDir, project),
      ),
      skipIfExists: true,
    })
  }
}

function renderFrameworkOtelInitForPkg(
  template: string,
  pkg: PackageJsonShape,
  serviceDir: string,
  project: string | undefined,
): string {
  return renderFrameworkOtelInit(
    template,
    serviceNodeName(pkg, serviceDir),
    projectToken(pkg, serviceDir, project),
  )
}

function fileImportsOtelHook(raw: string, specifiers: readonly string[]): boolean {
  const lines = raw.split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    for (const spec of specifiers) {
      const escaped = spec.replace(/\./g, '\\.')
      const pattern = new RegExp(
        `(?:import\\s+['"]${escaped}['"]|require\\(['"]${escaped}['"]\\))`,
      )
      if (pattern.test(trimmed)) return true
    }
  }
  return false
}

async function planRemix(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  entryFile: string,
  project: string | undefined,
): Promise<InstallPlan> {
  const useTs = await isTypeScriptProject(serviceDir)
  const otelServerFile = path.join(
    serviceDir,
    useTs ? 'app/otel.server.ts' : 'app/otel.server.js',
  )

  const dependencyEdits = buildDependencyEdits(pkg, manifestPath)
  const generatedFiles: GeneratedFile[] = []

  if (!(await exists(otelServerFile))) {
    generatedFiles.push({
      file: otelServerFile,
      contents: renderFrameworkOtelInitForPkg(
        useTs ? REMIX_OTEL_SERVER_TS : REMIX_OTEL_SERVER_JS,
        pkg,
        serviceDir,
        project,
      ),
      skipIfExists: true,
    })
  }
  await queueEnvNeat(serviceDir, pkg, project, generatedFiles)

  const entrypointEdits: EntrypointEdit[] = []
  try {
    const raw = await fs.readFile(entryFile, 'utf8')
    if (!fileImportsOtelHook(raw, ['./otel.server'])) {
      const lines = raw.split(/\r?\n/)
      const firstReal = lines[0]?.startsWith('#!') ? lines[1] ?? '' : lines[0] ?? ''
      entrypointEdits.push({
        file: entryFile,
        before: firstReal,
        after: "import './otel.server'",
      })
    }
  } catch {
    // Entry file disappeared between detect and plan; fall through.
  }

  const empty =
    dependencyEdits.length === 0 &&
    generatedFiles.length === 0 &&
    entrypointEdits.length === 0

  if (empty) {
    return {
      language: 'javascript',
      serviceDir,
      dependencyEdits: [],
      entrypointEdits: [],
      envEdits: [],
      generatedFiles: [],
      framework: 'remix',
    }
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits,
    envEdits: [OTEL_ENV],
    generatedFiles,
    framework: 'remix',
  }
}

async function planSvelteKit(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  hooksFile: string | null,
  project: string | undefined,
): Promise<InstallPlan> {
  const useTs = await isTypeScriptProject(serviceDir)
  const otelInitFile = path.join(
    serviceDir,
    useTs ? 'src/otel-init.ts' : 'src/otel-init.js',
  )
  const resolvedHooksFile =
    hooksFile ??
    path.join(serviceDir, useTs ? 'src/hooks.server.ts' : 'src/hooks.server.js')

  const dependencyEdits = buildDependencyEdits(pkg, manifestPath)
  const generatedFiles: GeneratedFile[] = []
  const entrypointEdits: EntrypointEdit[] = []

  if (!(await exists(otelInitFile))) {
    generatedFiles.push({
      file: otelInitFile,
      contents: renderFrameworkOtelInitForPkg(
        useTs ? SVELTEKIT_OTEL_INIT_TS : SVELTEKIT_OTEL_INIT_JS,
        pkg,
        serviceDir,
        project,
      ),
      skipIfExists: true,
    })
  }
  await queueEnvNeat(serviceDir, pkg, project, generatedFiles)

  if (hooksFile === null) {
    generatedFiles.push({
      file: resolvedHooksFile,
      contents: useTs ? SVELTEKIT_HOOKS_SERVER_TS : SVELTEKIT_HOOKS_SERVER_JS,
      skipIfExists: true,
    })
  } else {
    try {
      const raw = await fs.readFile(hooksFile, 'utf8')
      if (!fileImportsOtelHook(raw, ['./otel-init'])) {
        const lines = raw.split(/\r?\n/)
        const firstReal = lines[0]?.startsWith('#!') ? lines[1] ?? '' : lines[0] ?? ''
        entrypointEdits.push({
          file: hooksFile,
          before: firstReal,
          after: "import './otel-init'",
        })
      }
    } catch {
      // Disappeared between detect and plan; fall through.
    }
  }

  const empty =
    dependencyEdits.length === 0 &&
    generatedFiles.length === 0 &&
    entrypointEdits.length === 0

  if (empty) {
    return {
      language: 'javascript',
      serviceDir,
      dependencyEdits: [],
      entrypointEdits: [],
      envEdits: [],
      generatedFiles: [],
      framework: 'sveltekit',
    }
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits,
    envEdits: [OTEL_ENV],
    generatedFiles,
    framework: 'sveltekit',
  }
}

async function planNuxt(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  project: string | undefined,
): Promise<InstallPlan> {
  const useTs = await isTypeScriptProject(serviceDir)
  const otelPluginFile = path.join(
    serviceDir,
    useTs ? 'server/plugins/otel.ts' : 'server/plugins/otel.js',
  )
  const otelInitFile = path.join(
    serviceDir,
    useTs ? 'server/plugins/otel-init.ts' : 'server/plugins/otel-init.js',
  )

  const dependencyEdits = buildDependencyEdits(pkg, manifestPath)
  const generatedFiles: GeneratedFile[] = []

  if (!(await exists(otelInitFile))) {
    generatedFiles.push({
      file: otelInitFile,
      contents: renderFrameworkOtelInitForPkg(
        useTs ? NUXT_OTEL_INIT_TS : NUXT_OTEL_INIT_JS,
        pkg,
        serviceDir,
        project,
      ),
      skipIfExists: true,
    })
  }
  if (!(await exists(otelPluginFile))) {
    generatedFiles.push({
      file: otelPluginFile,
      contents: useTs ? NUXT_OTEL_PLUGIN_TS : NUXT_OTEL_PLUGIN_JS,
      skipIfExists: true,
    })
  }
  await queueEnvNeat(serviceDir, pkg, project, generatedFiles)

  const empty = dependencyEdits.length === 0 && generatedFiles.length === 0

  if (empty) {
    return {
      language: 'javascript',
      serviceDir,
      dependencyEdits: [],
      entrypointEdits: [],
      envEdits: [],
      generatedFiles: [],
      framework: 'nuxt',
    }
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits: [],
    envEdits: [OTEL_ENV],
    generatedFiles,
    framework: 'nuxt',
  }
}

const ASTRO_MIDDLEWARE_CANDIDATES = ['src/middleware.ts', 'src/middleware.js']

async function findAstroMiddleware(serviceDir: string): Promise<string | null> {
  for (const rel of ASTRO_MIDDLEWARE_CANDIDATES) {
    const candidate = path.join(serviceDir, rel)
    if (await exists(candidate)) return candidate
  }
  return null
}

async function planAstro(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  project: string | undefined,
): Promise<InstallPlan> {
  const useTs = await isTypeScriptProject(serviceDir)
  const otelInitFile = path.join(
    serviceDir,
    useTs ? 'src/otel-init.ts' : 'src/otel-init.js',
  )
  const existingMiddleware = await findAstroMiddleware(serviceDir)
  const middlewareFile =
    existingMiddleware ??
    path.join(serviceDir, useTs ? 'src/middleware.ts' : 'src/middleware.js')

  const dependencyEdits = buildDependencyEdits(pkg, manifestPath)
  const generatedFiles: GeneratedFile[] = []
  const entrypointEdits: EntrypointEdit[] = []

  if (!(await exists(otelInitFile))) {
    generatedFiles.push({
      file: otelInitFile,
      contents: renderFrameworkOtelInitForPkg(
        useTs ? ASTRO_OTEL_INIT_TS : ASTRO_OTEL_INIT_JS,
        pkg,
        serviceDir,
        project,
      ),
      skipIfExists: true,
    })
  }
  await queueEnvNeat(serviceDir, pkg, project, generatedFiles)

  if (existingMiddleware === null) {
    generatedFiles.push({
      file: middlewareFile,
      contents: useTs ? ASTRO_MIDDLEWARE_TS : ASTRO_MIDDLEWARE_JS,
      skipIfExists: true,
    })
  } else {
    try {
      const raw = await fs.readFile(existingMiddleware, 'utf8')
      if (!fileImportsOtelHook(raw, ['./otel-init'])) {
        const lines = raw.split(/\r?\n/)
        const firstReal = lines[0]?.startsWith('#!') ? lines[1] ?? '' : lines[0] ?? ''
        entrypointEdits.push({
          file: existingMiddleware,
          before: firstReal,
          after: "import './otel-init'",
        })
      }
    } catch {
      // Disappeared between detect and plan; fall through.
    }
  }

  const empty =
    dependencyEdits.length === 0 &&
    generatedFiles.length === 0 &&
    entrypointEdits.length === 0

  if (empty) {
    return {
      language: 'javascript',
      serviceDir,
      dependencyEdits: [],
      entrypointEdits: [],
      envEdits: [],
      generatedFiles: [],
      framework: 'astro',
    }
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits,
    envEdits: [OTEL_ENV],
    generatedFiles,
    framework: 'astro',
  }
}

type FrameworkDispatch = () => Promise<InstallPlan>

// ADR-073 §1 + ADR-074 §3 — framework signal lookup. Returns a thunk that
// invokes the framework-specific planner when a match lands, or null when
// none do. Detection precedence is Next → Remix → SvelteKit → Nuxt → Astro;
// the chain bails on the first match. Pulled out of `plan()` so issue
// #375's lib-only check can see the framework signal upfront — a package
// with no framework hook AND no Node entry buckets as lib-only regardless
// of stray Vite config or Expo deps.
async function findFrameworkDispatch(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  project: string | undefined,
): Promise<FrameworkDispatch | null> {
  if (hasNextDependency(pkg)) {
    const nextConfig = await findNextConfig(serviceDir)
    if (nextConfig) {
      return () => planNext(serviceDir, pkg, manifestPath, nextConfig, project)
    }
  }
  if (hasRemixDependency(pkg)) {
    const remixEntry = await findRemixEntry(serviceDir)
    if (remixEntry) {
      return () => planRemix(serviceDir, pkg, manifestPath, remixEntry, project)
    }
  }
  if (hasSvelteKitDependency(pkg)) {
    const hooks = await findSvelteKitHooks(serviceDir)
    const config = await findSvelteKitConfig(serviceDir)
    if (hooks || config) {
      return () => planSvelteKit(serviceDir, pkg, manifestPath, hooks, project)
    }
  }
  if (hasNuxtDependency(pkg)) {
    const nuxtConfig = await findNuxtConfig(serviceDir)
    if (nuxtConfig) {
      return () => planNuxt(serviceDir, pkg, manifestPath, project)
    }
  }
  if (hasAstroDependency(pkg)) {
    const astroConfig = await findAstroConfig(serviceDir)
    if (astroConfig) {
      return () => planAstro(serviceDir, pkg, manifestPath, project)
    }
  }
  return null
}

// ADR-232 — the attachment package the user's app loads via NODE_OPTIONS.
// Adding it as a dependency is the only manifest touch attachment makes. It
// ships in the release lockstep, so the range is this core's own version: the
// otel-node that was published alongside it.
const ATTACH_PACKAGE_NAME = '@neat.is/otel-node'

export function attachPackageRange(coreVersion: string = readPackageVersion()): string {
  return semver.valid(coreVersion) ? `^${coreVersion}` : 'latest'
}

// A Next.js app started by its own server file (`node server.js`) serves some routes itself. Under the hook those are
// traced only once \`http\` is loaded after the SDK starts, so the plan says so in one line, with the start command
// that traces them from the first request. Putting that preload on the start is a later change.
function customServerNotes(serviceDir: string, pkg: PackageJsonShape): string[] {
  const out: string[] = []
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    if (!/^(?:start|dev|serve|start:[\w-]+)$/.test(name)) continue
    const m = /^(?:node|tsx|ts-node)\s+(?:--[\w-]+(?:=\S+)?\s+)*([\w./-]+\.(?:[cm]?js|[cm]?ts))\b(.*)$/.exec(cmd.trim())
    if (!m) continue
    const esm = pkg.type === 'module' || /\.m[jt]s$/.test(m[1]!)
    const flag = esm ? '--import' : '--require'
    out.push(
      `${serviceDir}: \`${name}\` runs a custom server (${m[1]}); its own routes are traced only once http is loaded after startup. To trace them from the first request, start it with: NODE_OPTIONS="${flag} @neat.is/otel-node/register" ${cmd.trim()}`,
    )
  }
  return out
}

// A package NEAT's hooks patch, by the instrumentation registry: an OpenTelemetry auto-instrumentation, a vendor's
// own (Prisma), or one @neat.is/otel-node ships. A package traced only through its HTTP calls, or not at all, isn't.
export function keptOutOfBundles(name: string): boolean {
  const entry = resolveRegistry(name)
  if (!entry) return false
  if (entry.coverage === 'bundled' || entry.coverage === 'first-party') return true
  return entry.coverage === 'third-party' && entry.instrumentation_package === NEXT_HOOK_PACKAGE
}

// The first @neat.is/otel-node release with the /next entry the hook loads (0.14.5 and earlier have none).
export const FIRST_OTEL_NODE_WITH_NEXT = '0.14.6'

// Whether a declared range can resolve to an otel-node without the /next entry: its lowest version is below the
// first one that has it. Compared with that fixed version, never this release's, so a later release doesn't edit a
// range that already works (which would leave package.json and the lockfile apart and fail \`npm ci\`). A range NEAT
// can't read (workspace:, file:, a tag) is the app's own choice and left alone.
export function rangeMissesNextEntry(declared: string, floor: string = FIRST_OTEL_NODE_WITH_NEXT): boolean {
  if (!semver.validRange(declared)) return false
  const min = semver.minVersion(declared)
  return min !== null && semver.lt(min, floor)
}

// The raised range, in the declared one's style: an exact version stays exact, any range becomes a caret.
export function raisedOtelNodeRange(declared: string, coreVersion: string = readPackageVersion()): string {
  const to = semver.gte(coreVersion, FIRST_OTEL_NODE_WITH_NEXT) ? coreVersion : FIRST_OTEL_NODE_WITH_NEXT
  return semver.valid(declared.trim()) ? to : `^${to}`
}

// ADR-335 (sdk-install.md, Framework hooks): by attachment, a Next.js app gets
// its own instrumentation hook as a new file, `@neat.is/otel-node` in
// next.config's serverExternalPackages, and the dependency. Anything NEAT
// can't place is listed as unplaced with the lines to add, and then nothing is
// written for the package.
async function planNextHook(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  nextConfigPath: string,
  extractedName: string | undefined,
): Promise<InstallPlan> {
  const svcName = extractedName ?? serviceNodeName(pkg, serviceDir)
  const existingDeps = allDeps(pkg)
  const startPath: StartPathPlan = { edits: [], carried: [], unplaced: [] }
  const notAttached = (): InstallPlan => ({
    language: 'javascript',
    serviceDir,
    dependencyEdits: [],
    entrypointEdits: [],
    envEdits: [],
    generatedFiles: [],
    framework: 'next',
    startPath,
    startUnplaced: { packages: [] },
  })

  // An app that already starts @vercel/otel has an SDK: no second one.
  const preloaded = tracerInScripts(pkg.scripts)
  const declaredTracer = tracerInDeps(existingDeps) ?? (preloaded ? `${preloaded.tracer} (preloaded by its \`${preloaded.script}\` script)` : undefined)
  if (declaredTracer) {
    startPath.unplaced.push({
      file: manifestPath,
      where: 'Next.js instrumentation hook',
      command: nextHookLines(svcName),
      reason: `the app declares ${declaredTracer}, which can start a tracer of its own, so NEAT changed nothing: two SDKs in one process stop one of them tracing. Point that tracer's OTLP exporter at NEAT (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS), or, if it starts no OpenTelemetry SDK in the server, add these lines as the first statement of the hook's register(), add '${NEXT_HOOK_PACKAGE}' to serverExternalPackages and package.json, install, then re-run \`neat init --apply\``,
    })
    return notAttached()
  }

  const version = await nextVersion(serviceDir, pkg.dependencies?.next ?? pkg.devDependencies?.next)
  const support = nextHookSupport(version)
  if (support !== 'hook') {
    startPath.unplaced.push({
      file: nextConfigPath,
      where: 'Next.js instrumentation hook',
      command:
        support === 'flagged'
          ? `experimental: { instrumentationHook: true, serverComponentsExternalPackages: ['${NEXT_HOOK_PACKAGE}'] }`
          : '',
      reason:
        support === 'flagged'
          ? `Next ${version} loads the instrumentation hook only with experimental.instrumentationHook, and keeps packages external with experimental.serverComponentsExternalPackages; NEAT edits neither`
          : `Next ${version} has no instrumentation hook (it arrived in 13.4)`,
    })
    return notAttached()
  }

  // The hook file: carried when one already starts NEAT, unplaced when another exists.
  const srcLayout = await detectsSrcLayout(serviceDir)
  const hookDir = srcLayout ? path.join(serviceDir, 'src') : serviceDir
  const nonBundled = detectNonBundledInstrumentations(pkg, await prismaClientVersionFor(serviceDir, pkg))
  const instrumentationSpecs = nonBundled.map((i) => `${i.pkg}#${i.exportName}`)
  const existingHooks: Array<{ file: string; raw: string }> = []
  for (const dir of [serviceDir, path.join(serviceDir, 'src')]) {
    for (const name of NEXT_HOOK_NAMES) {
      const file = path.join(dir, name)
      const raw = await readFileMaybe(file)
      if (raw === null) continue
      if (hookCarriesNeat(raw)) startPath.carried.push({ file, where: 'Next.js instrumentation hook' })
      else existingHooks.push({ file, raw })
    }
  }
  // ADR-335: an existing hook gets NEAT's block as the first statement of its register(), when NEAT is sure where
  // that is. Otherwise nothing is written for the app, and the lines are printed with where they go.
  const hookLines = nextHookLines(svcName, instrumentationSpecs)
  const unplacedHook = (file: string, why: string) =>
    startPath.unplaced.push({
      file,
      where: 'Next.js instrumentation hook',
      command: hookLines,
      reason: `${why}, so NEAT changed nothing; add these lines as the first statement of its register(), add '${NEXT_HOOK_PACKAGE}' to serverExternalPackages in next.config and to package.json, install, then re-run \`neat init --apply\``,
    })
  let hookInsert: StartPathEdit | undefined
  if (startPath.carried.length === 0 && existingHooks.length > 1) {
    for (const h of existingHooks) unplacedHook(h.file, 'the app has more than one instrumentation file')
  } else if (startPath.carried.length === 0 && existingHooks.length === 1) {
    const h = existingHooks[0]!
    const point = hookInsertPoint(h.raw, h.file)
    const imported = typeof point === 'string' ? undefined : await tracerInLocalImports(h.file, h.raw)
    if (typeof point === 'string') unplacedHook(h.file, `the app's instrumentation file can't take NEAT's lines safely: ${point}`)
    else if (imported) {
      unplacedHook(h.file, `the app's instrumentation file loads ${path.relative(serviceDir, imported.file)}, which starts ${imported.tracer}, and NEAT adds no second SDK`)
    } else {
      hookInsert = {
        kind: 'hook-insert',
        file: h.file,
        where: 'first statement of register() in the existing instrumentation file',
        before: '(none)',
        after: hookBlock(svcName, instrumentationSpecs, point.indent, point.style, point.eol),
      }
    }
  } else if (startPath.carried.length > 0 && existingHooks.length > 0) {
    for (const h of existingHooks) unplacedHook(h.file, 'the app has another instrumentation file besides the one that starts NEAT')
  }
  if (startPath.unplaced.length > 0) return notAttached()

  // serverExternalPackages, so Next's bundler leaves the package external.
  const configRaw = (await readFileMaybe(nextConfigPath)) ?? ''
  // NEAT's package, then the traced packages the app uses that Next would otherwise bundle.
  const traced = await tracedPackagesToKeepExternal(serviceDir, existingDeps, keptOutOfBundles)
  const externals = [NEXT_HOOK_PACKAGE, ...traced.names]
  const warnings: string[] = customServerNotes(serviceDir, pkg)
  warnings.push(...traced.problems)
  warnings.push(...traced.unread.map(
    (name) =>
      `${serviceDir}: the workspace package ${name} isn't installed, so NEAT couldn't check whether it uses a database driver or client Next would bundle, whose calls would then go unseen. Install, then re-run \`neat init --apply\`.`,
  ))
  const external = addServerExternal(configRaw, nextConfigPath, externals)
  if (external.kind === 'unrecognised') {
    startPath.unplaced.push({
      file: nextConfigPath,
      where: 'serverExternalPackages',
      command: serverExternalLine(externals),
      reason: `${external.reason}, so NEAT left the config as it is and wrote no hook; add this line to the config object`,
    })
    if (hookInsert) unplacedHook(hookInsert.file, 'NEAT could not edit next.config')
    return notAttached()
  }
  if (external.kind === 'edit') {
    startPath.edits.push({ kind: 'next-config', file: nextConfigPath, where: 'serverExternalPackages', before: external.before, after: external.after, packages: externals })
  }

  if (hookInsert) startPath.edits.push(hookInsert)
  else if (startPath.carried.length === 0) {
    // Always .js, in a TypeScript app too: TypeScript doesn't check it, so `next build` still passes while the
    // package isn't installed yet, and the try in the hook keeps the app serving untraced.
    const hookFile = path.join(hookDir, 'instrumentation.js')
    startPath.edits.push({
      kind: 'framework-hook',
      file: hookFile,
      where: 'Next.js instrumentation hook',
      before: '(none)',
      after: renderNextHook(svcName, instrumentationSpecs),
    })
  }

  const dependencyEdits: DependencyEdit[] = []
  // Never below the first version with /next, so the range written now is one the next run keeps.
  const wanted = raisedOtelNodeRange('^0.0.0')
  const declared = existingDeps[NEXT_HOOK_PACKAGE]
  if (declared === undefined) {
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: NEXT_HOOK_PACKAGE, version: wanted })
  } else if (rangeMissesNextEntry(declared)) {
    // A range written before the /next entry existed (^0.13.x, ^0.14.0) can resolve to a version without it, and the
    // hook's require would then fail quietly inside its try. Raised, keeping its style.
    dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: NEXT_HOOK_PACKAGE, version: raisedOtelNodeRange(declared), fromVersion: declared })
  }
  for (const inst of nonBundled) {
    if (inst.pkg in existingDeps) {
      if (needsVersionUpgrade(existingDeps[inst.pkg]!, inst.version)) {
        dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: inst.pkg, version: inst.version, fromVersion: existingDeps[inst.pkg]! })
      }
      continue
    }
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: inst.pkg, version: inst.version })
  }
  // A traced package only a workspace package declares, so it resolves from the app and stays external (ADR-335).
  for (const [name, range] of Object.entries(traced.viaWorkspace)) {
    if (!(name in existingDeps) && !dependencyEdits.some((d) => d.name === name)) {
      dependencyEdits.push({ file: manifestPath, kind: 'add', name, version: range })
    }
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits: [],
    envEdits: [],
    generatedFiles: [],
    framework: 'next',
    startPath,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

// Attachment delivery (ADR-232, the default): add `@neat.is/otel-node` and
// write `.env.neat` with a NODE_OPTIONS `--require`/`--import` line that loads
// the bootstrap before the app boots. Framework-agnostic — no otel-init, no
// entry-point edit — so it needs none of the per-framework planners.
async function planAttachment(
  serviceDir: string,
  pkg: PackageJsonShape,
  manifestPath: string,
  project: string | undefined,
  extractedName: string | undefined,
  serviceNames: Record<string, string> | undefined,
  repoRootOpt: string | undefined,
): Promise<InstallPlan> {
  // The extracted ServiceNode name, so spans fuse with the static service (#1707).
  const svcName = extractedName ?? serviceNodeName(pkg, serviceDir)
  const projectName = projectToken(pkg, serviceDir, project)
  const envNeatFile = path.join(serviceDir, '.env.neat')
  // ESM services load the bootstrap with `--import` (the import-in-the-middle
  // loader-hook path); CJS with `--require` (#1200).
  const flag = pkg.type === 'module' ? '--import' : '--require'
  const nodeOptions = `${flag} @neat.is/otel-node/register`

  const existingDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  const dependencyEdits: DependencyEdit[] = []
  if (!(ATTACH_PACKAGE_NAME in existingDeps)) {
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: ATTACH_PACKAGE_NAME, version: attachPackageRange() })
  }
  // Instrumentations outside the auto bundle (Prisma, Nest 11): the same
  // dependency edits source-edit makes, named for the preload to load.
  const nonBundled = detectNonBundledInstrumentations(pkg, await prismaClientVersionFor(serviceDir, pkg))
  for (const inst of nonBundled) {
    if (inst.pkg in existingDeps) {
      if (needsVersionUpgrade(existingDeps[inst.pkg]!, inst.version)) {
        dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: inst.pkg, version: inst.version, fromVersion: existingDeps[inst.pkg]! })
      }
      continue
    }
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: inst.pkg, version: inst.version })
  }
  const extraInstrumentations = nonBundled.map((i) => `${i.pkg}#${i.exportName}`)

  // ADR-322: put the preload on the command that starts the app. When every
  // start the service has carries it, .env.neat leaves NODE_OPTIONS out, so
  // loading it no longer preloads the SDK into npm or a task runner.
  const { envCarries: startCarries, nxProjects, ...startPath } = await planNodeStartPath(
    serviceDir,
    pkg as PackageShape,
    svcName,
    extraInstrumentations,
  )
  let envCarries = startCarries

  // #2373: the dependencies go only where a start carries the preload. A
  // package whose every start is unplaced (a library with no start script, a
  // Next app) gets no dependency edit and no `.env.neat`: the fallback's
  // NODE_OPTIONS would name a package the app can't resolve, and a missing
  // preload stops the app. One that already declares otel-node keeps the
  // fallback, since the preload resolves there.
  const startCarriesPreload = startPath.edits.length + startPath.carried.length > 0
  if (!startCarriesPreload && !(ATTACH_PACKAGE_NAME in existingDeps)) {
    const packages = dependencyEdits.map((d) => d.name)
    return {
      language: 'javascript',
      serviceDir,
      dependencyEdits: [],
      entrypointEdits: [],
      envEdits: [],
      generatedFiles: [],
      startPath,
      startUnplaced: { packages },
    }
  }
  // ADR-322: a start NEAT placed runs with nothing sourced, so the preload
  // names the service from the repo's one service map, `.neat/services.json`,
  // shared with the Python installer. A package script can't carry
  // `OTEL_SERVICE_NAME=x cmd` portably (npm runs scripts with cmd.exe on
  // Windows), and Nx's node executor takes no env option, so the map carries
  // the name, the non-bundled instrumentations, and the Nx project.
  const repoRoot = path.resolve(repoRootOpt ?? (await findUp(serviceDir, path.join('.neat', 'project.json'))) ?? serviceDir)
  const mapFile = path.join(repoRoot, '.neat', 'services.json')
  const entries = new Map<string, ServiceMapEntry>()
  const ownKey = serviceMapKey(repoRoot, serviceDir)
  if (ownKey !== undefined && startPath.edits.length + startPath.carried.length > 0) {
    entries.set(ownKey, { name: svcName, instrumentations: [...extraInstrumentations] })
  }
  // An Nx app runs from the workspace root through Nx's own shim; the preload
  // matches the NX_TASK_TARGET_PROJECT Nx sets in the task's environment.
  for (const nx of nxProjects) {
    const owner = await nxProjectOwner(nx.dir, serviceDir, svcName, extraInstrumentations, serviceNames)
    const key = owner ? serviceMapKey(repoRoot, owner.dir) : undefined
    if (!owner || key === undefined) {
      startPath.unplaced.push({
        file: path.join(nx.dir, 'project.json'),
        where: `Nx project ${nx.project} (service name)`,
        command: '',
        reason: owner
          ? 'the service that owns the Nx project lies outside the repository root'
          : "no discovered service owns the Nx project's directory, so NEAT cannot name its spans",
      })
      envCarries = false
      continue
    }
    const prev = entries.get(key)
    entries.set(key, {
      name: owner.name,
      instrumentations: owner.instrumentations,
      nxProject: prev?.nxProject ?? nx.project,
    })
  }
  if (entries.size > 0) {
    const existing = await readFileMaybe(mapFile)
    let doc: Record<string, unknown> | undefined = {}
    if (existing !== null) {
      try {
        const parsed = JSON.parse(existing) as unknown
        doc = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
      } catch {
        doc = undefined
      }
    }
    if (!doc) {
      startPath.unplaced.push({
        file: mapFile,
        where: 'service map',
        command: '',
        reason: 'the file is not a JSON object, so NEAT left it as it is and could not name the service',
      })
      envCarries = false
    } else {
      for (const key of [...entries.keys()].sort()) {
        const current = doc[key]
        const merged = mergeServiceMapEntry(current, entries.get(key)!)
        const before = current === undefined ? '(unset)' : JSON.stringify(current)
        const after = JSON.stringify(merged)
        if (before !== after) startPath.edits.push({ kind: 'service-map', file: mapFile, where: key, jsonPath: [key], before, after })
      }
    }
  }
  const carriedBy = [
    ...startPath.edits.map((e) => `${path.relative(serviceDir, e.file) || e.file} ${e.where}`),
    ...startPath.carried.map((c) => `${path.relative(serviceDir, c.file) || c.file} ${c.where}`),
  ]

  const generatedFiles: GeneratedFile[] = []
  const warnings: string[] = []
  const existingEnv = await readFileMaybe(envNeatFile)
  if (existingEnv === null) {
    generatedFiles.push({
      file: envNeatFile,
      contents: renderEnvNeat(
        svcName,
        projectName,
        nodeOptions,
        extraInstrumentations,
        envCarries ? carriedBy : undefined,
      ),
      skipIfExists: true,
    })
  } else if (envCarries) {
    // The file is never overwritten. If it still sets NODE_OPTIONS, loading it
    // preloads the SDK into npm and task runners again; say so.
    if (inspectEnvNeat(existingEnv).hasNodeOptions) {
      warnings.push(
        [
          `warning: ${envNeatFile} still sets NODE_OPTIONS and was left as it is.`,
          '  The start command now carries the preload, so loading that file would also',
          '  preload NEAT into npm and task runners. Remove its NODE_OPTIONS line.',
        ].join('\n'),
      )
    }
  } else {
    // An existing .env.neat is never overwritten (sdk-install.md). One with no
    // NODE_OPTIONS is from before attachment and attaches nothing, so say so
    // loudly rather than reporting the service instrumented (#1964).
    const warning = staleEnvNeatWarning(envNeatFile, existingEnv, nodeOptions)
    if (warning) warnings.push(warning)
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits: [],
    envEdits: [OTEL_ENV],
    generatedFiles,
    startPath,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

async function findUp(start: string, name: string): Promise<string | undefined> {
  let dir = path.resolve(start)
  for (;;) {
    if (await exists(path.join(dir, name))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

// The extracted service that owns an Nx project's directory: the discovered
// service whose directory is the project's or its nearest ancestor. Without the
// discovery map (ad-hoc use), the planning service owns a project inside its
// directory unless the project has a package.json of its own.
async function nxProjectOwner(
  projectDir: string,
  serviceDir: string,
  svcName: string,
  svcInstrumentations: readonly string[],
  serviceNames: Record<string, string> | undefined,
): Promise<{ dir: string; name: string; instrumentations: string[] } | undefined> {
  const dir = path.resolve(projectDir)
  const within = (base: string): boolean => dir === base || dir.startsWith(base + path.sep)
  let ownerDir: string | undefined
  let ownerName: string | undefined
  if (serviceNames) {
    for (const [d, n] of Object.entries(serviceNames)) {
      const base = path.resolve(d)
      if (within(base) && (ownerDir === undefined || base.length > ownerDir.length)) {
        ownerDir = base
        ownerName = n
      }
    }
  } else if (within(path.resolve(serviceDir))) {
    const own = dir !== path.resolve(serviceDir) ? await readPackageJson(dir) : null
    if (own) {
      ownerDir = dir
      ownerName = serviceNodeName(own, dir)
    } else {
      ownerDir = path.resolve(serviceDir)
      ownerName = svcName
    }
  }
  if (!ownerDir || !ownerName) return undefined
  if (ownerDir === path.resolve(serviceDir)) return { dir: ownerDir, name: ownerName, instrumentations: [...svcInstrumentations] }
  const ownerPkg = await readPackageJson(ownerDir)
  const instrumentations = ownerPkg ? detectNonBundledInstrumentations(ownerPkg).map((i) => `${i.pkg}#${i.exportName}`) : []
  return { dir: ownerDir, name: ownerName, instrumentations }
}

/**
 * The warning for an existing `.env.neat` that can't attach NEAT: it has no
 * NODE_OPTIONS (the source-edit era shape). Null for a current-format file,
 * whatever else the user changed in it. Names what is wrong and the one-step
 * fix; never prints a value other than a pinned endpoint URL.
 */
export function staleEnvNeatWarning(file: string, contents: string, nodeOptions: string): string | null {
  const seen = inspectEnvNeat(contents)
  if (seen.hasNodeOptions || seen.startPath) return null
  return [
    `warning: ${file} is from an older NEAT and was left as it is; it will not attach NEAT.`,
    '  It has no NODE_OPTIONS, so loading it starts no instrumentation.',
    ...(seen.pinnedEndpoint
      ? [`  It pins ${seen.pinnedEndpoint}, which overrides where spans go.`]
      : []),
    '  Delete or rename it, then re-run `neat init --apply` to write the current one',
    `  (or add NODE_OPTIONS="${nodeOptions}" and drop the pinned endpoint by hand).`,
  ].join('\n')
}

// The plan, plus what it can't fix itself about the service's runtime spans:
// a Prisma schema missing the tracing preview flag on a version that needs it.
// The schema is never edited (sdk-install.md); the warning names the fix.
async function plan(serviceDir: string, opts?: PlanOptions): Promise<InstallPlan> {
  const result = await planInstall(serviceDir, opts)
  if (result.libOnly || result.runtimeKind !== undefined) return result
  const pkg = await readPackageJson(serviceDir)
  const prismaRange = pkg ? allDeps(pkg)['@prisma/client'] : undefined
  if (prismaRange === undefined) return result
  const warning = await prismaTracingWarning(serviceDir, prismaRange)
  const repair = await prismaInstrumentationRepair(serviceDir, pkg!, result)
  const warnings = [...(result.warnings ?? []), ...(warning ? [warning] : []), ...repair.warnings]
  if (warnings.length === (result.warnings ?? []).length && repair.edits.length === 0) return result
  return { ...result, warnings, dependencyEdits: [...result.dependencyEdits, ...repair.edits] }
}

const GENERATED_BY_NEAT = /^\s*(?:\/\/|#)\s*(?:Generated|Added) by `neat init/

// Whether the app may load @prisma/instrumentation itself: 'yes' when a package script `--require`s or imports it, or a
// source file outside node_modules and build output names it anywhere (a require, an import, a dynamic load, a
// string), other than a file NEAT generated; 'unknown' when the search couldn't read every file (more than 5000 source
// files, or a folder it couldn't list); 'no' only when it read them all and none does (#2752 review). Only 'no' lets
// NEAT remove a package.
const PRISMA_SCAN_LIMIT = 5000
async function appMayLoadPrismaInstrumentation(serviceDir: string, pkg: PackageJsonShape): Promise<'yes' | 'no' | 'unknown'> {
  const NAME = /@prisma\/instrumentation/
  for (const script of Object.values((pkg as { scripts?: Record<string, unknown> }).scripts ?? {})) {
    if (typeof script === 'string' && NAME.test(script)) return 'yes'
  }
  const SKIP = new Set(['node_modules', '.next', 'dist', 'build', 'out', '.git', '.neat', 'neat-out', 'coverage', '.turbo'])
  let budget = PRISMA_SCAN_LIMIT
  let complete = true
  const walk = async (dir: string): Promise<boolean> => {
    let entries: Array<import('node:fs').Dirent>
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      complete = false
      return false
    }
    for (const e of entries) {
      const at = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && (await walk(at))) return true
      } else if (e.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(e.name)) {
        if (budget <= 0) {
          complete = false
          return false
        }
        budget--
        const text = await fs.readFile(at, 'utf8').catch(() => null)
        if (text === null) {
          complete = false
          continue
        }
        if (NAME.test(text) && !GENERATED_BY_NEAT.test(text)) return true
      }
    }
    return false
  }
  if (await walk(serviceDir)) return 'yes'
  return complete ? 'no' : 'unknown'
}

// Whether NEAT registered @prisma/instrumentation for this app on an earlier run: .env.neat, or a .neat/services.json
// at the app or up to its repository root, names it.
async function neatRegisteredPrisma(serviceDir: string): Promise<boolean> {
  const mark = '@prisma/instrumentation#'
  if ((await readFileMaybe(path.join(serviceDir, '.env.neat')))?.includes(mark)) return true
  let dir = path.resolve(serviceDir)
  for (let i = 0; i < 8; i++) {
    if ((await readFileMaybe(path.join(dir, '.neat', 'services.json')))?.includes(mark)) return true
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return false
}

// #2752: on a Prisma release with no working instrumentation, the plan no longer adds one. An app an earlier
// `neat init` changed still has the package NEAT added, so the plan takes it out again; the registration goes with
// the rewritten .neat/services.json. A package the app loads itself is never removed: it stays as it is, isn't
// registered with NEAT's, and the plan says why.
async function prismaInstrumentationRepair(
  serviceDir: string,
  pkg: PackageJsonShape,
  result: InstallPlan,
): Promise<{ edits: DependencyEdit[]; warnings: string[] }> {
  const none = { edits: [], warnings: [] }
  const declared = pkg.dependencies?.['@prisma/instrumentation'] ?? pkg.devDependencies?.['@prisma/instrumentation']
  if (declared === undefined) return none
  const wanted = detectNonBundledInstrumentations(pkg, await prismaClientVersionFor(serviceDir, pkg)).some((i) => i.pkg === '@prisma/instrumentation')
  if (wanted) return none
  const manifest = path.join(serviceDir, 'package.json')
  const envNeat = path.join(serviceDir, '.env.neat')
  const envLine = (await readFileMaybe(envNeat))?.includes('@prisma/instrumentation#')
    ? ` ${envNeat} still names it in NEAT_OTEL_INSTRUMENTATIONS and is never rewritten; delete that entry if you load that file.`
    : ''
  const loads = await appMayLoadPrismaInstrumentation(serviceDir, pkg)
  if (loads === 'yes') {
    return {
      edits: [],
      warnings: [
        `${serviceDir} loads @prisma/instrumentation itself, so NEAT leaves it as it is and doesn't register it with NEAT's tracing: on this Prisma release it doesn't work with NEAT's OpenTelemetry (#2752).${envLine}`,
      ],
    }
  }
  if (loads === 'unknown') {
    if (!(await neatRegisteredPrisma(serviceDir))) return none
    return {
      edits: [],
      warnings: [
        `NEAT couldn't read every file in ${serviceDir} to tell whether the app loads @prisma/instrumentation itself, so it left the package as it is and no longer registers it with NEAT's tracing (#2752). If only an earlier \`neat init\` added it, remove it from package.json: on this Prisma release it stops the app once tracing is on.${envLine}`,
      ],
    }
  }
  if (!(await neatRegisteredPrisma(serviceDir))) return none
  if (!pkg.dependencies?.['@prisma/instrumentation']) return none
  if (result.dependencyEdits.some((d) => d.name === '@prisma/instrumentation')) return none
  return {
    edits: [{ file: manifest, kind: 'remove', name: '@prisma/instrumentation', version: declared }],
    warnings: [
      `NEAT takes out the @prisma/instrumentation an earlier \`neat init\` added to ${serviceDir}, and its registration, because on this Prisma release it stops the app once tracing is on (#2752). Install again afterwards.${envLine}`,
    ],
  }
}

async function planInstall(serviceDir: string, opts?: PlanOptions): Promise<InstallPlan> {
  const pkg = await readPackageJson(serviceDir)
  const manifestPath = path.join(serviceDir, 'package.json')
  const project = opts?.project
  const empty: InstallPlan = {
    language: 'javascript',
    serviceDir,
    dependencyEdits: [],
    entrypointEdits: [],
    envEdits: [],
    generatedFiles: [],
  }
  if (!pkg) return empty

  // Issue #375 — classification pipeline order: lib-only → framework →
  // runtime-kind → emit. A package with no framework hook AND no resolvable
  // Node entry is lib-only regardless of stray Vite config or Expo deps. The
  // runtime-kind dispatch only fires for non-framework packages that
  // actually have an entry to instrument; without this ordering, a UI library
  // that ships a `vite.config.ts` for its build pipeline would bucket as
  // browser-bundle and surface in the operator summary as if it were a real
  // SPA the installer was choosing to skip.
  const frameworkDispatch = await findFrameworkDispatch(
    serviceDir,
    pkg,
    manifestPath,
    project,
  )

  // Resolve the Node entry and runtime kind up front so the skip decisions are
  // identical in both delivery modes. Frameworks own their boot path, so the
  // non-framework branch is the only one that needs these signals.
  let entryFile: string | null = null
  if (!frameworkDispatch) {
    entryFile = await resolveEntry(serviceDir, pkg)
    if (!entryFile) {
      return { ...empty, libOnly: true }
    }
    // Issue #370 — browser bundles (Vite) and React Native / Expo packages
    // bucket here so the apply phase skips every write and surfaces the package
    // in the summary instead of instrumenting code that can't run a Node SDK.
    const runtimeKind = await detectRuntimeKind(serviceDir, pkg)
    if (runtimeKind !== 'node') {
      return { ...empty, runtimeKind }
    }
  }

  // Instrumentable: a framework service, or a Node service with a resolved
  // entry. ADR-232 — attachment is the default delivery. It's framework-
  // agnostic (NODE_OPTIONS loads the bootstrap before any boot path), edits no
  // source, and needs none of the per-framework planners. Source-edit
  // injection runs only under --source-edit.
  if (!opts?.sourceEdit) {
    // ADR-335: Next.js owns its server process, so it gets its framework hook.
    if (hasNextDependency(pkg)) {
      const nextConfig = await findNextConfig(serviceDir)
      if (nextConfig) return planNextHook(serviceDir, pkg, manifestPath, nextConfig, opts?.serviceName)
    }
    return planAttachment(serviceDir, pkg, manifestPath, project, opts?.serviceName, opts?.serviceNames, opts?.repoRoot)
  }

  // ── Source-edit delivery (--source-edit) — the pre-ADR-232 path. ──
  if (frameworkDispatch) {
    return frameworkDispatch()
  }

  // Vanilla Node: entryFile is non-null here (lib-only already returned) and
  // the runtime is Node (checked above). The guard re-narrows it for the type
  // checker across the delivery-mode branch.
  if (!entryFile) {
    return { ...empty, libOnly: true }
  }
  const flavor = dispatchEntry(entryFile, pkg)
  const otelInitFile = path.join(path.dirname(entryFile), otelInitFilename(flavor))
  const envNeatFile = path.join(serviceDir, '.env.neat')

  // ── Dependency edits (four-deps invariant; ADR-069 §5). ────────────────
  // Issue #376 — non-bundled instrumentations append additional deps when
  // the host package declares libraries whose runtime traffic bypasses the
  // auto-instrumentation set (Prisma's Rust query engine for v0.4.5; the
  // v0.5.0 registry feeds the same loop with more entries).
  const existingDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  const dependencyEdits: DependencyEdit[] = []
  for (const sdk of SDK_PACKAGES) {
    if (sdk.name in existingDeps) {
      if (needsVersionUpgrade(existingDeps[sdk.name]!, sdk.version)) {
        dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: sdk.name, version: sdk.version, fromVersion: existingDeps[sdk.name]! })
      }
      continue
    }
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: sdk.name, version: sdk.version })
  }
  const nonBundled = detectNonBundledInstrumentations(pkg, await prismaClientVersionFor(serviceDir, pkg))
  for (const inst of nonBundled) {
    if (inst.pkg in existingDeps) {
      if (needsVersionUpgrade(existingDeps[inst.pkg]!, inst.version)) {
        dependencyEdits.push({ file: manifestPath, kind: 'upgrade', name: inst.pkg, version: inst.version, fromVersion: existingDeps[inst.pkg]! })
      }
      continue
    }
    dependencyEdits.push({ file: manifestPath, kind: 'add', name: inst.pkg, version: inst.version })
  }

  // ── Entry-point injection edit (ADR-069 §3). ───────────────────────────
  const entrypointEdits: EntrypointEdit[] = []
  try {
    const raw = await fs.readFile(entryFile, 'utf8')
    const lines = raw.split(/\r?\n/)
    // Preserve a shebang on line 1 and check line 2 (the first non-shebang
    // line) for an existing injection.
    const firstReal = lines[0]?.startsWith('#!') ? lines[1] ?? '' : lines[0] ?? ''
    if (!lineIsOtelInjection(firstReal)) {
      const inject = injectionLine(flavor, entryFile, otelInitFile)
      // Use the existing first-real line as the `before` marker so the apply
      // phase can splice the injection cleanly even if the file shifts.
      entrypointEdits.push({
        file: entryFile,
        before: firstReal,
        after: inject,
      })
    }
  } catch {
    // Entry file disappeared between resolve and plan (rare). Treat as
    // lib-only.
    return { ...empty, libOnly: true }
  }

  // ── Generated files (ADR-069 §1, §4). ──────────────────────────────────
  // v0.4.4 — the otel-init template carries `__SERVICE_NAME__` (the
  // ServiceNode id) and `__PROJECT__` (the URL routing key) placeholders we
  // substitute here. The .env.neat shape lands with the same pair so an
  // operator can grep for both fields in one place.
  // v0.4.5 — `__INSTRUMENTATION_BLOCK__` substitutes to the registration
  // snippets for any non-bundled instrumentations detected above (Prisma
  // for v0.4.5; the v0.5.0 registry will feed more entries through the same
  // path). Empty list collapses cleanly to nothing.
  const svcName = serviceNodeName(pkg, serviceDir)
  const projectName = projectToken(pkg, serviceDir, project)
  const registrations = nonBundled.map((i) => i.registration)
  const generatedFiles: GeneratedFile[] = []
  const otelInitGen = await planOtelInitGeneration(
    otelInitFile,
    renderNodeOtelInit(otelInitContents(flavor), svcName, projectName, registrations),
  )
  if (otelInitGen) generatedFiles.push(otelInitGen)
  if (!(await exists(envNeatFile))) {
    generatedFiles.push({
      file: envNeatFile,
      contents: renderEnvNeat(svcName, projectName),
      skipIfExists: true,
    })
  }

  // ── Idempotency check (ADR-069 §6). ────────────────────────────────────
  // If the package is already instrumented end-to-end — deps present, entry
  // already injected, generated files already there — return an empty plan.
  if (
    dependencyEdits.length === 0 &&
    entrypointEdits.length === 0 &&
    generatedFiles.length === 0
  ) {
    return empty
  }

  return {
    language: 'javascript',
    serviceDir,
    dependencyEdits,
    entrypointEdits,
    envEdits: [OTEL_ENV],
    generatedFiles,
    entryFile,
    libOnly: false,
  }
}

// ADR-069 §7 + ADR-073 §1 + ADR-074 §3 — allowed write paths. Anything
// outside this set inside an installer's apply phase is a contract violation.
function isAllowedWritePath(serviceDir: string, target: string): boolean {
  const rel = path.relative(serviceDir, target)
  if (rel.startsWith('..')) return false
  const base = path.basename(target)
  if (base === 'package.json') return true
  if (base === '.env.neat') return true
  if (/^otel-init\.(?:js|cjs|mjs|ts)$/.test(base)) return true
  // ADR-073 §1 / ADR-126 — Next framework files at the package root, or
  // under src/ when create-next-app's --src-dir layout is in use. The
  // instrumentation hook resolves from `src/` in that layout; routing files
  // there is the load-bearing fix for the src-dir shape. `.edge` joins
  // `.node` as the second runtime-scoped instrumentation file (ADR-126).
  const relPosix = rel.split(path.sep).join('/')
  if (/^instrumentation(?:\.(?:node|edge))?\.(?:js|cjs|mjs|ts)$/.test(base)) {
    if (relPosix === base) return true
    if (relPosix === `src/${base}`) return true
    return false
  }
  if (/^next\.config\.(?:js|mjs|ts)$/.test(base)) return true
  // ADR-074 §3 — meta-framework hook surfaces.
  if (relPosix === 'app/otel.server.ts' || relPosix === 'app/otel.server.js') return true
  if (/^app\/entry\.server\.(?:tsx?|jsx?)$/.test(relPosix)) return true
  if (relPosix === 'src/otel-init.ts' || relPosix === 'src/otel-init.js') return true
  if (relPosix === 'src/hooks.server.ts' || relPosix === 'src/hooks.server.js') return true
  if (relPosix === 'server/plugins/otel.ts' || relPosix === 'server/plugins/otel.js') return true
  if (relPosix === 'server/plugins/otel-init.ts' || relPosix === 'server/plugins/otel-init.js') return true
  if (relPosix === 'src/middleware.ts' || relPosix === 'src/middleware.js') return true
  return false
}

// ADR-322: one entry of the repo's `.neat/services.json`, shared with the
// Python installer.
export interface ServiceMapEntry {
  name: string
  instrumentations?: string[]
  nxProject?: string
}

// The entry's key: the service's directory relative to the repo root, POSIX
// separators, `.` for the root. Undefined when the service lies outside it.
export function serviceMapKey(repoRoot: string, dir: string): string | undefined {
  const rel = path.relative(path.resolve(repoRoot), path.resolve(dir))
  if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return rel === '' ? '.' : rel.split(path.sep).join('/')
}

// Merge the fields this plan computed into an existing entry, keeping fields it
// didn't compute (another plan's nxProject, say), in one fixed key order.
export function mergeServiceMapEntry(current: unknown, fields: ServiceMapEntry): ServiceMapEntry {
  const cur = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {}
  const out: Record<string, unknown> = { ...cur, name: fields.name }
  const list = [...new Set(fields.instrumentations ?? [])].sort()
  // NEAT owns this list: this run's replaces the last, so one NEAT no longer registers goes (#2752: Prisma's on a
  // release where it stops the app).
  if (list.length > 0) out.instrumentations = list
  else delete out.instrumentations
  if (fields.nxProject !== undefined) out.nxProject = fields.nxProject
  const ordered: Record<string, unknown> = {}
  for (const k of ['name', 'instrumentations', 'nxProject']) if (k in out) ordered[k] = out[k]
  for (const k of Object.keys(out).sort()) if (!(k in ordered)) ordered[k] = out[k]
  return ordered as unknown as ServiceMapEntry
}

// ADR-322: the files a start-path edit may write: a package.json script, an
// Nx project.json target, a Procfile line, a Dockerfile, each inside the
// service directory.
function isAllowedStartPathFile(serviceDir: string, target: string): boolean {
  // The repo's service map lives at the repo root, which may sit above the
  // service: `<an ancestor of the service>/.neat/services.json`.
  if (path.basename(target) === 'services.json' && path.basename(path.dirname(target)) === '.neat') {
    const root = path.dirname(path.dirname(target))
    const up = path.relative(root, serviceDir)
    if (!up.startsWith('..') && !path.isAbsolute(up)) return true
  }
  const rel = path.relative(serviceDir, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false
  const base = path.basename(target)
  if (base === 'package.json' || base === 'project.json' || base === 'Dockerfile' || base === 'Procfile') return true
  // ADR-335: Next.js' config and its hook, at the package root or under src/.
  if (/^next\.config\.(?:js|mjs|ts)$/.test(base)) return path.dirname(target) === path.resolve(serviceDir)
  if (NEXT_HOOK_NAMES.includes(base)) {
    const dir = path.dirname(target)
    return dir === path.resolve(serviceDir) || dir === path.join(path.resolve(serviceDir), 'src')
  }
  return false
}

async function writeAtomic(file: string, contents: string): Promise<void> {
  // Meta-framework branches write to convention-driven subdirs that the user
  // may not have scaffolded yet (`server/plugins/`, `src/`, `app/`). Ensure
  // the parent directory exists before the atomic write; existing parents
  // are a no-op under `recursive: true`.
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, contents, 'utf8')
  await fs.rename(tmp, file)
}

async function apply(installPlan: InstallPlan): Promise<ApplyResult> {
  const { serviceDir } = installPlan
  if (installPlan.libOnly) {
    return {
      serviceDir,
      outcome: 'lib-only',
      reason: 'no resolvable entry point',
      writtenFiles: [],
    }
  }

  // Issue #370 — non-Node runtimes write nothing. The CLI surfaces the
  // outcome in the summary so the operator can see which packages were
  // skipped and why.
  if (installPlan.runtimeKind === 'browser-bundle') {
    return {
      serviceDir,
      outcome: 'browser-bundle',
      reason: 'browser bundle; Node OTel SDK cannot run here',
      writtenFiles: [],
    }
  }
  if (installPlan.runtimeKind === 'react-native') {
    return {
      serviceDir,
      outcome: 'react-native',
      reason: 'React Native / Expo target; Node OTel SDK cannot run here',
      writtenFiles: [],
    }
  }
  if (installPlan.runtimeKind === 'bun') {
    return { serviceDir, outcome: 'bun', reason: 'Bun runtime; use BYO-OTel', writtenFiles: [] }
  }
  if (installPlan.runtimeKind === 'deno') {
    return { serviceDir, outcome: 'deno', reason: 'Deno runtime; use BYO-OTel', writtenFiles: [] }
  }
  if (installPlan.runtimeKind === 'cloudflare-workers') {
    return {
      serviceDir,
      outcome: 'cloudflare-workers',
      reason: 'Cloudflare Workers runtime; use BYO-OTel',
      writtenFiles: [],
    }
  }
  if (installPlan.runtimeKind === 'electron') {
    return {
      serviceDir,
      outcome: 'electron',
      reason: 'Electron; use BYO-OTel',
      writtenFiles: [],
    }
  }

  // #2373: no start carries the preload, so the plan touches nothing.
  if (installPlan.startUnplaced) {
    return {
      serviceDir,
      outcome: 'start-unplaced',
      reason: 'no start command carries the preload',
      writtenFiles: [],
    }
  }

  // Already-instrumented check: an empty plan means there's nothing to do.
  if (
    installPlan.dependencyEdits.length === 0 &&
    installPlan.entrypointEdits.length === 0 &&
    (installPlan.generatedFiles?.length ?? 0) === 0 &&
    (installPlan.startPath?.edits.length ?? 0) === 0 &&
    installPlan.nextConfigEdit === undefined
  ) {
    return {
      serviceDir,
      outcome: 'already-instrumented',
      writtenFiles: [],
    }
  }

  // Validate every target we plan to touch against the allowed-path set.
  // Bail out before any write if a violation slipped through.
  const allTargets = new Set<string>()
  for (const d of installPlan.dependencyEdits) allTargets.add(d.file)
  for (const e of installPlan.entrypointEdits) allTargets.add(e.file)
  for (const g of installPlan.generatedFiles ?? []) allTargets.add(g.file)
  if (installPlan.nextConfigEdit) allTargets.add(installPlan.nextConfigEdit.file)
  const startPathEdits = installPlan.startPath?.edits ?? []
  for (const e of startPathEdits) allTargets.add(e.file)
  for (const target of allTargets) {
    // Entry-point edits land in user source files, not the allowed set —
    // they're explicitly carved out below.
    const isEntryEdit = installPlan.entrypointEdits.some((e) => e.file === target)
    if (isEntryEdit) continue
    // ADR-322: start-path edits touch the files a start command lives in.
    if (startPathEdits.some((e) => e.file === target) && isAllowedStartPathFile(serviceDir, target)) continue
    if (!isAllowedWritePath(serviceDir, target)) {
      throw new Error(
        `javascript installer: refusing to write outside the allowed path set (ADR-069 §7): ${target}`,
      )
    }
  }

  // Snapshot every file we may touch so a partial failure can roll back the
  // batch (ADR-047 §7). Newly-generated files have no prior contents — they
  // get tracked separately so rollback unlinks them instead of restoring.
  const originals = new Map<string, string>()
  const createdFiles: string[] = []
  for (const target of allTargets) {
    if (await exists(target)) {
      try {
        originals.set(target, await fs.readFile(target, 'utf8'))
      } catch {
        // Best-effort. The mutation loop below will throw if this matters.
      }
    }
  }

  const writtenFiles: string[] = []
  try {
    // ── 1. Manifest edits (package.json) ─────────────────────────────────
    const manifestTargets = installPlan.dependencyEdits
      .reduce<Set<string>>((acc, e) => {
        acc.add(e.file)
        return acc
      }, new Set())
    for (const file of manifestTargets) {
      const raw = originals.get(file)
      if (raw === undefined) {
        throw new Error(`javascript installer: cannot read ${file} during apply`)
      }
      const newRaw = applyDependencyEdits(
        raw,
        installPlan.dependencyEdits.filter((dep) => dep.file === file),
      )
      await writeAtomic(file, newRaw)
      writtenFiles.push(file)
    }

    // ── 2. Generated files (otel-init, .env.neat) ────────────────────────
    for (const gen of installPlan.generatedFiles ?? []) {
      if (gen.skipIfExists && (await exists(gen.file))) {
        // Skip silently; the contract treats this as part of the
        // already-instrumented path.
        continue
      }
      await writeAtomic(gen.file, gen.contents)
      if (!originals.has(gen.file)) createdFiles.push(gen.file)
      writtenFiles.push(gen.file)
    }

    // ── 3. Entry-point injection (require/import on first non-shebang line)
    for (const ep of installPlan.entrypointEdits) {
      const raw = originals.get(ep.file)
      if (raw === undefined) {
        throw new Error(`javascript installer: cannot read entry ${ep.file} during apply`)
      }
      const lines = raw.split(/\r?\n/)
      const hasShebang = lines[0]?.startsWith('#!') ?? false
      const insertAt = hasShebang ? 1 : 0
      // Idempotency: if the first non-shebang line already matches our
      // injection pattern, skip — never double-inject.
      const firstReal = lines[insertAt] ?? ''
      if (lineIsOtelInjection(firstReal)) continue
      lines.splice(insertAt, 0, ep.after)
      const newRaw = lines.join('\n')
      await writeAtomic(ep.file, newRaw)
      writtenFiles.push(ep.file)
    }

    // ── 3b. Start-path edits (ADR-322), after the manifest edits so a
    // package.json script edit splices into the file step 1 wrote. Each edit
    // is checked against the file as it is now; one already in place is a no-op.
    const startPathFiles = [...new Set(startPathEdits.map((e) => e.file))]
    for (const file of startPathFiles) {
      // Only `.neat/services.json` and a framework hook may not exist yet; they
      // are created here and removed again if the apply rolls back.
      const isNew = !(await exists(file))
      if (isNew && !startPathEdits.some((e) => e.file === file && (e.kind === 'service-map' || e.kind === 'framework-hook'))) {
        throw new Error(`javascript installer: cannot read ${file} during apply`)
      }
      const raw = isNew ? '' : await fs.readFile(file, 'utf8')
      if (isNew) createdFiles.push(file)
      let next = raw
      for (const edit of startPathEdits.filter((e) => e.file === file)) next = applyStartPathEdit(next, edit)
      if (next !== raw) {
        await writeAtomic(file, next)
        if (!writtenFiles.includes(file)) writtenFiles.push(file)
      }
    }

    // ── 4. Next.js config flag (ADR-073 §1) — only present on the Next
    // path when the declared major is < 15 and the flag isn't already
    // mentioned in the file. Best-effort regex insertion into the first
    // config object literal; bails silently when the shape isn't
    // recognisable so we never corrupt a user-customised config.
    if (installPlan.nextConfigEdit) {
      const target = installPlan.nextConfigEdit.file
      const raw = originals.get(target)
      if (raw !== undefined && !raw.includes('instrumentationHook')) {
        const updated = injectInstrumentationHook(raw)
        if (updated !== null) {
          await writeAtomic(target, updated)
          writtenFiles.push(target)
        }
      }
    }
  } catch (err) {
    await rollback(installPlan, originals, createdFiles)
    throw err
  }

  return {
    serviceDir,
    outcome: 'instrumented',
    writtenFiles,
  }
}

/**
 * package.json with the dependency edits applied the way a person (or npm)
 * would: an added dependency lands in sorted position among the existing ones
 * (before the first name that sorts after it, so an unsorted list keeps its
 * order), an upgrade changes the range in place, and the file keeps its own
 * indentation, line endings and trailing newline (#1964).
 */
export function applyDependencyEdits(raw: string, edits: readonly DependencyEdit[]): string {
  const pkg = JSON.parse(raw) as PackageJsonShape & Record<string, unknown>
  let deps: Record<string, string> = { ...(pkg.dependencies ?? {}) }
  for (const dep of edits) {
    if (dep.kind === 'add') {
      if (dep.name in deps) continue
      const entries = Object.entries(deps)
      const at = entries.findIndex(([k]) => k.localeCompare(dep.name, 'en') > 0)
      entries.splice(at === -1 ? entries.length : at, 0, [dep.name, dep.version])
      deps = Object.fromEntries(entries)
    } else if (dep.kind === 'upgrade') {
      deps[dep.name] = dep.version
    } else {
      delete deps[dep.name]
    }
  }
  pkg.dependencies = deps
  const indentMatch = /^[{[][ \t]*\r?\n([ \t]+)\S/.exec(raw)
  const indent = indentMatch ? indentMatch[1]! : 2
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const trailing = /\r?\n$/.test(raw) || raw.length === 0 ? eol : ''
  let out = JSON.stringify(pkg, null, indent)
  if (eol !== '\n') out = out.replace(/\n/g, eol)
  return out + trailing
}

async function rollback(
  installPlan: InstallPlan,
  originals: Map<string, string>,
  createdFiles: string[],
): Promise<void> {
  const restored: string[] = []
  const removed: string[] = []
  for (const [file, raw] of originals.entries()) {
    try {
      await fs.writeFile(file, raw, 'utf8')
      restored.push(file)
    } catch {
      // Best-effort: keep going so we restore as much as we can.
    }
  }
  for (const file of createdFiles) {
    try {
      await fs.unlink(file)
      removed.push(file)
    } catch {
      // Best-effort.
    }
  }
  const lines = [
    '# neat-rollback.patch',
    '',
    `# Generated after a partial apply failure in the ${installPlan.language} installer.`,
    '# Files listed below were restored to their pre-apply contents.',
    '',
    ...restored.map((f) => `restored: ${f}`),
    ...removed.map((f) => `removed:  ${f}`),
    '',
  ]
  const rollbackPath = path.join(installPlan.serviceDir, 'neat-rollback.patch')
  await fs.writeFile(rollbackPath, lines.join('\n'), 'utf8')
}

// ADR-073 §1 — best-effort injection of `experimental.instrumentationHook:
// true` into a next.config.{js,ts,mjs}. Returns the rewritten contents on
// success, or null when the config shape isn't recognisable (in which case
// the apply phase leaves the file alone — partial Next coverage is fine,
// silent corruption of a user's config is not).
//
// Recognised shapes:
//   - `module.exports = { ... }` (CJS)
//   - `module.exports = { ... } satisfies NextConfig` (TS-via-CJS)
//   - `export default { ... }` (ESM / TS)
//   - `const nextConfig = { ... }; module.exports = nextConfig` (named CJS)
//   - `const nextConfig: NextConfig = { ... }; export default nextConfig` (TS)
export function injectInstrumentationHook(raw: string): string | null {
  if (raw.includes('instrumentationHook')) return raw

  // Strategy: find the first config object literal whose contents we can
  // edit, then either merge into an existing `experimental: { ... }` block
  // or insert a fresh `experimental: { instrumentationHook: true }` entry.
  //
  // We look for one of four anchors near a top-level `{` and splice from
  // there. The regexes capture the `{` so we can splice right after it.
  const anchors: Array<{ pattern: RegExp; label: string }> = [
    { pattern: /(module\.exports\s*=\s*\{)/, label: 'cjs-default' },
    { pattern: /(export\s+default\s*\{)/, label: 'esm-default' },
    { pattern: /(?:const|let|var)\s+\w+(?:\s*:\s*[^=]+)?\s*=\s*(\{)/, label: 'named-config' },
  ]

  for (const { pattern } of anchors) {
    const match = pattern.exec(raw)
    if (!match) continue
    const insertAfter = match.index + match[0].length
    const before = raw.slice(0, insertAfter)
    const after = raw.slice(insertAfter)
    // Insert a leading newline so the injection sits on its own line and
    // doesn't fight any existing trailing-comma style. Two-space indent
    // covers most code-styled configs.
    const injection = '\n  experimental: { instrumentationHook: true },'
    return `${before}${injection}${after}`
  }

  return null
}

// What the start path says: starts that carry the preload, ones the planner
// would still put it on, and ones it can't place.
function startWiring(serviceDir: string, startPath: StartPathPlan, declared: boolean): Wiring {
  const at = (r: { file: string; where: string }): string => `${path.relative(serviceDir, r.file) || r.file} ${r.where}`
  // An edit to a start that carries the preload already only names the service.
  const missing = startPath.edits.find((e) => e.after.includes(ATTACH_PACKAGE_NAME) && !e.before.includes(ATTACH_PACKAGE_NAME))
  if (missing) return { wired: false, reason: `${at(missing)} doesn't load ${ATTACH_PACKAGE_NAME}` }
  const unplaced = startPath.unplaced[0]
  if (unplaced) return { wired: null, reason: `${at(unplaced)}: ${unplaced.reason}` }
  if (!declared) return { wired: null, reason: `a start loads ${ATTACH_PACKAGE_NAME}, which package.json doesn't declare` }
  return { wired: true }
}

async function wiring(serviceDir: string): Promise<Wiring | undefined> {
  const pkg = await readPackageJson(serviceDir)
  if (!pkg) return { wired: null, reason: "package.json can't be read" }
  for (const file of await findHookFiles(serviceDir, { ownPackage: true })) {
    if (startsGeneratedSdk((await readFileMaybe(path.join(serviceDir, file))) ?? '')) return { wired: true }
  }

  const declared = ATTACH_PACKAGE_NAME in allDeps(pkg)
  const manifestPath = path.join(serviceDir, 'package.json')
  const framework = await findFrameworkDispatch(serviceDir, pkg, manifestPath, undefined)
  const nextConfig = hasNextDependency(pkg) ? await findNextConfig(serviceDir) : null
  if (nextConfig) {
    const { startPath } = await planNextHook(serviceDir, pkg, manifestPath, nextConfig, undefined)
    const plan = startPath ?? { edits: [], carried: [], unplaced: [] }
    // With the hook in place, an edit left is next.config's list of externals.
    return startWiring(serviceDir, plan.carried.length > 0 ? { ...plan, edits: [] } : plan, declared)
  }

  const entry = framework ? undefined : await resolveEntry(serviceDir, pkg)
  if (entry && (await detectRuntimeKind(serviceDir, pkg)) !== 'node') return undefined
  const startPath = await planNodeStartPath(serviceDir, pkg as PackageShape, serviceNodeName(pkg, serviceDir))
  if (startPath.carried.length + startPath.edits.length === 0) {
    if (declared) return { wired: null, reason: `package.json declares ${ATTACH_PACKAGE_NAME}, and no start command loads it` }
    // A package with no start at all, or no entry to run, is a library.
    if ((!entry && !framework) || startPath.unplaced.every((u) => u.where === 'scripts')) return undefined
  } else if (!entry && !framework && startPath.carried.length === 0) {
    return { wired: null, reason: 'NEAT found no entry file for its start command' }
  }
  return startWiring(serviceDir, startPath, declared)
}

// #2420: the plan checks that npm serves the @neat.is/otel-node it writes.
export const javascriptInstaller: Installer = withIndexCheck({
  name: 'javascript',
  detect,
  plan,
  wiring,
  apply,
})

// Re-exports used by the contract test surface.
export { NEXT_INSTRUMENTATION_HEADER, OTEL_INIT_HEADER }
