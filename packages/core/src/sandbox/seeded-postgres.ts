import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ComposeService } from '../extract/shared.js'
import { bootCompose, type ComposeBoot } from './compose-boot.js'
import { planComposeBoot, type PlannedService } from './compose-plan.js'
import type { Exec } from './docker.js'
import { gitRootOf } from '../formal/gate-providers.js'
import { readReconSuite } from './recon-suite.js'

// The seeded Postgres of a Recon run (sandbox-qa.md section 10, ADR-313 R4, neat#2165). When
// base's `.neat/recon.yml` says `testData.database: seeded`, a case runs against a real Postgres
// container: NEAT's own image, pinned by digest, booted through bootCompose as a section 7
// service under the alias `postgres`, on the run's internal network only, and filled from the
// repo's seed file through psql on stdin before any case runs. Nothing is mounted, nothing is
// published, psql's output is discarded, and the container goes with the run.

/** NEAT's Postgres image, pinned by digest (postgres 17.12 on Alpine, the multi-arch index). */
export const POSTGRES_IMAGE = 'postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67'
/** The service name and alias the run's database answers under. */
export const POSTGRES_SERVICE = 'postgres'
export const POSTGRES_PORT = 5432
/**
 * The run database's fixed connection. It is reachable only on the run's internal network and
 * holds only the repo's seed, so a password guards nothing, and a fixed one lets a repo's literal
 * config (`app.env`, a compose `environment`) name it.
 */
export const SEEDED_DB = Object.freeze({ user: 'neat', password: 'neat', database: 'neat' })
/** The largest seed file NEAT loads. */
export const SEED_MAX_BYTES = 1_000_000

/** A database a seed goes into: the container's local superuser and database. */
export interface SeedTarget {
  user: string
  database: string
}

/** What base's suite asks for: no database, or a seeded one with its SQL (empty when it names no seed). */
export type SeededDatabase =
  | { ok: true; seed: { sql: string; file?: string } | null }
  | { ok: false; detail: string }

/**
 * Read the seeded database base's suite asks for (sandbox-qa.md section 10). Base only, so a change
 * can't rewrite the data it is tested against. `seed: null` when base asks for no seeded database.
 * The file must be a regular file inside the base checkout (a symbolic link is refused) and at most
 * `SEED_MAX_BYTES`. A detail names the path, never the file's contents.
 */
export async function readSeededDatabase(baseDir: string): Promise<SeededDatabase> {
  const suite = await readReconSuite(baseDir)
  // A malformed suite loosens nothing: there is no seeded database to give, and the suite's own
  // conditions already report the file (recon-suite.md section 7).
  if (!suite.ok || suite.suite.testData?.database !== 'seeded') return { ok: true, seed: null }
  const file = suite.suite.testData.seed
  if (file === undefined) return { ok: true, seed: { sql: '' } }
  const found = await fileInCheckout(baseDir, file, 'seed file')
  if (!found.ok) return found
  if (found.size > SEED_MAX_BYTES) return { ok: false, detail: `the seed file ${file} is over ${SEED_MAX_BYTES} bytes` }
  const sql = await fs.readFile(found.real, 'utf8').catch(() => null)
  if (sql === null) return { ok: false, detail: `the seed file ${file} could not be read` }
  return { ok: true, seed: { sql, file } }
}

/**
 * A file base's suite names, as a regular file inside the checkout: a missing one, a symbolic link
 * and one a linked directory leads out to are refused. `what` names it in the detail.
 */
export async function fileInCheckout(baseDir: string, file: string, what: string): Promise<{ ok: true; real: string; size: number } | { ok: false; detail: string }> {
  // Relative to the repository root, where the suite file itself is read from.
  const top = await gitRootOf(baseDir)
  const root = await fs.realpath(top).catch(() => path.resolve(top))
  const abs = path.resolve(root, file)
  if (!abs.startsWith(root + path.sep)) return { ok: false, detail: `the ${what} ${file} is outside the checkout` }
  const st = await fs.lstat(abs).catch(() => null)
  if (!st) return { ok: false, detail: `the ${what} ${file} is missing` }
  if (!st.isFile()) return { ok: false, detail: `the ${what} ${file} is not a regular file` }
  // Every parent must resolve inside the checkout too: a linked directory could lead out.
  const real = await fs.realpath(abs).catch(() => null)
  if (!real || !real.startsWith(root + path.sep)) return { ok: false, detail: `the ${what} ${file} is outside the checkout` }
  return { ok: true, real, size: st.size }
}

/** NEAT's Postgres as a compose service, so it is planned and booted like any section 7 service. */
export function seededPostgresService(): ComposeService {
  return {
    image: POSTGRES_IMAGE,
    environment: { POSTGRES_USER: SEEDED_DB.user, POSTGRES_PASSWORD: SEEDED_DB.password, POSTGRES_DB: SEEDED_DB.database },
    expose: [String(POSTGRES_PORT)],
  }
}

