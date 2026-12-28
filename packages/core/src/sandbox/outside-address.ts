// Whether a setting's value leads to a database outside the run (sandbox-qa.md section 11). The build
// has network, so an address NEAT can't point at the run's own database is left out.

const DATABASE_SCHEME = /postg|cockroach|mysql|mariadb|mongo|redis|valkey|memcache|sqlserver|mssql|oracle|db2|jdbc|prisma|libsql|clickhouse|cassandra|couch|neo4j|bolt|influx|edgedb|gel|surreal/i
const ADDRESS = /([a-z][a-z0-9+.:-]*):\/\/((?:[^\s"'<>[\]}/?#]|\[[\da-f:.]+\])*)/gi
const KIND = 'DB|DATABASE|POSTGRES|POSTGRESQL|PG|MYSQL|MARIADB|MSSQL|SQL|MONGO|MONGODB|REDIS|VALKEY|MEMCACHED|CLICKHOUSE|CASSANDRA|NEO4J'
/** `DB_HOST`, `PGHOST`, `SUPABASE_DB_HOST`, `REDIS_REPLICA_HOSTS`. */
const HOST_NAME = new RegExp(`(?:^|_)(?:${KIND})_?(?:[A-Z0-9]+_)*(?:HOST|HOSTNAME|SERVER|ENDPOINT|ADDR|ADDRESS|NODE)S?$`, 'i')
/** `DATABASE_URL`, `DB_URLS`, `REDIS_URI`. */
const URL_NAME = new RegExp(`(?:^|_)(?:${KIND})_?(?:[A-Z0-9]+_)*(?:URL|URI|DSN)S?$|^(?:DIRECT|SHADOW)_URL$`, 'i')
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i
/** A path or an in-memory database: `file:./dev.db`, `sqlite:///x`, `./dev.db`, `:memory:`. */
const ON_DISK = /^(?:file:|sqlite\d?(?:\+\w+)?:|\.{0,2}\/|:memory:|[\w-]+\.(?:db|sqlite\d?)$)/i

/** Every host in the part of an address between `://` and its path. */
function hostsOf(authority: string): string[] {
  const from = authority.slice(authority.lastIndexOf('@') + 1).split(';')[0]!
  return from.split(',').map((h) => h.trim().replace(/:\d*$/, '')).filter((h) => h !== '')
}
const allLoopback = (hosts: string[]): boolean => hosts.every((h) => LOOPBACK.test(h))

/** Whether `value`, given to `name`, names a database that isn't the container's own loopback. */
export function leadsToOutsideDatabase(name: string, value: string): boolean {
  const text = value.trim()
  if (text === '') return false
  const addresses = [...text.matchAll(ADDRESS)]
  const database = addresses.filter((m) => DATABASE_SCHEME.test(m[1]!))
  if (database.some((m) => !allLoopback(hostsOf(m[2]!)))) return true
  // `host=db.example.com user=app`, and a jdbc address with no `//`.
  for (const m of text.matchAll(/(?:^|[\s;?&"'])(?:host|hostaddr|server|data source)\s*=\s*([^\s;&"']+)/gi)) {
    if (/\b(?:user|username|uid|user id|password|pwd|dbname|database|port)\s*=/i.test(text) && !allLoopback(hostsOf(m[1]!.replace(/^tcp:/i, '')))) return true
  }
  if (/^jdbc:/i.test(text) && addresses.length === 0 && !ON_DISK.test(text.slice(5))) return true
  if (HOST_NAME.test(name)) return addresses.length > 0 ? addresses.some((m) => !allLoopback(hostsOf(m[2]!))) : !text.startsWith('/') && !allLoopback(hostsOf(text))
  if (!URL_NAME.test(name) || ON_DISK.test(text)) return false
  return addresses.length > 0 ? addresses.some((m) => !allLoopback(hostsOf(m[2]!))) : !allLoopback(hostsOf(text.split(/[/?#]/)[0]!))
}

/** `values` without those, and the names that went. */
export function withoutOutsideDatabases(values: Record<string, string>): { values: Record<string, string>; dropped: string[] } {
  const dropped = Object.keys(values).filter((n) => leadsToOutsideDatabase(n, values[n]!))
  return { values: Object.fromEntries(Object.entries(values).filter(([n]) => !dropped.includes(n))), dropped }
}
