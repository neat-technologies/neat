// Whether a test run failed for want of a database, read from its output (sandbox-qa.md section 5).

// A database driver's own words for "couldn't connect" (sandbox-qa.md section 3, the tests row). Read
// from the run's output inside the run: the output itself is never kept or sent.
const DATABASE_UNREACHABLE = [
  /\bpsycopg2?\.OperationalError\b/,
  /\bsqlalchemy\.exc\.OperationalError\b/,
  /\bdjango\.db\.utils\.OperationalError\b/,
  /\b(pymysql\.err|MySQLdb|mysql\.connector\.errors)\.(OperationalError|InterfaceError|DatabaseError)\b/,
  /\basyncpg\.exceptions\.\w*(Connection|CannotConnectNow)\w*/,
  /\bcould not connect to server\b/,
  /\bconnection to server at "?[^"\s]+"? \([^)]*\), port \d+ failed\b/,
  /\bECONNREFUSED\s+\S+:(5432|3306|27017|6379)\b/,
  /\bSequelizeConnection(Refused)?Error\b/,
  /\bPrismaClientInitializationError\b/,
  /\bMongo(Server)?SelectionError\b/,
]
export function databaseUnreachable(output: string): boolean {
  return DATABASE_UNREACHABLE.some((re) => re.test(output))
}

// pytest's short summary (on by default, `-rfE`): one line per failed or errored test, ending in
// ` - <exception>: <message>`. Every such line counts. One is the database's only when ` - ` is followed
// directly by a driver's connect exception type: a nodeid may hold spaces, and a message may merely
// mention a driver's exception (`DID NOT RAISE <class 'psycopg2.OperationalError'>`). The Python image
// sets COLUMNS wide so pytest doesn't cut the message off (neat-c7's review of #2437).
const PYTEST_SUMMARY_LINE = /^(?:FAILED|ERROR) .*$/gm
const DATABASE_SUMMARY = / - (?:psycopg2?|sqlalchemy\.exc|django\.db\.utils|pymysql\.err|MySQLdb|mysql\.connector\.errors)\.(?:OperationalError|InterfaceError)(?::|$)| - asyncpg\.exceptions\.(?:ConnectionDoesNotExistError|ConnectionFailureError|CannotConnectNowError|InvalidAuthorizationSpecificationError)(?::|$)/

const PYTEST_SUMMARY_HEADER = /^=+ short test summary info =+$/m
// pytest's closing line, always last: "20 failed, 600 errors, 3 passed in 3.21s".
const PYTEST_TOTALS = /^=*\s*((?:\d+ \w+(?: \w+)?, )*\d+ \w+(?: \w+)?) in [\d.]+s\b.*$/gm
const CUT_MARKER = '\n[... output cut ...]\n'

/**
 * Whether a failed run's listed failures are all the database's, partly, or can't be told. It is
 * 'only' just when the whole summary is there: its header, no cut inside it, and as many FAILED and
 * ERROR lines as pytest's closing line counts (neat-c7's review of #2437: a cut can drop the app's
 * failures and keep the database's).
 */
export function databaseFailures(output: string): 'only' | 'mixed' | 'unclear' {
  const lines = output.match(PYTEST_SUMMARY_LINE) ?? []
  if (lines.length === 0) return 'unclear'
  if (lines.some((line) => !DATABASE_SUMMARY.test(line))) return 'mixed'
  const header = PYTEST_SUMMARY_HEADER.exec(output)
  if (!header) return 'unclear'
  const cut = output.lastIndexOf(CUT_MARKER)
  if (cut > header.index) return 'unclear'
  const totals = [...output.matchAll(PYTEST_TOTALS)].pop()?.[1]
  if (!totals) return 'unclear'
  const count = (word: RegExp): number => Number(totals.match(word)?.[1] ?? 0)
  const expected = count(/(\d+) failed\b/) + count(/(\d+) errors?\b/)
  return lines.length === expected ? 'only' : 'unclear'
}
