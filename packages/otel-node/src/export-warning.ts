import { diag, DiagLogLevel, type DiagLogger } from '@opentelemetry/api'

type Env = Record<string, string | undefined>

// Keeps a credential out of the line: the exporter's error can carry a response
// body, and nothing here should echo a bearer back.
// The SDK's error handler passes an exception serialised to JSON; show its name
// and message, not the stack.
function one(a: unknown): string {
  if (a instanceof Error) return `${a.name}: ${a.message}`
  if (typeof a === 'string') {
    if (!a.startsWith('{')) return a
    try {
      return one(JSON.parse(a))
    } catch {
      return a
    }
  }
  if (a && typeof a === 'object' && 'message' in a) {
    const e = a as { name?: unknown; message?: unknown }
    return typeof e.name === 'string' ? `${e.name}: ${String(e.message)}` : String(e.message)
  }
  return JSON.stringify(a) ?? String(a)
}

function describe(args: unknown[]): string {
  const text = args
    .map(one)
    .join(' ')
    .replace(/Bearer(%20|\s)+\S+/gi, 'Bearer <redacted>')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 200 ? text.slice(0, 200) + '…' : text
}

// Without OTEL_LOG_LEVEL, sdk-node installs no diag logger, so a failed export
// (a rejected ingest token, an unreachable endpoint) drops every span with no
// line anywhere (#1993). This prints one warning on the first error the SDK
// reports, then stays quiet. An app that sets OTEL_LOG_LEVEL gets the SDK's own
// logger instead, and this does nothing. Returns whether it installed.
export function warnOnFirstExportFailure(env: Env = process.env, warn: (line: string) => void = console.warn): boolean {
  if (env.OTEL_LOG_LEVEL) return false
  let warned = false
  const quiet = (): void => {}
  const logger: DiagLogger = {
    error: (...args: unknown[]) => {
      if (warned) return
      warned = true
      warn(
        `[neat] OpenTelemetry reported an error, most often a failed span export, and spans may be dropped: ${describe(args)}. ` +
          'Check the ingest endpoint and token (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS). ' +
          'This is shown once; set OTEL_LOG_LEVEL=error to see every one.',
      )
    },
    warn: quiet,
    info: quiet,
    debug: quiet,
    verbose: quiet,
  }
  diag.setLogger(logger, { logLevel: DiagLogLevel.ERROR, suppressOverrideMessage: true })
  return true
}
