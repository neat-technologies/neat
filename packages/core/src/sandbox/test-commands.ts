import path from 'node:path'
import { readJson, readWorkspaces } from './test-scope.js'
import type { TestsRan, TestsReader } from './tests-ran.js'

// Which test runners a repo's test script starts (sandbox-qa.md section 5, No test ran, neat#2461). "No test
// ran" may only be said when every command in it is accounted for: a runner that said it ran none, or
// a tool that runs no tests. One command NEAT can't place, and it doesn't know.

type Runners = Set<TestsReader>
interface Package {
  name: string | null
  dir: string
  scripts: Record<string, string>
}

// Tools a test script calls that run no tests.
const NO_TESTS = new Set(['tsc', 'vue-tsc', 'tsup', 'eslint', 'prettier', 'biome', 'oxlint', 'stylelint', 'rimraf', 'rm', 'mkdir', 'cp', 'echo', 'true', 'prisma'])
// Scripts whose names say they do something else.
const OTHER_SCRIPT = /^(?:(?:pre|post)?build|compile|codegen|generate|lint|format|typecheck|type-check|clean)(?::[\w-]+)*$/
const RUNNERS: Record<string, TestsReader> = { jest: 'jest', vitest: 'vitest', mocha: 'mocha', _mocha: 'mocha', playwright: 'playwright' }
const MANAGERS = new Set(['npm', 'pnpm', 'yarn'])
// Flags of a package manager or turbo that take the next word as their value.
const TAKES_VALUE = new Set(['-w', '--workspace', '-F', '--filter', '-C', '--dir', '--prefix', '--cwd', '--concurrency', '--scope'])
const EVERYWHERE = /^(?:-w|--workspace|-ws|--workspaces|-r|--recursive|-F|--filter)(?:=|$)/
const ELSEWHERE = /^(?:-C|--dir|--prefix|--cwd)(?:=|$)/
const MOST_SCRIPTS = 200

