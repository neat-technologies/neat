import { discoverDaemonsSync } from './registry.js'

// The env block NEAT's MCP installers write (ADR-321). The MCP server resolves the
// project it serves from the session's project directory, so an installer never
// writes a daemon address: a pinned NEAT_CORE_URL in a user-level config sent every
// repo on the machine to one project's daemon (#2278). `NEAT_MCP_ENV=installer`
// marks an entry NEAT wrote under this rule; any NEAT_CORE_URL beside it is the
// user's own override and is kept.

/** The marker an installer writes into the entry's env (ADR-321). */
export const NEAT_MCP_ENV_MARKER = { NEAT_MCP_ENV: 'installer' } as const

const PIN_KEYS = ['NEAT_CORE_URL', 'NEAT_API_URL'] as const

/** What migrating an existing entry's env did, for the installer to say. */
export interface MigratedEnv {
  env: Record<string, string>
  /** NEAT's own earlier pin, removed. */
  removed?: string
  /** A pin the user set, kept as their override. */
  kept?: string
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * Whether `url` is an address an earlier installer could have written: loopback, on
 * the old fixed default 8080 or on a REST port a NEAT daemon has recorded on this
 * machine (running or not). Those installers wrote exactly that (ADR-259, and Codex's
 * fixed `http://localhost:8080`); a user's own override is anything else.
 */
export function isNeatWrittenPin(url: string, daemonPorts: ReadonlySet<number> = recordedRestPorts()): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK.has(parsed.hostname)) return false
  if (parsed.pathname !== '/' && parsed.pathname !== '') return false
  const port = Number(parsed.port || '80')
  return port === 8080 || daemonPorts.has(port)
}

function recordedRestPorts(): Set<number> {
  try {
    return new Set(discoverDaemonsSync().map((d) => d.record.ports.rest))
  } catch {
    return new Set()
  }
}

/**
 * The env an installer writes over an existing entry's (ADR-321): every key the user
 * added kept, NEAT's earlier pin removed, the user's own pin kept, and the marker set.
 * An entry that already carries the marker was written under this rule, so any pin in
 * it is the user's.
 */
export function migrateNeatEnv(
  existing: Readonly<Record<string, unknown>> | undefined,
  daemonPorts?: ReadonlySet<number>,
): MigratedEnv {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(existing ?? {})) if (typeof v === 'string') env[k] = v
  const marked = env.NEAT_MCP_ENV === NEAT_MCP_ENV_MARKER.NEAT_MCP_ENV
  const out: MigratedEnv = { env }
  for (const key of PIN_KEYS) {
    const value = env[key]
    if (value === undefined) continue
    if (!marked && isNeatWrittenPin(value, daemonPorts)) {
      delete env[key]
      out.removed = value
    } else {
      out.kept = value
    }
  }
  Object.assign(env, NEAT_MCP_ENV_MARKER)
  return out
}
