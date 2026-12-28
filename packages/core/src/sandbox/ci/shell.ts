import type { CiSuite, CiUnreadWhy } from './plan.js'

// Reading a CI step's shell script (sandbox-qa.md section 3, ADR-326). Nothing here runs
// anything. A script is split into its commands, so the ones that need the network run while the
// image builds and the tests run after it, and each command is named by what it does.

/** One command of a script, with the lines before it that it depends on (`export`, `source`, `cd`). */
export interface Unit {
  script: string
  prelude: string[]
  /** `cd`s before it in the same script, relative to the step's directory. */
  cd: string[]
}

export type Split = { ok: true; units: Unit[] } | { ok: false; whole: string }

const BLOCK_WORD = /^(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|function|select|\{|\}|\[\[|\(\()(?:\s|;|$)|^[\w-]+\s*\(\)/
const STATE_WORD = /^(?:export|source|\.|set|shopt|umask|unset|alias|declare)\s|^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\$\([\s\S]*\)|[^\s"'`$]*)$/

/** The commands of a script at its top level, or null when it holds a construct this doesn't split. */
function commands(script: string): string[] | null {
  const src = script.replace(/\\\r?\n/g, ' ').replace(/\r/g, '')
  const lines: string[][] = [[]]
  let cur = ''
  let quote = ''
  let depth = 0
  let either = false
  const push = (endOfLine: boolean): void => {
    const text = cur.trim()
    if (text) lines[lines.length - 1]!.push(text)
    cur = ''
    if (endOfLine) {
      // `a && b || c` only means what it says as one command.
      const last = lines[lines.length - 1]!
      if (either && last.length > 1) lines[lines.length - 1] = [last.join(' && ')]
      either = false
      lines.push([])
    }
  }
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    const two = src.slice(i, i + 2)
    if (quote) {
      if (ch === '\\' && quote !== "'") {
        cur += two
        i++
        continue
      }
      if (ch === quote) quote = ''
      cur += ch
      continue
    }
    if (ch === '\\') {
      cur += two
      i++
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      cur += ch
    } else if (ch === '(') {
      depth++
      cur += ch
    } else if (ch === ')') {
      if (--depth < 0) return null
      cur += ch
    } else if (two === '<<') {
      return null
    } else if (depth > 0) {
      cur += ch
    } else if (ch === '#' && (cur === '' || /\s$/.test(cur))) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++
    } else if (ch === '\n') {
      push(true)
    } else if (ch === ';') {
      if (src[i + 1] === ';') return null
      push(true)
    } else if (two === '&&') {
      push(false)
      i++
    } else if (two === '||') {
      either = true
      cur += two
      i++
    } else cur += ch
  }
  if (quote || depth !== 0) return null
  push(true)
  const out = lines.flat()
  return out.some((c) => BLOCK_WORD.test(c)) ? null : out
}

const MAX_CARRIED = 100

export function splitScript(script: string): Split {
  const list = commands(script)
  if (!list) return { ok: false, whole: script.trim() }
  const units: Unit[] = []
  let prelude: string[] = []
  let cd: string[] = []
  for (const text of list) {
    // Every command after them carries these along.
    if (cd.length > MAX_CARRIED || prelude.length > MAX_CARRIED) return { ok: false, whole: script.trim() }
    // A whole command in parentheses is its own small script.
    const sub = text.match(/^\(([\s\S]*)\)$/)
    if (sub) {
      const inner = splitScript(sub[1]!)
      if (!inner.ok) return { ok: false, whole: script.trim() }
      units.push(...inner.units.map((u) => ({ script: u.script, prelude: [...prelude, ...u.prelude], cd: [...cd, ...u.cd] })))
      continue
    }
    const to = text.match(/^(?:cd|pushd)\s+(?:"([^"$`]+)"|'([^']+)'|([^\s"'$`*?~;|&<>]+))$/)
    if (to) {
      cd = [...cd, (to[1] ?? to[2] ?? to[3])!]
    } else if (/^(?:cd|pushd|popd)\b/.test(text)) {
      return { ok: false, whole: script.trim() }
    } else if (STATE_WORD.test(text)) {
      prelude = [...prelude, text]
    } else units.push({ script: text, prelude, cd })
  }
  return { ok: true, units }
}

/** A command's words, quotes removed, up to its first pipe or redirect. */
function wordsOf(script: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote = ''
  let any = false
  for (const ch of script) {
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      any = true
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur)
      cur = ''
      any = false
    } else if (ch === '|' || ch === '>' || ch === '<') {
      if (/^[12&]$/.test(cur)) cur = ''
      break
    } else cur += ch
  }
  if (cur || any) out.push(cur)
  return out
}

