import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import semver from 'semver'
import compatData from '../compat.json' with { type: 'json' }

export interface CompatibilityResult {
  compatible: boolean
  reason?: string
  minDriverVersion?: string
}

export interface CompatPair {
  kind?: 'driver-engine'
  driver: string
  engine: string
  minDriverVersion: string
  // The driver constraint only kicks in once the engine is at this major or higher.
  // Older engines (e.g. PostgreSQL 13) accept the older driver fine.
  minEngineVersion?: string
  reason: string
}

export interface NodeEngineConstraint {
  kind?: 'node-engine'
  package: string
  packageMinVersion?: string
  minNodeVersion: string
  reason: string
}

export interface PackageConflict {
  kind?: 'package-conflict'
  package: string
  packageMinVersion?: string
  requires: { name: string; minVersion: string }
  reason: string
}

export interface DeprecatedApi {
  kind?: 'deprecated-api'
  package: string
  packageMaxVersion?: string
  reason: string
}

// A feature-flag store provider (ADR-242). The flag grain is provider-neutral; a
// provider's name is data, read here, and never a branch in the reasoning core.
// `schemaPattern` is the substring of a flag file's `$schema` that names it.
export interface FlagStoreProvider {
  provider: string
  schemaPattern: string
  reason?: string
}

// Another spelling of a datastore engine, mapped to the one name both static
// extraction and OTel ingest key a DatabaseNode on (ADR-276).
export interface EngineAlias {
  alias: string
  engine: string
  reason: string
}

// How a span's `db.namespace` gives the database name a local DatabaseNode is
// keyed on, for an engine whose namespace isn't the bare database name (#2379).
export interface DbNamespaceRule {
  engine: string
  use: 'ignore' | 'last-segment'
  separator?: string
  reason: string
}

/** How a Node package is handed SQL as text (#2684). */
export interface SqlClient {
  methods: string[]
  tag?: boolean
  /** Methods that give a callback a handle to run SQL on, as its first argument. */
  callbacks?: string[]
  /** Methods that return such a handle. */
  checkouts?: string[]
  /** Its statements settle a table seen in production and are never reported as unseen. */
  confirmsOnly?: boolean
}

/** A provider domain whose subdomains are one customer's each, and the hosts its SDK derives from one. */
export interface TenantDomain {
  insert?: string[]
  firstLabel?: string[]
  suffix?: string[]
  notTenants?: string[]
}

export interface CompatMatrix {
  pairs: CompatPair[]
  nodeEngineConstraints?: NodeEngineConstraint[]
  packageConflicts?: PackageConflict[]
  deprecatedApis?: DeprecatedApi[]
  flagStores?: FlagStoreProvider[]
  // Client package -> data store engine (null for an ORM over another client), #2645. `_comment` is not a package.
  dataClients?: Record<string, string | null>
  // HTTP data client -> what identifies one of its database calls (#2645).
  dataClientCalls?: Record<string, DataClientCall | string>
  sqlClients?: Record<string, SqlClient | string>
  // Provider SDK -> the hosts it calls (#2670).
  providerHosts?: Record<string, string[] | string>
  tenantHosts?: Record<string, TenantDomain | string>
  engineAliases?: EngineAlias[]
  dbNamespaceRules?: DbNamespaceRule[]
}

const bundledMatrix = compatData as CompatMatrix
let mergedMatrix: CompatMatrix | null = null
let remoteLoadAttempted = false

const REMOTE_CACHE_DIR = path.join(os.homedir(), '.neat')
const REMOTE_CACHE_PATH = path.join(REMOTE_CACHE_DIR, 'compat-cache.json')
const REMOTE_TTL_MS = 24 * 60 * 60 * 1000

interface RemoteCacheFile {
  fetchedAt: string
  url: string
  matrix: CompatMatrix
}

