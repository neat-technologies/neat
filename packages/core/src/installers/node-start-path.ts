/**
 * The Node start path (ADR-322). For each Node service, find the command that
 * launches the app process and put the `@neat.is/otel-node/register` preload on
 * it, so only the app loads the SDK and nothing npm or a task runner inherits
 * does. Every decision here is a pure function of the files on disk: the same
 * repo gives the same edits. A start this module can't rewrite is listed as
 * unplaced with the reason, never guessed.
 *
 * What each launcher takes was checked against the tool itself (see
 * docs/contracts/sdk-install.md, "Node start path"):
 *   - tsx 4.23, nodemon 3.1, ts-node 10.9, ts-node-dev 2.0: a `--require`
 *     (or `--import`, except ts-node) right after the launcher runs in the
 *     app's own process.
 *   - Nx node executors declare `runtimeArgs`, which they pass to the forked
 *     app process (`execArgv`).
 *   - @nestjs/cli spawns the app with the `--exec` binary through a shell.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { installPlacement, preloadSpecifierFor } from './node-preload-layout.js'
import type { StartPathEdit, StartPathPlan, StartPathRef, UnplacedStart } from './shared.js'
import { addServerExternal, hookInsertPoint, spliceHookBlock } from './next-hook.js'

export const NODE_PRELOAD = '@neat.is/otel-node/register'

export type PreloadFlag = '--require' | '--import'

// Nx executors whose schema.json declares `runtimeArgs` ("Extra args passed to
// the node process"): @nx/js 17.2.6 and 24.1.1, @nrwl/js 15.9.7, @nx/node
// 16.0.0, @nrwl/node 14.8.6 / 15.9.7 (node) and 12.10.1 (execute).
const NX_RUNTIME_ARGS_EXECUTORS = new Set([
  '@nx/js:node',
  '@nrwl/js:node',
  '@nx/node:node',
  '@nrwl/node:node',
  '@nrwl/node:execute',
])

// Launchers that take a node preload flag right after their own name and run
// it in the app's process.
const PRELOAD_LAUNCHERS = new Set(['node', 'tsx', 'nodemon', 'ts-node', 'ts-node-dev', 'tsnd'])

// Frameworks that start their own server process. Passing a preload to that
// process isn't something NEAT has verified, so these stay unplaced.
const FRAMEWORK_REASONS: Record<string, string> = {
  next: 'Next.js starts its own server; its preload goes through the instrumentation hook, not the start command',
  nuxt: 'Nuxt starts its own server process; a preload for it is not verified',
  nuxi: 'Nuxt starts its own server process; a preload for it is not verified',
  remix: 'Remix starts its own server process; a preload for it is not verified',
  'remix-serve': 'remix-serve starts its own server process; a preload for it is not verified',
  'react-router': 'React Router starts its own server process; a preload for it is not verified',
  'react-router-serve': 'React Router starts its own server process; a preload for it is not verified',
  astro: 'Astro starts its own server process; a preload for it is not verified',
  vite: 'vite runs a dev server, not a Node app',
}

// Script names read as starts besides `start` (else `dev`), in plan order
// (sdk-install.md, Start path, Node, "Named starts"; #2412). Each comes from a
// survey of popular Node templates and apps; a name outside this list builds,
// tests, debugs or runs a tool, and is never read on its own.
export const NAMED_START_SCRIPTS = ['start:prod', 'start:production', 'start:dev', 'start:watch', 'start:server', 'serve'] as const

export interface PackageShape {
  type?: string
  scripts?: Record<string, string>
  nx?: unknown
  nodemonConfig?: unknown
}

export function preloadFlag(pkg: PackageShape, entryHint?: string): PreloadFlag {
  if (entryHint && /\.m[jt]s$/.test(entryHint)) return '--import'
  if (entryHint && /\.c[jt]s$/.test(entryHint)) return '--require'
  return pkg.type === 'module' ? '--import' : '--require'
}

// `&&`, `||`, `;`, a pipe, or a bare `&` that backgrounds a command. A
// redirect such as `2>&1` is not a chain.
function hasShellChain(script: string): boolean {
  return /(?:&&|\|\||;|\||(?<![<>&])&(?![>&]))/.test(script)
}

function carriesPreload(text: string): boolean {
  return text.includes(NODE_PRELOAD)
}

interface Token {
  text: string
  start: number
  end: number
}

function tokenize(command: string): Token[] {
  const out: Token[] = []
  const re = /\S+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(command)) !== null) out.push({ text: m[0], start: m.index, end: m.index + m[0].length })
  return out
}

function insertAfter(command: string, tok: Token, text: string): string {
  return `${command.slice(0, tok.end)} ${text}${command.slice(tok.end)}`
}

// ── Command classification ───────────────────────────────────────────────

type CommandShape =
  | { kind: 'launcher'; launcher: string; at: Token; tokens: Token[]; index: number }
  | { kind: 'script'; script: string }
  | { kind: 'nx'; target: string; project?: string }
  | { kind: 'nest'; tokens: Token[]; index: number }
  | { kind: 'unplaced'; reason: string }

const PM_RUN = new Set(['npm', 'pnpm', 'yarn'])

/**
 * Read one start command the way the ADR-070 tokeniser does: skip inline env
 * assignments, `cross-env`, `dotenv ... --` and `npx`, then name what runs.
 */
