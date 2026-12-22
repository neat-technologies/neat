import { neatCommand } from './invocation.js'

// What an unknown command gets told (#2271): the closest real command and the one
// line that shows the rest, instead of the whole help screen. A first-hour user who
// types `investigate` (the MCP tool the skill steers agents to first) or mistypes a
// verb needs the next command, not 230 lines to search.

/** Top-level commands, as `usage()` lists them. A test holds the two in step. */
export const TOP_LEVEL_COMMANDS: readonly string[] = [
  'welcome', 'init', 'watch', 'monitor', 'debug', 'list', 'ps', 'pause', 'resume', 'uninstall', 'prune', 'gate',
  'recon', 'attach', 'security', 'version', 'skill', 'hooks', 'claude', 'codex', 'cursor', 'devin', 'gemini', 'qwen',
  'amazonq', 'roocode', 'zed', 'opencode', 'crush', 'deploy', 'sync', 'connector', 'up', 'doctor', 'login', 'logout',
  'ask', 'root-cause', 'blast-radius', 'dependencies', 'observed-dependencies', 'incidents', 'search', 'diff',
  'stale-edges', 'policies', 'divergences',
]

// Words people reach for that name another command. `investigate` is an MCP tool;
// from the terminal, `ask` is the same door.
const ALIASES: Readonly<Record<string, string>> = {
  investigate: 'ask "<question>"',
  why: 'ask "<question>"',
  explain: 'ask "<question>"',
  query: 'ask "<question>"',
  start: 'up',
  run: 'up',
  status: 'doctor',
  check: 'doctor',
  setup: '',
  install: 'skill --apply',
  mcp: 'skill --apply',
  help: '--help',
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = row[j]!
      row[j] = next
    }
  }
  return row[b.length]!
}

/** The closest command to `cmd`, rendered to run (`npx neat.is ask "<question>"`), or undefined when none is close. */
export function suggestCommand(cmd: string): string | undefined {
  const word = cmd.toLowerCase()
  if (word in ALIASES) return neatCommand(ALIASES[word]!)
  let best: { name: string; d: number } | undefined
  for (const name of TOP_LEVEL_COMMANDS) {
    const d = distance(word, name)
    if (!best || d < best.d) best = { name, d }
  }
  // One edit for short words, two for longer ones: `incident` → `incidents`, `dependancies` → `dependencies`.
  const allowed = word.length <= 4 ? 1 : 2
  return best && best.d <= allowed ? neatCommand(best.name) : undefined
}

/** The lines an unknown command prints: what was wrong, the likely command, and where the rest are. */
export function unknownCommandLines(cmd: string): string[] {
  const suggestion = suggestCommand(cmd)
  return [
    `neat: unknown command "${cmd}"`,
    ...(suggestion ? [`did you mean \`${suggestion}\`?`] : []),
    `run \`${neatCommand('--help')}\` for every command.`,
  ]
}
