/**
 * Python start path (ADR-322).
 *
 * Puts `opentelemetry-instrument` on the command that launches the app
 * process: a Procfile line, the final Dockerfile stage's `ENTRYPOINT` or `CMD`,
 * or a trivial Makefile `run:` target. `opentelemetry-instrument` configures
 * the SDK in the process it `exec`s and nowhere else, so only the app carries
 * it. Every function here is pure: text in, edits and unplaced starts out.
 *
 * A start this module can't rewrite safely (a chained shell command, a shell
 * script, an unrecognised launcher, a start inherited from a base image) is
 * listed as unplaced with the reason, never guessed at. No endpoint or token is
 * ever written: the preload finds the local daemon itself (neat-otel's
 * `_discover`), and a deployed service reads them from its environment.
 */

import path from 'node:path'
import type { EntrypointEdit, PlanUnplaced } from './shared.js'

export const WRAPPER = 'opentelemetry-instrument'

// Launchers verified under `opentelemetry-instrument` (see the PR for the
// runs): each is a Python process `opentelemetry-instrument` can exec, and
// worker processes they fork or spawn carry the SDK too.
const SERVER_LAUNCHERS = new Set(['uvicorn', 'gunicorn', 'hypercorn', 'daphne', 'granian', 'celery'])
const PYTHON_RE = /^python(3(\.\d+)?)?$/
// `uv run` options that take no value; any other option might, so the command
// after it can't be found by position.
const UV_RUN_FLAGS = new Set([
  '--frozen',
  '--locked',
  '--no-sync',
  '--no-dev',
  '--active',
  '--isolated',
  '--no-project',
  '--offline',
  '-q',
  '--quiet',
])
// Directories a launcher path can name that are not a venv's bin: the wrapper
// for these is the bare word, found on PATH.
const SYSTEM_BIN_DIRS = new Set(['/usr/bin', '/bin', '/usr/local/bin', '/usr/sbin', '/sbin', '/usr/local/sbin'])
// Process managers that pass their arguments straight to the next command.
const PASSTHROUGH = new Set(['tini', 'dumb-init'])

export interface Token {
  text: string
  start: number
}

type Placement =
  | { kind: 'wrap'; index: number; wrapper: string }
  | { kind: 'already' }
  | { kind: 'unplaced'; reason: string }

// Shell words with their offsets. Returns null for anything beyond one simple
// command: `&&`, `||`, `;`, `|`, `&`, command substitution, a newline.
export function shellTokens(cmd: string): Token[] | null {
  const out: Token[] = []
  let i = 0
  let cur = ''
  let start = -1
  let quote: '"' | "'" | null = null
  const flush = () => {
    if (start >= 0) out.push({ text: cur, start })
    cur = ''
    start = -1
  }
  while (i < cmd.length) {
    const c = cmd[i]!
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) {
        cur += cmd[++i]
      } else if (quote === '"' && (c === '`' || (c === '$' && cmd[i + 1] === '('))) return null
      else cur += c
      i++
      continue
    }
    if (c === '"' || c === "'") {
      if (start < 0) start = i
      quote = c
      i++
      continue
    }
    if (c === ';' || c === '|' || c === '&' || c === '`' || c === '\n' || (c === '$' && cmd[i + 1] === '(')) {
      return null
    }
    if (c === ' ' || c === '\t') {
      flush()
      i++
      continue
    }
    if (c === '\\' && i + 1 < cmd.length) {
      if (start < 0) start = i
      cur += cmd[i + 1]
      i += 2
      continue
    }
    if (start < 0) start = i
    cur += c
    i++
  }
  if (quote) return null
  flush()
  return out
}