// Engines like Postgres/MySQL only carry a major in the version field, so semver
// won't always parse them cleanly. Compare as integers when both sides look like
// majors; otherwise fall back to semver.coerce.
function engineMeetsThreshold(engineVersion: string, threshold: string): boolean {
  const e = parseInt(engineVersion, 10)
  const t = parseInt(threshold, 10)
  if (Number.isFinite(e) && Number.isFinite(t)) return e >= t

  const ec = semver.coerce(engineVersion)
  const tc = semver.coerce(threshold)
  if (ec && tc) return semver.gte(ec, tc)

  return false
}

export function checkCompatibility(
  driver: string,
  driverVersion: string,
  engine: string,
  engineVersion: string,
): CompatibilityResult {
  const matrix = currentMatrix()
  const pair = matrix.pairs.find((p) => p.driver === driver && p.engine === engine)
  if (!pair) return { compatible: true }

  if (pair.minEngineVersion && !engineMeetsThreshold(engineVersion, pair.minEngineVersion)) {
    return { compatible: true }
  }

  const driverCoerced = semver.coerce(driverVersion)
  if (!driverCoerced) return { compatible: true }

  if (semver.lt(driverCoerced, pair.minDriverVersion)) {
    return {
      compatible: false,
      reason: pair.reason,
      minDriverVersion: pair.minDriverVersion,
    }
  }

  return { compatible: true }
}

export interface NodeEngineCheck {
  compatible: boolean
  reason?: string
  requiredNodeVersion?: string
}

// True when `serviceNodeRange` (a service's `engines.node`) is guaranteed to
// admit `requiredNodeVersion`. We use a permissive semver compare via `coerce`
// — exact ranges like ">=20" parse fine, exotic ones like "^20 || ^22" pass as
// long as semver can resolve them. If the range can't be parsed at all, we
// don't claim a conflict — under-flag rather than over-flag.
function rangeAdmitsVersion(serviceNodeRange: string, requiredNodeVersion: string): boolean {
  try {
    const required = semver.coerce(requiredNodeVersion)
    if (!required) return true
    // Is every version that satisfies the service's range >= required? If yes,
    // the service guarantees the requirement; if not, there's at least one
    // admissible Node version that won't satisfy the dep — that's the
    // conflict.
    return semver.subset(serviceNodeRange, `>=${required.version}`, {
      includePrerelease: false,
    })
  } catch {
    return true
  }
}

export function checkNodeEngineConstraint(
  constraint: NodeEngineConstraint,
  declaredPackageVersion: string | undefined,
  serviceNodeRange: string | undefined,
): NodeEngineCheck {
  if (constraint.packageMinVersion && declaredPackageVersion) {
    const v = semver.coerce(declaredPackageVersion)
    if (v && semver.lt(v, constraint.packageMinVersion)) {
      return { compatible: true }
    }
  }
  if (!serviceNodeRange) {
    return { compatible: true }
  }
  if (rangeAdmitsVersion(serviceNodeRange, constraint.minNodeVersion)) {
    return { compatible: true }
  }
  return {
    compatible: false,
    reason: constraint.reason,
    requiredNodeVersion: constraint.minNodeVersion,
  }
}

export interface PackageConflictCheck {
  compatible: boolean
  reason?: string
  requires?: { name: string; minVersion: string }
  foundVersion?: string
}

export function checkPackageConflict(
  conflict: PackageConflict,
  declaredPackageVersion: string | undefined,
  declaredRequiredVersion: string | undefined,
): PackageConflictCheck {
  if (!declaredPackageVersion) return { compatible: true }
  if (conflict.packageMinVersion) {
    const v = semver.coerce(declaredPackageVersion)
    if (v && semver.lt(v, conflict.packageMinVersion)) {
      return { compatible: true }
    }
  }
  if (!declaredRequiredVersion) {
    return {
      compatible: false,
      reason: conflict.reason,
      requires: conflict.requires,
    }
  }
  const requiredCoerced = semver.coerce(declaredRequiredVersion)
  if (!requiredCoerced) return { compatible: true }
  if (semver.lt(requiredCoerced, conflict.requires.minVersion)) {
    return {
      compatible: false,
      reason: conflict.reason,
      requires: conflict.requires,
      foundVersion: declaredRequiredVersion,
    }
  }
  return { compatible: true }
}

