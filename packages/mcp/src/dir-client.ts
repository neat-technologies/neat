// A tool that names `dir` or `project` can reach its project even when this server was started
// outside any NEAT project (its own target unresolved). The project is resolved the way the
// server resolves its own (ADR-273, base-url.ts resolveServerTarget): from `dir`, walking up to
// the nearest .neat/project.json and its daemon, or by name with NEAT_PROJECT. A server that did
// resolve keeps its own client, and an unresolved one with neither falls back to it, so the
// tool still says why.

import { resolveServerTarget, type ServerTarget } from './base-url.js'
import { createHttpClient, unresolvedClient, type HttpClient } from './client.js'

export interface ClientForDeps {
  env?: NodeJS.ProcessEnv
  resolve?: (env: NodeJS.ProcessEnv, cwd: string) => ServerTarget
  make?: (url: string, token?: string) => HttpClient
}

export type ClientFor = (input: { dir?: string; project?: string }) => HttpClient

export function makeClientFor(base: { client: HttpClient; unresolved: boolean }, deps: ClientForDeps = {}): ClientFor {
  const env = deps.env ?? process.env
  const resolve = deps.resolve ?? resolveServerTarget
  const make = deps.make ?? ((url: string, token?: string) => createHttpClient(url, token))
  const made = new Map<string, HttpClient>()
  return ({ dir, project }) => {
    if (!base.unresolved || (dir === undefined && project === undefined)) return base.client
    const t = resolve({ ...env, ...(project ? { NEAT_PROJECT: project } : {}) }, dir ?? process.cwd())
    if (t.error) return unresolvedClient(t.error)
    const key = `${t.url} ${t.authToken ?? ''}`
    let c = made.get(key)
    if (!c) {
      c = make(t.url, t.authToken)
      made.set(key, c)
    }
    return c
  }
}
