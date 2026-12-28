import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseYaml } from '../safe-parse.js'
import { findComposeFile, type ComposeService } from '../extract/shared.js'
import { isCommitted, isCommittedFile, readPlainFile } from './context.js'
import { withoutOutsideDatabases } from './outside-address.js'
import { QA_CONFIG_PATH, readQaConfig } from './qa-config.js'
import { isOfficialPostgres, SEEDED_DB } from './seeded-postgres.js'
import type { Settings, SettingsDatabase } from './settings-run.js'

// The settings a repo's committed example gives a run (sandbox-qa.md section 11, ADR-327, neat#2485).
// Read from the checkout and nowhere else: never a real `.env`, an untracked file or the host's
// environment. A value never leaves the run: only names and the example's path do.

type Values = Record<string, string>

const FILE_BYTES = 256 * 1024
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const own = (o: object, k: string): boolean => Object.hasOwn(o, k)

// `.env.example`, `.env.local.sample`, `env-example`, `env-example-relational`, `example.env`. One that ends in
// `local` is a person's own.
const EXAMPLE_NAME = /^(?:\.env(?:\.[\w-]+)*[.-](?:example|sample|template|dist)|\.?env[.-](?:example|sample|template|dist)(?:[.-](?!local$)\w+)*|(?:example|sample|template)\.env)$/i

async function readFileCapped(dir: string, rel: string): Promise<string | null> {
  const st = await fs.lstat(path.join(dir, rel)).catch(() => null)
  return st?.isFile() && st.size <= FILE_BYTES ? readPlainFile(dir, rel) : null
}

/** An env file's settings: `export`, quotes and trailing comments as dotenv reads them. */
export function parseEnvFile(text: string): Values {
  const out: Values = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    const rest = m[2]!
    const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(rest)
    out[m[1]!] = quoted ? quoted[2]! : rest.replace(/(^|\s)#.*$/, '').trim()
  }
  // `postgres://${DB_USER}@...`: a setting built from others in the same file.
  for (const name of Object.keys(out)) {
    for (let depth = 0; depth < 3 && out[name]!.includes('${'); depth++) out[name] = out[name]!.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, ref: string) => (own(out, ref) && ref !== name ? out[ref]! : all))
  }
  return out
}

// Values that say nothing about the setting they came from.
const PLAIN_VALUE = /^(?:true|false|yes|no|on|off|null|none|\d{1,2})$/i
// From this length a value is looked for inside longer words too.
const LONG_VALUE = 8

/** `text` with every value of the settings in it replaced by its setting's name. */
export function hideValues(settings: Settings): (text: string) => string {
  const names = new Map<string, string>()
  for (const [name, value] of Object.entries({ ...parseEnvFile(settings.file ?? ''), ...settings.env })) {
    const v = value.trim()
    if (v !== '' && !PLAIN_VALUE.test(v)) names.set(v, name)
  }
  if (names.size === 0) return (text) => text
  // The longest first, so a value that holds another is replaced whole.
  const values = [...names.keys()].sort((a, b) => b.length - a.length).map((v) => {
    const literal = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return v.length >= LONG_VALUE ? literal : `(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`
  })
  const any = new RegExp(values.join('|'), 'gu')
  return (text) => text.replace(any, (v) => `(${names.get(v)!})`)
}

/** A value that stands for one somebody has to fill in. */
export function isPlaceholder(value: string): boolean {
  return value.trim() === '' || /\*{3}/.test(value) || /^\*+$/.test(value) || /<[A-Za-z][^<>]*>/.test(value) || /\[[A-Z][A-Z0-9 _-]*\]/.test(value) || /(?<![A-Za-z])your[-_]/i.test(value)
}

const SECRET_WORDS = new Set('APP AUTH NEXTAUTH BETTER NEXT DJANGO FLASK SESSION COOKIE JWT ACCESS REFRESH CSRF ENCRYPTION SIGNING HASH PASSWORD TOKEN SECRET KEY SALT BASE'.split(' '))
/** Whether a name is the app's own secret, which has no owner outside the app. */
export function isOwnSecret(name: string): boolean {
  const words = name.toUpperCase().split('_').filter(Boolean)
  // `SECRET_ACCESS_KEY` and the like are a cloud account's.
  if (/(?:^|_)ACCESS_KEY(?:_|$)/i.test(name)) return false
  return words.every((w) => SECRET_WORDS.has(w)) && words.some((w) => w === 'SECRET' || w === 'KEY' || w === 'SALT')
}
/** The same for a name on both sides and in every run. */
export const madeUpSecret = (name: string): string => createHash('sha256').update(`neat example setting ${name}`).digest('hex')

