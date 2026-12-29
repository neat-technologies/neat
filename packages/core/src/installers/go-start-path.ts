import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { EntrypointEdit } from './shared.js'
import { goModuleImports, otelcCoverage } from './go-otelc-coverage.js'

// The Go start path (ADR-322, sdk-install.md "Go"). Go has no preload, so the start
// path is the build: the `go build` that produces a service's binary is rewritten to
// build with OpenTelemetry's compile-time instrumentation (otelc), which compiles the
// SDK and the library instrumentation into the binary with no source edit and no root.
// A line inserted before the build installs the pinned otelc for the build host.
// Everything here is a pure function of the files' text, so the same repo gives the
// same patch, and apply recomputes it from disk.

/** The pinned otelc. The Go checksum database verifies `moduleSum` for this version on install. */
export const OTELC = {
  version: 'v1.3.0',
  pkg: 'go.opentelemetry.io/otelc/tool/cmd/otelc',
  moduleSum: 'h1:mRNON4cEFBrCspWlkXMZub/T0vcd6PCbYK15o8zQ0Ww=',
  // otelc's README and the go directive of every otelc-contrib module.
  minGo: [1, 26] as const,
} as const

export type GoStartFileKind = 'dockerfile' | 'makefile' | 'script'

export interface GoUnplaced {
  file: string
  line: number
  command: string
  reason: string
}

export interface GoStartFileResult {
  /** The rewritten text, or null when nothing changes. */
  text: string | null
  edits: EntrypointEdit[]
  unplaced: GoUnplaced[]
  /** Builds that already run otelc. */
  carried: number
  /** Builds placed by this pass. */
  placed: number
  /**
   * A stage whose golang image is below the floor or pins no version RUNs make or a
   * script: the reason the delegated Makefile or scripts stay unplaced.
   */
  delegates?: { make?: string; script?: string }
}

export interface GoStartContext {
  file: string
  kind: GoStartFileKind
  /** The module's Go version from go.mod (`go` or `toolchain`, whichever is newer). */
  moduleGo?: [number, number]
  /** The service name a Dockerfile's final stage gets, when it is unambiguous. */
  service?: string
  /** Set when otelc wouldn't see the module's traffic (go-otelc-coverage.ts): every build stays unplaced. */
  uncovered?: string
  /** Set when a Dockerfile on old or unpinned Go runs this Makefile or script. */
  delegatedBy?: string
}

// otelc installs to, and runs from, the bin directory of the first GOPATH entry. That is
// where `go install` puts binaries by default and where the module cache lives by
// default, so it is writable wherever modules already download (/go in the golang
// images, ~/go on a dev machine). Taking the first entry keeps a list-valued GOPATH
// (a:b) working, and the same expression on both lines names the same file. `dollar`
// is `$$` in a Makefile recipe.
const gobin = (dollar: string): string => `"${dollar}(go env GOPATH | cut -d: -f1)/bin"`
export const otelcInstall = (dollar = '$'): string =>
  `GOOS= GOARCH= GOBIN=${gobin(dollar)} GOFLAGS=-mod=mod GOSUMDB=sum.golang.org go install ${OTELC.pkg}@${OTELC.version}`
export const OTELC_INSTALL = otelcInstall()
const OTELC_BIN = (dollar: string): string => `"${dollar}(go env GOPATH | cut -d: -f1)/bin/otelc"`
const SERVICE_MARKER = '# Added by neat (ADR-322): the name this service reports its spans under.'

// `go build` as a command word; a Makefile recipe's @, - or + prefix may sit right before it.
const GO_BUILD = /(^|[\s@+-])go\s+build(?=\s|$)/
const EXEC_GO_BUILD = /"go"\s*,\s*"build"/
const VAR_GO_BUILD = /\$[({]?\w*GO\w*[)}]?\s+build(?=\s|$)/i
const OTELC_PATH = String.raw`"\$\$?\(go env GOPATH \| cut -d: -f1\)\/bin\/otelc"`
const OTELC_BUILD = new RegExp(`${OTELC_PATH}\\s+go\\s+build`)
const INSTALL_LINE = /GOOS= GOARCH= GOBIN="\$\$?\(go env GOPATH \| cut -d: -f1\)\/bin" GOFLAGS=-mod=mod GOSUMDB=sum\.golang\.org go install go\.opentelemetry\.io\/otelc\/tool\/cmd\/otelc@v\S+\s*$/

