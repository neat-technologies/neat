// How this run was invoked, so every piece of advice names a command that works.
//
// npx never puts `neat`/`neatd`/`neat-mcp` on PATH (only `npm i -g neat.is` does),
// so an npx user told to run `neat up` hits `command not found`. Every command the
// CLI or a resolution error tells someone to run goes through `neatCommand`, which
// renders it with the prefix that actually works for how they invoked us (#2271).
//
// Two robust signals: npm sets `npm_command` / `npm_execpath` for anything it
// spawns (including `npx`), and an npx run resolves argv[1] under a temporary
// `_npx` cache dir rather than a global bin dir. Either one is enough.
//
// Substrate, so the project resolver can name commands without importing the CLI's
// presentation layer; banner.ts re-exports these for the CLI callers.

export function isNpxInvocation(): boolean {
  if (process.env.npm_command === 'exec') return true
  const execpath = process.env.npm_execpath ?? ''
  if (execpath.includes('npx')) return true
  const entry = process.argv[1] ?? ''
  if (entry.includes('/_npx/') || entry.includes('\\_npx\\')) return true
  return false
}

/** The command prefix: `npx neat.is` for an npx run, plain `neat` for an install on PATH. */
export function commandPrefix(): string {
  return isNpxInvocation() ? 'npx neat.is' : 'neat'
}

/** A command to tell someone to run, with the prefix that works for them: `neatCommand('up')` → `npx neat.is up`. */
export function neatCommand(rest = ''): string {
  return rest ? `${commandPrefix()} ${rest}` : commandPrefix()
}
