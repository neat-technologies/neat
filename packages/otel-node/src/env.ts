// The OTLP settings the source-edit otel-init used to set before the SDK
// started (installers/templates.ts — OTEL_OTLP_HEADERS_JS, OTEL_OTLP_PROTOCOL_JS,
// OTEL_ENDPOINT_RESOLVER_*). Attachment has no generated init, so the preload
// applies them itself, before NodeSDK reads the environment.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { guardPrismaInstrumentation } from './prisma-guard.js'

type Env = Record<string, string | undefined>

// Walks up from `cwd` to the nearest `neat-out/daemon.json` and returns the
// project-scoped traces URL its daemon serves. Under one daemon per project the
// OTLP port is allocated at start (4318, stepping when a sibling holds it), so
// a fixed endpoint would send a second project's spans to the first project's
// daemon (#879). The record's project name scopes the route.
export function endpointFromDaemonRecord(
  cwd: string,
  fallbackProject?: string,
  readFile: (file: string, enc: 'utf8') => string = readFileSync,
): string | undefined {
  let dir = cwd
  for (let i = 0; i < 8; i++) {
    try {
      const rec = JSON.parse(readFile(path.join(dir, 'neat-out', 'daemon.json'), 'utf8')) as {
        project?: unknown
        ports?: { otlp?: unknown }
      }
      if (rec && rec.ports && typeof rec.ports.otlp === 'number') {
        const project = (typeof rec.project === 'string' && rec.project) || fallbackProject
        return project
          ? `http://localhost:${rec.ports.otlp}/projects/${project}/v1/traces`
          : `http://localhost:${rec.ports.otlp}/v1/traces`
      }
    } catch {
      // No record here (or an unreadable one); keep walking.
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

interface PackageFile {
  dir: string
  name: string
  workspaceRoot: boolean
}

interface FsLike {
  readFile: (file: string, enc: 'utf8') => string
  exists: (file: string) => boolean
}

const realFs: FsLike = { readFile: readFileSync, exists: existsSync }

// The nearest package.json at or above `start`, skipping every directory inside
// a node_modules tree (a dependency's manifest never names the app). Its name is
// the package's `name`, else the directory's, as the installer names the service.
export function nearestPackage(start: string, fs: FsLike = realFs): PackageFile | undefined {
  let dir = path.resolve(start)
  for (let i = 0; i < 64; i++) {
    if (!dir.split(path.sep).includes('node_modules')) {
      try {
        const pkg = JSON.parse(fs.readFile(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown; workspaces?: unknown }
        if (pkg && typeof pkg === 'object') {
          return {
            dir,
            name: typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : path.basename(dir),
            workspaceRoot: pkg.workspaces !== undefined || fs.exists(path.join(dir, 'pnpm-workspace.yaml')),
          }
        }
      } catch {
        // No readable package.json here; keep walking.
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export interface NeatServiceRecord {
  name?: string
  instrumentations?: string[]
}

function asRecord(raw: unknown): NeatServiceRecord | undefined {
  // An entry is `{ name, instrumentations?, nxProject? }`; a bare string is read as its name.
  if (typeof raw === 'string') return raw.trim() ? { name: raw.trim() } : undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as { name?: unknown; instrumentations?: unknown }
  const out: NeatServiceRecord = {}
  if (typeof rec.name === 'string' && rec.name.trim()) out.name = rec.name.trim()
  if (Array.isArray(rec.instrumentations)) {
    const list = rec.instrumentations.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    if (list.length > 0) out.instrumentations = list.map((x) => x.trim())
  }
  return out.name || out.instrumentations ? out : undefined
}

interface ServiceMap {
  root: string
  entries: Record<string, unknown>
}

const inNodeModules = (p: string): boolean => p.split(path.sep).includes('node_modules')

// The repo's `.neat/services.json` (shared by the Node and Python installers),
// nearest at or above `start`, never inside node_modules.
export function findServiceMap(start: string, fs: FsLike = realFs): ServiceMap | undefined {
  let dir = path.resolve(start)
  for (let i = 0; i < 64; i++) {
    if (!inNodeModules(dir)) {
      try {
        const doc = JSON.parse(fs.readFile(path.join(dir, '.neat', 'services.json'), 'utf8')) as unknown
        if (doc && typeof doc === 'object' && !Array.isArray(doc)) return { root: dir, entries: doc as Record<string, unknown> }
      } catch {
        // None here; keep walking.
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

// The entry whose key (a repo-relative directory, `.` for the root) is the
// deepest one containing `target`.
function deepestEntry(map: ServiceMap, target: string): unknown {
  const t = path.resolve(target)
  let best: { len: number; value: unknown } | undefined
  for (const [key, value] of Object.entries(map.entries)) {
    const dir = path.resolve(map.root, key === '.' ? '' : key)
    if (t !== dir && !t.startsWith(dir + path.sep)) continue
    if (!best || dir.length > best.len) best = { len: dir.length, value }
  }
  return best?.value
}

// The service's own entry. Under Nx the app runs from the workspace root
// through Nx's own shim, so neither cwd nor the main module points at the
// project; Nx sets NX_TASK_TARGET_PROJECT and NX_WORKSPACE_ROOT in the task's
// environment (nx/src/tasks-runner/task-env.js) and @nx/js:node forks the app
// with it, so the entry whose `nxProject` matches wins. Otherwise the deepest
// key containing the main module's directory (unless the main module is a
// runner's file inside node_modules), then the working directory's.
export function neatServiceRecord(
  cwd: string,
  mainModule: string | undefined,
  fs: FsLike = realFs,
  env: Env = {},
): NeatServiceRecord | undefined {
  const maps: ServiceMap[] = []
  for (const start of [env.NX_WORKSPACE_ROOT, mainModule ? path.dirname(mainModule) : undefined, cwd]) {
    if (!start) continue
    const m = findServiceMap(start, fs)
    if (m && !maps.some((x) => x.root === m.root)) maps.push(m)
  }
  const project = env.NX_TASK_TARGET_PROJECT
  if (project) {
    for (const m of maps) {
      for (const key of Object.keys(m.entries).sort()) {
        const v = m.entries[key] as { nxProject?: unknown } | undefined
        if (v && typeof v === 'object' && v.nxProject === project) {
          const rec = asRecord(v)
          if (rec) return rec
        }
      }
    }
  }
  const targets = [mainModule && !inNodeModules(mainModule) ? path.dirname(mainModule) : undefined, cwd]
  for (const target of targets) {
    if (!target) continue
    for (const m of maps) {
      const rec = asRecord(deepestEntry(m, target))
      if (rec) return rec
    }
  }
  return undefined
}

// ADR-322: a start NEAT placed runs with nothing sourced, so there is no
// OTEL_SERVICE_NAME, and spans would land as `unknown_service:node` and never
// fuse with the extracted service. The name must equal the extracted one or the
// graph splits (#1707), so the installer writes it to the repo's
// `.neat/services.json` and that wins (see neatServiceRecord). Without an
// entry, fall back to the way the installer
// names a service: the nearest package.json to the working directory. Under a workspace root the
// main module is the better signal, so its nearest package.json wins when it
// is a different one. Explicit env always wins.
export function serviceNameFromPackage(
  env: Env,
  cwd: string,
  mainModule: string | undefined,
  fs: FsLike = realFs,
): string | undefined {
  if (env.OTEL_SERVICE_NAME && env.OTEL_SERVICE_NAME.trim()) return undefined
  if (/(?:^|,)\s*service\.name\s*=/.test(env.OTEL_RESOURCE_ATTRIBUTES ?? '')) return undefined
  const written = neatServiceRecord(cwd, mainModule, fs, env)?.name
  if (written) return written
  // Never a workspace root's name: under one, only the main module's own
  // package names the service, and otherwise the name stays unset.
  const atCwd = nearestPackage(cwd, fs)
  const atMain = mainModule ? nearestPackage(path.dirname(mainModule), fs) : undefined
  const usable = (p: PackageFile | undefined): p is PackageFile => p !== undefined && !p.workspaceRoot
  if (usable(atCwd)) return atCwd.name
  return usable(atMain) ? atMain.name : undefined
}

// Precedence matches the generated init: an explicit endpoint wins (a platform
// or collector owns the target); then the project daemon's own record; then the
// canonical 4318 route for the project `.env.neat` names. Never throws — this
// runs inside the user's app before it boots.
// The environment the hosting platform reports, only when the app is proven to run there (sdk-install.md, The
// environment from the platform, #2657). Both platforms' CLIs load these variables on a laptop, so each needs a
// variable only a running deployment has. Undefined when there's no platform, no proof or no name: never production.
export function platformEnvironment(env: Env = process.env): string | undefined {
  const set = (k: string) => typeof env[k] === 'string' && env[k]!.trim() !== ''
  let name: string | undefined
  if (set('VERCEL_DEPLOYMENT_ID') && set('VERCEL_REGION')) name = set('VERCEL_TARGET_ENV') ? env.VERCEL_TARGET_ENV : env.VERCEL_ENV
  else if (set('RAILWAY_DEPLOYMENT_ID') || set('RAILWAY_REPLICA_ID')) name = env.RAILWAY_ENVIRONMENT_NAME
  const trimmed = name?.trim()
  return trimmed ? trimmed : undefined
}

// Appends deployment.environment.name from the platform to OTEL_RESOURCE_ATTRIBUTES, unless the customer already
// labelled it there. Percent-encoded as the variable's format requires.
export function applyPlatformEnvironment(env: Env = process.env): void {
  const attrs = env.OTEL_RESOURCE_ATTRIBUTES ?? ''
  if (/(?:^|,)\s*deployment\.environment(?:\.name)?\s*=/.test(attrs)) return
  const name = platformEnvironment(env)
  if (!name) return
  const pair = `deployment.environment.name=${encodeURIComponent(name)}`
  env.OTEL_RESOURCE_ATTRIBUTES = attrs.trim() ? `${attrs.replace(/,\s*$/, '')},${pair}` : pair
}

export function applyNeatEnv(
  env: Env = process.env,
  cwd: string = process.cwd(),
  mainModule: string | undefined = process.argv[1],
): void {
  try {
    const name = serviceNameFromPackage(env, cwd, mainModule)
    if (name) env.OTEL_SERVICE_NAME = name
    // The platform's environment, when it is proven to run there (#2657).
    applyPlatformEnvironment(env)
    // ADR-322: the non-bundled instrumentations (Prisma, Nest 11) the installer
    // named, for a start with nothing sourced. Explicit env wins.
    if (!env.NEAT_OTEL_INSTRUMENTATIONS || !env.NEAT_OTEL_INSTRUMENTATIONS.trim()) {
      const listed = neatServiceRecord(cwd, mainModule, realFs, env)?.instrumentations
      if (listed && listed.length > 0) env.NEAT_OTEL_INSTRUMENTATIONS = listed.join(',')
    }
    if (env.NEAT_OTEL_TOKEN && !env.OTEL_EXPORTER_OTLP_HEADERS) {
      // URL-encoded per the OTLP exporter spec, as core's otlpBearerHeader prints it (#1339).
      env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer%20' + encodeURIComponent(env.NEAT_OTEL_TOKEN)
    }
    if (!env.OTEL_EXPORTER_OTLP_PROTOCOL) env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json'
    // NEAT reads traces only. Left unset, sdk-node builds an OTLP logs exporter
    // (and says so at start) that posts to the generic endpoint or localhost,
    // never to the traces endpoint set below (#1993). An app that wants its own
    // logs or metrics pipeline sets these itself.
    if (!env.OTEL_LOGS_EXPORTER) env.OTEL_LOGS_EXPORTER = 'none'
    if (!env.OTEL_METRICS_EXPORTER) env.OTEL_METRICS_EXPORTER = 'none'
    if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT) return
    const resolved =
      endpointFromDaemonRecord(cwd, env.NEAT_PROJECT) ??
      (env.NEAT_PROJECT ? `http://localhost:4318/projects/${env.NEAT_PROJECT}/v1/traces` : undefined)
    if (resolved) env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = resolved
  } catch {
    // A resolution fault leaves the SDK on its defaults rather than failing boot.
  }
}

// Instrumentations outside the auto-instrumentations bundle (the registry's
// non-bundled entries — Prisma, Nest 11), named in `.env.neat` as
// `NEAT_OTEL_INSTRUMENTATIONS=<package>#<export>,…`. The installer adds each
// package to the app's own manifest, so they resolve from the app's directory,
// not from this package's. One that won't load is skipped with a warning: the
// rest of the instrumentation still runs.
export function loadExtraInstrumentations(
  spec: string | undefined = process.env.NEAT_OTEL_INSTRUMENTATIONS,
  cwd: string = process.cwd(),
  warn: (message: string) => void = console.warn,
): unknown[] {
  if (!spec) return []
  const req = createRequire(path.join(cwd, 'package.json'))
  const out: unknown[] = []
  for (const entry of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const hash = entry.lastIndexOf('#')
    const pkg = hash > 0 ? entry.slice(0, hash) : entry
    const exportName = hash > 0 ? entry.slice(hash + 1) : ''
    try {
      const mod = req(pkg) as Record<string, unknown>
      const Ctor = (exportName ? mod[exportName] : mod.default ?? mod) as new () => unknown
      if (typeof Ctor !== 'function') throw new Error(`${exportName || 'default'} is not a constructor`)
      const instance = new Ctor()
      // Prisma's tracing runs inside the query engine's callback, where an error stops the app (#2752).
      if (pkg === '@prisma/instrumentation') guardPrismaInstrumentation(instance, warn)
      out.push(instance)
    } catch (err) {
      warn(`[neat] skipping instrumentation ${entry}: ${String((err as Error)?.message ?? err)}`)
    }
  }
  return out
}

// An app's own redaction, named in `NEAT_OTEL_REDACT_MODULE` as a path (from the
// working directory) or a package the app can resolve (#1978). The built-in
// strips can't know an app's own secrets: a token in a path the router didn't
// template, a file name in a storage URL. The module exports one of:
//   - a function `(span) => void`, called when each span starts and again when
//     it ends, free to change or delete `span.attributes`;
//   - a span processor (an object with `onEnd`, and optionally `onStart`).
// as its default export, as `redact`, or as the module itself. The preload puts
// it ahead of the exporter. One that won't load is skipped with a warning and
// the app runs on: tracing is ambient, and a typo here must not stop a deploy.
// The warning is the only sign, so it says plainly that nothing is redacted by it.
export interface RedactProcessor {
  onStart(span: unknown, ctx?: unknown): void
  onEnd(span: unknown): void
  forceFlush(): Promise<void>
  shutdown(): Promise<void>
}

export function loadRedactor(
  spec: string | undefined = process.env.NEAT_OTEL_REDACT_MODULE,
  cwd: string = process.cwd(),
  warn: (message: string) => void = console.warn,
): RedactProcessor | undefined {
  const name = (spec ?? '').trim()
  if (!name) return undefined
  try {
    const req = createRequire(path.join(cwd, 'package.json'))
    const target = name.startsWith('.') || path.isAbsolute(name) ? path.resolve(cwd, name) : name
    const mod = req(target) as Record<string, unknown> | ((span: unknown) => void)
    const picked =
      typeof mod === 'function' ? mod : ((mod.default ?? mod.redact ?? mod) as unknown)
    const guarded = (fn: (span: unknown) => void) => (span: unknown) => {
      try {
        fn(span)
      } catch {
        // A throwing rule must never break the app's request; the span exports as the built-in strips left it.
      }
    }
    if (typeof picked === 'function') {
      const run = guarded(picked as (span: unknown) => void)
      return { onStart: run, onEnd: run, forceFlush: () => Promise.resolve(), shutdown: () => Promise.resolve() }
    }
    const proc = picked as { onStart?: (span: unknown, ctx?: unknown) => void; onEnd?: (span: unknown) => void } | null
    if (proc && typeof proc.onEnd === 'function') {
      const end = guarded((span) => proc.onEnd!(span))
      const start = typeof proc.onStart === 'function' ? guarded((span) => proc.onStart!(span)) : () => {}
      return { onStart: start, onEnd: end, forceFlush: () => Promise.resolve(), shutdown: () => Promise.resolve() }
    }
    throw new Error('it exports neither a function nor a span processor')
  } catch (err) {
    warn(`[neat] NEAT_OTEL_REDACT_MODULE (${name}) was not loaded, so its redaction is NOT applied: ${String((err as Error)?.message ?? err)}`)
    return undefined
  }
}