export type CommandKind =
  | { kind: 'install' | 'build' | 'prepare' }
  | { kind: 'test'; suite: CiSuite }
  /** Not needed to test the repo: a lint, a type check, an `echo`. */
  | { kind: 'skip' }
  | { kind: 'unread'; why: CiUnreadWhy }

const SKIP: CommandKind = { kind: 'skip' }
const INSTALL: CommandKind = { kind: 'install' }
const BUILD: CommandKind = { kind: 'build' }
const PREPARE: CommandKind = { kind: 'prepare' }
const unread = (why: CiUnreadWhy): CommandKind => ({ kind: 'unread', why })
const test = (suite: CiSuite): CommandKind => ({ kind: 'test', suite })

const E2E = /e2e|black-?box|end-?to-?end|playwright|cypress|acceptance|smoke|visual|storybook|chromatic|lighthouse|puppeteer|browserstack|(?:^|[^a-z])(?:perf|performance|bench|benchmarks?|load|k6|browser|ui)(?:[^a-z]|$)/i
const INTEGRATION = /integration|(?:^|[^a-z])(?:int|api|db|contract)(?:[^a-z]|$)/i
const UNIT = /(?:^|[^a-z])unit(?:[^a-z]|$)|unittest/i

/** The suite some words name: a command, a script, a step's or a job's name. Null when they say nothing. */
export function suiteOf(words: string): CiSuite | null {
  // A suite that is left out isn't the one that runs: `-m "not e2e"`, `--ignore=tests/e2e`.
  const text = words.replace(/\bnot\s+[\w-]+|--(?:ignore|exclude|testPathIgnorePatterns|deselect)(?:=|\s+)\S+/g, ' ')
  if (UNIT.test(text)) return 'unit'
  if (E2E.test(text)) return 'e2e'
  if (INTEGRATION.test(text)) return 'integration'
  return null
}

