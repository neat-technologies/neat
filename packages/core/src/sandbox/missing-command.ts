import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { ANSI, TASK_PREFIX } from './failed-tests.js'

// Whether a failed test run failed only because it called a command the sandbox image doesn't have
// (sandbox-qa.md section 5, A missing command, neat#2483). Read from the runner's own failure lines,
// inside the run: only a command's name ever leaves here. Whatever can't be read whole doesn't
// explain the run, so it stays a fail.

export interface MissingCommands {
  /** The commands the failures say weren't found, at most `NAMES_READ`. */
  names: string[]
  /** Every failure the run had is one of them. */
  explains: boolean
}

const NAME = String.raw`[A-Za-z0-9][A-Za-z0-9._+-]{0,39}`
const NAMES_READ = 5
const LINE_CHARS = 4000
const CUT_LINE = '[... output cut ...]'

const SPAWN = new RegExp(`^(?:Uncaught )?(?:Error: )?spawn(?:Sync)? (${NAME}) ENOENT$`)
const COMMAND_FAILED = /^(?:Uncaught )?(?:Error: )?Command failed: /
// `/bin/sh: 1: jq: not found` (dash), `./x.sh: line 3: jq: command not found` (bash).
const SHELL = new RegExp(String.raw`^(?:\S+: (?:line )?\d+: |(?:\S*/)?(?:ba|da)?sh: )(${NAME}): (?:command )?not found$`)
const NO_FILE = new RegExp(String.raw`FileNotFoundError: \[Errno 2\] No such file or directory: '(${NAME})'$`)
const EXIT_127 = new RegExp(String.raw`CalledProcessError: Command (?:'(${NAME})[ '].*|\['(${NAME})'.*) returned non-zero exit status 127\.$`)

/** A runner's failures: each one's missing command, or null for any other cause. */
interface Failures {
  causes: (string | null)[]
  /** The failures are as many as the runner's own totals count. */
  whole: boolean
  /** How many test commands ended in these totals. */
  runs: number
}

/**
 * The missing commands behind a failed run, or undefined when no failure names one. `commands` is
 * how many of the run's test commands failed, when NEAT ran several.
 */
export function missingCommands(output: string, exitCode: number | null, commands?: number): MissingCommands | undefined {
  const lines = output.split('\n').map((l) => l.slice(0, LINE_CHARS).replace(ANSI, '').replace(/\r$/, '').replace(TASK_PREFIX, ''))
  const read = [tap(lines), spec(lines), vitest(lines), jest(lines), mocha(lines), pytest(lines), unittest(lines)].filter((f) => f.runs > 0 || f.causes.length > 0)
  if (read.length === 0) {
    // No runner said anything: the test command itself may be what's missing.
    const last = lastShell(lines)
    return exitCode === 127 && commands === undefined && last ? { names: [last], explains: true } : undefined
  }
  const causes = read.flatMap((f) => f.causes)
  const names = [...new Set(causes.filter((c): c is string => c !== null))]
  if (names.length === 0) return undefined
  const runs = read.reduce((n, f) => n + f.runs, 0)
  const explains = names.length <= NAMES_READ && !causes.includes(null) && read.every((f) => f.whole) && runs === (commands ?? taskCount(lines)) && !lines.some((l) => OTHER_FAILURE.test(l))
  return { names: names.slice(0, NAMES_READ), explains }
}

// What fails a run beside its tests: an error outside any test, or coverage under its threshold.
const OTHER_FAILURE = /^⎯+ ?Unhandled (?:Errors?|Rejections?)|coverage .*threshold|does not meet .*threshold|^ ?NX /i

