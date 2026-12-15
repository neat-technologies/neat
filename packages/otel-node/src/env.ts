// The OTLP settings the source-edit otel-init used to set before the SDK
// started (installers/templates.ts — OTEL_OTLP_HEADERS_JS, OTEL_OTLP_PROTOCOL_JS,
// OTEL_ENDPOINT_RESOLVER_*). Attachment has no generated init, so the preload
// applies them itself, before NodeSDK reads the environment.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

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

// Precedence matches the generated init: an explicit endpoint wins (a platform
// or collector owns the target); then the project daemon's own record; then the
// canonical 4318 route for the project `.env.neat` names. Never throws — this
// runs inside the user's app before it boots.
export function applyNeatEnv(env: Env = process.env, cwd: string = process.cwd()): void {
  try {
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
      out.push(new Ctor())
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