export function checkDeprecatedApi(
  rule: DeprecatedApi,
  declaredVersion: string | undefined,
): { compatible: boolean; reason?: string } {
  if (declaredVersion === undefined) return { compatible: true }
  if (rule.packageMaxVersion) {
    const v = semver.coerce(declaredVersion)
    const max = semver.coerce(rule.packageMaxVersion)
    if (v && max && semver.gt(v, max)) return { compatible: true }
  }
  return { compatible: false, reason: rule.reason }
}

function currentMatrix(): CompatMatrix {
  return mergedMatrix ?? bundledMatrix
}

function mergeMatrices(a: CompatMatrix, b: CompatMatrix): CompatMatrix {
  return {
    pairs: [...a.pairs, ...(b.pairs ?? [])],
    nodeEngineConstraints: [
      ...(a.nodeEngineConstraints ?? []),
      ...(b.nodeEngineConstraints ?? []),
    ],
    packageConflicts: [...(a.packageConflicts ?? []), ...(b.packageConflicts ?? [])],
    deprecatedApis: [...(a.deprecatedApis ?? []), ...(b.deprecatedApis ?? [])],
    flagStores: [...(a.flagStores ?? []), ...(b.flagStores ?? [])],
    sqlClients: { ...a.sqlClients, ...b.sqlClients },
    dataClients: { ...a.dataClients, ...b.dataClients },
    dataClientCalls: { ...a.dataClientCalls, ...b.dataClientCalls },
    providerHosts: { ...a.providerHosts, ...b.providerHosts },
    tenantHosts: { ...a.tenantHosts, ...b.tenantHosts },
    engineAliases: [...(a.engineAliases ?? []), ...(b.engineAliases ?? [])],
    dbNamespaceRules: [...(a.dbNamespaceRules ?? []), ...(b.dbNamespaceRules ?? [])],
  }
}

async function readRemoteCache(url: string): Promise<CompatMatrix | null> {
  try {
    const raw = await fs.readFile(REMOTE_CACHE_PATH, 'utf8')
    const parsed = JSON.parse(raw) as RemoteCacheFile
    if (parsed.url !== url) return null
    const age = Date.now() - new Date(parsed.fetchedAt).getTime()
    if (age > REMOTE_TTL_MS) return null
    return parsed.matrix
  } catch {
    return null
  }
}

async function writeRemoteCache(url: string, matrix: CompatMatrix): Promise<void> {
  const file: RemoteCacheFile = {
    fetchedAt: new Date().toISOString(),
    url,
    matrix,
  }
  try {
    await fs.mkdir(REMOTE_CACHE_DIR, { recursive: true })
    await fs.writeFile(REMOTE_CACHE_PATH, JSON.stringify(file), 'utf8')
  } catch (err) {
    console.warn(`[neat] failed to cache compat matrix: ${(err as Error).message}`)
  }
}

// Loads the bundled matrix and, if `NEAT_COMPAT_URL` is set, merges in a
// remote extension. Falls back to a fresh fetch when the on-disk cache is
// stale (24h TTL) or missing. Returns the merged matrix; subsequent calls are
// memoised.
//
// Async because the fetch happens lazily on first use. Extract phase 2 awaits
// this before iterating pairs; everything else goes through the sync
// `currentMatrix()` view, which is fine because by the time CLI / traversal
// runs, extraction has already loaded.
export async function ensureCompatLoaded(): Promise<CompatMatrix> {
  if (mergedMatrix) return mergedMatrix
  if (remoteLoadAttempted) {
    mergedMatrix = bundledMatrix
    return mergedMatrix
  }
  remoteLoadAttempted = true

  const url = process.env.NEAT_COMPAT_URL
  if (!url) {
    mergedMatrix = bundledMatrix
    return mergedMatrix
  }

  const cached = await readRemoteCache(url)
  if (cached) {
    mergedMatrix = mergeMatrices(bundledMatrix, cached)
    return mergedMatrix
  }

  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    const remote = (await res.json()) as CompatMatrix
    await writeRemoteCache(url, remote)
    mergedMatrix = mergeMatrices(bundledMatrix, remote)
    return mergedMatrix
  } catch (err) {
    console.warn(
      `[neat] NEAT_COMPAT_URL fetch failed (${(err as Error).message}); using bundled matrix only`,
    )
    mergedMatrix = bundledMatrix
    return mergedMatrix
  }
}

