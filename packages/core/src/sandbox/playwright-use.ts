import { promises as fs } from 'node:fs'
import path from 'node:path'

// Whether a package's `test` script can reach Playwright (sandbox-qa.md section 3, neat#2498). Browsers
// cost minutes, so they are left out only when NEAT can tell the tests never open one. Every doubt
// counts as reaching it.

interface Manifest {
  scripts?: Record<string, unknown>
  [key: string]: unknown
}

/** Test runners and checkers that open a browser only when a file or a flag names Playwright. */
const PLAIN = new Set(['jest', 'vitest', 'mocha', 'ava', 'tap', 'uvu', 'tsc', 'vue-tsc', 'eslint', 'prettier', 'biome', 'oxlint', 'stylelint', 'echo', 'true', 'rimraf'])
/** Commands that only run the one after them. */
const WRAPPERS = new Set(['cross-env', 'npx', 'c8', 'nyc', 'env'])
const MANAGERS = new Set(['npm', 'pnpm', 'yarn'])
const RUNS_SEVERAL = new Set(['run-s', 'run-p', 'npm-run-all'])
const MAX_DEPTH = 10

/** A script as its commands' words, or null for shell syntax NEAT doesn't read. */
export function readCommands(script: string): string[][] | null {
  const commands: string[][] = [[]]
  let word: string | null = null
  let quote: string | null = null
  const end = (): void => {
    if (word !== null) commands[commands.length - 1]!.push(word)
    word = null
  }
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!
    if (c === '`' || c === '\n' || (c === '\\' && quote === null) || (c === '$' && script[i + 1] === '(')) return null
    if (quote !== null) {
      if (c === quote) quote = null
      else word = (word ?? '') + (c === '\\' ? (script[++i] ?? '') : c)
    } else if (c === '"' || c === "'") {
      quote = c
      word ??= ''
    } else if (/\s/.test(c)) end()
    else if ((c === '&' || c === '|') && script[i + 1] === c) {
      end()
      commands.push([])
      i++
    } else if (c === ';') {
      end()
      commands.push([])
    } else if ('&|<>(){}#'.includes(c)) return null
    else word = (word ?? '') + c
  }
  if (quote !== null) return null
  end()
  return commands.filter((words) => words.length > 0)
}

function scriptReaches(scripts: Record<string, unknown>, name: string, seen: Set<string>, depth = 0): boolean {
  if (depth > MAX_DEPTH) return true
  if (seen.has(name)) return false
  seen.add(name)
  for (const part of [`pre${name}`, name, `post${name}`]) {
    const script = scripts[part]
    if (script === undefined && part !== name) continue
    if (typeof script !== 'string' || /playwright/i.test(script)) return true
    const commands = readCommands(script)
    if (commands === null || commands.some((words) => commandReaches(scripts, words, seen, depth))) return true
  }
  return false
}

function commandReaches(scripts: Record<string, unknown>, words: string[], seen: Set<string>, depth: number): boolean {
  const follow = (name: string | undefined): boolean => name === undefined || typeof scripts[name] !== 'string' || scriptReaches(scripts, name, seen, depth + 1)
  let at = 0
  while (at < words.length && (/^[A-Za-z_]\w*=/.test(words[at]!) || WRAPPERS.has(words[at]!))) at++
  let command = words[at]
  let args = words.slice(at + 1)
  if (command === undefined) return true
  if (MANAGERS.has(command)) {
    const run = args[0] === 'run' || args[0] === 'run-script'
    const named = run ? args[1] : args[0]
    // A flag first, or one that picks other packages, is a doubt.
    if (named === undefined || named.startsWith('-') || args.some((a) => /^(?:-w|-r|-F|--workspaces?|--filter|--recursive)(?:=|$)/.test(a))) return true
    if (typeof scripts[named] === 'string') return follow(named)
    if (command === 'npm' || run) return true
    // `pnpm jest` and `yarn jest` run the package's command.
    command = named === 'exec' ? args[1] : named
    args = args.slice(named === 'exec' ? 2 : 1)
    if (command === undefined) return true
  }
  if (RUNS_SEVERAL.has(command)) return args.every((a) => a.startsWith('-')) || args.some((a) => !a.startsWith('-') && follow(a))
  if (command === 'node') {
    const run = args.indexOf('--run')
    if (run >= 0) return follow(args[run + 1])
    if (args[0] === '-e' || args[0] === '--eval') return args.length !== 2 || /require|import|process|spawn|exec|eval|Function/.test(args[1]!)
    return !args.includes('--test')
  }
  return !PLAIN.has(command)
}

