import path from 'node:path'
import { readWorkspaces } from '../test-scope.js'
import { insideCheckout } from './github-actions.js'
import type { CiStep } from './plan.js'
import { readInside } from './read.js'
import { classify, ignoresFailure, splitScript, startsOf, unquoted } from './shell.js'

// Whether a CI test command can exit 0 after a test failed (sandbox-qa.md section 3, ADR-326),
// followed through the files the command names: package scripts, make targets and shell scripts.
// It only reads. What it can't follow is judged by the run's output (ran.ts).

const MAX_DEPTH = 6
const MAX_LOOKS = 400

interface Looking {
  dir: string
  /** Every workspace's folder, for a command that runs a script in several. */
  packages: string[]
  seen: Set<string>
}

const text = (l: Looking, file: string): string | null => {
  const got = readInside(l.dir, file)
  return 'text' in got ? got.text : null
}

export async function hidesFailure(dir: string, tests: readonly Pick<CiStep, 'script' | 'cwd'>[]): Promise<boolean> {
  const packages = (await readWorkspaces(dir).catch(() => null))?.map((w) => w.dir) ?? []
  const l: Looking = { dir, packages, seen: new Set() }
  return tests.some((t) => t.script.split('\n').some((line) => followed(l, t.cwd, line.trim(), 0)))
}

/** What a command starts, when a file of the repo's own says what that is. */
function followed(l: Looking, cwd: string, command: string, depth: number): boolean {
  const starts = startsOf(command)
  if (!starts) return false
  const key = `${cwd}\n${JSON.stringify(starts)}`
  if (l.seen.has(key)) return false
  // Too much to follow is as good as not knowing.
  if (depth > MAX_DEPTH || l.seen.size > MAX_LOOKS) return true
  l.seen.add(key)
  if (starts.kind === 'file') {
    const file = insideCheckout(cwd, starts.file)
    const body = file === null ? null : text(l, file)
    return body !== null && shellFileHides(l, cwd, body, starts.errexit, depth)
  }
  const at = starts.dir === null ? cwd : insideCheckout(cwd, starts.dir)
  if (at === null) return false
  if (starts.kind === 'make') return starts.ignores || makeHides(l, at, starts.targets, depth)
  const folders = starts.everywhere ? [at, ...l.packages] : [at]
  return [...new Set(folders)].some((folder) => packageScripts(l, folder, starts.name).some((body) => bodyHides(l, folder, body, depth)))
}

/** The bodies of a package's scripts with this name, or of its test scripts when the name is a pattern. */
function packageScripts(l: Looking, folder: string, name: string): string[] {
  const raw = text(l, path.posix.join(folder, 'package.json'))
  if (raw === null) return []
  try {
    const scripts = (JSON.parse(raw) as { scripts?: Record<string, unknown> } | null)?.scripts
    if (!scripts || typeof scripts !== 'object') return []
    return Object.entries(scripts).flatMap(([key, body]) => (typeof body === 'string' && (key === name || (/[*/^]/.test(name) && classify(`npm run ${key}`).kind === 'test')) ? [body] : []))
  } catch {
    return []
  }
}

/** A command line run by `sh -c`: no `-e` and no `pipefail`, so only its last command counts. */
function bodyHides(l: Looking, cwd: string, body: string, depth: number): boolean {
  const line = body.trim().replace(/;$/, '')
  if (ignoresFailure(line, true) || /[;\n]|(?<!\|)\|(?!\|)|(?<![&>])&(?![&>])/.test(unquoted(line))) return true
  const split = splitScript(line)
  if (!split.ok) return true
  return split.units.some((u) => {
    const at = u.cd.reduce<string | null>((from, to) => (from === null ? null : insideCheckout(from, to)), cwd)
    return at !== null && followed(l, at, u.script, depth + 1)
  })
}

const harmless = (command: string): boolean => {
  const kind = classify(command).kind
  return kind === 'skip' || kind === 'prepare' || kind === 'install' || kind === 'build'
}

/** Whether a line throws away the failure of something that may be the tests. */
function lineHides(line: string): boolean {
  if (!ignoresFailure(line, true)) return false
  const first = line.replace(/^\s*(?:(?:el)?if|while|until|!|then|do|else)\s+/, '').replace(/^!\s+/, '').split(/\|\||;/)[0]!.trim()
  return !(/^(?:\[|\(\(|command\s+-v|which\s|type\s)/.test(first) || harmless(first))
}

function shellFileHides(l: Looking, cwd: string, body: string, errexit: boolean, depth: number): boolean {
  const lines = body.replace(/\\\r?\n/g, ' ').split(/\r?\n/).map((x) => x.trim()).filter((x) => x !== '' && !x.startsWith('#'))
  const tests = lines.filter((x) => classify(x).kind === 'test')
  const stops = errexit || /^#!.*\s-\w*e/.test(body) || lines.some((x) => /^set\s+(?:-\w*e|-o\s+errexit)/.test(x))
  if (lines.some((x) => /^set\s+\+\w*e/.test(x)) || lines.some(lineHides)) return true
  // Without `-e` the script's exit code is its last command's.
  if (!stops && (tests.length !== 1 || lines[lines.length - 1] !== tests[0])) return true
  return tests.some((x) => followed(l, cwd, x, depth + 1))
}

function makeHides(l: Looking, cwd: string, targets: readonly string[], depth: number): boolean {
  const body = ['GNUmakefile', 'makefile', 'Makefile'].map((f) => text(l, path.posix.join(cwd, f))).find((t) => t !== null)
  if (body === undefined || body === null) return false
  const lines = body.replace(/\\\r?\n/g, ' ').split(/\r?\n/)
  if (lines.some((x) => /^\.IGNORE\s*:/.test(x))) return true
  const queue = [...targets]
  const done = new Set<string>()
  for (let target = queue.shift(); target !== undefined && done.size < MAX_LOOKS; target = queue.shift()) {
    if (done.has(target)) continue
    done.add(target)
    for (const [i, line] of lines.entries()) {
      const colon = line.indexOf(':')
      if (colon < 0 || line.startsWith('\t') || line[colon + 1] === '=' || !line.slice(0, colon).split(/\s+/).includes(target)) continue
      queue.push(...line.slice(colon + 1).split(/[;|#]/)[0]!.split(/\s+/).filter((x) => /^[\w./-]+$/.test(x)))
      for (let j = i + 1; j < lines.length && (lines[j]!.startsWith('\t') || lines[j]!.trim() === ''); j++) {
        const recipe = lines[j]!.trim().replace(/^[@+]+/, '')
        const ignored = recipe.startsWith('-')
        const command = recipe.replace(/^[-@+\s]+/, '')
        if (command === '' || command.startsWith('#') || harmless(command)) continue
        if (ignored || bodyHides(l, cwd, command, depth)) return true
      }
    }
  }
  return false
}
