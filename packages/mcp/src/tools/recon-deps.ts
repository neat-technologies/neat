// What the Recon tools (tools/recon.ts) need beyond the daemon client, in its own file so the
// registry's ToolContext can name it without importing the tools.

import type { DaemonRef } from '@neat.is/core/recon-run'

/** The file system recon_suite_propose writes through, injectable so tests drive it in a temp dir. */
export interface SuiteFs {
  lstat(p: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean } | null>
  readFile(p: string): Promise<Buffer | null>
  mkdir(p: string): Promise<void>
  writeFile(p: string, data: string | Buffer): Promise<void>
  rename(from: string, to: string): Promise<void>
  unlink(p: string): Promise<void>
}

/** The Recon tools' hosted-or-local inputs, assembled once per server (index.ts). */
export interface ReconToolDeps {
  env: NodeJS.ProcessEnv
  /** The project's ADR-273 binding, when one resolved. */
  binding?: 'hosted' | 'local'
  /** The daemon this server talks to, at its root (no project segment). */
  daemon?: DaemonRef
  fetchImpl?: typeof fetch
  fs?: SuiteFs
  /** The hosted project's id from its binding, when NEAT_CP_PROJECT_ID names none (a project key can't read GET /me). */
  projectId?: string
  /**
   * The repository a hosted project is bound to, from a host that knows it (the control plane's /mcp). With it, a
   * hosted run takes its owner and name from here and its commit from the caller, and reads no local checkout.
   */
  repo?: { owner: string; name: string }
}