// Reset the merged-matrix memo. Intended for tests so each test starts with a
// freshly loaded matrix.
export function resetCompatMatrix(): void {
  mergedMatrix = null
  remoteLoadAttempted = false
}

export function compatPairs(): readonly CompatPair[] {
  return currentMatrix().pairs
}

export function nodeEngineConstraints(): readonly NodeEngineConstraint[] {
  return currentMatrix().nodeEngineConstraints ?? []
}

export function packageConflicts(): readonly PackageConflict[] {
  return currentMatrix().packageConflicts ?? []
}

export function deprecatedApis(): readonly DeprecatedApi[] {
  return currentMatrix().deprecatedApis ?? []
}

/**
 * The data store engine a client package talks to (postgresql, redis...), null for an ORM or query builder that
 * talks through another client, undefined for a package that is no data client (#2645).
 */
export function dataClientEngine(pkg: string): string | null | undefined {
  if (pkg === '_comment') return undefined
  const clients = currentMatrix().dataClients
  if (!clients || !(pkg in clients)) return undefined
  return clients[pkg] ?? null
}

/** What identifies an HTTP data client's database call (#2645). */
export interface DataClientCall {
  // Provider host suffixes.
  hosts: string[]
  // Database API path prefixes, when the provider serves other products from the same hosts.
  paths?: string[]
  // Host labels that are another product of the provider (Upstash QStash, Vector): never a database call.
  excludeHosts?: string[]
}

/** How an HTTP data client's database calls are told apart, or undefined for one that isn't HTTP (#2645). */
export function dataClientCall(pkg: string): DataClientCall | undefined {
  if (pkg === '_comment') return undefined
  const c = currentMatrix().dataClientCalls?.[pkg]
  return c && typeof c === 'object' && Array.isArray(c.hosts) ? c : undefined
}

const hostUnder = (h: string, suffixes: readonly string[]): boolean => suffixes.some((s) => h === s || h.endsWith(`.${s}`))

/** Whether a call to `host` at `path` is this client's database call. */
export function isClientDatabaseCall(call: DataClientCall, host: string, path: string | undefined): boolean {
  const h = host.toLowerCase()
  if (!hostUnder(h, call.hosts)) return false
  const first = h.split('.')[0] ?? ''
  if ((call.excludeHosts ?? []).some((x) => first === x || first.startsWith(`${x}-`) || first.endsWith(`-${x}`) || first.includes(`-${x}-`))) return false
  if (!call.paths) return true
  if (!path) return false
  return call.paths.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p || path.startsWith(`${p}/`)))
}

/** Whether an HTTP call to `host` at `path` is any known data client's database call (#2645). */
export function isDataApiCall(host: string, path: string | undefined): boolean {
  for (const [pkg, c] of Object.entries(currentMatrix().dataClientCalls ?? {})) {
    if (pkg === '_comment' || !c || typeof c !== 'object') continue
    if (isClientDatabaseCall(c, host, path)) return true
  }
  return false
}

/** The SQL client an import specifier names, a subpath of the package included (`mysql2/promise`). */
export function sqlClientOf(specifier: string): SqlClient | undefined {
  const pkg = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
  const client = currentMatrix().sqlClients?.[pkg]
  return typeof client === 'object' ? client : undefined
}