export function goVersionAtLeast(v: readonly [number, number] | undefined, min: readonly [number, number]): boolean {
  if (!v) return false
  return v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1])
}

function parseVersion(s: string | undefined): [number, number] | undefined {
  const m = s?.match(/^(?:go)?(\d+)\.(\d+)/)
  return m ? [Number(m[1]), Number(m[2])] : undefined
}

/** The newer of go.mod's `go` and `toolchain` lines. */
export function moduleGoVersion(goMod: string): [number, number] | undefined {
  const go = parseVersion(goMod.match(/^\s*go\s+(\S+)/m)?.[1])
  const toolchain = parseVersion(goMod.match(/^\s*toolchain\s+(\S+)/m)?.[1])
  if (!go) return toolchain
  if (!toolchain) return go
  return goVersionAtLeast(go, toolchain) ? go : toolchain
}

const fmtVersion = (v: readonly [number, number]): string => `${v[0]}.${v[1]}`
const FLOOR = fmtVersion(OTELC.minGo)

// otelc needs the toolchain at 1.26, not go.mod's go line: a go 1.13 module builds under
// otelc on a Go 1.26 toolchain. Where the toolchain isn't named, a go or toolchain line at
// 1.26 or later makes Go's default GOTOOLCHAIN=auto switch to it; nothing lower does.
const UNKNOWN_TOOLCHAIN = (who: string): string =>
  `${who} doesn't name its Go toolchain and go.mod has no go or toolchain line at ${FLOOR} or later; otelc ${OTELC.version} needs a Go ${FLOOR} or later toolchain`

// Shell control operators outside quotes: the command is chained with another one.
function chained(cmd: string): boolean {
  let quote: string | null = null
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (quote) {
      if (c === '\\' && quote === '"') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '\\') { i++; continue }
    if (c === "'" || c === '"') { quote = c; continue }
    if (c === '$' && cmd[i + 1] === '(') {
      // A command substitution in an argument is not chaining; skip to its close.
      let depth = 0
      for (; i < cmd.length; i++) {
        if (cmd[i] === '(') depth++
        else if (cmd[i] === ')' && --depth === 0) break
      }
      continue
    }
    if (c === ';' || c === '|' || c === '&' || c === '`' || c === '\n') return true
  }
  return false
}

// Everything before `go build` is VAR=value assignments.
function onlyAssignmentsBefore(cmd: string): boolean {
  const at = cmd.search(GO_BUILD)
  const before = cmd.slice(0, at).trim()
  if (before === '') return true
  return before.split(/\s+/).every((t) => /^[A-Za-z_][A-Za-z0-9_]*=\S*$/.test(t))
}

interface Logical {
  start: number // first physical line, 0-based
  end: number // last physical line, inclusive
  text: string // joined, continuations removed
}

function logicalLines(lines: string[], from: number, isPart: (line: string) => boolean = () => true): Logical[] {
  const out: Logical[] = []
  for (let i = from; i < lines.length; i++) {
    if (!isPart(lines[i] ?? '')) continue
    const start = i
    let text = lines[i] ?? ''
    while (/\\\s*$/.test(lines[i] ?? '') && i + 1 < lines.length) {
      text = text.replace(/\\\s*$/, ' ') + (lines[++i] ?? '')
    }
    out.push({ start, end: i, text })
  }
  return out
}

interface Change {
  at: number // physical line index
  insertBefore?: string[]
  replace?: string
}

function applyChanges(lines: string[], changes: Change[]): string[] {
  const out = [...lines]
  // Bottom up, so earlier indexes stay valid; at one index, the replace goes first.
  const order = (c: Change): number => (c.replace !== undefined ? 0 : 1)
  for (const c of [...changes].sort((a, b) => b.at - a.at || order(a) - order(b))) {
    if (c.replace !== undefined) out[c.at] = c.replace
    if (c.insertBefore) out.splice(c.at, 0, ...c.insertBefore)
  }
  return out
}