export function classifyCommand(command: string, scripts: Record<string, string>): CommandShape {
  if (hasShellChain(command)) {
    return {
      kind: 'unplaced',
      reason: 'the command chains, pipes or backgrounds several commands, so NEAT cannot tell which one is the app',
    }
  }
  const tokens = tokenize(command)
  let i = 0
  const skipAssignments = (): void => {
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!.text)) i++
  }
  skipAssignments()
  for (;;) {
    const t = tokens[i]?.text
    if (t === 'cross-env') {
      i++
      skipAssignments()
      continue
    }
    if (t === 'dotenv') {
      const dd = tokens.findIndex((x, k) => k > i && x.text === '--')
      if (dd === -1) return { kind: 'unplaced', reason: 'dotenv without `--` before the command' }
      i = dd + 1
      continue
    }
    if (t === 'npx') {
      i++
      while (i < tokens.length && tokens[i]!.text.startsWith('-')) i++
      continue
    }
    if ((t === 'pnpm' || t === 'yarn') && tokens[i + 1]?.text === 'exec') {
      i += 2
      continue
    }
    break
  }
  const head = tokens[i]
  if (!head) return { kind: 'unplaced', reason: 'the command names nothing to run' }
  if (tokens.slice(0, i + 1).some((t) => /["'`$]/.test(t.text))) {
    return { kind: 'unplaced', reason: 'the command quotes or expands text before its launcher' }
  }
  const name = path.basename(head.text)

  if (PM_RUN.has(name)) {
    const next = tokens[i + 1]?.text
    let script: string | undefined
    if (name === 'npm') {
      if (next === 'start') script = 'start'
      else if (next === 'run' || next === 'run-script') script = tokens[i + 2]?.text
    } else if (next === 'run') {
      script = tokens[i + 2]?.text
    } else if (next !== undefined && next in scripts) {
      script = next
    } else if (next !== undefined && PRELOAD_LAUNCHERS.has(next)) {
      // `yarn tsx src/x.ts`: the package manager runs the bin directly.
      return { kind: 'launcher', launcher: next, at: tokens[i + 1]!, tokens, index: i + 1 }
    }
    if (script === undefined || !(script in scripts)) {
      return { kind: 'unplaced', reason: `\`${tokens.slice(i, i + 3).map((t) => t.text).join(' ')}\` names no script in package.json` }
    }
    return { kind: 'script', script }
  }

  if (name === 'nx') {
    const rest = tokens.slice(i + 1).map((t) => t.text)
    if (rest[0] === 'run') {
      const spec = rest[1]
      if (!spec || !spec.includes(':')) return { kind: 'unplaced', reason: '`nx run` without a project:target' }
      const [project, target] = spec.split(':')
      return { kind: 'nx', target: target!, project: project! }
    }
    const target = rest[0]
    if (!target || target.startsWith('-') || target === 'run-many' || target === 'affected') {
      return { kind: 'unplaced', reason: `\`nx ${rest.join(' ')}\` runs no single project target` }
    }
    const project = rest.slice(1).find((t) => !t.startsWith('-'))
    return { kind: 'nx', target, ...(project ? { project } : {}) }
  }

  if (name === 'nest') {
    if (tokens[i + 1]?.text !== 'start') return { kind: 'unplaced', reason: '`nest` without `start` starts no app' }
    return { kind: 'nest', tokens, index: i + 1 }
  }

  if (PRELOAD_LAUNCHERS.has(name)) return { kind: 'launcher', launcher: name, at: head, tokens, index: i }

  const fw = FRAMEWORK_REASONS[name]
  if (fw) return { kind: 'unplaced', reason: fw }
  return { kind: 'unplaced', reason: `NEAT does not know how \`${name}\` passes a preload to the process it starts` }
}

// ── Script rule ──────────────────────────────────────────────────────────

interface Ctx {
  // The name static extraction gives the service (the ServiceNode name).
  serviceName: string
  // The non-bundled instrumentations, `<package>#<export>`, sorted.
  instrumentations: string[]
  serviceDir: string
  manifestPath: string
  pkg: PackageShape
  nodemonHasExec: boolean
}

// Where a command lives, and how an edit to it is written.
interface Dest {
  file: string
  where: string
  edit(before: string, after: string): StartPathEdit
}

function scriptDest(ctx: Ctx, scriptName: string): Dest {
  return {
    file: ctx.manifestPath,
    where: `scripts.${scriptName}`,
    edit: (before, after) => ({
      kind: 'package-script',
      file: ctx.manifestPath,
      where: `scripts.${scriptName}`,
      jsonPath: ['scripts', scriptName],
      before,
      after,
    }),
  }
}

// An Nx project a start reaches: its name and the directory it lives in.
export interface NxProjectRef {
  project: string
  dir: string
}

type ScriptOutcome =
  | { status: 'edit'; edit: StartPathEdit; nx?: NxProjectRef }
  | { status: 'carried'; ref: StartPathRef; nx?: NxProjectRef }
  | { status: 'unplaced'; unplaced: UnplacedStart }

// The launcher's own script file: the first token after it that looks like a path.
function entryToken(tokens: Token[], from: number): string | undefined {
  for (let k = from + 1; k < tokens.length; k++) {
    const t = tokens[k]!.text
    if (t.startsWith('-') || t === 'watch') continue
    if (/\.[cm]?[jt]sx?$/.test(t) || t.includes('/')) return t
  }
  return undefined
}

function launcherEdit(
  ctx: Ctx,
  dest: Dest,
  command: string,
  shape: Extract<CommandShape, { kind: 'launcher' }>,
): ScriptOutcome {
  const unplaced = (reason: string): ScriptOutcome => ({
    status: 'unplaced',
    unplaced: { file: dest.file, where: dest.where, command, reason },
  })
  const entry = entryToken(shape.tokens, shape.index)
  const flag = preloadFlag(ctx.pkg, entry)
  if (shape.launcher === 'nodemon') {
    if (shape.tokens.some((t) => t.text === '--exec' || t.text === '-x') || ctx.nodemonHasExec) {
      return unplaced('nodemon runs its own `exec` command, which may not be node')
    }
    // nodemon hands a `.ts` file to ts-node, which takes no --import.
    if (flag === '--import' && entry && /\.[cm]?tsx?$/.test(entry)) {
      return unplaced('nodemon runs this TypeScript file with ts-node, which takes no --import for an ESM service')
    }
  }
  if (shape.launcher === 'ts-node' && flag === '--import') {
    return unplaced('ts-node takes no --import, and this service is ESM')
  }
  let at = shape.at
  if (shape.launcher === 'tsx' && shape.tokens[shape.index + 1]?.text === 'watch') at = shape.tokens[shape.index + 1]!
  return { status: 'edit', edit: dest.edit(command, insertAfter(command, at, `${flag} ${NODE_PRELOAD}`)) }
}

function nestEdit(ctx: Ctx, dest: Dest, command: string, shape: Extract<CommandShape, { kind: 'nest' }>): ScriptOutcome {
  const { file, where } = dest
  const texts = shape.tokens.map((t) => t.text)
  if (texts.some((t) => t === '--exec' || t === '-e' || t.startsWith('--exec='))) {
    return { status: 'unplaced', unplaced: { file, where, command, reason: '`nest start` already sets its own --exec' } }
  }
  if (texts.includes('--no-shell')) {
    return {
      status: 'unplaced',
      unplaced: { file, where, command, reason: '`nest start --no-shell` cannot run an --exec with arguments' },
    }
  }
  const flag = preloadFlag(ctx.pkg)
  return { status: 'edit', edit: dest.edit(command, insertAfter(command, shape.tokens[shape.index]!, `--exec "node ${flag} ${NODE_PRELOAD}"`)) }
}

async function planScript(ctx: Ctx, scriptName: string, depth: number): Promise<ScriptOutcome> {
  const scripts = ctx.pkg.scripts ?? {}
  const command = scripts[scriptName]!
  const where = `scripts.${scriptName}`
  if (carriesPreload(command)) return { status: 'carried', ref: { file: ctx.manifestPath, where } }
  const shape = classifyCommand(command, scripts)
  switch (shape.kind) {
    case 'unplaced':
      return { status: 'unplaced', unplaced: { file: ctx.manifestPath, where, command, reason: shape.reason } }
    case 'script':
      if (depth > 0) {
        return {
          status: 'unplaced',
          unplaced: { file: ctx.manifestPath, where, command, reason: 'NEAT follows one script indirection, and this is a second' },
        }
      }
      if (shape.script === scriptName) {
        return { status: 'unplaced', unplaced: { file: ctx.manifestPath, where, command, reason: 'the script runs itself' } }
      }
      return planScript(ctx, shape.script, depth + 1)
    case 'launcher':
      return launcherEdit(ctx, scriptDest(ctx, scriptName), command, shape)
    case 'nest':
      return nestEdit(ctx, scriptDest(ctx, scriptName), command, shape)
    case 'nx':
      return planNx(ctx, { file: ctx.manifestPath, where }, command, shape)
  }
}

// ── Nx rule ──────────────────────────────────────────────────────────────

async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return null
  }
}