const DEPLOY =
  /(?:^|[\n;|&(]\s*)(?:(?:npm|pnpm|yarn|lerna|cargo|poetry|uv|twine|bun)\s+(?:run\s+)?(?:publish|upload|deploy|release)\b|npm\s+(?:login|adduser)|semantic-release|changeset\s+(?:publish|version)|gh\s|hub\s|aws\s|gcloud\s|gsutil\s|az\s|kubectl\s|helm\s|terraform\s|pulumi\s|ansible\S*\s|wrangler\s|vercel\s|netlify\s|flyctl\s|fly\s|heroku\s|firebase\s|serverless\s|sls\s|sentry-cli\s|git\s+push\b|ssh\s|scp\s|rsync\s)/
const DOCKER = /(?:^|[\n;|&(]\s*)(?:docker|docker-compose|podman|buildah|kind|minikube|act)(?:\s|$)/
const ROOT = /(?:^|[\n;|&(]\s*)(?:sudo|apt|apt-get|apk|yum|dnf|brew|systemctl|service|update-alternatives|chown)\s/
const ENV_FILE = /(?:^|[\s/'"=<>])\.env(?:\.[\w.-]+)?(?=$|[\s'";)])/
const GIT_HISTORY = /(?:^|\s)(?:nx\s+affected|affected|--affected|--since(?:[=\s]|$)|--changed(?:Since)?(?:[=\s]|$)|--onlyChanged|--only-changed)|\[(?:origin|HEAD|main|master)[^\][]{0,200}\]|origin\/(?:main|master|HEAD)|(?:^|[\s;|&(])git\s+(?:diff|merge-base|log|rev-parse|fetch|show)\b/

/** Task runners and tools neither runtime's image has, and no package manager NEAT installs brings. */
const MISSING_TOOL = /(?:^|[\n;|&(]\s*)(?:mise|just|task|vp|bazel|bazelisk|buck2|nix|nix-shell|devbox|earthly|dagger|flutter|dart|cargo|swift|tb)\s/

/** What would stop a command from running in the sandbox, whatever it does. */
export function blocker(script: string): CiUnreadWhy | null {
  if (DEPLOY.test(script)) return 'deploy-step'
  if (DOCKER.test(script)) return 'needs-docker'
  if (ROOT.test(script)) return 'needs-root'
  if (MISSING_TOOL.test(script)) return 'missing-tool'
  if (ENV_FILE.test(script)) return 'env-file'
  // A lone `&`: not `&&`, `>&`, `&>` or one inside quotes.
  const bare = script.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '')
  if (/(?<![&>|])&(?![&>])/.test(bare)) return 'background-process'
  return null
}

const TEST_SCRIPT = /(?:^|[:_.\-/])(?:tests?|spec|specs|unit|vitest|jest|mocha|ava|karma|pytest|coverage|cov|testonly)(?=$|[:_.\-/])/i
const CHECK_SCRIPT = /(?:^|[:_.\-/])(?:lint\w*|eslint|biome|prettier|stylelint|oxlint|ruff|mypy|format|fmt|types?|typings|typecheck|tsc|check-types?|check|checks|knip|spell\w*|audit|licen[cs]es?|depcheck|syncpack|translations?|i18n|docs?)(?=$|[:_.\-/])/i
const BUILD_SCRIPT = /(?:^|[:_.\-/])(?:build|compile|bundle|dist)(?=$|[:_.\-/])/i
const DEPLOY_SCRIPT = /(?:^|[:_.\-/])(?:deploy|publish|release|upload)(?=$|[:_.\-/])/i
const SETUP_SCRIPT = /^(?:db|prisma|setup|prepare|pre|install|start|serve|dev|build|generate|seed|migrate|create|clean|wait|report|merge)(?=$|[:_.\-/])/i

/** What a package script, a make target or a task does, from its name. */
export function scriptKind(name: string): CommandKind {
  if (DEPLOY_SCRIPT.test(name)) return unread('deploy-step')
  if (TEST_SCRIPT.test(name) && !CHECK_SCRIPT.test(name) && !SETUP_SCRIPT.test(name)) return test(suiteOf(name) ?? 'plain')
  if (/^(?:install|deps|bootstrap|ci-install)(?=$|[:_.\-/])/i.test(name)) return INSTALL
  if (BUILD_SCRIPT.test(name)) return BUILD
  if (CHECK_SCRIPT.test(name)) return SKIP
  if (suiteOf(name) === 'e2e' && !SETUP_SCRIPT.test(name)) return test('e2e')
  return PREPARE
}

const VALUE_FLAGS = new Set([
  '--prefix', '-w', '--workspace', '-C', '--dir', '--filter', '-F', '--cwd', '--extra', '--group', '--with', '--python', '-p', '--directory', '--project', '--package',
  '-e', '-s', '--server-args', '--run', '-c', '--config', '--scope', '--concurrency',
])

/** The words after any leading flags, a flag's own value included. */
function pastFlags(words: string[]): string[] {
  let i = 0
  while (i < words.length && words[i]!.startsWith('-')) {
    if (words[i] === '--') return words.slice(i + 1)
    i += VALUE_FLAGS.has(words[i]!) ? 2 : 1
  }
  return words.slice(i)
}

const RUNNERS: Readonly<Record<string, CiSuite>> = {
  vitest: 'plain', jest: 'plain', mocha: 'plain', ava: 'plain', karma: 'plain', tap: 'plain', nyc: 'plain', c8: 'plain', 'react-scripts': 'plain',
  pytest: 'plain', 'py.test': 'plain', unittest: 'plain', tox: 'plain', nox: 'plain', nosetests: 'plain', gotestsum: 'plain', ginkgo: 'plain',
  rspec: 'plain', phpunit: 'plain', bats: 'plain', ctest: 'plain',
}

const CHECKERS = new Set(['eslint', 'prettier', 'biome', 'tsc', 'ruff', 'mypy', 'black', 'flake8', 'isort', 'pyright', 'basedpyright', 'golangci-lint', 'gofmt', 'knip', 'commitlint', 'stylelint', 'oxlint', 'pre-commit', 'shellcheck', 'hadolint', 'actionlint', 'codespell', 'typos', 'echo', 'printf', 'true', ':', 'ls', 'pwd', 'cat', 'codecov', 'coveralls', 'exit', 'which', 'df', 'free', 'du', 'nproc', 'uname', 'grep', 'coverage', 'sleep', 'head', 'tail', 'date', 'whoami', 'printenv'])

/** What one command does, from its words. It never looks past what they say. */
export function classify(script: string, depth = 0): CommandKind {
  return classifyWords(wordsOf(script), depth)
}

function classifyWords(input: string[], depth: number): CommandKind {
  if (depth > 6) return PREPARE
  let w = input
  // Leading assignments.
  while (w.length > 0 && /^[A-Za-z_]\w*=/.test(w[0]!)) w = w.slice(1)
  if (w.length === 0) return PREPARE
  const again = (rest: string[]): CommandKind => classifyWords(rest, depth + 1)
  const cmd = w[0]!.replace(/^.*\/(?=[^/]+$)/, '')
  const rest = w.slice(1)
  switch (cmd) {
    case 'time':
    case 'npx':
    case 'bunx':
    case 'pnpx':
    case 'xvfb-run':
    case 'command':
    case 'exec':
    case 'nice':
    case 'dotenv':
    case 'dotenvx':
    case 'cross-env':
    case 'cross-env-shell':
    case 'env': {
      const next = pastFlags(rest)
      const bare = next[0] === 'playwright' || next[0]?.startsWith('playwright@') ? ['playwright', ...next.slice(1)] : next
      return bare.length === 0 ? PREPARE : again(bare[0] === 'run' && cmd === 'dotenvx' ? pastFlags(bare.slice(1)) : bare)
    }
    case 'timeout':
      return again(pastFlags(rest).slice(1))
    case 'poetry':
    case 'uv':
    case 'pipenv':
    case 'pdm':
    case 'hatch':
    case 'rye': {
      const sub = pastFlags(rest)
      if (sub[0] === 'run') return again(pastFlags(sub.slice(1)))
      if (sub[0] === 'test') return test('plain')
      if (['install', 'sync', 'pip', 'add', 'venv', 'tool'].includes(sub[0] ?? '')) return INSTALL
      if (sub[0] === 'build') return BUILD
      return PREPARE
    }
    case 'pip':
    case 'pip3':
    case 'pipx':
      return pastFlags(rest)[0] === 'run' ? again(pastFlags(rest).slice(1)) : INSTALL
    case 'coverage':
      if (rest[0] !== 'run') return SKIP
      return again(rest.includes('-m') ? rest.slice(rest.indexOf('-m') + 1) : ['python', ...pastFlags(rest.slice(1))])
    case 'python':
    case 'python3':
      return python(rest, again)
    case 'go':
      if (rest[0] === 'test') return test(suiteOf(rest.join(' ')) ?? 'plain')
      if (rest[0] === 'build') return BUILD
      if (rest[0] === 'mod' || rest[0] === 'install' || rest[0] === 'get') return INSTALL
      if (rest[0] === 'vet' || rest[0] === 'fmt') return SKIP
      return PREPARE
    case 'bash':
    case 'sh': {
      const file = pastFlags(rest)[0]
      return file ? again([file.includes('/') ? file : `./${file}`]) : PREPARE
    }
    // The sandbox's copy has no `.git`, and nothing the tests need comes from asking about one.
    case 'git':
      return SKIP
    case 'node':
      return rest.some((x) => x === '--test' || x.startsWith('--test=')) ? test('plain') : PREPARE
    case 'make':
    case 'just':
    case 'task':
    case 'mise':
    case 'invoke': {
      const targets = pastFlags(rest).filter((x) => !x.includes('=') && x !== 'run')
      return combine(targets.map(scriptKind))
    }
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      return packageManager(cmd, rest, again)
    case 'corepack':
      return INSTALL
    case 'turbo':
    case 'lerna':
    case 'nx':
    case 'moon':
    case 'wireit':
    case 'rush':
    case 'rushx':
      return taskRunner(cmd, rest)
    case 'playwright':
      if (rest[0] === 'test') return test('e2e')
      // NEAT installs the browsers itself, at the version the lockfile names (section 3).
      return SKIP
    case 'cypress':
      return rest[0] === 'run' ? test('e2e') : SKIP
    case 'mvn':
    case 'mvnw':
    case 'gradle':
    case 'gradlew':
    case 'dotnet':
    case 'mix':
    case 'deno':
    case 'rails':
    case 'rake':
    case 'composer':
    case 'bundle':
      return rest.some((x) => /^:?(?:[\w-]+:)*(?:test|verify|check|rspec)$/i.test(x)) ? unread('other-runtime') : PREPARE
    default:
      break
  }
  if (cmd in RUNNERS) return rest.some((x) => x === '--version' || x === 'install') ? SKIP : test(suiteOf(rest.join(' ')) ?? RUNNERS[cmd]!)
  if (CHECKERS.has(cmd)) return SKIP
  // The repo's own script, by its file name.
  if (/[./]/.test(w[0]!)) {
    const named = scriptKind(cmd.replace(/\.(?:sh|bash|py|js|mjs|cjs|ts)$/, ''))
    return named.kind === 'skip' ? SKIP : named
  }
  return PREPARE
}

function python(rest: string[], again: (w: string[]) => CommandKind): CommandKind {
  const m = rest.indexOf('-m')
  if (m >= 0 && rest.slice(0, m).every((x) => x.startsWith('-') || /^\w+$/.test(x))) return again(rest.slice(m + 1))
  const args = pastFlags(rest)
  const file = args[0]?.replace(/^.*\//, '')
  if (file === 'manage.py') return args[1] === 'test' ? test(suiteOf(args.slice(2).join(' ')) ?? 'plain') : PREPARE
  return file?.endsWith('.py') ? scriptKind(file.replace(/\.py$/, '')) : PREPARE
}

/** Several tasks in one command: a test among them makes it a test, which builds its own way. */
function combine(kinds: CommandKind[]): CommandKind {
  const refused = kinds.find((k) => k.kind === 'unread')
  if (refused) return refused
  const tests = kinds.filter((k): k is Extract<CommandKind, { kind: 'test' }> => k.kind === 'test')
  if (tests.length > 0) return test(tests.map((t) => t.suite).sort(bySuite)[0]!)
  return kinds.find((k) => k.kind === 'install') ?? kinds.find((k) => k.kind === 'build') ?? kinds.find((k) => k.kind === 'prepare') ?? kinds[0] ?? PREPARE
}

const ORDER: readonly CiSuite[] = ['unit', 'plain', 'integration', 'e2e']
export const suiteRank = (s: CiSuite): number => ORDER.indexOf(s)
export const bySuite = (a: CiSuite, b: CiSuite): number => suiteRank(a) - suiteRank(b)

function packageManager(pm: string, rest: string[], again: (w: string[]) => CommandKind): CommandKind {
  let w = pastFlags(rest)
  if (pm === 'yarn' && w[0] === 'workspace') w = pastFlags(w.slice(2))
  if (pm === 'yarn' && w[0] === 'workspaces') {
    w = pastFlags(w.slice(1))
    if (w[0] === 'foreach') w = pastFlags(w.slice(1))
    if (w[0] === 'focus') return INSTALL
    if (w[0] === 'run') w = w.slice(1)
  }
  const sub = w[0]
  if (sub === undefined) return pm === 'yarn' ? INSTALL : PREPARE
  if (['ci', 'i', 'install', 'clean-install', 'add', 'link', 'dedupe', 'rebuild', 'fetch', 'config', 'cache', 'global'].includes(sub)) {
    // `pnpm ci` and `yarn ci` can be a script of that name; npm's is an install.
    return INSTALL
  }
  if (sub === 'audit' || sub === 'outdated' || sub === 'version' || sub === '--version') return SKIP
  if (pm === 'npm' && (sub === 't' || sub === 'tst')) return test('plain')
  if (sub === 'exec' || sub === 'dlx' || sub === 'x' || sub === 'node') return again(sub === 'node' ? w : pastFlags(w.slice(1)))
  if (pm === 'bun' && sub === 'test') return unread('other-runtime')
  const named = sub === 'run' || sub === 'run-script' ? pastFlags(w.slice(1)) : w
  const name = named[0]
  if (name === undefined) return PREPARE
  // `pnpm vitest`, `yarn turbo run test`: a tool, not a script.
  if (named === w && (name in RUNNERS || ['turbo', 'nx', 'lerna', 'playwright', 'cypress', 'tsc', 'eslint', 'prettier', 'dotenv', 'cross-env'].includes(name))) return again(named)
  // `pnpm run "/^test:.*/"` and the like name scripts by a pattern: read the words in it.
  const kind = scriptKind(name.startsWith('/') ? name.replace(/[/^$*.]+/g, '') : name)
  if (kind.kind !== 'test' || kind.suite !== 'plain') return kind
  const said = suiteOf(named.slice(1).join(' '))
  return said ? test(said) : kind
}

function taskRunner(cmd: string, rest: string[]): CommandKind {
  if (cmd === 'nx') {
    const target = rest.flatMap((x, i) => {
      const eq = x.match(/^(?:-t|--targets?)=(.*)$/)
      if (eq) return eq[1]!.split(',')
      if (x === '-t' || x === '--target' || x === '--targets') {
        const list: string[] = []
        for (let j = i + 1; j < rest.length && !rest[j]!.startsWith('-'); j++) list.push(...rest[j]!.split(','))
        return list
      }
      return []
    })
    if (target.length > 0) return combine(target.map(scriptKind))
    const words = pastFlags(rest)
    const run = words[0] === 'run' ? words[1]?.split(':')[1] : words[0]
    return run ? scriptKind(run) : PREPARE
  }
  const words = pastFlags(rest)
  const tasks = (words[0] === 'run' ? words.slice(1) : words).filter((x, i, all) => !x.startsWith('-') && !VALUE_FLAGS.has(all[i - 1] ?? ''))
  return combine(tasks.map((t) => scriptKind(t.replace(/^.*#/, ''))))
}

/** The folder or the package a test command is limited to by its own flags. Null when it names none. */
export function limitedTo(script: string): { dir: string } | { name: string } | null {
  const w = wordsOf(script)
  for (const [i, x] of w.entries()) {
    const m = x.match(/^(--prefix|-C|--dir|--cwd|--directory)(?:=(.*))?$/)
    const dir = m ? (m[2] ?? w[i + 1]) : undefined
    if (dir) return { dir }
    const f = x.match(/^(--filter|-F|--workspace|-w|--projects?|-p|--scope)(?:=(.*))?$/)
    const name = f ? (f[2] ?? w[i + 1]) : undefined
    if (name) return { name }
    if (x === 'workspace' && w[i + 1]) return { name: w[i + 1]! }
  }
  const nx = w.indexOf('nx')
  if (nx >= 0) {
    const run = w[nx + 1] === 'run' ? w[nx + 2]?.split(':')[0] : w[nx + 1] !== 'run-many' ? w[nx + 2] : undefined
    if (run && !run.startsWith('-')) return { name: run }
  }
  return null
}

// Options whose next word is their own value. After any other (`pytest -v tests/unit`) a path is what runs.
const TAKES_A_PATH =
  /^(?:-[cropkmt]|--(?:shard|testNamePattern|config|root|rootdir|dir|require|import|loader|experimental-loader|env-file|tsconfig|project|exclude|ignore|ignore-glob|deselect|cov|cov-config|cov-report|junit-?xml|basetemp|confcutdir|outputFile|reporter|setupFiles|coverageDirectory|testPathIgnorePatterns))$/

/** Whether a test runner is told which files or folders to run: `pytest tests/unit`, `vitest run src/a`. */
export function namesPaths(script: string): boolean {
  const w = wordsOf(script)
  const named = w.findIndex((x) => x.replace(/^.*\//, '') in RUNNERS)
  const at = named >= 0 ? named : w.indexOf('--test')
  return at >= 0 && w.slice(at + 1).some((x, i, all) => !x.startsWith('-') && !TAKES_A_PATH.test(all[i - 1] ?? '') && /[/\\]|\.(?:py|[cm]?[jt]sx?)$/.test(x) && !/^\.?\/?$/.test(x))
}

/** A test chosen by comparing with git history: the sandbox's copy has no `.git` (section 1). */
export const usesGitHistory = (script: string): boolean => GIT_HISTORY.test(script)

/** The end of a command that throws its failure away. */
export const ignoresFailure = (script: string): boolean => /\|\|\s*(?:(?:true|:|exit\s+0)\s*|echo\b.*)$/.test(script.trim())

/** GitHub's runner sets these; the sandbox doesn't. */
export const usesRunnerVariable = (script: string): boolean => /\$\{?(?:GITHUB|RUNNER|ACTIONS)_[A-Z_]+/.test(script)