/** How many test commands a task runner says failed; one without a task runner. */
function taskCount(lines: string[]): number {
  const failed = lines.map((l) => /^ ?Failed: +(\S.*#.*)$/.exec(l)?.[1]).filter((l) => l !== undefined)
  return failed.length === 0 ? 1 : new Set(failed.flatMap((l) => l!.split(', '))).size
}

const lastShell = (lines: string[]): string | null => {
  for (let i = lines.length - 1; i >= 0; i--) {
    const name = SHELL.exec(lines[i]!.trim())?.[1]
    if (name) return name
  }
  return null
}

/** A Node failure's own error: its first line, or what the shell said last when a command failed. */
function nodeCause(message: string[]): string | null {
  const said = message.map((l) => l.trim()).filter((l) => l !== '')
  const spawn = SPAWN.exec(said[0] ?? '')
  if (spawn) return spawn[1]!
  if (!COMMAND_FAILED.test(said[0] ?? '')) return null
  return SHELL.exec(said[said.length - 1]!)?.[1] ?? null
}

/** The lines from `from` up to the first one `end` matches. */
function until(lines: string[], from: number, end: RegExp): string[] {
  const out: string[] = []
  for (let i = from; i < lines.length && !end.test(lines[i]!) && lines[i] !== CUT_LINE; i++) out.push(lines[i]!)
  return out
}

const sum = (lines: string[], re: RegExp): { total: number; runs: number } => {
  const found = lines.map((l) => Number(re.exec(l)?.[1] ?? 0)).filter((n) => n > 0)
  return { total: found.reduce((a, b) => a + b, 0), runs: found.length }
}
const none: Failures = { causes: [], whole: true, runs: 0 }

// node:test's TAP. A failure is `not ok`, then a YAML block with its error. A parent whose only
// failure is its subtests' adds no cause, but `# fail` counts it when it is a test.
function tap(lines: string[]): Failures {
  if (!lines.some((l) => l.startsWith('TAP version '))) return none
  const causes: (string | null)[] = []
  let parents = 0
  lines.forEach((line, i) => {
    const failed = /^( *)not ok \d+/.exec(line)
    if (!failed || /(?<!\\)# (?:TODO|SKIP)\b/i.test(line)) return
    const block = until(lines, i + 1, new RegExp(`^${failed[1]} {2}\\.\\.\\.$`)).map((l) => l.slice(failed[1]!.length + 2))
    if (block.some((l) => l === "failureType: 'subtestsFailed'")) {
      if (!block.includes("type: 'suite'")) parents++
      return
    }
    const at = block.findIndex((l) => l.startsWith('error: '))
    const inline = /^error: '(.*)'$/.exec(block[at] ?? '')?.[1]
    causes.push(at === -1 ? null : nodeCause(inline !== undefined ? [inline] : until(block, at + 1, /^\S/)))
  })
  const { total, runs } = sum(lines, /^# fail (\d+)$/)
  const cancelled = sum(lines, /^# cancelled (\d+)$/).total
  return { causes, whole: cancelled === 0 && causes.length + parents === total, runs }
}

// node:test's spec reporter lists the failures again at the end. Its totals count a parent test that
// failed for its subtests, and the list doesn't.
function spec(lines: string[]): Failures {
  const { total, runs } = sum(lines, /^ℹ fail (\d+)$/)
  if (runs === 0) return none
  const causes: (string | null)[] = []
  const opened = new Set<string>()
  let parents = 0
  let listing = false
  let cut = false
  lines.forEach((line, i) => {
    if (line === '✖ failing tests:') listing = true
    else if (/^ℹ tests \d+$/.test(line)) listing = false
    // The suites that failed can't be told from parents here, so a cut list can't be counted.
    else if (line === CUT_LINE && listing) cut = true
    const open = /^\s*▶ (.+)$/.exec(line)?.[1]
    if (open) opened.add(open)
    const failed = /^(\s*)✖ (.+?) \(\d[\d.]* ?m?s\)$/.exec(line)
    if (!failed) return
    if (!listing) parents += opened.has(failed[2]!) ? 1 : 0
    else if (failed[1] === '') causes.push(nodeCause(until(lines, i + 1, /^test at |^✖ |^\s+at |^ {4}\S/)))
  })
  const cancelled = sum(lines, /^ℹ cancelled (\d+)$/).total
  return { causes, whole: !cut && cancelled === 0 && causes.length <= total && total <= causes.length + parents, runs }
}

// vitest: ` FAIL  <file> > <test>` lines, then the error they share. The totals are on the headings.
function vitest(lines: string[]): Failures {
  const { total } = sum(lines, /^⎯+ Failed (?:Suites|Tests) (\d+) ⎯+$/)
  const { runs } = sum(lines, /^ *Test Files +(\d+) failed\b/)
  if (total === 0 && runs === 0) return none
  const causes: (string | null)[] = []
  for (let i = 0; i < lines.length; i++) {
    let sharing = 0
    while (/^ FAIL {2}\S/.test(lines[i] ?? '')) {
      sharing++
      i++
    }
    if (sharing === 0) continue
    const cause = nodeCause(until(lines, i, /^ ❯ |^⎯{3,}|^ FAIL {2}/))
    for (let n = 0; n < sharing; n++) causes.push(cause)
    i--
  }
  return { causes, whole: causes.length === total, runs }
}

// jest: `FAIL <file>`, then `  ● <suite> › <test>` and its message, up to the code frame.
function jest(lines: string[]): Failures {
  const suites = sum(lines, /^Test Suites: +(\d+) failed\b/)
  if (suites.runs === 0) return none
  const tests = sum(lines, /^Tests: +(\d+) failed\b/).total
  const found = new Map<string, string | null>()
  const files = new Set<string>()
  let file: string | null = null
  let brokenSuites = 0
  lines.forEach((line, i) => {
    const fail = /^ ?FAIL {1,3}(\S.*?)(?: \(\d[\d.]* ?m?s\))?$/.exec(line)
    if (fail) file = fail[1]!
    else if (/^ ?PASS |^Test Suites: /.test(line)) file = null
    const test = file === null ? undefined : /^ {2}● (.+)$/.exec(line)?.[1]
    if (!test || test === 'Console') return
    const key = `${file}\n${test}`
    // The failures come again in the closing summary when there are many files.
    const cause = nodeCause(until(lines, i + 1, /^ {2}● |^ ?(?:FAIL|PASS) |^Test Suites: |^\s*>? *\d+ \||^\s+at /))
    if (!found.has(key) && test === 'Test suite failed to run') brokenSuites++
    found.set(key, found.has(key) && found.get(key) !== cause ? null : cause)
    files.add(file!)
  })
  return { causes: [...found.values()], whole: found.size - brokenSuites === tests && files.size === suites.total, runs: suites.runs }
}

// mocha's closing list: `  1) <suite>`, a deeper line per level, the last ending in a colon.
function mocha(lines: string[]): Failures {
  const { total, runs } = sum(lines, /^ {2}(\d+) failing$/)
  if (runs === 0) return none
  const causes: (string | null)[] = []
  for (let i = lines.findIndex((l) => /^ {2}\d+ failing$/.test(l)) + 1; i < lines.length; i++) {
    if (!/^ {2}\d+\) \S/.test(lines[i]!)) continue
    let title = i
    while (title < lines.length && title - i < 10 && !lines[title]!.endsWith(':')) title++
    causes.push(nodeCause(until(lines, title + 1, /^\s+at |^ {2}\d+\) \S/)))
  }
  return { causes, whole: causes.length === total, runs }
}

// pytest's short summary has every failure's own exception on one line, and survives a long output.
// `open('jq')` reads the same there as running it, so the name must also be seen raised inside
// `subprocess`, or said by a shell, and never seen raised anywhere else.
function pytest(lines: string[]): Failures {
  const totals = lines.map((l) => /^=*\s*((?:\d+ \w+(?: \w+)?, )*\d+ \w+(?: \w+)?) in [\d.]+s\b/.exec(l)?.[1]).filter((t) => t !== undefined)
  const count = (word: RegExp): number => totals.reduce((n, t) => n + Number(word.exec(t!)?.[1] ?? 0), 0)
  const total = count(/(\d+) failed\b/) + count(/(\d+) errors?\b/)
  if (total === 0) return none
  const ran = new Set<string>()
  const opened = new Set<string>()
  lines.forEach((line, i) => {
    const said = SHELL.exec(line.trim())?.[1]
    if (said) ran.add(said)
    const name = line.startsWith('E ') ? NO_FILE.exec(line)?.[1] : undefined
    if (!name) return
    const where = lines.slice(i + 1, i + 4).map((l) => /^(\S+\.py):\d+: FileNotFoundError$/.exec(l)?.[1]).find((l) => l !== undefined)
    // `--tb=short` names the frame above the error instead.
    const frame = where ?? lines.slice(Math.max(0, i - 6), i).map((l) => /^(\S+\.py):\d+: in /.exec(l)?.[1]).filter((l) => l !== undefined).pop()
    ;(frame !== undefined && /(?:^|\/)subprocess\.py$/.test(frame) ? ran : opened).add(name)
  })
  const causes = lines
    .filter((l) => /^(?:FAILED|ERROR) \S.*\.py/.test(l))
    .map((l) => {
      const file = / - FileNotFoundError: /.test(l) ? NO_FILE.exec(l)?.[1] : undefined
      if (file) return ran.has(file) && !opened.has(file) ? file : null
      const failed = / - (?:subprocess\.)?CalledProcessError: /.test(l) ? EXIT_127.exec(l) : null
      const name = failed?.[1] ?? failed?.[2]
      return name && ran.has(name) ? name : null
    })
  return { causes, whole: causes.length === total, runs: totals.length }
}

// unittest and Django: `ERROR: <test>` or `FAIL: <test>` between rules, then the traceback.
function unittest(lines: string[]): Failures {
  const totals = lines.map((l) => /^FAILED \((.*)\)$/.exec(l)?.[1]).filter((t) => t !== undefined)
  const count = (word: RegExp): number => totals.reduce((n, t) => n + Number(word.exec(t!)?.[1] ?? 0), 0)
  const total = count(/failures=(\d+)/) + count(/errors=(\d+)/)
  if (total === 0) return none
  const said = new Set(lines.map((l) => SHELL.exec(l.replace(/^[.EFsxu]+(?=\/|\w+: )/, '').trim())?.[1]).filter((n) => n !== undefined))
  const causes: (string | null)[] = []
  lines.forEach((line, i) => {
    if (!/^(?:ERROR|FAIL): \S/.test(line) || !/^={70}$/.test(lines[i - 1] ?? '')) return
    const block = until(lines, i + 2, /^={70}$|^-{70}$/).filter((l) => l !== '')
    const error = block.filter((l) => /^[\w.]+(?:Error|Exception)\b/.test(l)).pop() ?? ''
    const frame = block.filter((l) => l.startsWith('  File "')).pop() ?? ''
    const failed = EXIT_127.exec(error)
    const shell = failed?.[1] ?? failed?.[2]
    causes.push(/\/subprocess\.py", line /.test(frame) ? (NO_FILE.exec(error)?.[1] ?? (shell && said.has(shell) ? shell : null)) : null)
  })
  return { causes, whole: causes.length === total, runs: totals.length }
}

// The commands on GitHub's hosted Ubuntu 24.04 image that a slim image may lack (actions/runner-images,
// Ubuntu2404-Readme.md and its apt toolset). A name off it can still come from the repo's own workflow.
const HOSTED_RUNNER_COMMANDS: ReadonlySet<string> = new Set(
  `7z 7za 7zr acl getfacl setfacl ansible ansible-playbook ant aria2c autoconf automake autoreconf aws az azcopy bazel bazelisk bc
  bicep bison brotli buildah bunzip2 bzip2 cabal cargo chromedriver chromium clang clang++ clang-format clang-tidy cmake composer conda ctest
  curl dbus-daemon dig docker docker-compose dotnet fakeroot fastlane file firefox flex ftp g++ gcc gcloud geckodriver gem gfortran gh ghc
  gsutil git git-lfs go gofmt google-chrome gpg gpg2 gradle helm hg host ifconfig ip java javac jar jq julia kind kotlin kotlinc kubectl
  kustomize lz4 m4 make makeinfo mediainfo microsoft-edge minikube mvn mysql mysqladmin mysqldump nc netcat netstat newman nginx ninja
  node npm npx nslookup openssl packer parallel parcel lerna patchelf pg_dump pg_restore pgrep php phpunit pigz ping pip pip3 pipx pkg-config pkill
  podman ps psql pulumi pwsh python python3 ruby rpm rsync ruby rustc rustfmt rustup sam scp shellcheck skopeo sqlite3 ssh ssh-keygen
  sshpass stack sudo swift swig tar telnet time top tree unxz unzip upx wget xvfb-run Xvfb xz yamllint yarn yq zip zstd`.split(/\s+/),
)

// Packages whose command has another name.
const COMMANDS_OF: Readonly<Record<string, readonly string[]>> = {
  imagemagick: ['convert', 'identify', 'magick', 'mogrify'],
  graphicsmagick: ['gm'],
  ghostscript: ['gs'],
  'poppler-utils': ['pdftotext', 'pdftoppm', 'pdfinfo'],
  ripgrep: ['rg'],
  'fd-find': ['fdfind'],
  'tesseract-ocr': ['tesseract'],
  'redis-server': ['redis-server', 'redis-cli'],
  'redis-tools': ['redis-cli'],
  'postgresql-client': ['psql', 'pg_dump', 'pg_restore'],
  'libimage-exiftool-perl': ['exiftool'],
  libreoffice: ['libreoffice', 'soffice'],
}

const FILE_BYTES = 1_000_000
const WORKFLOWS_READ = 50

/** Whether a CI machine would have `name`: GitHub's hosted image does, or head's own workflows install it. */
export async function onCiMachine(name: string, headDir: string): Promise<boolean> {
  return HOSTED_RUNNER_COMMANDS.has(name) || (await workflowInstalls(headDir)).has(name)
}

async function workflowInstalls(dir: string): Promise<Set<string>> {
  const out = new Set<string>()
  const folder = path.join(dir, '.github', 'workflows')
  const files = (await fs.readdir(folder).catch(() => [])).filter((f) => /\.ya?ml$/.test(f)).sort()
  for (const file of files.slice(0, WORKFLOWS_READ)) {
    const text = (await readText(path.join(folder, file))).replace(/\\\r?\n/g, ' ')
    for (const line of text.split('\n')) {
      if (/^\s*#/.test(line)) continue
      const action = /^\s*(?:- )?uses: *['"]?[\w.-]+\/setup-([\w.-]+)@/.exec(line)?.[1]
      if (action) out.add(action)
      for (const m of line.slice(0, LINE_CHARS).matchAll(/\b(?:apt-get|apt|apk|brew|dnf|yum) (?:-\S+ )*(?:install|add) ([^;&|#]*)/g)) {
        for (const word of m[1]!.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, '').replace(/=.*$/, ''))) {
          if (word === '' || word.startsWith('-')) continue
          out.add(word)
          for (const command of COMMANDS_OF[word] ?? []) out.add(command)
        }
      }
    }
  }
  return out
}

/** Whether the repo declares a dependency called `name`, so that its own install should have brought it. */
export async function declaredDependency(name: string, dirs: readonly string[]): Promise<boolean> {
  for (const dir of dirs) {
    const pkg = await readText(path.join(dir, 'package.json')).then(
      (t) => JSON.parse(t) as Record<string, unknown>,
    ).catch(() => null)
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = pkg?.[key]
      if (deps && typeof deps === 'object' && Object.hasOwn(deps, name)) return true
    }
    const named = (line: string): boolean => /^\s*([A-Za-z0-9._-]+)/.exec(line)?.[1]?.toLowerCase().replace(/[._]/g, '-') === name.toLowerCase().replace(/[._]/g, '-')
    const files = (await fs.readdir(dir).catch(() => [])).filter((f) => /^requirements[\w.-]*\.(?:txt|in)$/.test(f))
    for (const file of files) if ((await readText(path.join(dir, file))).split('\n').some(named)) return true
    if (pythonProject(await readText(path.join(dir, 'pyproject.toml'))).some(named)) return true
  }
  return false
}

/** Every string and key under the dependency tables of a pyproject.toml. */
function pythonProject(text: string): string[] {
  let doc: Record<string, unknown>
  try {
    doc = parseToml(text) as Record<string, unknown>
  } catch {
    return []
  }
  const out: string[] = []
  const walk = (v: unknown, inside: boolean, depth: number): void => {
    if (depth > 6) return
    if (typeof v === 'string') inside && out.push(v)
    else if (Array.isArray(v)) for (const x of v) walk(x, inside, depth + 1)
    else if (v && typeof v === 'object') {
      for (const [key, x] of Object.entries(v)) {
        if (inside) out.push(key)
        walk(x, inside || /dependenc|^dependency-groups$/.test(key), depth + 1)
      }
    }
  }
  walk(doc, false, 0)
  return out
}

async function readText(file: string): Promise<string> {
  const st = await fs.lstat(file).catch(() => null)
  return st?.isFile() && st.size <= FILE_BYTES ? fs.readFile(file, 'utf8').catch(() => '') : ''
}