const NX_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'tmp'])

// project.json files under the service dir, up to three levels deep, in a
// stable order: the service's own first, then by path.
async function findProjectJsons(root: string): Promise<string[]> {
  const out: string[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      if (e.isFile() && e.name === 'project.json') out.push(path.join(dir, e.name))
    }
    if (depth >= 3) return
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !NX_SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), depth + 1)
    }
  }
  await walk(root, 0)
  return out
}

interface NxTargetLocation {
  file: string
  raw: string
  root: JsonNode
  // Key path from the document root to the target object.
  targetPath: string[]
  project: NxProjectRef
}

async function locateNxTarget(ctx: Ctx, target: string, project: string | undefined): Promise<NxTargetLocation | string> {
  const candidates: Array<{ file: string; raw: string; root: JsonNode; name: string | undefined; base: string[] }> = []
  for (const file of await findProjectJsons(ctx.serviceDir)) {
    const raw = await readText(file)
    if (raw === null) continue
    const root = parseJsonWithSpans(raw)
    if (!root) return `${path.relative(ctx.serviceDir, file)} is not plain JSON`
    const nameNode = getNode(root, ['name'])
    const name = nameNode?.type === 'string' ? (nameNode.value as string) : undefined
    candidates.push({ file, raw, root, name: name ?? path.basename(path.dirname(file)), base: ['targets'] })
  }
  const manifestRaw = await readText(ctx.manifestPath)
  if (manifestRaw !== null && ctx.pkg.nx !== undefined) {
    const root = parseJsonWithSpans(manifestRaw)
    if (root) {
      const nameNode = getNode(root, ['nx', 'name']) ?? getNode(root, ['name'])
      const name = nameNode?.type === 'string' ? (nameNode.value as string) : undefined
      candidates.push({ file: ctx.manifestPath, raw: manifestRaw, root, name, base: ['nx', 'targets'] })
    }
  }
  let chosen = candidates[0]
  const ownProjectJson = path.join(ctx.serviceDir, 'project.json')
  if (project !== undefined) {
    chosen = candidates.find((c) => c.name === project)
  } else {
    // `nx <target>` with no project runs the project in the current directory.
    chosen = candidates.find((c) => c.file === ownProjectJson) ?? candidates.find((c) => c.file === ctx.manifestPath)
    if (!chosen) {
      const nxJson = await readText(path.join(ctx.serviceDir, 'nx.json'))
      const nxRoot = nxJson ? parseJsonWithSpans(nxJson) : null
      const def = nxRoot ? getNode(nxRoot, ['defaultProject']) : undefined
      if (def?.type === 'string') chosen = candidates.find((c) => c.name === def.value)
    }
  }
  if (!chosen) {
    return project !== undefined
      ? `no project.json under the service declares the Nx project \`${project}\``
      : 'no project.json in the service directory names the project `nx` would run'
  }
  const targetPath = [...chosen.base, target]
  if (getNode(chosen.root, targetPath)?.type !== 'object') {
    return `${path.relative(ctx.serviceDir, chosen.file) || 'package.json'} declares no \`${target}\` target (a plugin may infer it)`
  }
  const ref: NxProjectRef = {
    project: chosen.name ?? path.basename(path.dirname(chosen.file)),
    dir: path.dirname(chosen.file),
  }
  return { file: chosen.file, raw: chosen.raw, root: chosen.root, targetPath, project: ref }
}

async function planNx(ctx: Ctx, from: StartPathRef, command: string, shape: Extract<CommandShape, { kind: 'nx' }>): Promise<ScriptOutcome> {
  const unplaced = (reason: string, file = from.file, where = from.where): ScriptOutcome => ({
    status: 'unplaced',
    unplaced: { file, where, command, reason },
  })
  const loc = await locateNxTarget(ctx, shape.target, shape.project)
  if (typeof loc === 'string') return unplaced(loc)
  const where = [...loc.targetPath, 'options', 'runtimeArgs'].join('.')
  const executor = getNode(loc.root, [...loc.targetPath, 'executor'])
  const execName = executor?.type === 'string' ? (executor.value as string) : '(none)'
  if (!NX_RUNTIME_ARGS_EXECUTORS.has(execName)) {
    return unplaced(`the Nx target's executor ${execName} takes no runtimeArgs`, loc.file, loc.targetPath.join('.'))
  }
  const configs = getNode(loc.root, [...loc.targetPath, 'configurations'])
  if (configs?.type === 'object' && configs.props!.some((p) => p.value.type === 'object' && p.value.props!.some((q) => q.key === 'runtimeArgs'))) {
    return unplaced('a configuration of the Nx target sets its own runtimeArgs, which replace the options', loc.file, loc.targetPath.join('.'))
  }
  const current = getNode(loc.root, [...loc.targetPath, 'options', 'runtimeArgs'])
  if (current && current.type !== 'array') return unplaced('runtimeArgs is not an array', loc.file, where)
  const currentText = current ? loc.raw.slice(current.start, current.end) : '(unset)'
  if (current && carriesPreload(currentText)) return { status: 'carried', ref: { file: loc.file, where }, nx: loc.project }
  const flag = preloadFlag(ctx.pkg)
  const values = [...(current?.items ?? []).map((n) => n.value as string), flag, NODE_PRELOAD]
  return {
    status: 'edit',
    nx: loc.project,
    edit: {
      kind: 'nx-runtime-args',
      file: loc.file,
      where,
      jsonPath: loc.targetPath,
      before: currentText,
      after: JSON.stringify(values).replace(/","/g, '", "'),
    },
  }
}

// ── Dockerfile rule ──────────────────────────────────────────────────────

interface DockerInstruction {
  line: number // 1-based
  text: string
  keyword: string
  args: string
  multiline: boolean
}

