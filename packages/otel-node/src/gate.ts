// What the register entries ask before loading any OpenTelemetry module
// (sdk-install.md, Tooling skip list and No endpoint, no SDK). Loading the SDK
// and the auto-instrumentations bundle is most of the preload's start-time
// cost, so every reason to start nothing is decided here, first.
//
// Built as its own entry so the check loads no OpenTelemetry module.
import { endpointFromDaemonRecord } from './env.js'
import { skipToolingProcess } from './tooling.js'

type Env = Record<string, string | undefined>

const ON = ['1', 'true', 'yes', 'on']
const on = (v: string | undefined) => ON.includes((v ?? '').trim().toLowerCase())
const set = (v: string | undefined) => (v ?? '').trim().length > 0

// NEAT_OTEL_DISABLED=1, or OTEL_SDK_DISABLED=true (the standard OpenTelemetry
// switch): the preload stays in NODE_OPTIONS and starts nothing.
export function tracingDisabled(env: Env = process.env): boolean {
  return on(env.NEAT_OTEL_DISABLED) || on(env.OTEL_SDK_DISABLED)
}

// Whether the SDK has somewhere to send traces. An explicit OTEL_TRACES_EXPORTER
// is the app's own choice and starts the SDK as before (otlp to the default
// localhost collector, console, or none for a second consumer of the provider).
// Otherwise an endpoint, the project daemon's record, or NEAT_PROJECT.
export function tracesDestination(env: Env = process.env, cwd: string = process.cwd()): boolean {
  if (set(env.OTEL_TRACES_EXPORTER)) return true
  if (set(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) || set(env.OTEL_EXPORTER_OTLP_ENDPOINT)) return true
  if (endpointFromDaemonRecord(cwd, env.NEAT_PROJECT) !== undefined) return true
  return set(env.NEAT_PROJECT)
}

export type SkipReason = 'tooling' | 'disabled' | 'no-endpoint'

// Why the preload should start nothing in this process, or undefined to start.
// A listed tooling process prints only under NEAT_OTEL_DEBUG (tooling.ts); a
// switched-off preload prints its one line, as it always has; no endpoint is
// silent unless NEAT_OTEL_DEBUG=1.
export function skipPreload(
  opts: { env?: Env; cwd?: string; argv?: readonly string[]; log?: (line: string) => void } = {},
): SkipReason | undefined {
  const env = opts.env ?? process.env
  const log = opts.log ?? ((line: string) => console.warn(line))
  // Tooling first, so a switched-off preload prints its line in the app, not
  // in every package manager that inherited NODE_OPTIONS.
  if (skipToolingProcess({ env, argv: opts.argv, log })) return 'tooling'
  if (tracingDisabled(env)) {
    log('[neat] tracing is switched off (NEAT_OTEL_DISABLED or OTEL_SDK_DISABLED); the app is running without OBSERVED tracing.')
    return 'disabled'
  }
  if (!tracesDestination(env, opts.cwd ?? process.cwd())) {
    if (on(env.NEAT_OTEL_DEBUG)) {
      log(
        '[neat] not starting tracing: no traces endpoint resolved (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_ENDPOINT, neat-out/daemon.json or NEAT_PROJECT).',
      )
    }
    return 'no-endpoint'
  }
  return undefined
}
