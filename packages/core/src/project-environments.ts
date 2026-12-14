import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ENV_UNKNOWN, normalizeEnv } from '@neat.is/types'
import { DEFAULT_PRODUCTION_ENV } from './runtime-env.js'

// A project's environment settings (ADR-280 ruling (c)): which environment is its
// production one, read from `<project>/.neat/environments.json` as
// `{ "productionEnv": "<name>" }`. The file is optional and committed with the
// project like `.neat/project.json`; `.neat/` is open-ended (project-identity.md
// §2a). Absent, unreadable, or naming no usable environment, the setting is
// `production`, the value every project starts with.
//
// A host may set it instead with `NEAT_PRODUCTION_ENV` on the daemon
// (env-dimension.md §7). The host's setting wins when it names a usable
// environment; empty, unset or `unknown` is ignored.

export const PROJECT_ENVIRONMENTS_FILE = path.join('.neat', 'environments.json')

/** The environment variable a host sets to name the project's production environment. */
export const PRODUCTION_ENV_VAR = 'NEAT_PRODUCTION_ENV'

function usableEnv(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const env = normalizeEnv(raw)
  return env === ENV_UNKNOWN ? undefined : env
}

/** The production environment the host set, if any, normalised the way ingest normalises environments. */
export function hostProductionEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return usableEnv(env[PRODUCTION_ENV_VAR])
}

/**
 * The project's production environment, normalised the way ingest normalises environments:
 * the host's `NEAT_PRODUCTION_ENV`, else the project's `.neat/environments.json`, else `production`.
 */
export async function readProductionEnv(
  projectDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const fromHost = hostProductionEnv(env)
  if (fromHost) return fromHost
  if (!projectDir) return DEFAULT_PRODUCTION_ENV
  try {
    const raw = JSON.parse(await fs.readFile(path.join(projectDir, PROJECT_ENVIRONMENTS_FILE), 'utf8')) as { productionEnv?: unknown }
    return usableEnv(raw?.productionEnv) ?? DEFAULT_PRODUCTION_ENV
  } catch {
    return DEFAULT_PRODUCTION_ENV
  }
}