function dockerInstructions(raw: string): DockerInstruction[] {
  const lines = raw.split(/\r?\n/)
  const out: DockerInstruction[] = []
  for (let k = 0; k < lines.length; k++) {
    const text = lines[k]!
    const trimmed = text.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const m = /^([A-Za-z]+)\s*(.*)$/.exec(trimmed)
    if (!m) continue
    let multiline = false
    let end = k
    while (/\\\s*$/.test(lines[end] ?? '') && end + 1 < lines.length) {
      multiline = true
      end++
    }
    // A heredoc (`RUN <<EOF`) runs to its delimiter line; its body is not
    // Dockerfile instructions.
    const heredoc = /<<-?\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/.exec(lines.slice(k, end + 1).join('\n'))
    if (heredoc) {
      const delim = heredoc[1]!
      while (end + 1 < lines.length && lines[end + 1]!.trim() !== delim) end++
      end++
      multiline = true
    }
    out.push({ line: k + 1, text, keyword: m[1]!.toUpperCase(), args: m[2]!, multiline })
    k = end
  }
  return out
}

const INIT_WRAPPERS = new Set(['tini', 'dumb-init', 'docker-entrypoint.sh'])

function parseExecForm(args: string): string[] | null {
  if (!args.trim().startsWith('[')) return null
  try {
    const v = JSON.parse(args.trim()) as unknown
    return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null
  } catch {
    return null
  }
}

// The script a package-manager start runs: `npm start`, `npm run x`, `yarn x`.
function pmScript(argv: string[]): string | undefined {
  const [pm, a, b] = argv
  if (pm === undefined || !PM_RUN.has(path.basename(pm))) return undefined
  if (a === 'start') return 'start'
  if (a === 'run' || a === 'run-script') return b
  if (pm !== 'npm' && a !== undefined && !a.startsWith('-')) return a
  return undefined
}

function finalStageCopiesPackage(instrs: DockerInstruction[]): boolean {
  for (const ins of instrs) {
    if (ins.keyword !== 'COPY' && ins.keyword !== 'ADD') continue
    const exec = parseExecForm(ins.args)
    const parts = exec ?? ins.args.split(/\s+/).filter((p) => p.length > 0)
    const sources = parts.filter((p) => !p.startsWith('--')).slice(0, -1)
    if (sources.some((s) => /(^|\/)package(\*|-lock)?\.json$/.test(s) || /(^|\/)node_modules\/?$/.test(s) || s === '.' || s === './')) {
      return true
    }
  }
  return false
}

// Node options that take their value as the next argument (`--env-file .env`).
// Their value is never the script. From `node --help`, Node 20 to 26.
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file',
  '--env-file-if-exists', '--title', '--input-type', '--inspect-port', '--debug-port', '--stack-trace-limit',
  '--max-old-space-size', '--max-semi-space-size', '--openssl-config', '--icu-data-dir', '--redirect-warnings',
  '--diagnostic-dir', '--report-dir', '--report-directory', '--report-filename', '--report-signal', '--cpu-prof-dir',
  '--cpu-prof-name', '--heap-prof-dir', '--heap-prof-name', '--heapsnapshot-signal', '--secure-heap',
  '--secure-heap-min', '--disable-warning', '--experimental-sea-config', '--watch-path', '--test-reporter',
  '--test-reporter-destination', '--unhandled-rejections', '--dns-result-order', '--localstorage-file',
])

// The script a `node` argv runs: the first argument that is not an option or
// an option's value, and that reads as a script (a JS or TS file, a path, or
// `.`). Anything else (`-e`, `-p`, a value NEAT doesn't know is a value) is
// undefined, so the caller leaves the start unplaced rather than guess.
function nodeEntry(argv: string[]): string | undefined {
  for (let k = 1; k < argv.length; k++) {
    const a = argv[k]!
    if (a === '-e' || a === '--eval' || a === '-p' || a === '--print' || a === '-') return undefined
    if (a.startsWith('-')) {
      if (!a.includes('=') && NODE_VALUE_FLAGS.has(a)) k++
      continue
    }
    return /\.[cm]?[jt]sx?$/.test(a) || a.includes('/') || a === '.' ? a : undefined
  }
  return undefined
}

