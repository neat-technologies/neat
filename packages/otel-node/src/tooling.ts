// The tooling skip list (sdk-install.md, Node tooling skip list; ADR-322
// decision 2, #2271). When the preload arrives through an inherited
// NODE_OPTIONS, package managers and task runners load it too, and each would
// report as the app. The register entries ask this module first and start
// nothing in a process whose entry script the data list names. NODE_OPTIONS is
// left as it is, so the app those tools launch as a child still starts.
//
// Built as its own entry so the check loads no OpenTelemetry module.
import { realpathSync } from 'node:fs'
import toolingData from './tooling-processes.json' with { type: 'json' }

export interface ToolingProcess {
  tool: string
  entry: string
  source: string
}

export const TOOLING_PROCESSES: readonly ToolingProcess[] = (toolingData as { entries: ToolingProcess[] }).entries

const ON = ['1', 'true', 'yes', 'on']
const on = (v: string | undefined) => ON.includes((v ?? '').trim().toLowerCase())

function escapeSegment(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
}

// An entry matches at a path-segment boundary: `node_modules/npm/bin/npm-cli.js`
// matches `/usr/lib/node_modules/npm/bin/npm-cli.js`, never `.../my-npm/bin/npm-cli.js`.
function entryPattern(entry: string): RegExp {
  return new RegExp('(?:^|/)' + escapeSegment(entry) + '$')
}

const PATTERNS = new Map<string, RegExp>()
function patternFor(entry: string): RegExp {
  let re = PATTERNS.get(entry)
  if (!re) {
    re = entryPattern(entry)
    PATTERNS.set(entry, re)
  }
  return re
}

// argv[1] as Node set it: absolute, but not symlink-resolved (a `.bin/npm`
// link stays `.bin/npm`), and with no extension when the user wrote
// `node foo` for foo.js. Resolve both, and use `/` separators.
export function normaliseEntry(argv1: string, realpath: (p: string) => string = realpathSync.native): string {
  let resolved = argv1
  for (const candidate of [argv1, argv1 + '.js', argv1 + '.cjs', argv1 + '.mjs']) {
    try {
      resolved = realpath(candidate)
      break
    } catch {
      // try the next form; an unreadable path is matched as written
    }
  }
  return resolved.replace(/\\/g, '/')
}

// The listed tooling process argv[1] names, or undefined for anything else.
export function matchToolingEntry(
  argv1: string | undefined,
  list: readonly ToolingProcess[] = TOOLING_PROCESSES,
  realpath?: (p: string) => string,
): ToolingProcess | undefined {
  if (!argv1) return undefined
  const path = normaliseEntry(argv1, realpath)
  return list.find((p) => patternFor(p.entry).test(path))
}

// Whether the preload should start nothing in this process. NEAT_OTEL_FORCE=1
// starts the SDK in a listed process anyway; NEAT_OTEL_DEBUG=1 prints one line
// naming the skipped entry.
export function skipToolingProcess(
  opts: {
    argv?: readonly string[]
    env?: Record<string, string | undefined>
    log?: (line: string) => void
    list?: readonly ToolingProcess[]
    realpath?: (p: string) => string
  } = {},
): boolean {
  const env = opts.env ?? process.env
  if (on(env.NEAT_OTEL_FORCE)) return false
  const argv1 = (opts.argv ?? process.argv)[1]
  const hit = matchToolingEntry(argv1, opts.list, opts.realpath)
  if (!hit) return false
  if (on(env.NEAT_OTEL_DEBUG)) {
    const log = opts.log ?? ((line: string) => console.warn(line))
    log(`[neat] not starting tracing in ${hit.tool} (${argv1} matches ${hit.entry}); set NEAT_OTEL_FORCE=1 to start it anyway.`)
  }
  return true
}