// The physical line inside an instruction that holds `go build`, or -1 when it is
// split across a continuation.
function buildLineIn(lines: string[], l: Logical): number {
  for (let i = l.start; i <= l.end; i++) if (GO_BUILD.test((lines[i] ?? '').replace(/\\\s*$/, ''))) return i
  return -1
}

function rewriteBuild(line: string, dollar: string): string {
  return line.replace(GO_BUILD, (m, lead: string) => `${lead}${OTELC_BIN(dollar)} ${m.slice(lead.length)}`)
}

// --- Dockerfile ------------------------------------------------------------------

// Whether a RUN line runs make or a shell script as a command (not, say, `apk add make`):
// the first word of each command in it, after any VAR=value, and through sh/bash.
function delegatedCommands(command: string): { make: boolean; script: boolean } {
  let make = false
  let script = false
  for (const part of command.split(/&&|\|\||;|\|/)) {
    const words = part.trim().split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
    let first = words[0] ?? ''
    if ((first === 'sh' || first === 'bash') && words[1]) first = words[1]
    if (first === 'make' || first === 'gmake') make = true
    if (first.endsWith('.sh')) script = true
  }
  return { make, script }
}

// What a stage says about the Go toolchain that runs its RUN lines. The official golang
// images set GOTOOLCHAIN=local, so their tag is the toolchain and go.mod's toolchain
// line can't raise it. A tag without a version (latest, alpine, bookworm, alpine3.17)
// names no Go: a cached golang:<tag> can be any release. Any other image says nothing.
interface Stage {
  name?: string
  go?: [number, number] | 'unpinned'
}

function dockerStage(from: string, args: Map<string, string>, stages: Stage[]): Stage {
  const tokens = from.trim().split(/\s+/).slice(1).filter((t) => !t.startsWith('--'))
  const image = (tokens[0] ?? '').replace(/\$\{?(\w+)\}?/g, (m, v: string) => args.get(v) ?? m)
  const name = tokens[1]?.toLowerCase() === 'as' ? tokens[2]?.toLowerCase() : undefined
  const parent = stages.find((s) => s.name && s.name === image.toLowerCase())
  if (parent) return { name, go: parent.go }
  const ref = image.split('@')[0] ?? ''
  const colon = ref.lastIndexOf(':')
  const repo = colon > ref.lastIndexOf('/') ? ref.slice(0, colon) : ref
  const tag = colon > ref.lastIndexOf('/') ? ref.slice(colon + 1) : ''
  if (repo.split('/').pop() !== 'golang') return { name }
  return { name, go: (tag.includes('$') ? undefined : parseVersion(tag)) ?? 'unpinned' }
}

