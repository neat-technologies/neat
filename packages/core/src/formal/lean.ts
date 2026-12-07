import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { LEAN_SOURCES } from './lean-sources.generated.js'

// NEAT installs and runs Lean itself (ADR-281). elan, Lean's toolchain manager, is
// downloaded once into NEAT_HOME at a pinned version and checked against its
// published sha256, then installs the pinned Lean toolchain beside it. The proof
// library NEAT ships (packages/core/lean) is written next to it and built once per
// version of its sources. Nothing touches the user's own elan or PATH.

const run = promisify(execFile)

export const ELAN_VERSION = 'v4.4.0'
export const LEAN_TOOLCHAIN = 'leanprover/lean4:v4.35.0'

/** sha256 of each elan release archive, from the release's published digests. */
const ELAN_ASSETS: Record<string, { file: string; sha256: string }> = {
  'darwin-arm64': { file: 'elan-aarch64-apple-darwin.tar.gz', sha256: '27af24edeace839730e8c9119783f12d5f694327d4771605021ca09db1ab0a87' },
  'darwin-x64': { file: 'elan-x86_64-apple-darwin.tar.gz', sha256: 'a5123096d662216ceaf69d68d6bbabb118c024d20d270bf0d639a830dd4ff97e' },
  'linux-arm64': { file: 'elan-aarch64-unknown-linux-gnu.tar.gz', sha256: '45cde3006f82f98804c94cf2ca4949d117060a5f3cc8afa62f523759947ee21f' },
  'linux-x64': { file: 'elan-x86_64-unknown-linux-gnu.tar.gz', sha256: '0e8250aa2be86c7af929ade68db617af9edc8b9ccf6eaf5ece228250d0d032e2' },
  'win32-x64': { file: 'elan-x86_64-pc-windows-msvc.zip', sha256: '63f50605424284927799702347e2bdbd99d017b9d80ae083c65ee2189c4caf75' },
}

// elan, lake and elan-init are .exe files on Windows, and execFile needs the full name.
const EXE = process.platform === 'win32' ? '.exe' : ''

/** One of elan's binaries under an ELAN_HOME. */
function elanBin(elanHome: string, name: 'elan' | 'lake'): string {
  return path.join(elanHome, 'bin', `${name}${EXE}`)
}

// Windows ships bsdtar as System32/tar.exe, which reads the zip elan publishes for it.
// It's named in full so a GNU tar earlier on PATH (Git Bash's) isn't picked up instead.
function tarCommand(): string {
  if (process.platform !== 'win32') return 'tar'
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
}

/** The only axioms a proof NEAT accepts may rest on: Lean's standard three. */
export const STANDARD_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound'])

export function neatHome(): string {
  const override = process.env.NEAT_HOME
  if (override && override.length > 0) return path.resolve(override)
  return path.join(os.homedir(), '.neat')
}

export interface LeanEnv {
  /** ELAN_HOME holding the pinned toolchain. */
  elanHome: string
  /** The built proof library. */
  projectDir: string
}

export class LeanUnavailableError extends Error {}

function sourcesHash(): string {
  const h = createHash('sha256')
  for (const [file, text] of Object.entries(LEAN_SOURCES).sort(([a], [b]) => a.localeCompare(b))) {
    h.update(file).update('\0').update(text).update('\0')
  }
  return h.digest('hex').slice(0, 16)
}

function leanPathEnv(elanHome: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ELAN_HOME: elanHome,
    PATH: `${path.join(elanHome, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
  }
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false)
}

async function installElan(elanHome: string): Promise<void> {
  const asset = ELAN_ASSETS[`${process.platform}-${process.arch}`]
  if (!asset) throw new LeanUnavailableError(`no pinned elan build for ${process.platform}-${process.arch}`)
  const url = `https://github.com/leanprover/elan/releases/download/${ELAN_VERSION}/${asset.file}`
  // No response at all (offline, DNS) names itself too, apart from a bad status.
  const res = await fetch(url).catch(() => {
    throw new LeanUnavailableError('elan download failed (no response; offline?)')
  })
  if (!res.ok) throw new LeanUnavailableError(`elan download failed (${res.status})`)
  const bytes = Buffer.from(await res.arrayBuffer())
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== asset.sha256) throw new LeanUnavailableError('elan download did not match its pinned sha256')
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-elan-'))
  try {
    const archive = path.join(scratch, asset.file)
    await fs.writeFile(archive, bytes)
    await run(tarCommand(), ['-xf', archive, '-C', scratch])
    await run(path.join(scratch, `elan-init${EXE}`), ['-y', '--no-modify-path', '--default-toolchain', 'none'], {
      env: { ...process.env, ELAN_HOME: elanHome },
    })
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
}

let ready: Promise<LeanEnv> | undefined
// A failure is remembered for the rest of the process, so one gate run tries the
// install once and prints its notice once, however many proofs it asks for.
let failed: LeanUnavailableError | undefined

/** Forget a remembered failure, so the next ensureLean tries again. For tests. */
export function forgetLeanFailure(): void {
  failed = undefined
}

// An unexpected error can carry a local path or a tool's output, and a reason ends up
// in a gate verdict posted on public pull requests. So the full message goes to stderr
// once, and the reason says only what failed.
function unexpectedFailure(err: unknown): LeanUnavailableError {
  process.stderr.write(`neat: Lean could not be prepared: ${String((err as Error)?.message ?? err)}\n`)
  return new LeanUnavailableError('Lean could not be installed or built (the error is on stderr)')
}