const CODE = /\.(?:[cm]?[jt]sx?|json|vue|svelte)$|^\.\w+rc$/
const NOT_READ = new Set(['node_modules', '.git', '.github', '.vscode'])
const NOT_CODE = /^(?:package-lock|npm-shrinkwrap|tsconfig[\w.-]*)\.json$|^playwright\.config\.[cm]?[jt]s$/
const MAX_FILES = 10_000
const MAX_ENTRIES = 50_000
const MAX_BYTES = 1024 * 1024

// `{ test, expect } from '@playwright/test'`, as an import, an export or a require.
const NAMED = /(?:(?:import|export)\s+(type\s+)?\{([^{}]*)\}\s*from\s*|(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*require\(\s*)(['"])@playwright\/test\4/g
// `import('@playwright/test').Page`, in a JSDoc type.
const TYPE_ONLY = /import\s*\(\s*(['"])@playwright\/test\1\s*\)\.[A-Z]/g
const HARMLESS = new Set(['expect', 'devices', 'defineConfig'])
const PACKAGES = ['playwright', 'playwright-core', 'playwright-chromium', 'playwright-firefox', 'playwright-webkit', '@playwright/test']

/** Whether a file names a Playwright package some other way than Playwright Test's own files do. */
export function fileReaches(text: string, packages: readonly string[] = []): boolean {
  if (!/playwright/i.test(text)) return false
  const rest = text
    .replace(NAMED, (whole: string, type: string | undefined, a: string | undefined, b: string | undefined) => {
      const names = (a ?? b ?? '').split(',').map((n) => n.trim()).filter((n) => n !== '')
      const values = type ? [] : names.filter((n) => !n.startsWith('type ')).map((n) => n.split(/\s+as\s+|\s*:\s*/)[0]!)
      return values.includes('test') || values.every((n) => HARMLESS.has(n) || /^[A-Z]/.test(n)) ? '' : whole
    })
    .replace(TYPE_ONLY, '')
  const names = new Set([...PACKAGES, ...packages])
  for (const m of rest.matchAll(/(['"`])((?:@[\w.-]+\/)?[\w.-]+)(?:\/[^'"`\s]*)?\1/g)) if (names.has(m[2]!)) return true
  return /playwright(?:\.cmd)?\s+test\b/i.test(rest)
}

/** Every code and config file under `dir`, or null when there are too many to read. */
async function codeFiles(dir: string): Promise<string[] | null> {
  const out: string[] = []
  const queue = [dir]
  let seen = 0
  while (queue.length > 0) {
    const at = queue.pop()!
    for (const e of await fs.readdir(at, { withFileTypes: true })) {
      if (++seen > MAX_ENTRIES) return null
      if (e.isDirectory() && !NOT_READ.has(e.name)) queue.push(path.join(at, e.name))
      else if (e.isFile() && CODE.test(e.name) && !NOT_CODE.test(e.name)) out.push(path.join(at, e.name))
    }
    if (out.length > MAX_FILES) return null
  }
  return out
}

/**
 * Whether any code or config file of the checkout names a Playwright package, other than Playwright
 * Test's own. A package.json counts for its config (Jest's preset), not its dependencies or scripts.
 */
export async function checkoutReaches(dir: string): Promise<boolean> {
  try {
    const files = await codeFiles(dir)
    if (files === null) return true
    const packages = new Set<string>()
    const texts: string[] = []
    for (const file of files) {
      const { size } = await fs.stat(file)
      if (size > MAX_BYTES) {
        if (file.endsWith('.json')) continue
        return true
      }
      const text = await fs.readFile(file, 'utf8')
      if (!/playwright/i.test(text)) continue
      if (path.basename(file) !== 'package.json') {
        texts.push(text)
        continue
      }
      const { scripts: _scripts, name: _name, ...pkg } = JSON.parse(text) as Manifest
      for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const name of Object.keys((pkg[key] as object | undefined) ?? {})) if (/playwright/i.test(name)) packages.add(name)
        delete pkg[key]
      }
      texts.push(JSON.stringify(pkg))
    }
    return texts.some((text) => fileReaches(text, [...packages]))
  } catch {
    return true
  }
}

/** Whether the `test` script of a package can reach Playwright, by its commands alone. */
export const testScriptReaches = (pkg: Manifest): boolean => scriptReaches(pkg.scripts ?? {}, 'test', new Set())

/** Whether a monorepo root's `test` script only runs each workspace's own `test`. */
export const runsEachTest = (script: string): boolean => /^(?:pnpm (?:-r|--recursive) (?:run )?test|npm (?:run )?test --workspaces(?: --if-present)?)$/.test(script.trim())
