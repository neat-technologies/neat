// The hosted control plane's credentials from the environment, read in one place: `neat
// connect` and the Recon run module (recon-run.ts, for `recon_run` and `neat recon`) both read
// them here. NEAT_CP_URL (resolveCpUrl's default when unset), NEAT_API_KEY (a neat_pat_ key) and
// NEAT_CP_PROJECT_ID.

import { resolveCpUrl } from './login-sso.js'

export interface HostedCreds {
  cpUrl: string
  apiKey: string
  projectId: string
}

/** The credentials with a project id, which may be absent (the caller resolves the sole project). */
export interface CpCreds {
  cpUrl: string
  apiKey: string
  projectId?: string
}

/** The control plane's URL and key, and the project id when NEAT_CP_PROJECT_ID names one. Null without a key. */
export function resolveCpCreds(env: NodeJS.ProcessEnv): CpCreds | null {
  const apiKey = env.NEAT_API_KEY
  if (!apiKey) return null
  const projectId = env.NEAT_CP_PROJECT_ID
  return { cpUrl: resolveCpUrl(env).replace(/\/+$/, ''), apiKey, ...(projectId ? { projectId } : {}) }
}

/** The credentials with the project required, or why they're missing, worded for a person. */
export function resolveHostedCreds(env: NodeJS.ProcessEnv): HostedCreds | { error: string } {
  const creds = resolveCpCreds(env)
  if (!creds) return { error: 'not logged in: run `neat login`, or set NEAT_API_KEY (a neat_pat_… key)' }
  if (!creds.projectId) return { error: 'no hosted project: run `neat login`, or set NEAT_CP_PROJECT_ID' }
  return { cpUrl: creds.cpUrl, apiKey: creds.apiKey, projectId: creds.projectId }
}
