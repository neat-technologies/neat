import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { bootCompose } from './compose-boot.js'
import { planComposeBoot } from './compose-plan.js'
import { createInternalNetwork, removeNetwork, runInSandbox } from './docker.js'
import { POSTGRES_IMAGE, POSTGRES_PORT, POSTGRES_SERVICE } from './seeded-postgres.js'
import type { EmptyDatabase, EmptyDatabaseOptions, PreparedStep } from './settings-run.js'
import { packageManagerOf } from './test-scope.js'

// A side's empty database, and the repo's own migrations and seed on it (sandbox-qa.md section 11,
// neat#2485). What they print is never kept: a migration's error can quote the repo.

const readText = (file: string): Promise<string | null> => fs.readFile(file, 'utf8').catch(() => null)

async function scriptsOf(dir: string): Promise<{ scripts: Record<string, unknown>; prismaSeed: boolean }> {
  try {
    const pkg = JSON.parse((await readText(path.join(dir, 'package.json'))) ?? '{}') as { scripts?: Record<string, unknown>; prisma?: { seed?: unknown } } | null
    return { scripts: pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}, prismaSeed: typeof pkg?.prisma?.seed === 'string' }
  } catch {
    return { scripts: {}, prismaSeed: false }
  }
}

const firstScript = (scripts: Record<string, unknown>, names: readonly string[], fits: (text: string) => boolean = () => true): string | undefined =>
  names.find((n) => Object.hasOwn(scripts, n) && typeof scripts[n] === 'string' && fits(scripts[n] as string))

const hasEntry = (dir: string, fits: (name: string) => boolean): Promise<boolean> => fs.readdir(dir).then((names) => names.some(fits), () => false)

const BIN = 'node_modules/.bin'

/** The repo's own migrations or schema push, as one command, or null when it has none NEAT knows. */
export async function planMigrations(dir: string): Promise<string[] | null> {
  const { scripts } = await scriptsOf(dir)
  // `prisma migrate dev` asks questions and makes migrations: the tool's own deploy, below, instead.
  const script = firstScript(scripts, ['db:migrate', 'migrate', 'migrate:deploy', 'migration:run', 'migrations:run'], (s) => !/\bprisma migrate (?:dev|reset)\b/.test(s))
  if (script) return [await packageManagerOf(dir), 'run', script]
  for (const at of ['prisma/schema.prisma', 'schema.prisma']) {
    if ((await readText(path.join(dir, at))) === null) continue
    const migrations = await hasEntry(path.join(dir, path.dirname(at), 'migrations'), (n) => n !== 'migration_lock.toml')
    return [`${BIN}/prisma`, ...(migrations ? ['migrate', 'deploy'] : ['db', 'push'])]
  }
  for (const ext of ['ts', 'mts', 'js', 'mjs', 'cjs']) {
    const config = await readText(path.join(dir, `drizzle.config.${ext}`))
    if (config === null) continue
    const out = /\bout:\s*['"]([\w./-]+)['"]/.exec(config)?.[1] ?? 'drizzle'
    const folder = path.resolve(dir, out)
    const migrations = folder.startsWith(path.resolve(dir) + path.sep) && (await hasEntry(folder, (n) => n === 'meta' || n.endsWith('.sql')))
    return [`${BIN}/drizzle-kit`, ...(migrations ? ['migrate'] : ['push', '--force'])]
  }
  if ((await readText(path.join(dir, 'alembic.ini'))) !== null) return ['python', '-m', 'alembic', 'upgrade', 'head']
  if ((await readText(path.join(dir, 'manage.py')))?.includes('django')) return ['python', 'manage.py', 'migrate', '--noinput']
  return null
}

/** The repo's own seed, read from base for both sides. */
export async function planSeed(baseDir: string): Promise<string[] | null> {
  const { scripts, prismaSeed } = await scriptsOf(baseDir)
  const script = firstScript(scripts, ['db:seed', 'seed', 'seed:run'])
  if (script) return [await packageManagerOf(baseDir), 'run', script]
  return prismaSeed ? [`${BIN}/prisma`, 'db', 'seed'] : null
}

/**
 * A new, empty Postgres for one run of one side, with the repo's migrations and seed on it. Everything
 * that uses it joins its network namespace, so `localhost:5432` is this database (section 11).
 */
export async function emptyDatabase(o: EmptyDatabaseOptions): Promise<EmptyDatabase> {
  const { exec } = o
  const db = o.settings.database
  const plan = planComposeBoot({
    services: { [POSTGRES_SERVICE]: { image: POSTGRES_IMAGE, environment: { POSTGRES_USER: db.user, POSTGRES_PASSWORD: db.password, POSTGRES_DB: db.databases[0]! }, expose: [String(POSTGRES_PORT)] } },
  })
  if (!plan.ok) return { ok: false, why: 'database', teardown: async () => undefined }
  const services = plan.services.map((s) => ({ ...s, aliases: [...new Set([...s.aliases, ...db.aliases])] }))
  const own = o.network ? null : `neat-sandbox-db-${randomBytes(6).toString('hex')}`
  if (own) {
    o.hold('network', own)
    if (!(await createInternalNetwork(exec, own))) return { ok: false, why: 'database', teardown: async () => undefined }
  }
  const boot = await bootCompose({ exec, checkout: o.dir, services, network: o.network ?? own! })
  const teardown = async (): Promise<void> => {
    await boot.teardown()
    if (own) await removeNetwork(exec, own)
  }
  const failed = async (why: 'database' | PreparedStep): Promise<EmptyDatabase> => {
    await teardown()
    return { ok: false, why, teardown: async () => undefined }
  }
  const started = boot.services[0]
  if (started?.container) o.hold('container', started.container)
  if (!started || started.state !== 'ready') return failed('database')
  for (const name of db.databases.slice(1)) {
    const made = await exec('docker', ['exec', started.container, 'createdb', '-U', db.user, name], { timeoutMs: 30_000 })
    if (made.code !== 0) return failed('database')
  }
  const network = `container:${started.container}`
  const steps: Array<[PreparedStep, string[] | null]> = [['migrations', await planMigrations(o.dir)], ['seed', await planSeed(o.run.baseDir)]]
  for (const [step, command] of steps) {
    if (!command) continue
    const name = `neat-sandbox-${step}-${randomBytes(6).toString('hex')}`
    o.hold('container', name)
    const r = await runInSandbox(exec, { image: o.image, name, command, network, limits: o.limits, env: o.settings.env, ...(o.user ? { user: o.user } : {}) })
    if (r.code !== 0 || r.timedOut) {
      o.run.failed.set(o.dir, step)
      return failed(step)
    }
    o.run.ran.add(step)
  }
  return { ok: true, network, container: started.container, teardown }
}