function planDockerfile(text: string, ctx: GoStartContext): GoStartFileResult {
  const lines = text.split('\n')
  const res: GoStartFileResult = { text: null, edits: [], unplaced: [], carried: 0, placed: 0 }
  const changes: Change[] = []
  const args = new Map<string, string>()
  const stages: Stage[] = []
  let stage: Stage | undefined
  let lastFrom: Logical | undefined
  let delegates = false
  const instructions = logicalLines(lines, 0, (l) => l.trim() !== '' && !l.trim().startsWith('#'))
  let heredocEnd = -1
  for (const ins of instructions) {
    if (ins.start <= heredocEnd) continue
    const keyword = ins.text.trim().split(/\s+/)[0]?.toUpperCase()
    if (keyword === 'ARG' && !stage) {
      const m = ins.text.trim().match(/^ARG\s+(\w+)=(\S+)/i)
      if (m?.[1] && m[2]) args.set(m[1], m[2].replace(/^"|"$/g, ''))
    }
    if (keyword === 'FROM') {
      stage = dockerStage(ins.text, args, stages)
      stages.push(stage)
      lastFrom = ins
      continue
    }
    if (keyword !== 'RUN') continue
    const body = ins.text.trim().slice(3).trim()
    const flags: string[] = []
    let rest = body
    while (/^--\S+/.test(rest)) {
      const m = rest.match(/^(--\S+)\s*/)!
      flags.push(m[1] ?? '')
      rest = rest.slice(m[0].length)
    }
    const command = rest.trim()
    const where = { file: ctx.file, line: ins.start + 1, command: ins.text.trim() }
    const stageGo = stage?.go
    const { make: runsMake, script: runsScript } = delegatedCommands(command)
    if (runsMake || runsScript) {
      delegates = true
      // The golang images set GOTOOLCHAIN=local: go.mod's toolchain line can't raise them,
      // so a Makefile or script they run must not get the otelc lines.
      const old = Array.isArray(stageGo) && !goVersionAtLeast(stageGo, OTELC.minGo)
      if (old || stageGo === 'unpinned') {
        const on = old ? `Go ${fmtVersion(stageGo as [number, number])}` : 'a golang image tag that pins no Go version'
        const why = (what: string): string =>
          `${path.basename(ctx.file)}:${ins.start + 1} runs ${what} on ${on}; otelc ${OTELC.version} needs a Go ${FLOOR} or later toolchain`
        res.delegates ??= {}
        if (runsMake) res.delegates.make ??= why('make')
        if (runsScript) res.delegates.script ??= why('it')
      }
    }
    const heredoc = command.match(/<<-?\s*['"]?(\w+)['"]?/)
    if (heredoc) {
      // The heredoc's body runs as the script: skip past it, and list a build inside.
      let end = ins.end + 1
      while (end < lines.length && (lines[end] ?? '').trim() !== heredoc[1]) end++
      heredocEnd = end
      if (GO_BUILD.test(lines.slice(ins.start, end).join('\n'))) res.unplaced.push({ ...where, reason: 'heredoc RUN' })
      continue
    }
    if (OTELC_BUILD.test(command)) { res.carried++; continue }
    if (command.startsWith('[')) {
      if (EXEC_GO_BUILD.test(command)) res.unplaced.push({ ...where, reason: 'exec-form RUN' })
      continue
    }
    if (!GO_BUILD.test(command)) continue
    if (chained(command)) { res.unplaced.push({ ...where, reason: 'the build is chained with another command' }); continue }
    if (!onlyAssignmentsBefore(command)) { res.unplaced.push({ ...where, reason: 'something other than VAR=value runs before go build' }); continue }
    if (ctx.uncovered) { res.unplaced.push({ ...where, reason: ctx.uncovered }); continue }
    if (Array.isArray(stageGo) && !goVersionAtLeast(stageGo, OTELC.minGo)) {
      res.unplaced.push({ ...where, reason: `the build stage is Go ${fmtVersion(stageGo)}; otelc ${OTELC.version} needs a Go ${FLOOR} or later toolchain` })
      continue
    }
    if (stageGo === 'unpinned') {
      res.unplaced.push({ ...where, reason: `the golang image tag doesn't pin a Go version; otelc ${OTELC.version} needs a Go ${FLOOR} or later toolchain` })
      continue
    }
    if (stageGo === undefined && !goVersionAtLeast(ctx.moduleGo, OTELC.minGo)) {
      res.unplaced.push({ ...where, reason: UNKNOWN_TOOLCHAIN('the build image')})
      continue
    }
    const at = buildLineIn(lines, ins)
    if (at < 0) { res.unplaced.push({ ...where, reason: 'go and build are split across lines' }); continue }
    const indent = (lines[ins.start] ?? '').match(/^\s*/)?.[0] ?? ''
    const install = `${indent}RUN ${[...flags, OTELC_INSTALL].join(' ')}`
    const original = lines[at] ?? ''
    const rewritten = rewriteBuild(original, '$')
    changes.push({ at: ins.start, insertBefore: [install] }, { at, replace: rewritten })
    res.edits.push(
      { file: ctx.file, before: `line ${ins.start + 1}: (new line)`, after: `line ${ins.start + 1}: ${install.trim()}` },
      { file: ctx.file, before: `line ${at + 1}: ${original.trim()}`, after: `line ${at + 1}: ${rewritten.trim()}` },
    )
    res.placed++
  }
  if (res.placed > 0 && lastFrom && ctx.service && !text.includes('OTEL_SERVICE_NAME')) {
    const after = lastFrom.end + 1
    const env = `ENV OTEL_SERVICE_NAME=${ctx.service}`
    changes.push({ at: after, insertBefore: [SERVICE_MARKER, env] })
    res.edits.push({ file: ctx.file, before: `line ${after + 1}: (new line)`, after: `line ${after + 1}: ${env}` })
  }
  if (res.placed === 0 && res.carried === 0 && res.unplaced.length === 0 && !delegates) {
    res.unplaced.push({ file: ctx.file, line: 0, command: '(no go build)', reason: 'the image builds no Go binary itself; a binary built elsewhere is attached with `neat attach go`' })
  }
  if (changes.length > 0) res.text = applyChanges(lines, changes).join('\n')
  return res
}

// --- Makefile and scripts ----------------------------------------------------------

function planLines(text: string, ctx: GoStartContext): GoStartFileResult {
  const lines = text.split('\n')
  const res: GoStartFileResult = { text: null, edits: [], unplaced: [], carried: 0, placed: 0 }
  const changes: Change[] = []
  const make = ctx.kind === 'makefile'
  const dollar = make ? '$$' : '$'
  for (const l of logicalLines(lines, 0)) {
    const raw = l.text
    if (raw.trim().startsWith('#')) continue
    const recipe = make && raw.startsWith('\t')
    // A recipe's own prefix (@ silent, - ignore errors, + always run).
    const lead = make ? (raw.match(/^\t[@+-]*\s*/)?.[0] ?? '') : (raw.match(/^\s*/)?.[0] ?? '')
    const command = raw.slice(lead.length).trim()
    const where = { file: ctx.file, line: l.start + 1, command: raw.trim() }
    if (OTELC_BUILD.test(command)) { res.carried++; continue }
    if (!GO_BUILD.test(command)) {
      if (VAR_GO_BUILD.test(command)) res.unplaced.push({ ...where, reason: 'the go command comes from a variable' })
      continue
    }
    if (make && !recipe) { res.unplaced.push({ ...where, reason: 'go build sits in a make variable, not a recipe' }); continue }
    if (chained(command)) { res.unplaced.push({ ...where, reason: 'the build is chained with another command' }); continue }
    if (!onlyAssignmentsBefore(command)) { res.unplaced.push({ ...where, reason: 'something other than VAR=value runs before go build' }); continue }
    if (ctx.uncovered) { res.unplaced.push({ ...where, reason: ctx.uncovered }); continue }
    if (ctx.delegatedBy) { res.unplaced.push({ ...where, reason: ctx.delegatedBy }); continue }
    if (!goVersionAtLeast(ctx.moduleGo, OTELC.minGo)) {
      res.unplaced.push({ ...where, reason: UNKNOWN_TOOLCHAIN(make ? 'the machine that runs make' : 'the machine that runs the script') })
      continue
    }
    const at = buildLineIn(lines, l)
    if (at < 0) { res.unplaced.push({ ...where, reason: 'go and build are split across lines' }); continue }
    const install = `${lead}${otelcInstall(dollar)}`
    const original = lines[at] ?? ''
    const rewritten = rewriteBuild(original, dollar)
    changes.push({ at: l.start, insertBefore: [install] }, { at, replace: rewritten })
    res.edits.push(
      { file: ctx.file, before: `line ${l.start + 1}: (new line)`, after: `line ${l.start + 1}: ${install.trim()}` },
      { file: ctx.file, before: `line ${at + 1}: ${original.trim()}`, after: `line ${at + 1}: ${rewritten.trim()}` },
    )
    res.placed++
  }
  if (changes.length > 0) res.text = applyChanges(lines, changes).join('\n')
  return res
}

/** Plan the start-path rewrite of one file's text. Pure. */
export function planGoStartFile(text: string, ctx: GoStartContext): GoStartFileResult {
  return ctx.kind === 'dockerfile' ? planDockerfile(text, ctx) : planLines(text, ctx)
}

/** Undo every start-path edit in a file's text: the inserted lines, the ENV and the otelc prefix. */
export function restoreGoStartPath(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (INSTALL_LINE.test(line)) continue
    if (line === SERVICE_MARKER && /^ENV OTEL_SERVICE_NAME=\S+$/.test(lines[i + 1] ?? '')) { i++; continue }
    out.push(line.replace(new RegExp(`${OTELC_PATH}\\s+(go\\s+build)`), '$1'))
  }
  return out.join('\n').replace(IGNORE_BLOCK, '')
}

const IGNORE_BLOCK = /(^|\n)# otelc build scratch \(added by neat, ADR-322\)\n\.otelc-build\/\n/

export function goStartFileKind(name: string): GoStartFileKind | undefined {
  if (name === 'Dockerfile' || name.startsWith('Dockerfile.') || name.endsWith('.Dockerfile') || name.endsWith('.dockerfile')) return 'dockerfile'
  if (name === 'Makefile' || name === 'makefile' || name === 'GNUmakefile') return 'makefile'
  if (name.endsWith('.sh')) return 'script'
  return undefined
}

/** The files a Go module's start path may live in, in a stable order. */
export async function goStartFiles(moduleDir: string, binaryDirs: readonly string[]): Promise<{ file: string; kind: GoStartFileKind }[]> {
  // Every cmd/<name> directory, so a lone cmd/server keeps its Dockerfile in view too.
  const cmdDirs = (await fs.readdir(path.join(moduleDir, 'cmd'), { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => path.join(moduleDir, 'cmd', e.name))
    .sort()
  const dockerDirs = [...new Set([...binaryDirs.filter((d) => d !== moduleDir), ...cmdDirs])]
  const dirs = [moduleDir, ...dockerDirs, path.join(moduleDir, 'scripts'), path.join(moduleDir, 'script')]
  const out: { file: string; kind: GoStartFileKind }[] = []
  for (const dir of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    // The module directory holds all three kinds; a cmd/<name> directory its Dockerfiles;
    // scripts/ and script/ their scripts.
    const want = (kind: GoStartFileKind): boolean =>
      dir === moduleDir || (dockerDirs.includes(dir) ? kind === 'dockerfile' : kind === 'script')
    for (const e of entries.filter((x) => x.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
      const kind = goStartFileKind(e.name)
      if (!kind || !want(kind)) continue
      out.push({ file: path.join(dir, e.name), kind })
    }
  }
  return out
}

export interface GoStartPathPlan {
  // `created`: the file doesn't exist yet (only ever the .gitignore).
  files: { file: string; kind: GoStartFileKind | 'gitignore'; text: string; created?: boolean }[]
  edits: EntrypointEdit[]
  unplaced: GoUnplaced[]
  placed: number
  carried: number
  /** What a placed build won't see (an uncovered client, driver or broker). */
  notes: string[]
}

/**
 * The start-path plan for a Go module: every build NEAT rewrites, every one it
 * leaves, and the new text of each file it changes. `services` maps a binary's
 * directory to its service name (ADR-255).
 */
export async function planGoStartPath(
  moduleDir: string,
  goMod: string,
  services: readonly { dir: string; service: string }[],
): Promise<GoStartPathPlan> {
  const moduleGo = moduleGoVersion(goMod)
  const files = await goStartFiles(moduleDir, services.map((s) => s.dir))
  const texts = new Map<string, string>()
  for (const f of files) texts.set(f.file, await fs.readFile(f.file, 'utf8'))

  // Never instrumented but silent: what otelc covers decides before any build is placed.
  const coverage = otelcCoverage(await goModuleImports(moduleDir), goMod)
  const plan: GoStartPathPlan = { files: [], edits: [], unplaced: [], placed: 0, carried: 0, notes: [] }
  // Dockerfiles first: a stage on old or unpinned golang that runs make or a script
  // keeps that Makefile or those scripts unplaced, so the image build never breaks.
  const results: { file: string; kind: GoStartFileKind; res: GoStartFileResult }[] = []
  const delegated: { make?: string; script?: string } = {}
  for (const f of files.filter((x) => x.kind === 'dockerfile')) {
    const text = texts.get(f.file)!
    const res = planGoStartFile(text, { file: f.file, kind: f.kind, moduleGo, service: dockerService(f.file, text, moduleDir, services), uncovered: coverage.unplaced })
    delegated.make ??= res.delegates?.make
    delegated.script ??= res.delegates?.script
    results.push({ ...f, res })
  }
  for (const f of files.filter((x) => x.kind !== 'dockerfile')) {
    const delegatedBy = f.kind === 'makefile' ? delegated.make : delegated.script
    results.push({ ...f, res: planGoStartFile(texts.get(f.file)!, { file: f.file, kind: f.kind, moduleGo, uncovered: coverage.unplaced, delegatedBy }) })
  }
  for (const { file, kind, res } of results) {
    plan.edits.push(...res.edits)
    plan.unplaced.push(...res.unplaced)
    plan.placed += res.placed
    plan.carried += res.carried
    if (res.text !== null) plan.files.push({ file, kind, text: res.text })
  }
  // otelc leaves its scratch directory, .otelc-build/, in the module directory after a
  // build; keep it out of commits the way init keeps neat-out/ out (gitignore.ts).
  if (plan.placed > 0 || plan.carried > 0) plan.notes.push(...coverage.warnings)
  if (plan.placed > 0 || plan.carried > 0) {
    const file = path.join(moduleDir, '.gitignore')
    const existing = await fs.readFile(file, 'utf8').catch(() => null)
    const text = withOtelcBuildIgnored(existing)
    if (text !== null) {
      plan.files.push({ file, kind: 'gitignore', text, ...(existing === null ? { created: true } : {}) })
      const line = text.split('\n').lastIndexOf(OTELC_BUILD_IGNORE) + 1
      plan.edits.push({ file, before: `line ${line}: (new line)`, after: `line ${line}: ${OTELC_BUILD_IGNORE}` })
    }
  }
  return plan
}

export const OTELC_BUILD_IGNORE = '.otelc-build/'
const IGNORE_HEADER = '# otelc build scratch (added by neat, ADR-322)'
const IGNORE_SPELLINGS = ['.otelc-build/', '.otelc-build', '/.otelc-build/', '/.otelc-build']

/**
 * The .gitignore text with `.otelc-build/` appended under NEAT's comment, or null when
 * an existing line already covers it. `null` in means the file doesn't exist yet. The
 * block always starts on a fresh line with exactly one newline before it, so
 * restoreGoStartPath can take it back out byte for byte.
 */
export function withOtelcBuildIgnored(existing: string | null): string | null {
  const block = `${IGNORE_HEADER}\n${OTELC_BUILD_IGNORE}\n`
  if (existing === null || existing === '') return block
  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()))
  if (IGNORE_SPELLINGS.some((l) => present.has(l))) return null
  return `${existing}\n${block}`
}

// The service a Dockerfile's final stage runs: the only one, the one whose
// directory holds it, or the one whose cmd/<name> its build names.
function dockerService(file: string, text: string, moduleDir: string, services: readonly { dir: string; service: string }[]): string | undefined {
  if (services.length === 1) return services[0]?.service
  const own = services.find((s) => s.dir !== moduleDir && path.dirname(file) === s.dir)
  if (own) return own.service
  const named = services.filter((s) => s.dir !== moduleDir && new RegExp(`cmd/${path.basename(s.dir)}(\\s|/|$)`, 'm').test(text))
  return named.length === 1 ? named[0]?.service : undefined
}

/** One line per unplaced build, for the plan's warnings. */
export function goUnplacedLines(unplaced: readonly GoUnplaced[], moduleDir: string): string[] {
  return unplaced.map((u) => `neat: Go start path unplaced: ${path.relative(moduleDir, u.file) || u.file}${u.line ? `:${u.line}` : ''}: ${u.reason}`)
}

/**
 * What `--apply` and the bare run print for the start-path edits an apply wrote
 * (ADR-322 §4): each file, then each line before and after.
 */
export function goStartPathReport(edits: readonly EntrypointEdit[], writtenFiles: readonly string[]): string[] {
  const written = new Set(writtenFiles)
  const out: string[] = []
  for (const file of [...new Set(edits.map((e) => e.file))]) {
    if (file.endsWith('.go') || !written.has(file)) continue
    out.push(`neat: start path written to ${file} (build with otelc ${OTELC.version}):`)
    for (const e of edits.filter((x) => x.file === file)) {
      if (!e.before.endsWith('(new line)')) out.push(`  - ${e.before}`)
      out.push(`  + ${e.after}`)
    }
  }
  return out
}