// Where `opentelemetry-instrument` goes in a command's words, or why it can't.
export function placeWrapper(words: readonly string[]): Placement {
  if (words.some((w) => path.basename(w) === WRAPPER)) return { kind: 'already' }
  let i = 0
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++
  if (words[i] === 'exec') i++
  if (words[i] === 'uv' && words[i + 1] === 'run') {
    i += 2
    while (i < words.length && words[i]!.startsWith('-')) {
      if (!UV_RUN_FLAGS.has(words[i]!)) {
        return { kind: 'unplaced', reason: `\`uv run ${words[i]}\` may take a value, so the app command can't be found by position` }
      }
      i++
    }
  } else if ((words[i] === 'poetry' || words[i] === 'pipenv') && words[i + 1] === 'run') {
    i += 2
  }
  const word = words[i]
  if (word === undefined) return { kind: 'unplaced', reason: 'no command' }
  const base = path.basename(word)
  const rest = words.slice(i + 1)
  const wrap = (): Placement => {
    // A launcher named by path usually lives in a venv that isn't on PATH, and
    // `opentelemetry-instrument` is installed beside it, so the wrapper is
    // taken from the same directory. A bare launcher resolves the bare wrapper
    // from the same PATH.
    if (!word.includes('/')) return { kind: 'wrap', index: i, wrapper: WRAPPER }
    const dir = path.posix.dirname(word)
    // A system bin directory holds the distribution's Python, but pip puts
    // console scripts elsewhere (/usr/local/bin, a user or venv bin), so the
    // bare wrapper, resolved on PATH where pip put it, is the right one there.
    if (SYSTEM_BIN_DIRS.has(path.posix.normalize(dir))) return { kind: 'wrap', index: i, wrapper: WRAPPER }
    if (/[$~`*?[\]\s'"\\]/.test(dir)) {
      return { kind: 'unplaced', reason: `the launcher path ${word} is not a plain path, so where \`${WRAPPER}\` lives can't be determined` }
    }
    return { kind: 'wrap', index: i, wrapper: `${dir}/${WRAPPER}` }
  }
  if (PYTHON_RE.test(base) || SERVER_LAUNCHERS.has(base)) return wrap()
  if (base === 'fastapi') {
    return rest.includes('run') || rest.includes('dev')
      ? wrap()
      : { kind: 'unplaced', reason: 'a `fastapi` command other than `run` or `dev` does not start the app' }
  }
  if (base === 'flask') {
    return rest.includes('run')
      ? wrap()
      : { kind: 'unplaced', reason: 'a `flask` command other than `run` does not start the app' }
  }
  if (base === 'sh' || base === 'bash' || base === 'zsh') {
    return { kind: 'unplaced', reason: 'the app starts inside a shell script string, which NEAT does not rewrite' }
  }
  if (base.endsWith('.sh') || word.startsWith('./') || word.startsWith('/')) {
    return { kind: 'unplaced', reason: `the app starts from the script ${word}, which NEAT does not rewrite` }
  }
  return { kind: 'unplaced', reason: `\`${word}\` is not a Python launcher NEAT recognises` }
}

// ── Service name ─────────────────────────────────────────────────────────

// A name safe to write unquoted into a shell word and a Dockerfile ENV. `@` and
// `/` are allowed: a service qualified by its directory is named `api@services/api`.
export function plainServiceName(name: string | undefined): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._@/-]*$/.test(name)
}

// True when the command's leading `VAR=value` words set OTEL_SERVICE_NAME.
function assignsServiceName(words: readonly string[]): boolean {
  for (const w of words) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) return false
    if (w.startsWith('OTEL_SERVICE_NAME=')) return true
  }
  return false
}

// `OTEL_SERVICE_NAME=${OTEL_SERVICE_NAME:-name} `: a value already in the
// environment wins. `dollar` is `$$` inside a Makefile recipe.
function serviceNamePrefix(name: string, dollar = '$'): string {
  return `OTEL_SERVICE_NAME=${dollar}{OTEL_SERVICE_NAME:-${name}} `
}

// Wrap (and name) one shell command line. `cmdStart` is where the command
// starts on the line; `null` when there is nothing to change.
function shellLineAfter(
  line: string,
  cmdStart: number,
  tokens: Token[],
  placed: Placement,
  serviceName: string | undefined,
  dollar = '$',
): string | null {
  const words = tokens.map((t) => t.text)
  const name = plainServiceName(serviceName) && !assignsServiceName(words) ? serviceName : undefined
  let after = line
  if (placed.kind === 'wrap') {
    const at = cmdStart + tokens[placed.index]!.start
    after = `${after.slice(0, at)}${placed.wrapper} ${after.slice(at)}`
  } else if (placed.kind !== 'already') {
    return null
  }
  if (name) after = `${after.slice(0, cmdStart)}${serviceNamePrefix(name, dollar)}${after.slice(cmdStart)}`
  return after === line ? null : after
}

// What a start file's planner found. `carried` counts the starts already under
// `opentelemetry-instrument`.
export interface PythonStarts {
  edits: EntrypointEdit[]
  unplaced: PlanUnplaced[]
  carried: number
}

// ── Procfile ─────────────────────────────────────────────────────────────