// The final stage chain's working directory, from its WORKDIR lines, oldest
// stage first. With none, an official `node` image runs in `/`; any other
// base may set its own, so it is unknown.
function imageWorkdir(chain: Array<{ base: string; instrs: DockerInstruction[] }>): string | { reason: string } {
  let dir: string | undefined
  for (const st of [...chain].reverse()) {
    for (const ins of st.instrs) {
      if (ins.keyword !== 'WORKDIR') continue
      const arg = (parseExecForm(ins.args)?.[0] ?? ins.args.trim()).replace(/^["']|["']$/g, '')
      if (arg.includes('$')) return { reason: 'the image sets WORKDIR from a variable, so NEAT cannot tell where the preload resolves from' }
      dir = path.posix.resolve(dir ?? '/', arg)
    }
  }
  if (dir !== undefined) return dir
  const root = chain[chain.length - 1]?.base ?? ''
  if (/^(?:(?:docker\.io\/)?(?:library\/)?)node(?:[:@]|$)/.test(root)) return '/'
  return { reason: `the image sets no WORKDIR and its base \`${root}\` may set its own, so NEAT cannot tell where the preload resolves from` }
}

// The preload specifier for an image's node command (#2369): one that
// resolves from the command's working directory to where the repo's install
// puts @neat.is/otel-node, or the reason it can't be shown.
async function imageSpecifier(
  ctx: Ctx,
  chain: Array<{ base: string; instrs: DockerInstruction[] }>,
  argv: string[],
  flag: PreloadFlag,
): Promise<{ ok: true; specifier: string } | { ok: false; reason: string }> {
  const cwd = imageWorkdir(chain)
  if (typeof cwd !== 'string') return { ok: false, reason: cwd.reason }
  const placement = await installPlacement(ctx.serviceDir)
  if (placement.kind === 'unplaced') return { ok: false, reason: placement.reason }
  const entry = nodeEntry(argv)
  if (entry === undefined) {
    return { ok: false, reason: 'NEAT cannot tell which argument of the node command is the script it runs' }
  }
  const serviceRel = path.relative(placement.root, ctx.serviceDir).split(path.sep).join('/')
  let serviceDir = cwd
  // Run from inside the service's directory in a whole-repo image
  // (WORKDIR /app/apps/api): the install root is that many levels up.
  let rootDir = serviceRel !== '' && cwd.endsWith(`/${serviceRel}`) ? cwd.slice(0, -serviceRel.length - 1) || '/' : cwd
  if (serviceRel !== '' && !serviceRel.startsWith('..')) {
    const abs = path.posix.resolve(cwd, entry)
    const at = abs.indexOf(`/${serviceRel}/`)
    if (at >= 0) {
      rootDir = abs.slice(0, at) || '/'
      serviceDir = path.posix.join(rootDir, serviceRel)
    } else if (!abs.startsWith(cwd === '/' ? '/' : `${cwd}/`)) {
      return { ok: false, reason: `the image runs \`${entry}\`, outside its working directory and under no path NEAT knows as this service` }
    }
  }
  return preloadSpecifierFor({ cwd, serviceDir, rootDir, placement, flag })
}

async function planDockerfile(
  ctx: Ctx,
  scriptOutcomes: Map<string, ScriptOutcome>,
  planScriptByName: (name: string) => Promise<ScriptOutcome>,
): Promise<{ edits: StartPathEdit[]; carried: StartPathRef[]; unplaced: UnplacedStart[] }> {
  const file = path.join(ctx.serviceDir, 'Dockerfile')
  const empty = { edits: [], carried: [], unplaced: [] }
  const raw = await readText(file)
  if (raw === null) return empty
  // Stages, and the chain the final stage inherits from (`FROM <stage>`),
  // newest first: CMD, ENTRYPOINT and copied files carry down that chain.
  const stages: Array<{ base: string; name?: string; instrs: DockerInstruction[] }> = []
  for (const ins of dockerInstructions(raw)) {
    if (ins.keyword === 'FROM') {
      const parts = ins.args.split(/\s+/).filter((p) => p.length > 0 && !p.startsWith('--'))
      const asAt = parts.findIndex((p) => p.toLowerCase() === 'as')
      stages.push({ base: (parts[0] ?? '').toLowerCase(), ...(asAt >= 0 && parts[asAt + 1] ? { name: parts[asAt + 1]!.toLowerCase() } : {}), instrs: [] })
    } else if (stages.length > 0) stages[stages.length - 1]!.instrs.push(ins)
  }
  const chain: Array<(typeof stages)[number]> = []
  for (let at = stages.length - 1; at >= 0; ) {
    const st = stages[at]!
    chain.push(st)
    const parent = stages.findIndex((x, k) => k < at && x.name === st.base)
    at = parent
  }
  const find = (kw: string): { ins: DockerInstruction; depth: number } | undefined => {
    for (let d = 0; d < chain.length; d++) {
      const ins = [...chain[d]!.instrs].reverse().find((x) => x.keyword === kw)
      if (ins) return { ins, depth: d }
    }
    return undefined
  }
  const ep = find('ENTRYPOINT')
  const cmdFound = find('CMD')
  // An ENTRYPOINT set in a stage resets the CMD it inherited.
  const cmd = cmdFound && (!ep || cmdFound.depth <= ep.depth) ? cmdFound.ins : undefined
  const entrypoint = ep?.ins
  const stage = chain.flatMap((st) => st.instrs)
  const unplaced = (ins: DockerInstruction | undefined, reason: string) => ({
    ...empty,
    unplaced: [{ file, where: ins ? `${ins.keyword} (line ${ins.line})` : 'final stage', command: ins?.args ?? '', reason }],
  })

  let target = cmd
  if (entrypoint) {
    const ep = parseExecForm(entrypoint.args) ?? entrypoint.args.split(/\s+/)
    const head = path.basename(ep[0] ?? '')
    if (head === 'node') target = entrypoint
    else if (!INIT_WRAPPERS.has(head)) return unplaced(entrypoint, `the image's ENTRYPOINT runs \`${head}\`, not node or a package script`)
  }
  if (!target) return unplaced(undefined, 'the final stage has no CMD or ENTRYPOINT')
  const where = `${target.keyword} (line ${target.line})`
  if (target.multiline) return unplaced(target, 'the start instruction spans several lines')
  // ADR-322: the image's process gets the extracted service name, and the
  // non-bundled instrumentations when there are any, as ENV lines in the stage
  // that runs it, unless the stage chain already sets them.
  const stageSets = (re: RegExp): boolean => stage.some((x) => x.keyword === 'ENV' && re.test(x.args))
  const indent = /^\s*/.exec(target.text)![0]
  const envLines: string[] = []
  if (!stageSets(/\bOTEL_SERVICE_NAME\b|service\.name\s*=/)) {
    envLines.push(`${indent}ENV OTEL_SERVICE_NAME=${JSON.stringify(ctx.serviceName)}`)
  }
  if (ctx.instrumentations.length > 0 && !stageSets(/\bNEAT_OTEL_INSTRUMENTATIONS\b/)) {
    envLines.push(`${indent}ENV NEAT_OTEL_INSTRUMENTATIONS=${JSON.stringify(ctx.instrumentations.join(','))}`)
  }
  const namesItself = envLines.length === 0
  const withName = (line: string): string => [...envLines, line].join('\n')
  const carriedOrNamed = () =>
    namesItself
      ? { ...empty, carried: [{ file, where }] }
      : {
          ...empty,
          edits: [{ kind: 'dockerfile-line' as const, file, where, line: target!.line, before: target!.text, after: withName(target!.text) }],
        }
  const exec = parseExecForm(target.args)
  const argv = exec ?? (hasShellChain(target.args) ? null : target.args.split(/\s+/).filter((p) => p.length > 0))
  if (carriesPreload(target.args)) {
    // A bare preload an earlier plan wrote may not resolve from this image's
    // working directory (#2369): rewrite it to the specifier that does.
    const bare = argv?.findIndex((a) => a === NODE_PRELOAD)
    if (argv && bare !== undefined && bare > 0) {
      const flag = argv[bare - 1] === '--import' ? '--import' : '--require'
      const spec = await imageSpecifier(ctx, chain, argv, flag)
      if (!spec.ok) return unplaced(target, spec.reason)
      if (spec.specifier !== NODE_PRELOAD) {
        const at = target.text.lastIndexOf(NODE_PRELOAD)
        const fixed = target.text.slice(0, at) + spec.specifier + target.text.slice(at + NODE_PRELOAD.length)
        return {
          ...empty,
          edits: [{ kind: 'dockerfile-line' as const, file, where, line: target.line, before: target.text, after: withName(fixed) }],
        }
      }
    }
    return carriedOrNamed()
  }
  if (!argv) return unplaced(target, 'the start command chains or pipes several commands')
  const script = pmScript(argv)
  if (script !== undefined) {
    if (!(script in (ctx.pkg.scripts ?? {}))) return unplaced(target, `the image runs \`${script}\`, which package.json does not declare`)
    const outcome = scriptOutcomes.get(script) ?? (await planScriptByName(script))
    if (outcome.status === 'unplaced') {
      return unplaced(target, `it runs scripts.${script}, which is unplaced: ${outcome.unplaced.reason}`)
    }
    // The script edit carries the preload into the image.
    return carriedOrNamed()
  }
  if (path.basename(argv[0] ?? '') !== 'node') {
    return unplaced(target, `the image starts \`${argv[0] ?? ''}\`, not node or a package script`)
  }
  if (!finalStageCopiesPackage(stage)) {
    return unplaced(
      target,
      'the final stage copies in no package.json or node_modules, so the image may not carry @neat.is/otel-node and the preload would stop the app',
    )
  }
  const flag = preloadFlag(ctx.pkg, nodeEntry(argv))
  const spec = await imageSpecifier(ctx, chain, argv, flag)
  if (!spec.ok) return unplaced(target, spec.reason)
  const preload = spec.specifier
  let afterLine: string
  if (exec) {
    // Insert after the first element, keeping the line's own separator style.
    const m = /^(\s*[A-Za-z]+\s*\[\s*"[^"]*")(\s*,\s*)?/.exec(target.text)
    if (!m) return unplaced(target, 'the exec-form command could not be read')
    const sep = m[2] ?? ', '
    afterLine = `${m[1]}${sep}"${flag}"${sep}"${preload}"${target.text.slice(m[1]!.length)}`
  } else {
    const m = /^(\s*[A-Za-z]+\s+(?:\S*\/)?node)(?=\s|$)/.exec(target.text)
    if (!m) return unplaced(target, 'the shell-form command could not be read')
    afterLine = `${m[1]} ${flag} ${preload}${target.text.slice(m[1]!.length)}`
  }
  return {
    ...empty,
    edits: [{ kind: 'dockerfile-line', file, where, line: target.line, before: target.text, after: withName(afterLine) }],
  }
}

// ── Procfile rule ────────────────────────────────────────────────────────

// Each process line (`web: node x`) gets the same rewrite as a script. The
// `release` process runs a one-off step before deploy, not the app, so it is
// left alone.
async function planProcfile(
  ctx: Ctx,
  planScriptByName: (name: string) => Promise<ScriptOutcome>,
): Promise<ScriptOutcome[]> {
  const file = path.join(ctx.serviceDir, 'Procfile')
  const raw = await readText(file)
  if (raw === null) return []
  const out: ScriptOutcome[] = []
  const lines = raw.split(/\r?\n/)
  for (let k = 0; k < lines.length; k++) {
    const text = lines[k]!
    const m = /^(\s*([A-Za-z0-9_-]+)\s*:\s*)(.*?)\s*$/.exec(text)
    if (!m || m[2] === 'release' || m[3]!.length === 0) continue
    const prefix = m[1]!
    const command = text.slice(prefix.length)
    const where = `${m[2]} (line ${k + 1})`
    const dest: Dest = {
      file,
      where,
      edit: (before, after) => ({ kind: 'procfile-line', file, where, line: k + 1, before: prefix + before, after: prefix + after }),
    }
    const unplaced = (reason: string): ScriptOutcome => ({ status: 'unplaced', unplaced: { file, where, command, reason } })
    if (carriesPreload(command)) {
      out.push({ status: 'carried', ref: { file, where } })
      continue
    }
    const shape = classifyCommand(command, ctx.pkg.scripts ?? {})
    if (shape.kind === 'unplaced') out.push(unplaced(shape.reason))
    else if (shape.kind === 'launcher') out.push(launcherEdit(ctx, dest, command, shape))
    else if (shape.kind === 'nest') out.push(nestEdit(ctx, dest, command, shape))
    else if (shape.kind === 'nx') out.push(await planNx(ctx, { file, where }, command, shape))
    else {
      const o = await planScriptByName(shape.script)
      // The script edit carries the preload into this process.
      out.push(o.status === 'unplaced' ? unplaced(`it runs scripts.${shape.script}, which is unplaced: ${o.unplaced.reason}`) : { status: 'carried', ref: { file, where } })
    }
  }
  return out
}

// ── Entry point ──────────────────────────────────────────────────────────

/**
 * Plan the start-path edits for one Node service. `envCarries` on the result
 * says whether every start the service has carries the preload after these
 * edits: at least one package script start (`start`, else `dev`, and the
 * named starts) is placed or carried, and no start, script, Procfile or
 * Dockerfile, is unplaced. Only then does `.env.neat` drop NODE_OPTIONS.
 */
export async function planNodeStartPath(
  serviceDir: string,
  pkg: PackageShape,
  serviceName: string,
  instrumentations: readonly string[] = [],
): Promise<StartPathPlan & { envCarries: boolean; nxProjects: NxProjectRef[] }> {
  const manifestPath = path.join(serviceDir, 'package.json')
  const nodemonRaw = await readText(path.join(serviceDir, 'nodemon.json'))
  const nodemonHasExec =
    (nodemonRaw !== null && /"exec"\s*:/.test(nodemonRaw)) ||
    (typeof pkg.nodemonConfig === 'object' && pkg.nodemonConfig !== null && 'exec' in pkg.nodemonConfig)
  const ctx: Ctx = { serviceName, instrumentations: [...instrumentations].sort(), serviceDir, manifestPath, pkg, nodemonHasExec }
  const edits: StartPathEdit[] = []
  const carried: StartPathRef[] = []
  const unplaced: UnplacedStart[] = []
  const outcomes = new Map<string, ScriptOutcome>()
  const planByName = async (name: string): Promise<ScriptOutcome> => {
    const cached = outcomes.get(name)
    if (cached) return cached
    const o = await planScript(ctx, name, 0)
    outcomes.set(name, o)
    return o
  }

  const scripts = pkg.scripts ?? {}
  const startNames = [
    typeof scripts.start === 'string' ? 'start' : typeof scripts.dev === 'string' ? 'dev' : undefined,
    ...NAMED_START_SCRIPTS.filter((n) => typeof scripts[n] === 'string'),
  ].filter((n): n is string => n !== undefined)
  let scriptCarries = false
  const nxProjects: NxProjectRef[] = []
  const take = (o: ScriptOutcome): void => {
    if (o.status !== 'unplaced' && o.nx && !nxProjects.some((n) => n.project === o.nx!.project && n.dir === o.nx!.dir)) {
      nxProjects.push(o.nx)
    }
    if (o.status === 'edit') {
      if (!edits.some((e) => e.file === o.edit.file && e.where === o.edit.where)) edits.push(o.edit)
    } else if (o.status === 'carried') {
      if (!carried.some((c) => c.file === o.ref.file && c.where === o.ref.where)) carried.push(o.ref)
    } else if (!unplaced.some((u) => u.file === o.unplaced.file && u.where === o.unplaced.where)) unplaced.push(o.unplaced)
  }
  // Each start script is planned on its own; one that `npm run`s another in
  // the list is the same edit, taken once.
  for (const name of startNames) {
    const o = await planByName(name)
    take(o)
    if (o.status !== 'unplaced') scriptCarries = true
  }
  if (startNames.length === 0) {
    unplaced.push({
      file: manifestPath,
      where: 'scripts',
      command: '',
      reason: `package.json has no start script (start, dev, ${NAMED_START_SCRIPTS.join(', ')})`,
    })
  }

  for (const o of await planProcfile(ctx, planByName)) take(o)
  const docker = await planDockerfile(ctx, outcomes, planByName)
  // A Dockerfile that runs a script the start rule didn't cover plans it here;
  // its edit joins the list once.
  for (const [, o] of outcomes) if (o.status === 'edit') take(o)
  for (const e of docker.edits) edits.push(e)
  for (const c of docker.carried) carried.push(c)
  for (const u of docker.unplaced) unplaced.push(u)
  nxProjects.sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : 0))
  return { edits, carried, unplaced, envCarries: scriptCarries && unplaced.length === 0, nxProjects }
}

// ── Apply ────────────────────────────────────────────────────────────────

/**
 * Apply one start-path edit to a file's current text. Returns the new text,
 * the same text when the edit is already in place, or throws when the file no
 * longer matches what the plan saw (it changed since; nothing is guessed).
 */
export function applyStartPathEdit(raw: string, edit: StartPathEdit): string {
  if (edit.kind === 'framework-hook') {
    // ADR-335: a new file. Already there as planned is a no-op; anything else
    // there is never overwritten.
    if (raw === edit.after) return raw
    if (raw.length > 0) throw new Error(`${edit.file} exists now; NEAT never overwrites an instrumentation file`)
    return edit.after
  }
  if (edit.kind === 'hook-insert') {
    // ADR-335: NEAT's block as the first statement of an existing register(). Already there is a no-op.
    if (raw.includes('@neat.is/otel-node')) return raw
    const point = hookInsertPoint(raw, edit.file)
    if (typeof point === 'string') throw new Error(`${edit.file} changed since the plan: ${point}`)
    return spliceHookBlock(raw, point, edit.after)
  }
  if (edit.kind === 'next-config') {
    const res = addServerExternal(raw, edit.file, edit.packages)
    if (res.kind === 'present') return raw
    if (res.kind !== 'edit' || res.after.trim() !== edit.after.trim()) {
      throw new Error(`${edit.file} changed since the plan: ${edit.where} can no longer be edited as planned`)
    }
    return res.raw
  }
  if (edit.kind === 'dockerfile-line' || edit.kind === 'procfile-line') {
    const eol = raw.includes('\r\n') ? '\r\n' : '\n'
    const lines = raw.split(/\r?\n/)
    const at = (edit.line ?? 0) - 1
    // An edit may insert a line before the one it rewrites (a Dockerfile ENV).
    const afterLines = edit.after.split('\n')
    if (lines.slice(at, at + afterLines.length).join('\n') === edit.after) return raw
    if (lines[at] !== edit.before) throw new Error(`${edit.file} changed since the plan: ${edit.where} no longer reads \`${edit.before}\``)
    lines.splice(at, 1, ...afterLines)
    return lines.join(eol)
  }
  if (edit.kind === 'service-map') {
    // The repo's `.neat/services.json`, shared with the Python installer:
    // merge this entry's fields, keep every other entry, keys sorted. Plans made
    // before an earlier apply merge the same way, so the order doesn't matter.
    const doc = (raw.trim() ? JSON.parse(raw) : {}) as unknown
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`${edit.file} is not a JSON object`)
    const map = doc as Record<string, unknown>
    const key = (edit.jsonPath ?? [])[0]!
    const fields = JSON.parse(edit.after) as Record<string, unknown>
    const cur = map[key] && typeof map[key] === 'object' && !Array.isArray(map[key]) ? (map[key] as Record<string, unknown>) : {}
    const merged: Record<string, unknown> = { ...cur, ...fields }
    // The instrumentation list is NEAT's: an entry that no longer names any drops the old list (#2752).
    if (!('instrumentations' in fields)) delete merged.instrumentations
    const ordered: Record<string, unknown> = {}
    for (const k of ['name', 'instrumentations', 'nxProject']) if (k in merged) ordered[k] = merged[k]
    for (const k of Object.keys(merged).sort()) if (!(k in ordered)) ordered[k] = merged[k]
    if (JSON.stringify(map[key]) === JSON.stringify(ordered)) return raw
    const next = { ...map, [key]: ordered }
    const sorted = Object.fromEntries(Object.keys(next).sort().map((k) => [k, next[k]]))
    return `${JSON.stringify(sorted, null, 2)}\n`
  }
  const root = parseJsonWithSpans(raw)
  if (!root) throw new Error(`${edit.file} is not plain JSON`)
  if (edit.kind === 'package-script') {
    const node = getNode(root, edit.jsonPath ?? [])
    if (node?.type === 'string' && node.value === edit.after) return raw
    if (node?.type !== 'string' || node.value !== edit.before) {
      throw new Error(`${edit.file} changed since the plan: ${edit.where} no longer reads \`${edit.before}\``)
    }
    return raw.slice(0, node.start) + JSON.stringify(edit.after) + raw.slice(node.end)
  }
  // nx-runtime-args
  const targetPath = edit.jsonPath ?? []
  const target = getNode(root, targetPath)
  if (target?.type !== 'object') throw new Error(`${edit.file} changed since the plan: ${targetPath.join('.')} is gone`)
  const options = getNode(root, [...targetPath, 'options'])
  const args = getNode(root, [...targetPath, 'options', 'runtimeArgs'])
  if (args && carriesPreload(raw.slice(args.start, args.end))) return raw
  const currentText = args ? raw.slice(args.start, args.end) : '(unset)'
  if (currentText !== edit.before) throw new Error(`${edit.file} changed since the plan: ${edit.where} no longer reads ${edit.before}`)
  const added = (JSON.parse(edit.after) as string[]).slice(args?.items?.length ?? 0)
  if (args && args.type === 'array') return insertArrayItems(raw, args, added)
  const argsText = `"runtimeArgs": ${edit.after}`
  if (options && options.type === 'object') return insertProperty(raw, options, argsText)
  return insertProperty(raw, target, `"options": { ${argsText} }`)
}