/** Whether a compose image is the official Postgres image, in any of its spellings. */
export function isOfficialPostgres(image: string): boolean {
  return /^(?:(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\/)?(?:library\/)?postgres(?:[:@]|$)/.test(image)
}

/** Where a compose topology's database comes from (sandbox-qa.md section 10, "A compose file's own Postgres"). */
export type TopologyDatabase =
  | { ok: true; service: string; target: SeedTarget; services: Record<string, ComposeService> }
  | { ok: false; detail: string }

/**
 * The topology's database: the compose service running the official Postgres image, seeded as its
 * own literal `POSTGRES_USER` into its `POSTGRES_DB`; else NEAT's, added as the service `postgres`.
 * A service already named `postgres` with another image leaves no name for NEAT's.
 */
export function topologyDatabase(services: Record<string, ComposeService>, planned?: readonly PlannedService[]): TopologyDatabase {
  const names = Object.keys(services).sort()
  const own = names.find((n) => typeof services[n]!.image === 'string' && isOfficialPostgres(services[n]!.image as string) && !(services[n]!.profiles?.length))
  if (own) {
    // The literal environment the boot will give it (section 1): the planner already read it.
    const env = planned?.find((s) => s.name === own)?.env ?? {}
    const user = env['POSTGRES_USER'] || 'postgres'
    return { ok: true, service: own, target: { user, database: env['POSTGRES_DB'] || user }, services }
  }
  if (POSTGRES_SERVICE in services) {
    return { ok: false, detail: `the compose service ${POSTGRES_SERVICE} isn't the official Postgres image, so the run's database has no name to take` }
  }
  return { ok: true, service: POSTGRES_SERVICE, target: { user: SEEDED_DB.user, database: SEEDED_DB.database }, services: { ...services, [POSTGRES_SERVICE]: seededPostgresService() } }
}

/** The `docker exec` that loads a seed: psql inside the container, the SQL on stdin, one transaction, stop at the first error. */
export function seedArgs(container: string, target: SeedTarget): string[] {
  return ['exec', '-i', container, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-U', target.user, '-d', target.database, '-f', '-']
}

/**
 * Load the seed into a ready container. True when psql loaded all of it. Its output is never
 * kept: a seed error can quote the seed (sandbox-qa.md section 2). An empty seed loads nothing.
 */
export async function loadSeed(exec: Exec, container: string, target: SeedTarget, sql: string): Promise<boolean> {
  if (sql.trim() === '') return true
  const r = await exec('docker', seedArgs(container, target), { timeoutMs: 120_000, input: sql })
  return r.code === 0 && !r.timedOut
}

export type StartedDatabase =
  | { ok: true; database: { container: string; target: SeedTarget }; teardown: () => Promise<void> }
  | { ok: false; detail: string; teardown: () => Promise<void> }

/**
 * Boot NEAT's Postgres on `network` through bootCompose, wait for it to be ready, and seed it.
 * The caller tears it down with the run, on every path.
 */
export async function startSeededPostgres(o: { exec: Exec; network: string; checkout: string; sql: string; readyTimeoutMs?: number }): Promise<StartedDatabase> {
  const plan = planComposeBoot({ services: { [POSTGRES_SERVICE]: seededPostgresService() } })
  if (!plan.ok) return { ok: false, detail: plan.detail, teardown: async () => undefined }
  const boot: ComposeBoot = await bootCompose({ exec: o.exec, checkout: o.checkout, services: plan.services, network: o.network, ...(o.readyTimeoutMs ? { readyTimeoutMs: o.readyTimeoutMs } : {}) })
  const db = boot.services[0]
  if (!db || db.state !== 'ready') return { ok: false, detail: `the run's database did not become ready (${db?.state ?? 'not started'})`, teardown: boot.teardown }
  const target: SeedTarget = { user: SEEDED_DB.user, database: SEEDED_DB.database }
  const seeded = await loadSeed(o.exec, db.container, target, o.sql)
  if (!seeded) return { ok: false, detail: "the seed didn't load into the run's database", teardown: boot.teardown }
  return { ok: true, database: { container: db.container, target }, teardown: boot.teardown }
}

/** The n8n credential data for a `postgres` credential: the run database's connection. */
export function n8nPostgresCredential(): Record<string, string | number | boolean> {
  return {
    host: POSTGRES_SERVICE,
    port: POSTGRES_PORT,
    database: SEEDED_DB.database,
    user: SEEDED_DB.user,
    password: SEEDED_DB.password,
    ssl: 'disable',
    allowUnauthorizedCerts: false,
    sshTunnel: false,
  }
}