export function planProcfileStartPath(
  file: string,
  raw: string,
  serviceName?: string,
): PythonStarts {
  const edits: EntrypointEdit[] = []
  const unplaced: PlanUnplaced[] = []
  let carried = 0
  const lines = raw.split('\n')
  lines.forEach((full, idx) => {
    const line = full.endsWith('\r') ? full.slice(0, -1) : full
    const m = line.match(/^([a-zA-Z0-9_-]+):(\s*)(.+)$/)
    if (!m) return
    // Heroku's release phase runs once per deploy (migrations), not the app.
    if (m[1] === 'release') return
    const cmdStart = m[1]!.length + 1 + m[2]!.length
    const cmd = m[3]!
    const tokens = shellTokens(cmd)
    if (!tokens) {
      unplaced.push({ file, line: idx + 1, start: line, reason: 'a chained shell command; NEAT does not pick which part is the app' })
      return
    }
    const placed = placeWrapper(tokens.map((t) => t.text))
    if (placed.kind === 'unplaced') {
      unplaced.push({ file, line: idx + 1, start: line, reason: placed.reason })
      return
    }
    if (placed.kind === 'already') carried++
    const after = shellLineAfter(line, cmdStart, tokens, placed, serviceName)
    if (after !== null) edits.push({ file, line: idx + 1, before: line, after, startPath: true })
  })
  return { edits, unplaced, carried }
}

// ── Dockerfile ───────────────────────────────────────────────────────────

interface Instruction {
  keyword: string
  // The instruction's text after the keyword, continuation lines joined.
  args: string
  // For each character of `args`, its physical line (0-based) and column.
  pos: Array<[number, number]>
  line: number
}