// ── A JSON reader that keeps offsets, so edits splice into the file's own text.

export interface JsonNode {
  type: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
  start: number
  end: number
  value?: unknown
  props?: Array<{ key: string; keyStart: number; value: JsonNode }>
  items?: JsonNode[]
}

export function parseJsonWithSpans(raw: string): JsonNode | null {
  let i = 0
  const ws = (): void => {
    while (i < raw.length && /\s/.test(raw[i]!)) i++
  }
  const str = (): JsonNode => {
    const start = i
    i++
    while (i < raw.length && raw[i] !== '"') i += raw[i] === '\\' ? 2 : 1
    if (i >= raw.length) throw new Error('unterminated string')
    i++
    return { type: 'string', start, end: i, value: JSON.parse(raw.slice(start, i)) as string }
  }
  const val = (): JsonNode => {
    ws()
    const c = raw[i]
    if (c === '{') {
      const start = i
      i++
      const props: NonNullable<JsonNode['props']> = []
      ws()
      if (raw[i] === '}') {
        i++
        return { type: 'object', start, end: i, props }
      }
      for (;;) {
        ws()
        if (raw[i] !== '"') throw new Error('expected key')
        const keyStart = i
        const k = str()
        ws()
        if (raw[i] !== ':') throw new Error('expected colon')
        i++
        const v = val()
        props.push({ key: k.value as string, keyStart, value: v })
        ws()
        if (raw[i] === ',') {
          i++
          continue
        }
        if (raw[i] === '}') {
          i++
          return { type: 'object', start, end: i, props }
        }
        throw new Error('expected , or }')
      }
    }
    if (c === '[') {
      const start = i
      i++
      const items: JsonNode[] = []
      ws()
      if (raw[i] === ']') {
        i++
        return { type: 'array', start, end: i, items }
      }
      for (;;) {
        items.push(val())
        ws()
        if (raw[i] === ',') {
          i++
          continue
        }
        if (raw[i] === ']') {
          i++
          return { type: 'array', start, end: i, items }
        }
        throw new Error('expected , or ]')
      }
    }
    if (c === '"') return str()
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(raw.slice(i))
    if (!m) throw new Error('unexpected token')
    const start = i
    i += m[0].length
    const value = JSON.parse(m[0]) as unknown
    const type = value === null ? 'null' : typeof value === 'boolean' ? 'boolean' : 'number'
    return { type, start, end: i, value }
  }
  try {
    const root = val()
    ws()
    return i === raw.length ? root : null
  } catch {
    return null
  }
}