/**
 * Make sure the pinned Lean and the proof library are installed and built under
 * NEAT_HOME, installing on first use. A machine-wide `NEAT_LEAN_ELAN_HOME` that
 * already holds the pinned toolchain (CI's cache) is used instead of downloading.
 * Throws LeanUnavailableError when Lean can't be made ready; callers report that as
 * unproven, which fails closed.
 */
export function ensureLean(): Promise<LeanEnv> {
  if (failed) return Promise.reject(failed)
  ready ??= prepare().catch((err) => {
    ready = undefined
    failed = err instanceof LeanUnavailableError ? err : unexpectedFailure(err)
    throw failed
  })
  return ready
}

const TOOLCHAIN_INSTALL_TIMEOUT_MS = 60 * 60_000

/** Measured for v4.35.0 (ADR-281): the archive is about 550 MB and unpacks to 2.8 GB. */
export const LEAN_INSTALL_NOTICE = (dir: string) =>
  `neat: installing Lean for proofs into ${dir} (about 550 MB to download, 2.8 GB on disk, once)\n`

async function prepare(): Promise<LeanEnv> {
  const root = path.join(neatHome(), 'lean')
  const elanHome = process.env.NEAT_LEAN_ELAN_HOME ? path.resolve(process.env.NEAT_LEAN_ELAN_HOME) : path.join(root, 'elan')
  const env = leanPathEnv(elanHome)
  let announced = false
  const announce = () => {
    if (!announced) process.stderr.write(LEAN_INSTALL_NOTICE(root))
    announced = true
  }
  if (!(await exists(elanBin(elanHome, 'elan')))) {
    announce()
    await fs.mkdir(root, { recursive: true })
    await installElan(elanHome)
  }
  const toolchains = await run(elanBin(elanHome, 'elan'), ['toolchain', 'list'], { env })
  if (!toolchains.stdout.includes(LEAN_TOOLCHAIN.replace(/^leanprover\/lean4:/, ''))) {
    announce()
    // The toolchain is a 550 MB download that unpacks to 2.8 GB in about 10,000 files, so
    // the limit leaves room for a slow link and a slow disk. On a Windows machine with a
    // virus scanner and a slow link it took 36 minutes, where ten would have killed it.
    await run(elanBin(elanHome, 'elan'), ['toolchain', 'install', LEAN_TOOLCHAIN], { env, timeout: TOOLCHAIN_INSTALL_TIMEOUT_MS }).catch((err) => {
      // elan's output names the URL and local paths, so it goes to stderr only.
      process.stderr.write(`neat: Lean could not be prepared: ${String((err as Error)?.message ?? err)}\n`)
      throw new LeanUnavailableError(`elan could not install ${LEAN_TOOLCHAIN} (the error is on stderr)`)
    })
  }

  const projectDir = path.join(root, 'proofs', sourcesHash())
  const built = path.join(projectDir, '.neat-built')
  if (!(await exists(built))) {
    for (const [file, text] of Object.entries(LEAN_SOURCES)) {
      const target = path.join(projectDir, file)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, text)
    }
    await run(elanBin(elanHome, 'lake'), ['build'], { cwd: projectDir, env, timeout: 600_000 })
    await fs.writeFile(built, new Date().toISOString())
  }
  return { elanHome, projectDir }
}

export interface LeanCheck {
  /** Lean accepted the file and every checked theorem rests on standard axioms only. */
  ok: boolean
  /** Lean's own output: errors, `#eval` results, `#print axioms` lines. */
  output: string
  /** A theorem rested on a non-standard axiom (sorry, native_decide, a declared axiom). */
  nonStandardAxioms: string[]
  timedOut: boolean
}

/** Check one generated Lean file against the built library. */
export async function checkLean(env: LeanEnv, source: string, timeoutMs = 120_000): Promise<LeanCheck> {
  const dir = path.join(env.projectDir, '.neat-instances')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `i${randomBytes(8).toString('hex')}.lean`)
  await fs.writeFile(file, source)
  try {
    const { stdout, stderr } = await run(elanBin(env.elanHome, 'lake'), ['env', 'lean', file], {
      cwd: env.projectDir,
      env: leanPathEnv(env.elanHome),
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    })
    const output = `${stdout}${stderr}`
    const nonStandardAxioms = axiomsIn(output).filter((a) => !STANDARD_AXIOMS.has(a))
    return { ok: nonStandardAxioms.length === 0 && !/:\d+:\d+: error/.test(output), output, nonStandardAxioms, timedOut: false }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; killed?: boolean; signal?: string }
    const output = `${e.stdout ?? ''}${e.stderr ?? ''}`
    return { ok: false, output, nonStandardAxioms: axiomsIn(output).filter((a) => !STANDARD_AXIOMS.has(a)), timedOut: Boolean(e.killed || e.signal === 'SIGTERM') }
  } finally {
    await fs.rm(file, { force: true })
  }
}

/** Every axiom named on a `#print axioms` line, plus `sorryAx` when Lean warned about a sorry. */
export function axiomsIn(output: string): string[] {
  const out: string[] = []
  for (const m of output.matchAll(/depends on axioms: \[([^\]]*)\]/g)) {
    for (const a of m[1]!.split(',')) if (a.trim()) out.push(a.trim())
  }
  if (/declaration uses 'sorry'/.test(output)) out.push('sorryAx')
  return out
}