/** The commands of a shell line, each in words, or null when it holds anything but plain commands in a row. */
function commandsOf(script: string): string[][] | null {
  const commands: string[][] = [[]]
  // A quoted word, an operator, or a plain word.
  const token = /\s*(?:(&&|\|\||;|\n)|((?:[^\s'"`$&|;<>(){}\\]|'[^']*'|"[^"`$\\]*")+))/y
  let at = 0
  while (script.slice(at).trim() !== '') {
    token.lastIndex = at
    const m = token.exec(script)
    if (!m) return null
    at = token.lastIndex
    if (m[1]) commands.push([])
    else commands.at(-1)!.push(m[2]!.replace(/['"]/g, ''))
  }
  return commands.filter((c) => c.length > 0)
}

class Unplaced extends Error {}

class Reading {
  readonly runners: Runners = new Set()
  private readonly seen = new Set<string>()
  constructor(
    private readonly root: string,
    private readonly packages: readonly Package[],
  ) {}

  /** What `name` runs in `pkg`, with the scripts npm runs before and after it. */
  async script(pkg: Package, name: string): Promise<void> {
    const key = `${pkg.dir}\0${name}`
    if (this.seen.has(key)) return
    this.seen.add(key)
    if (this.seen.size > MOST_SCRIPTS) throw new Unplaced()
    for (const n of [`pre${name}`, name, `post${name}`]) {
      const text = pkg.scripts[n]
      if (text === undefined || OTHER_SCRIPT.test(n)) continue
      const commands = commandsOf(text)
      if (!commands) throw new Unplaced()
      for (const words of commands) await this.command(pkg, words)
    }
  }

  private async command(pkg: Package, all: string[]): Promise<void> {
    let words = all
    const next = (): void => void (words = words.slice(1))
    for (;;) {
      if (/^[A-Za-z_]\w*=/.test(words[0] ?? '') || ['cross-env', 'npx', 'c8', 'nyc'].includes(words[0] ?? '')) next()
      // The wrapper's own flags. One with a value of its own leaves a word NEAT can't place.
      else if (words !== all && words[0]?.startsWith('-')) next()
      else break
    }
    const [bin, ...args] = words
    if (bin === undefined || NO_TESTS.has(bin)) return
    if (RUNNERS[bin]) return void this.runners.add(RUNNERS[bin])
    if (bin === 'node' || bin === 'tsx') {
      if (args.includes('--test')) return void this.runners.add('node')
      const file = /(?:^|\/)node_modules\/(?:\.bin\/|@playwright\/)?(\w+)(?:\/|$)/.exec(args.find((a) => !a.startsWith('-')) ?? '')?.[1]
      const runner = file === 'test' ? 'playwright' : RUNNERS[file ?? '']
      if (runner) return void this.runners.add(runner)
      throw new Unplaced()
    }
    if (MANAGERS.has(bin)) return this.managed(pkg, args)
    if (bin === 'turbo') return this.turbo(args)
    throw new Unplaced()
  }

  /** `npm test`, `pnpm -r run test`, `yarn workspace a test`, `yarn jest`. */
  private async managed(pkg: Package, args: string[]): Promise<void> {
    const { words, flags } = split(args)
    const everywhere = flags.some((f) => EVERYWHERE.test(f)) || /^workspaces?$/.test(words[0] ?? '')
    // Another folder's script is one NEAT hasn't read.
    if (flags.some((f) => ELSEWHERE.test(f))) throw new Unplaced()
    const run = words.findIndex((w, i) => (w === 'run' || w === 'run-script') && words[i + 1] !== undefined)
    const name = run !== -1 ? words[run + 1] : words.map((w) => (w === 't' ? 'test' : w)).find((w) => this.packages.some((p) => p.scripts[w] !== undefined))
    // Which workspaces isn't read: all that have the script are.
    const where = everywhere ? this.packages : [pkg]
    const having = name === undefined ? [] : where.filter((p) => p.scripts[name] !== undefined)
    if (having.length > 0) {
      for (const p of having) await this.script(p, name!)
      return
    }
    if (everywhere || run !== -1 || words.length === 0) throw new Unplaced()
    await this.command(pkg, ['exec', 'dlx'].includes(words[0]!) ? args.slice(args.indexOf(words[0]!) + 1) : args)
  }

  /** `turbo run test`: the task in every workspace, and what turbo.json has it wait for. */
  private async turbo(args: string[]): Promise<void> {
    const config = await readJson(path.join(this.root, 'turbo.json'))
    const tasks = (config?.tasks ?? config?.pipeline) as Record<string, { dependsOn?: unknown } | undefined> | undefined
    const todo = split(args).words.filter((w) => w !== 'run')
    if (!tasks || typeof tasks !== 'object' || todo.length === 0) throw new Unplaced()
    const done = new Set<string>()
    for (let task = todo.pop(); task !== undefined; task = todo.pop()) {
      if (done.has(task)) continue
      done.add(task)
      for (const p of this.packages) if (p.dir !== '.') await this.script(p, task)
      for (const [name, t] of Object.entries(tasks)) {
        if (name !== task && !name.endsWith(`#${task}`)) continue
        for (const d of Array.isArray(t?.dependsOn) ? t.dependsOn : []) if (typeof d === 'string') todo.push(d.replace(/^\^|^.*#/, ''))
      }
    }
  }
}

function split(args: string[]): { words: string[]; flags: string[] } {
  const words: string[] = []
  const flags: string[] = []
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!
    if (!a.startsWith('-')) words.push(a)
    else {
      flags.push(a)
      if (TAKES_VALUE.has(a)) i++
    }
  }
  return { words, flags }
}

async function packageAt(root: string, dir: string): Promise<Package | null> {
  const pkg = await readJson(path.join(root, dir, 'package.json'))
  if (!pkg) return null
  const scripts = Object.entries((pkg.scripts ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string')
  return { name: typeof pkg.name === 'string' ? pkg.name : null, dir, scripts: Object.assign(Object.create(null) as Record<string, string>, Object.fromEntries(scripts)) }
}

/**
 * `count` of a Node run, held to what the test script starts: "none", overall or in one workspace,
 * only when every command there is accounted for. `only` names the workspaces NEAT's own command ran.
 */
export async function accountedFor(count: TestsRan, root: string, only: readonly string[] | null): Promise<TestsRan> {
  if (count.ran === 'unknown' || (count.ran === 'some' && count.without.length === 0)) return count
  const all = [await packageAt(root, '.'), ...(await Promise.all(((await readWorkspaces(root)) ?? []).map((w) => packageAt(root, w.dir))))].filter((p) => p !== null)
  // Each runner the scripts start has to have said something, or its silence could be tests NEAT didn't see.
  const placed = async (from: readonly Package[], read: ReadonlySet<TestsReader>): Promise<boolean> => {
    const reading = new Reading(root, all)
    try {
      for (const p of from) await reading.script(p, 'test')
    } catch (err) {
      if (err instanceof Unplaced) return false
      throw err
    }
    return reading.runners.size > 0 && [...reading.runners].every((r) => read.has(r))
  }
  if (count.ran === 'none') {
    const from = only ? all.filter((p) => p.name !== null && only.includes(p.name)) : all.filter((p) => p.dir === '.')
    const complete = from.length === (only?.length ?? 1)
    return complete && (await placed(from, new Set(Object.values(count.read).flatMap((r) => [...r])))) ? count : { ...count, ran: 'unknown' }
  }
  const without: string[] = []
  for (const name of count.without) {
    const pkg = all.find((p) => p.dir !== '.' && (p.name === name || p.dir === name))
    if (pkg && (await placed([pkg], count.read[name] ?? new Set()))) without.push(name)
  }
  return { ...count, without }
}