export function getNode(root: JsonNode, keys: readonly string[]): JsonNode | undefined {
  let node: JsonNode | undefined = root
  for (const k of keys) {
    if (node?.type !== 'object') return undefined
    node = node.props!.find((p) => p.key === k)?.value
  }
  return node
}

function lineIndentAt(raw: string, offset: number): string {
  const lineStart = raw.lastIndexOf('\n', offset - 1) + 1
  return /^[ \t]*/.exec(raw.slice(lineStart))![0]
}

function insertProperty(raw: string, obj: JsonNode, text: string): string {
  const props = obj.props!
  if (props.length === 0) return `${raw.slice(0, obj.start)}{ ${text} }${raw.slice(obj.end)}`
  const lastProp = props[props.length - 1]!
  const multiline = raw.slice(obj.start, props[0]!.keyStart).includes('\n')
  const insertAt = lastProp.value.end
  const glue = multiline ? `,\n${lineIndentAt(raw, lastProp.keyStart)}` : ', '
  return raw.slice(0, insertAt) + glue + text + raw.slice(insertAt)
}

function insertArrayItems(raw: string, arr: JsonNode, values: string[]): string {
  const items = arr.items!
  const rendered = values.map((v) => JSON.stringify(v))
  if (items.length === 0) return `${raw.slice(0, arr.start)}[${rendered.join(', ')}]${raw.slice(arr.end)}`
  const last = items[items.length - 1]!
  const multiline = raw.slice(arr.start, items[0]!.start).includes('\n')
  const glue = multiline ? `,\n${lineIndentAt(raw, last.start)}` : ', '
  return raw.slice(0, last.end) + rendered.map((r) => glue + r).join('') + raw.slice(last.end)
}

