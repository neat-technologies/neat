import { AsyncLocalStorage } from 'node:async_hooks'
import type { GateProviderResult } from '../gate-providers.js'
import { readPlainFile, writeInCopy } from './context.js'
import type { Exec, SandboxLimits } from './docker.js'

// What a check's second way runs with (sandbox-qa.md section 11, neat#2485). The sandbox reads it where
// it builds an image and starts a container, so a check's own code is the same either way. With no
// store, nothing in the sandbox changes.

/** The run's empty database: what NEAT makes, and what the repo's settings are pointed at. */
export interface SettingsDatabase {
  user: string
  password: string
  /** The first is the one every part and every address without a plain name of its own gets. */
  databases: string[]
  /** What the repo's own compose file calls its Postgres. */
  aliases: string[]
}

export interface Settings {
  /** What every container and build step of the run is given. */
  env: Record<string, string>
  /** The `.env` written into the image's copy, when the repo has an example file. */
  file: string | null
  exampleFile: string | null
  /** The app's own secrets NEAT made up. */
  madeUp: string[]
  /** Placeholders with no value NEAT can give. */
  left: string[]
  database: SettingsDatabase | null
  /** Settings left out because their value leads to a database outside the run. */
  dropped: string[]
  /** The databases the settings name and NEAT doesn't provide. */
  otherDatabases: string[]
}

export type PreparedStep = 'migrations' | 'seed'

export type EmptyDatabase =
  | { ok: true; network: string; container: string; teardown(): Promise<void> }
  // `unfinished`: the database is fine, and Docker couldn't start this step or it was cut off.
  | { ok: false; why: 'database' | PreparedStep; unfinished?: PreparedStep; teardown(): Promise<void> }

export interface EmptyDatabaseOptions {
  exec: Exec
  dir: string
  settings: Settings & { database: SettingsDatabase }
  run: SettingsRun
  image: string
  limits: SandboxLimits
  /** The app's internal network. Without one the database gets its own. */
  network?: string
  /** The user the image's commands run as, when it would run them as root. */
  user?: string
  /** Register what this makes, so a stopped run removes it. */
  hold(kind: 'container' | 'network', name: string): void
}

/** One line an app printed: when Docker recorded it, in microseconds, and on which stream. */
export interface PrintedLine {
  text: string
  at: number
  stream: 'stdout' | 'stderr'
}

export interface SettingsRun {
  /** The settings one side runs with, or null for none. */
  forDir(dir: string): Settings | null
  /** Whose seed script both sides run. */
  baseDir: string
  /** Starts a side's empty database and runs the repo's migrations and seed on it (empty-database.ts). */
  database(o: EmptyDatabaseOptions): Promise<EmptyDatabase>
  /** Only head's side, with no comparison and no second run (tests, steps). */
  alone?: boolean
  /** The tests check: the checkout the scope is planned from, when it isn't the one being run. */
  scopeFrom?: string
  /**
   * What base did with what head failed, given the same. A check that fails says it, and a fail
   * without `passed` is never filed as one (second-way.ts).
   */
  onBase?: 'passed' | 'failed' | 'absent'
  /** The tests check: base's result with these settings, already known. */
  base?: GateProviderResult
  /** The commands that run of base's said weren't found, and the ones this run's did when it is alone. */
  baseNotFound?: string[]
  notFound?: string[]
  /** What ran before the tests or the app, and the side whose step failed. */
  ran: Set<PreparedStep>
  failed: Map<string, PreparedStep>
  /** The build script ran without the part that needs a database. */
  schemaLeftOut: boolean
  /** Every side whose app exited before it answered, with what it printed and its exit code. Never leaves the run. */
  exited: Map<string, { lines: PrintedLine[]; whole: boolean; code: number | null }>
  /** Every side whose app started from an image, and whether NEAT gave it another user than it asks for. Shared by a gate's runs. */
  otherUser: Map<string, boolean>
}

export const settingsRun = (o: Pick<SettingsRun, 'forDir' | 'baseDir' | 'database' | 'alone' | 'scopeFrom' | 'onBase' | 'base' | 'baseNotFound'> & Partial<Pick<SettingsRun, 'otherUser'>>): SettingsRun => ({ otherUser: new Map(), ...o, ran: new Set(), failed: new Map(), schemaLeftOut: false, exited: new Map() })

const store = new AsyncLocalStorage<SettingsRun>()
export const withSettingsRun = <T>(run: SettingsRun, work: () => Promise<T>): Promise<T> => store.run(run, work)
export const currentSettingsRun = (): SettingsRun | undefined => store.getStore()

/** The planned image with the settings as its environment, from the checkout's copy on: its build sees them, and its install. */
export function withSettingsEnv(dockerfile: string, env: Record<string, string>): string {
  const lines = Object.entries(env).map(([name, value]) => `ENV ${name}="${value.replace(/[\\"$]/g, '\\$&')}"`)
  return lines.length === 0 ? dockerfile : dockerfile.replace(/^COPY .*$/m, (copy) => [copy, ...lines].join('\n'))
}

const APP_PORT = /^(?:APP|SERVER|HTTP|API|WEB|BACKEND)_PORT$/
/** The setting that says which port the app listens on, or null when none does or they don't agree. */
export function portSetting(env: Record<string, string>): { name: string; port: number } | null {
  const found = Object.entries(env).filter(([name]) => APP_PORT.test(name))
  const [name, value = ''] = found[0] ?? []
  if (!name || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535 || found.some(([, v]) => v !== value)) return null
  return { name, port: Number(value) }
}

/** Write the settings' `.env` into the image's copy of the checkout, and keep the repo's `.dockerignore` from dropping it. */
export async function writeSettings(contextDir: string, settings: Settings): Promise<void> {
  if (settings.file === null) return
  await writeInCopy(contextDir, '.env', settings.file)
  const text = await readPlainFile(contextDir, '.dockerignore')
  if (text !== null) await writeInCopy(contextDir, '.dockerignore', `${text.replace(/\n*$/, '\n')}!.env\n`)
}

// A schema command of a tool NEAT runs itself, as one part of a build script.
const SCHEMA_PART = /^(?:npx |pnpm (?:exec |dlx )?|yarn |npm exec )?(?:prisma (?:db push|migrate deploy)|drizzle-kit (?:push|migrate))(?: --?[\w-]+(?:[= ][\w./-]+)?)*$/
/** A build script without its schema commands, or null when it has none NEAT can take out for certain. */
export function withoutSchemaCommands(script: string): string | null {
  // Only a plain `a && b && c`: anything else is the shell's to read.
  if (/[|;`\n(){}]|\$\(|(?<!&)&(?!&)/.test(script)) return null
  const parts = script.split('&&').map((p) => p.trim())
  const kept = parts.filter((p) => !SCHEMA_PART.test(p))
  return kept.length === parts.length ? null : kept.join(' && ') || 'true'
}

/** Take the schema commands out of the `build` script in the image's copy. Whether there were any. */
export async function leaveSchemaOut(contextDir: string): Promise<boolean> {
  const text = await readPlainFile(contextDir, 'package.json')
  let pkg: { scripts?: Record<string, unknown> } | null
  try {
    pkg = JSON.parse(text ?? 'null') as typeof pkg
  } catch {
    return false
  }
  const build = pkg?.scripts?.build
  const rest = typeof build === 'string' ? withoutSchemaCommands(build) : null
  if (rest === null) return false
  pkg!.scripts!.build = rest
  await writeInCopy(contextDir, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`)
  return true
}