// Logical instructions with a map back to physical positions. Line
// continuations (`\` at end of line) are joined the way Docker joins them;
// comment lines inside a continuation are dropped, as Docker drops them.
export function dockerInstructions(raw: string): Instruction[] {
  const lines = raw.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  const out: Instruction[] = []
  let i = 0
  while (i < lines.length) {
    const first = lines[i]!
    if (/^\s*(#.*)?$/.test(first)) {
      i++
      continue
    }
    const km = first.match(/^(\s*)([A-Za-z]+)(\s+|$)/)
    if (!km) {
      i++
      continue
    }
    const keyword = km[2]!.toUpperCase()
    let args = ''
    const pos: Array<[number, number]> = []
    let lineNo = i
    let col = km[0].length
    const startLine = i
    for (;;) {
      const text = lines[lineNo] ?? ''
      const cont = /\\\s*$/.test(text)
      const end = cont ? text.replace(/\\\s*$/, '').length : text.length
      for (let c = col; c < end; c++) {
        args += text[c]
        pos.push([lineNo, c])
      }
      lineNo++
      if (!cont) break
      while (lineNo < lines.length && /^\s*#/.test(lines[lineNo]!)) lineNo++
      if (lineNo >= lines.length) break
      col = 0
    }
    out.push({ keyword, args, pos, line: startLine })
    i = lineNo
    // A heredoc (`RUN <<EOF` ... `EOF`) carries its body on the lines after
    // the instruction; skip them so a body line is never read as one.
    for (const m of args.matchAll(/<<(-?)\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/g)) {
      const strip = m[1] === '-'
      while (i < lines.length && (strip ? lines[i]!.replace(/^\t+/, '') : lines[i]) !== m[2]) i++
      i++
    }
  }
  return out
}

interface Stage {
  name?: string
  base: string
  from: Instruction
  instructions: Instruction[]
}

function dockerStages(raw: string): Stage[] {
  const stages: Stage[] = []
  for (const ins of dockerInstructions(raw)) {
    if (ins.keyword === 'FROM') {
      const words = ins.args.trim().split(/\s+/).filter((w) => !w.startsWith('--'))
      const asAt = words.findIndex((w) => w.toLowerCase() === 'as')
      stages.push({
        base: words[0] ?? '',
        ...(asAt > 0 && words[asAt + 1] ? { name: words[asAt + 1]!.toLowerCase() } : {}),
        from: ins,
        instructions: [],
      })
    } else if (stages.length > 0) {
      stages[stages.length - 1]!.instructions.push(ins)
    }
  }
  return stages
}

// The final stage and the earlier stages it builds on, nearest first.
function stageChain(stages: Stage[]): Stage[] {
  const chain: Stage[] = []
  let cur: Stage | undefined = stages[stages.length - 1]
  while (cur && !chain.includes(cur)) {
    chain.push(cur)
    const base = cur.base.toLowerCase()
    const idx = stages.indexOf(cur)
    const earlier = stages.slice(0, idx)
    cur = earlier.find((s) => s.name === base) ?? (/^\d+$/.test(base) ? earlier[Number(base)] : undefined)
  }
  return chain
}

interface ExecElement {
  value: string
  start: number
  end: number
}

// A JSON exec-form array's elements with offsets, or null when it isn't one.
function execElements(args: string): ExecElement[] | null {
  const trimmed = args.trim()
  if (!trimmed.startsWith('[')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string')) return null
  const out: ExecElement[] = []
  let i = args.indexOf('[') + 1
  while (out.length < parsed.length) {
    const s = args.indexOf('"', i)
    if (s < 0) return null
    let e = s + 1
    while (e < args.length && args[e] !== '"') e += args[e] === '\\' ? 2 : 1
    out.push({ value: parsed[out.length] as string, start: s, end: e + 1 })
    i = e + 1
  }
  return out
}

function insertAt(raw: string, ins: Instruction, offset: number, text: string, file: string): EntrypointEdit {
  const lines = raw.split('\n')
  const [lineNo, col] = ins.pos[offset]!
  const physical = lines[lineNo]!
  const cr = physical.endsWith('\r')
  const before = cr ? physical.slice(0, -1) : physical
  return { file, line: lineNo + 1, before, after: `${before.slice(0, col)}${text}${before.slice(col)}`, startPath: true }
}

type DockerResult = { edit?: EntrypointEdit; unplaced?: PlanUnplaced; already?: boolean }

function placeInInstruction(raw: string, file: string, ins: Instruction): DockerResult {
  const shown = `${ins.keyword} ${ins.args.trim()}`
  const exec = execElements(ins.args)
  if (exec) {
    const placed = placeWrapper(exec.map((e) => e.value))
    if (placed.kind === 'already') return { already: true }
    if (placed.kind === 'unplaced') return { unplaced: { file, line: ins.line + 1, start: shown, reason: placed.reason } }
    const target = exec[placed.index]!
    const next = exec[placed.index + 1]
    const sep = next ? ins.args.slice(target.end, next.start) : ', '
    return { edit: insertAt(raw, ins, target.start, `${JSON.stringify(placed.wrapper)}${sep}`, file) }
  }
  const tokens = shellTokens(ins.args)
  if (!tokens) {
    return { unplaced: { file, line: ins.line + 1, start: shown, reason: 'a chained shell command; NEAT does not pick which part is the app' } }
  }
  const placed = placeWrapper(tokens.map((t) => t.text))
  if (placed.kind === 'already') return { already: true }
  if (placed.kind === 'unplaced') return { unplaced: { file, line: ins.line + 1, start: shown, reason: placed.reason } }
  return { edit: insertAt(raw, ins, tokens[placed.index]!.start, `${placed.wrapper} `, file) }
}

function instructionWords(ins: Instruction): string[] | null {
  const exec = execElements(ins.args)
  if (exec) return exec.map((e) => e.value)
  return shellTokens(ins.args)?.map((t) => t.text) ?? null
}

// The final stage's effective ENTRYPOINT and CMD, following `FROM <stage>`
// back through earlier stages. An ENTRYPOINT resets a CMD inherited from the
// stage it builds on (Dockerfile reference, "Understand how CMD and ENTRYPOINT
// interact"), so a CMD further back than the ENTRYPOINT's stage doesn't count.
export function planDockerfileStartPath(
  file: string,
  raw: string,
  serviceName?: string,
): PythonStarts {
  const stages = dockerStages(raw)
  if (stages.length === 0) return { edits: [], unplaced: [], carried: 0 }
  const chain = stageChain(stages)
  let entry: Instruction | undefined
  let entryStage = -1
  let cmd: Instruction | undefined
  let cmdStage = -1
  chain.forEach((stage, depth) => {
    // Within a stage the last instruction of each kind wins.
    const lastEntry = [...stage.instructions].reverse().find((x) => x.keyword === 'ENTRYPOINT')
    const lastCmd = [...stage.instructions].reverse().find((x) => x.keyword === 'CMD')
    if (!entry && lastEntry) {
      entry = lastEntry
      entryStage = depth
    }
    if (!cmd && lastCmd) {
      cmd = lastCmd
      cmdStage = depth
    }
  })
  if (entry && cmd && cmdStage > entryStage) cmd = undefined

  const result: PythonStarts = { edits: [], unplaced: [], carried: 0 }
  const take = (r: DockerResult) => {
    if (r.edit) result.edits.push(r.edit)
    if (r.unplaced) result.unplaced.push(r.unplaced)
    if (r.already) result.carried++
    // A wrapped start also carries the service name, as an ENV in the final
    // stage, unless the final stage or a stage it builds on sets one.
    if ((r.edit || r.already) && plainServiceName(serviceName)) {
      const named = chain.some((st) =>
        st.instructions.some((x) => x.keyword === 'ENV' && /(^|\s)OTEL_SERVICE_NAME[=\s]/.test(x.args)),
      )
      if (!named) {
        const from = chain[0]!.from
        const lineNo = from.pos[from.pos.length - 1]![0]
        const physical = raw.split('\n')[lineNo]!.replace(/\r$/, '')
        result.edits.unshift({
          file,
          line: lineNo + 1,
          before: physical,
          after: `${physical}\nENV OTEL_SERVICE_NAME=${serviceName}`,
          startPath: true,
        })
      }
    }
  }
  if (entry) {
    const words = instructionWords(entry)
    // `ENTRYPOINT ["tini", "--"]` hands its arguments to CMD, so CMD is the start.
    const passthrough =
      words !== null &&
      words.length > 0 &&
      PASSTHROUGH.has(path.basename(words[0]!)) &&
      words.slice(1).every((w) => w.startsWith('-'))
    if (!passthrough) {
      take(placeInInstruction(raw, file, entry))
      return result
    }
  }
  if (cmd) {
    take(placeInInstruction(raw, file, cmd))
    return result
  }
  result.unplaced.push({
    file,
    start: `FROM ${chain[chain.length - 1]!.base}`,
    reason: 'the final stage declares no CMD or ENTRYPOINT; the start comes from the base image',
  })
  return result
}

// ── Makefile ─────────────────────────────────────────────────────────────

// A `run:` target is placed only when it is trivial: one recipe line, a single
// command with no make variables. Anything else is listed as unplaced.
export function planMakefileStartPath(
  file: string,
  raw: string,
  serviceName?: string,
): PythonStarts {
  const lines = raw.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  const target = lines.findIndex((l) => /^run\s*:(?!=)/.test(l))
  if (target < 0) return { edits: [], unplaced: [], carried: 0 }
  const recipe: number[] = []
  for (let i = target + 1; i < lines.length && lines[i]!.startsWith('\t'); i++) {
    if (lines[i]!.trim() !== '') recipe.push(i)
  }
  const unplacedHere = (reason: string): PythonStarts => ({
    edits: [],
    carried: 0,
    unplaced: [{ file, line: target + 1, start: lines[target]!, reason }],
  })
  if (recipe.length !== 1) return unplacedHere('the `run` target is not a single command')
  const idx = recipe[0]!
  const line = lines[idx]!
  if (line.trimEnd().endsWith('\\')) return unplacedHere('the `run` target is not a single command')
  const pre = line.match(/^\t[@+-]*\s*/)![0]
  const body = line.slice(pre.length)
  // An already wrapped line may carry NEAT's own `$${OTEL_SERVICE_NAME:-...}`
  // prefix, so the make-variable rule applies only to a line not yet wrapped.
  if (!body.includes(WRAPPER) && /\$[({$]|\$[A-Za-z@<^*?]/.test(body)) {
    return unplacedHere('the `run` recipe uses make variables')
  }
  const tokens = shellTokens(body)
  if (!tokens) return unplacedHere('a chained shell command; NEAT does not pick which part is the app')
  const placed = placeWrapper(tokens.map((t) => t.text))
  if (placed.kind === 'unplaced') return unplacedHere(placed.reason)
  const after = shellLineAfter(line, pre.length, tokens, placed, serviceName, '$$')
  return { edits: after === null ? [] : [{ file, line: idx + 1, before: line, after, startPath: true }], unplaced: [], carried: placed.kind === 'already' ? 1 : 0 }
}

// Rewrite the lines a set of edits names. Each edit's line must still read
// `before`; a file that changed since the plan throws, so the apply rolls back.
export function applyLineEdits(raw: string, edits: readonly EntrypointEdit[]): string {
  const lines = raw.split('\n')
  for (const e of edits) {
    const idx = e.line !== undefined ? e.line - 1 : lines.findIndex((l) => l.replace(/\r$/, '') === e.before)
    if (idx < 0 || idx >= lines.length) {
      throw new Error(`start path: ${e.file} no longer has the line ${JSON.stringify(e.before)}`)
    }
    const cur = lines[idx]!
    const cr = cur.endsWith('\r')
    if ((cr ? cur.slice(0, -1) : cur) !== e.before) {
      throw new Error(`start path: ${e.file}:${e.line} changed since the plan; expected ${JSON.stringify(e.before)}`)
    }
    lines[idx] = cr ? `${e.after.replace(/\n/g, '\r\n')}\r` : e.after
  }
  return lines.join('\n')
}