// ── Summary text ─────────────────────────────────────────────────────────

const oneLine = (t: string): string => t.replace(/\s*\r?\n\s*/g, ' ')

/** The line apply prints for each start-path edit it placed. */
export function startPathEditLine(edit: StartPathEdit): string {
  if (edit.kind === 'framework-hook') return `start path: ${edit.file}: created (${edit.where})`
  if (edit.kind === 'hook-insert') return `start path: ${edit.file}: NEAT's lines added as the ${edit.where}`
  return `start path: ${edit.file} ${edit.where}: \`${oneLine(edit.before)}\` -> \`${oneLine(edit.after)}\``
}

export interface ServiceStartPath extends StartPathPlan {
  serviceDir: string
  // #2373: no start carries the preload, so nothing was added; the packages the
  // NODE_OPTIONS fallback would need declared first.
  notAttached?: string[]
}

/**
 * The Node lines of the "next:" step: which starts carry the preload (start
 * those the usual way), and which are unplaced, with the reason and the
 * `.env.neat` fallback.
 */
export function startPathNextSteps(services: readonly ServiceStartPath[]): string[] {
  const out: string[] = []
  const placed = services.flatMap((s) => [...s.edits, ...s.carried].map((r) => `${r.file} ${r.where}`))
  const unplaced = services.filter((s) => !s.notAttached).flatMap((s) => s.unplaced)
  const notAttached = services.filter((s) => s.notAttached)
  if (placed.length > 0) {
    out.push('      Node: start your app the usual way; these start commands carry the preload:')
    for (const p of placed) out.push(`            ${p}`)
  }
  if (unplaced.length > 0) {
    out.push('      Node, unplaced (NEAT could not put the preload on these starts):')
    for (const u of unplaced) {
      out.push(`            ${u.file} ${u.where}: ${u.reason}`)
      // A multi-line command is lines to add (a Next.js hook's block): printed as they are, to copy.
      if (u.command.includes('\n')) for (const l of u.command.split('\n')) out.push(`              ${l}`)
    }
    out.push('            Only for those, load the service\'s .env.neat, which keeps NODE_OPTIONS when any of its')
    out.push('            starts is unplaced: `set -a; . ./.env.neat; set +a`, then that start command. In a')
    out.push(`            platform, set NODE_OPTIONS="--require ${NODE_PRELOAD}" (\`--import\` for ESM) on that process.`)
  }
  if (notAttached.length > 0) {
    out.push('      Node, not attached (no start carries the preload, so NEAT added no dependency and no .env.neat):')
    for (const s of notAttached) {
      out.push(`            ${s.serviceDir}`)
      for (const u of s.unplaced) {
        out.push(`              ${u.file} ${u.where}: ${u.reason}`)
        if (u.command.includes('\n')) for (const l of u.command.split('\n')) out.push(`                ${l}`)
      }
    }
    const pkgs = [...new Set(notAttached.flatMap((s) => s.notAttached ?? []))].sort()
    if (pkgs.length > 0) {
      out.push(`            To attach one by NODE_OPTIONS, add ${pkgs.join(', ')} to its package.json, install,`)
      out.push('            then re-run `neat init --apply` to write its .env.neat.')
    }
  }
  if (placed.length === 0 && unplaced.length === 0 && notAttached.length === 0) {
    out.push('      Node: in the service directory, `set -a; . ./.env.neat; set +a`, then your')
    out.push('            usual start command (or put its NODE_OPTIONS in your process manager).')
  }
  return out
}