const POSTGRES_ADDRESS = /^(postgres(?:ql)?(?:\+[a-z0-9]+)?):\/\/(.*)$/i
const OTHER_ADDRESS: ReadonlyArray<[RegExp, string]> = [
  [/^mongodb(?:\+srv)?:\/\//i, 'MongoDB'],
  [/^(?:mysql|mariadb)(?:\+[a-z0-9]+)?:\/\//i, 'MySQL'],
  [/^rediss?:\/\//i, 'Redis'],
]
const ADDRESS_NAME = /^(?:[A-Z0-9]+_)*(?:DATABASE|DB|POSTGRES|POSTGRESQL|PG)(?:_[A-Z]+)*_(?:URL|URI|DSN)$|^(?:DIRECT|SHADOW)_URL$/
const PART = /^(POSTGRES|POSTGRESQL|DATABASE|DB)_(HOST|HOSTNAME|SERVER|PORT|USER|USERNAME|PASSWORD|PASS|NAME|DB|DATABASE)$|^(PG)(HOST|PORT|USER|PASSWORD|DATABASE)$/
const KIND = /^(?:DATABASE|DB)_(?:TYPE|CONNECTION|DIALECT|ENGINE|CLIENT|DRIVER)$/
const PLAIN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
const PLAIN_PASSWORD = /^[A-Za-z0-9_]{1,64}$/

interface Address {
  scheme: string
  user?: string
  password?: string
  database?: string
  schema?: string
}
function readAddress(value: string): Address | null {
  const m = POSTGRES_ADDRESS.exec(value.trim())
  if (!m) return null
  const rest = m[2]!
  const [before, query = ''] = rest.split(/\?(.*)/s)
  const at = before!.lastIndexOf('@')
  const [user, ...password] = at < 0 ? [''] : before!.slice(0, at).split(':')
  const database = before!.slice(at + 1).split('/')[1] ?? ''
  const schema = /(?:^|&)schema=([A-Za-z_][A-Za-z0-9_]*)(?:&|$)/.exec(query)?.[1]
  return {
    scheme: m[1]!,
    ...(PLAIN.test(user!) ? { user } : {}),
    ...(PLAIN_PASSWORD.test(password.join(':')) ? { password: password.join(':') } : {}),
    ...(PLAIN.test(database) && !/^template[01]$/.test(database) ? { database } : {}),
    ...(schema ? { schema } : {}),
  }
}

type Part = 'host' | 'port' | 'user' | 'password' | 'database'
function partOf(name: string): { prefix: string; part: Part } | null {
  const m = PART.exec(name)
  if (!m) return null
  const word = (m[2] ?? m[4])!
  const part: Part = /^(?:HOST|HOSTNAME|SERVER)$/.test(word) ? 'host' : word === 'PORT' ? 'port' : /^USER/.test(word) ? 'user' : /^PASS/.test(word) ? 'password' : 'database'
  return { prefix: (m[1] ?? m[3])!, part }
}

/** Point every Postgres setting in `values` at the run's database. Null when none names one and the repo doesn't either. */
function useDatabase(values: Values, repo: { postgres: boolean; aliases: string[] }): SettingsDatabase | null {
  const names = Object.keys(values)
  const kind = names.filter((n) => KIND.test(n)).map((n) => values[n]!.toLowerCase()).find((v) => v !== '')
  const generic = kind === undefined ? repo.postgres || names.some((n) => readAddress(values[n]!) !== null) : /postg|^pg$/.test(kind)
  const addresses = new Map<string, Address>()
  for (const name of names) {
    const read = readAddress(values[name]!)
    if (read) addresses.set(name, read)
    // Blank, or text that is no address at all.
    else if (generic && ADDRESS_NAME.test(name) && isPlaceholder(values[name]!) && !values[name]!.includes('://')) addresses.set(name, { scheme: 'postgresql' })
  }
  const parts = names.flatMap((name) => {
    const p = partOf(name)
    return p && (/^P/.test(p.prefix) || generic) ? [{ name, part: p.part }] : []
  })
  if (addresses.size === 0 && parts.length === 0 && !repo.postgres) return null

  const written = (part: 'user' | 'password' | 'database'): string | undefined => {
    const plain = part === 'password' ? PLAIN_PASSWORD : PLAIN
    return [...addresses.values()].map((a) => a[part]).find((v) => v !== undefined) ?? parts.filter((p) => p.part === part).map((p) => values[p.name]!).find((v) => plain.test(v))
  }
  const user = written('user') ?? SEEDED_DB.user
  const password = written('password') ?? SEEDED_DB.password
  const database = written('database') ?? SEEDED_DB.database
  for (const [name, a] of addresses) values[name] = `${a.scheme}://${user}:${password}@localhost:5432/${a.database ?? database}${a.schema ? `?schema=${a.schema}` : ''}`
  const given: Record<Part, string> = { host: 'localhost', port: '5432', user, password, database }
  for (const p of parts) values[p.name] = given[p.part]
  return { user, password, databases: [...new Set([database, ...[...addresses.values()].map((a) => a.database ?? database)])], aliases: repo.aliases }
}

/** The compose file's services with every `${NAME:-default}` replaced by the example's value or the default. */
async function readCompose(dir: string): Promise<Record<string, ComposeService>> {
  const file = await findComposeFile(dir)
  const text = file && (await isCommitted(dir, path.basename(file))) ? await readFileCapped(dir, path.basename(file)) : null
  if (text === null) return {}
  try {
    const read = parseYaml(text) as { services?: unknown } | null
    return read?.services && typeof read.services === 'object' ? (read.services as Record<string, ComposeService>) : {}
  } catch {
    return {}
  }
}

/** The literal environment of the app's own service: the one built from `dir`, else the only one built at all. */
function composeEnv(services: Record<string, ComposeService>, dir: string, example: Values): Values {
  const built = Object.values(services).filter((s) => s && typeof s === 'object' && s.build !== undefined)
  const context = (s: ComposeService): string => (typeof s.build === 'string' ? s.build : (s.build?.context ?? '.'))
  const app = built.find((s) => typeof context(s) === 'string' && path.resolve(dir, context(s)) === path.resolve(dir)) ?? (built.length === 1 ? built[0] : undefined)
  const given = app?.environment
  if (!given || typeof given !== 'object') return {}
  const pairs: Array<[string, unknown]> = Array.isArray(given)
    ? given.map((line) => [String(line).split('=')[0]!, String(line).includes('=') ? String(line).slice(String(line).indexOf('=') + 1) : null])
    : Object.entries(given)
  const out: Values = {}
  for (const [name, value] of pairs) {
    if (!NAME.test(name) || value === null || value === undefined || typeof value === 'object') continue
    const text = String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^{}]*))?\}/g, (all, ref: string, fallback?: string) => (own(example, ref) ? example[ref]! : (fallback ?? all)))
    if (!/\$\{|\$[A-Za-z_]/.test(text)) out[name] = text
  }
  return out
}