/** The engine a package is a client or driver of, canonical, whatever its language. Undefined for an ORM or any other package. */
export function clientEngineOf(pkg: string): string | undefined {
  // A Go module's major version is part of its path: `github.com/jackc/pgx/v5`.
  const name = pkg.replace(/\/v\d+$/, '')
  const engine = dataClientEngine(name) ?? compatPairs().find((p) => p.driver === name)?.engine
  return engine ? canonicalEngine(engine) : undefined
}

/** Whether `host` belongs to the provider this SDK or data client calls (#2670). */
export function packageOwnsHost(pkg: string, host: string): boolean {
  const call = dataClientCall(pkg)
  // The path is not on the graph: here the question is whose host it is, not which API was called.
  if (call && isClientDatabaseCall({ ...call, paths: undefined }, host, undefined)) return true
  const hosts = currentMatrix().providerHosts?.[pkg]
  return Array.isArray(hosts) && hostUnder(host.toLowerCase(), hosts)
}

function tenantRuleOf(host: string): TenantDomain | undefined {
  for (const [domain, rule] of Object.entries(currentMatrix().tenantHosts ?? {})) {
    if (typeof rule !== 'object' || !host.endsWith(`.${domain}`)) continue
    return (rule.notTenants ?? []).includes(host.split('.')[0]!) ? undefined : rule
  }
  return undefined
}

/** Whether `host` is one customer's own address at a provider (#2670). */
export function isTenantHost(host: string): boolean {
  return tenantRuleOf(host.toLowerCase()) !== undefined
}

/** Whether `seen` is the address `named` gives, or a host an SDK derives from it (#2670). */
export function isSameTenantHost(named: string, seen: string): boolean {
  const to = seen.toLowerCase()
  const from = named.toLowerCase()
  if (from === to) return true
  const rule = tenantRuleOf(from)
  if (!rule) return false
  const [first = '', ...labels] = from.split('.')
  const rest = labels.join('.')
  return [
    ...(rule.insert ?? []).map((l) => `${first}.${l}.${rest}`),
    ...(rule.firstLabel ?? []).map((l) => `${l}.${rest}`),
    ...(rule.suffix ?? []).map((s) => (first.endsWith(s) ? `${first.slice(0, -s.length)}.${rest}` : `${first}${s}.${rest}`)),
  ].includes(to)
}

export function flagStoreProviders(): readonly FlagStoreProvider[] {
  return currentMatrix().flagStores ?? []
}

/**
 * The canonical name of a datastore engine: lower-cased, with any alias in the
 * matrix's `engineAliases` resolved (`postgres` → `postgresql`, `mariadb` →
 * `mysql`). Both sides of a DatabaseNode's identity go through this, so a
 * static config and an OTel span name one engine the same way (ADR-276). An
 * empty engine reads as `unknown`.
 */
export function canonicalEngine(engine: string | undefined): string {
  const e = (engine ?? '').trim().toLowerCase()
  if (e.length === 0) return 'unknown'
  const hit = (currentMatrix().engineAliases ?? []).find((a) => a.alias === e)
  return hit ? hit.engine : e
}

/**
 * The database name a span's `db.namespace` gives, for the engine it names
 * (#2379). Most engines put the bare database name there, the same value
 * `db.name` carried before semconv 1.26; `dbNamespaceRules` covers the ones
 * that don't (SQL Server's `<instance>|<database>`, Redis's index). Undefined
 * when there is no namespace or the engine's rule ignores it.
 */
export function databaseNameFromNamespace(engine: string | undefined, namespace: string | undefined): string | undefined {
  if (namespace === undefined || namespace.length === 0) return undefined
  const canonical = canonicalEngine(engine)
  const rule = (currentMatrix().dbNamespaceRules ?? []).find((r) => r.engine === canonical)
  if (!rule) return namespace
  if (rule.use === 'ignore') return undefined
  const parts = namespace.split(rule.separator ?? '|')
  const last = parts[parts.length - 1]
  return last && last.length > 0 ? last : undefined
}