async function repoDatabase(dir: string, services: Record<string, ComposeService>): Promise<{ postgres: boolean; aliases: string[]; other: string[] }> {
  const image = (s: ComposeService): string => (s && typeof s === 'object' && typeof s.image === 'string' ? s.image : '')
  const aliases = Object.keys(services).filter((n) => isOfficialPostgres(image(services[n]!)) && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(n))
  const prisma = [await readFileCapped(dir, 'prisma/schema.prisma'), await readFileCapped(dir, 'schema.prisma')].find((t) => t !== null) ?? ''
  const provider = /datasource\s+\w+\s*\{[^}]*?\bprovider\s*=\s*"(\w+)"/s.exec(prisma)?.[1]
  let drizzle = ''
  for (const ext of ['ts', 'mts', 'js', 'mjs', 'cjs']) drizzle += (await readFileCapped(dir, `drizzle.config.${ext}`)) ?? ''
  const postgres = aliases.length > 0 || provider === 'postgresql' || /dialect:\s*['"]postgresql['"]|driver:\s*['"]pg['"]/.test(drizzle)
  return { postgres, aliases, other: provider === 'mysql' ? ['MySQL'] : provider === 'mongodb' ? ['MongoDB'] : [] }
}

// Set by NEAT, or read by a runtime or a package manager before any of the repo's code is. The repo's
// own code still finds them in the file.
const FILE_ONLY = /^(?:NODE_ENV|PORT|CI|PATH|HOME|USER|SHELL|PWD|HOSTNAME|COLUMNS|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|LD_.*|DYLD_.*|PYTHON.*|PIP_.*|UV_.*|npm_.*|NPM_.*|YARN_.*|PNPM_.*|COREPACK_.*|GIT_.*|DOCKER_.*|COMPOSE_.*|(?:HTTPS?|ALL|NO)_PROXY)$/i

function envFile(values: Values): string {
  const lines: string[] = []
  for (const [name, value] of Object.entries(values)) {
    if (/[\r\n]/.test(value)) continue
    if (/^[A-Za-z0-9_@%+=:,./?&~-]*$/.test(value)) lines.push(`${name}=${value}`)
    else if (!value.includes("'")) lines.push(`${name}='${value}'`)
    else if (!/["\\]/.test(value)) lines.push(`${name}="${value}"`)
  }
  return `${lines.join('\n')}\n`
}

interface Sources {
  qa: Values
  compose: Values
  example: Values
  exampleFile: string | null
  repo: { postgres: boolean; aliases: string[]; other: string[] }
}

function resolve(from: Sources): Settings {
  const given: Values = { ...from.example, ...from.compose, ...from.qa }
  const database = useDatabase(given, from.repo)
  const { values, dropped } = withoutOutsideDatabases(given)
  const madeUp: string[] = []
  const left: string[] = []
  for (const name of Object.keys(values)) {
    if (!isPlaceholder(values[name]!)) continue
    if (isOwnSecret(name)) {
      values[name] = madeUpSecret(name)
      madeUp.push(name)
    } else left.push(name)
  }
  const env: Values = {}
  for (const [name, value] of Object.entries(values)) {
    if (FILE_ONLY.test(name) || /[\r\n\0]/.test(value)) continue
    // An app bound to its container's own loopback answers nothing that calls it.
    env[name] = name === 'HOST' && /^(?:localhost|127\.0\.0\.1|::1)$/.test(value) ? '0.0.0.0' : value
  }
  const others = new Set(database ? [] : from.repo.other)
  for (const value of Object.values(given)) for (const [re, kind] of OTHER_ADDRESS) if (re.test(value)) others.add(kind)
  return { env, file: from.exampleFile ? envFile(values) : null, exampleFile: from.exampleFile, madeUp, left, dropped, database, otherDatabases: [...others] }
}

async function readExample(dir: string, same?: string | null): Promise<{ file: string | null; values: Values }> {
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => EXAMPLE_NAME.test(n)).sort()
  const read: Array<{ file: string; values: Values }> = []
  for (const file of names) {
    const text = (await isCommitted(dir, file)) ? await readFileCapped(dir, file) : null
    if (text !== null) read.push({ file, values: parseEnvFile(text) })
  }
  const postgres = (r: { values: Values }): boolean => useDatabase({ ...r.values }, { postgres: false, aliases: [] }) !== null
  return read.find((r) => r.file === same) ?? read.find(postgres) ?? read[0] ?? { file: null, values: {} }
}

async function readSources(dir: string): Promise<Sources> {
  const example = await readExample(dir)
  const services = await readCompose(dir)
  const qa = (await isCommittedFile(dir, QA_CONFIG_PATH)) ? await readQaConfig(dir) : ({ ok: false } as const)
  return { qa: qa.ok ? (qa.config.app?.env ?? {}) : {}, compose: composeEnv(services, dir, example.values), example: example.values, exampleFile: example.file, repo: await repoDatabase(dir, services) }
}

/** What base's committed files give both sides, or null when they give nothing. */
export async function readSettings(baseDir: string): Promise<Settings | null> {
  const settings = resolve(await readSources(baseDir))
  return Object.keys(settings.env).length === 0 && settings.database === null ? null : settings
}

export interface AddedSettings {
  settings: Settings
  /** The names the change adds to its example file. */
  added: string[]
  /** Those of them NEAT has no value for: keys to an outside service. */
  noValue: string[]
}

/**
 * Head's settings when the change adds names to its example file, else null. `onSettings` is whether
 * base worked with its own settings: head then gets those as well, and otherwise only what it adds.
 */
export async function readAddedSettings(baseDir: string, headDir: string, onSettings: boolean): Promise<AddedSettings | null> {
  const base = await readSources(baseDir)
  const head = await readExample(headDir, base.exampleFile)
  const added = Object.keys(head.values).filter((n) => !own(base.example, n) && !own(base.qa, n) && !own(base.compose, n))
  if (added.length === 0) return null
  const names = Object.fromEntries(added.map((n) => [n, head.values[n]!]))
  const repo = await repoDatabase(headDir, await readCompose(headDir))
  const settings = onSettings
    ? resolve({ ...base, example: { ...base.example, ...names }, exampleFile: head.file })
    : resolve({ qa: {}, compose: {}, example: names, exampleFile: head.file, repo: { ...repo, postgres: repo.postgres && added.some((n) => ADDRESS_NAME.test(n) || partOf(n) !== null) } })
  return { settings, added, noValue: added.filter((n) => settings.left.includes(n)) }
}
